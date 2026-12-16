import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Scheduler } from "../lib/scheduler.mjs";
import { Store } from "../lib/store.mjs";

const cfg = JSON.parse(fs.readFileSync(new URL("../profiles.json", import.meta.url)));

// A fake machine: units with states, a 22.5 GB GPU whose use follows what runs.
function fakeSys({ loaded = null, filler = false, cache = null } = {}) {
  const units = { "ninfer-local.service": "inactive", "ninfer-kvmem.service": "inactive", "idle-filler.service": filler ? "active" : "inactive" };
  if (loaded) units[cfg.backends[loaded].unit] = "active";
  const jobs = {};
  const log = [];
  const vram = { "ninfer-local.service": 19000, "ninfer-kvmem.service": 16200, "idle-filler.service": 4600 };
  const sys = {
    log, units, jobs, external: [],
    sleep: async () => {},
    unitExists: (u) => u in units || u.startsWith("nqd-job-"),
    unitState: (u) => u.startsWith("nqd-job-") ? (jobs[u] ?? { active: "inactive", result: "success" })
      : { active: units[u] ?? "inactive", sub: units[u] === "active" ? "running" : "dead", pid: 1 },
    unitAction: async (a, u) => {
      log.push(`${a} ${u}`);
      if (u.startsWith("nqd-job-")) { if (a === "stop") jobs[u] = { active: "inactive", result: "success" }; return; }
      if (a === "start") units[u] = "active"; else if (a === "stop") units[u] = "inactive";
    },
    run: async (cmd, args) => { log.push(`${cmd} ${args.slice(0, 3).join(" ")}`); const u = args[args.indexOf("--unit") + 1]; jobs[u] = { active: "active", sub: "running" }; return { status: 0, stdout: "", stderr: "" }; },
    gpu: () => {
      const used = Object.entries(units).filter(([, s]) => s === "active").reduce((a, [u]) => a + (vram[u] ?? 0), 0) + sys.external.reduce((a, p) => a + p.mib, 0);
      return { ok: true, total: 22528, used, free: 22528 - used, util: 0, procs: [...sys.external] };
    },
    meminfo: () => ({ total_mib: 31000, available_mib: 20000 }),
    probe: async (url) => Object.entries(cfg.backends).some(([, b]) => b.url === url && units[b.unit] === "active"),
    cacheInfo: async () => cache,
    requestCount: async () => ({ total: 5, busy: 0 }),
    journal: () => "",
  };
  return sys;
}

function make(opts, t0 = 1e12) {
  let now = t0;
  const sys = fakeSys(opts);
  const s = new Scheduler({ cfg, sys, store: new Store(":memory:"), root: "/tmp/nqd-test", now: () => now });
  return { s, sys, advance: (sec) => (now += sec * 1e3), wait: () => new Promise((r) => setTimeout(r, 20)) };
}

test("filler starts only after the GPU is empty for filler_idle_secs, stops when a backend loads", async () => {
  const { s, sys, advance } = make({});
  await s.tick();
  assert.equal(sys.units["idle-filler.service"], "inactive", "not yet idle long enough");
  advance(cfg.filler_idle_secs + 1);
  await s.tick();
  assert.equal(sys.units["idle-filler.service"], "active");
  sys.units["ninfer-kvmem.service"] = "active"; // someone started a backend by hand
  await s.tick();
  assert.equal(sys.units["idle-filler.service"], "inactive");
});

test("an external GPU process keeps the filler off in auto; fill off/on override", async () => {
  const { s, sys, advance } = make({});
  sys.external.push({ pid: 42, name: "blender", mib: 3000, unit: null });
  advance(3600);
  await s.tick();
  assert.equal(sys.units["idle-filler.service"], "inactive");
  s.setFill("on");
  await s.tick();
  assert.equal(sys.units["idle-filler.service"], "active", "on: runs when VRAM fits");
  s.setFill("off");
  await s.tick();
  assert.equal(sys.units["idle-filler.service"], "inactive");
});

test("worker lease on an empty GPU starts qwen (filler stopped first) and is granted once ready", async () => {
  const { s, sys, advance, wait } = make({ filler: true });
  advance(3600);
  const v = await s.requestLease({ role: "worker", holder: "claude", purpose: "fix tests" });
  assert.equal(v.status, "queued");
  assert.ok(v.token.startsWith("nqd_"));
  await wait();
  assert.deepEqual(sys.log.filter((l) => !l.startsWith("reset")), ["stop idle-filler.service", "start ninfer-local.service"]);
  assert.equal(s.store.lease(v.lease_id).status, "granted");
});

test("a human on qwen + Claude asking for kvmem with ask_owner -> approval; allow switches and revokes the old lease", async () => {
  const { s, sys, wait } = make({ loaded: "qwen-vision3", cache: { tokens: 41000, seconds: 117 } });
  await s.tick();
  const me = await s.requestLease({ role: "interactive", holder: "pi@laptop" });
  assert.equal(me.status, "granted");
  const c = await s.requestLease({ role: "long-read", holder: "claude", purpose: "read the repo", on_conflict: "ask_owner" });
  assert.equal(c.status, "approval");
  const [a] = s.store.approvals("pending");
  assert.match(a.text, /drops ~41K cached tokens/);
  assert.match(a.text, /pi@laptop \(interactive\)/);
  assert.equal(sys.units["ninfer-local.service"], "active", "nothing switched while waiting for the human");
  const d = await s.decide(a.id, true, "telegram");
  assert.equal(d.status, "allowed");
  await wait();
  assert.equal(sys.units["ninfer-kvmem.service"], "active");
  assert.equal(s.store.lease(me.lease_id).status, "revoked", "the human's lease on the old model is revoked");
  assert.equal(s.store.lease(c.lease_id).status, "granted");
});

test("ask_owner denied: nothing switches and the lease ends in conflict", async () => {
  const { s, sys, wait } = make({ loaded: "qwen-vision3", cache: { tokens: 41000, seconds: 117 } });
  await s.tick();
  const me = await s.requestLease({ role: "interactive", holder: "pi@laptop" });
  const c = await s.requestLease({ role: "long-read", holder: "claude", on_conflict: "ask_owner" });
  assert.equal(c.status, "approval");
  const [a] = s.store.approvals("pending");
  const d = await s.decide(a.id, false, "telegram");
  assert.equal(d.status, "denied");
  await wait();
  assert.equal(sys.units["ninfer-local.service"], "active");
  assert.equal(sys.units["ninfer-kvmem.service"], "inactive");
  assert.equal(s.store.lease(me.lease_id).status, "granted", "the human keeps the model");
  assert.equal(s.store.lease(c.lease_id).status, "conflict");
});

test("an approval whose lease was released is cancelled; a late allow does not switch", async () => {
  const { s, sys, wait } = make({ loaded: "qwen-vision3", cache: { tokens: 41000, seconds: 117 } });
  await s.tick();
  const me = await s.requestLease({ role: "interactive", holder: "pi@laptop" });
  const c = await s.requestLease({ role: "long-read", holder: "claude", on_conflict: "ask_owner" });
  const [a] = s.store.approvals("pending");
  s.release(c.lease_id); // the sub-agent stopped waiting
  assert.equal(s.store.approvals("pending").length, 0, "release cancels the pending approval");
  const d = await s.decide(a.id, true, "telegram");
  assert.ok(d.error || d.status === "cancelled");
  await wait();
  assert.equal(sys.units["ninfer-kvmem.service"], "inactive", "no switch for a request nobody waits for");
  assert.equal(s.store.lease(me.lease_id).status, "granted");
});

test("decide on a lease that ended another way (expired) is cancelled, not applied", async () => {
  const { s, sys, wait } = make({ loaded: "qwen-vision3", cache: { tokens: 41000, seconds: 117 } });
  await s.tick();
  await s.requestLease({ role: "interactive", holder: "pi@laptop" });
  const c = await s.requestLease({ role: "long-read", holder: "claude", on_conflict: "ask_owner" });
  const [a] = s.store.approvals("pending");
  const l = s.store.lease(c.lease_id);
  s.store.putLease({ ...l, status: "expired" });
  const d = await s.decide(a.id, true, "telegram");
  assert.equal(d.status, "cancelled");
  await wait();
  assert.equal(sys.units["ninfer-kvmem.service"], "inactive");
});

test("stop without force refuses when KV would be lost", async () => {
  const { s, sys } = make({ loaded: "qwen-kvmem1", cache: { tokens: 90000, seconds: 600 } });
  await s.tick();
  const r = await s.stopBackend({});
  assert.equal(r.needs_force, true);
  assert.equal(sys.units["ninfer-kvmem.service"], "active");
  assert.equal((await s.stopBackend({ force: true })).stopped, "qwen-kvmem1");
});

test("GPU job waits for VRAM, stops the filler if that makes it fit, and is reaped", async () => {
  const { s, sys, advance } = make({ filler: true });
  advance(3600);
  const j = s.submitJob({ cmd: "python train.py", vram_mib: 15000 });
  await s.tick();
  assert.equal(s.store.job(j.id).status, "running");
  assert.equal(sys.units["idle-filler.service"], "inactive", "filler stays off while a GPU job runs");
  sys.jobs[`nqd-job-${j.id}.service`] = { active: "active", sub: "exited", exit: 0 };
  await s.tick();
  assert.equal(s.store.job(j.id).status, "done");
  const k = s.submitJob({ cmd: "x", exclusive: true });
  sys.units["ninfer-local.service"] = "active";
  await s.tick();
  assert.equal(s.store.job(k.id).status, "queued", "exclusive job waits while a backend holds the GPU");
});

test("leases expire without heartbeat", async () => {
  const { s, advance } = make({ loaded: "qwen-vision3" });
  await s.tick();
  const v = await s.requestLease({ role: "interactive", holder: "me" });
  advance(181);
  await s.tick();
  assert.equal(s.store.lease(v.lease_id).status, "expired");
});
