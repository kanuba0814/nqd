// nqd scheduler: one tick every few seconds reads the machine, expires leases, re-negotiates waiting leases,
// performs at most one backend switch at a time, keeps the filler on the GPU only when nothing else needs it,
// and starts/reaps jobs (systemd-run --user transient units).
//
// Safety rules (docs/design/nqd.md): a backend is stopped only by an explicit request with force, a switch that
// negotiate.resolve allowed (never over a human's lease without force/approval), or an approved ask_owner.
// GPU processes nqd does not know are "external": counted, never touched.
import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import path from "node:path";
import { resolve as negotiate, resolveProfile } from "./negotiate.mjs";

const rid = (n = 9) => crypto.randomBytes(n).toString("base64url");
const TERMINAL = new Set(["done", "failed", "killed"]);

export class Scheduler extends EventEmitter {
  constructor({ cfg, sys, store, root, backendKey = null, now = () => Date.now() }) {
    super();
    Object.assign(this, { cfg, sys, store, root, backendKey, now });
    this.snap = null;
    this.switching = null;     // { to, since, reason }
    this.lastTraffic = now();  // gateway or metrics activity on the loaded backend (assume busy at start)
    this.metrics = {};         // backend id -> last request total
    this.inflight = {};        // backend id -> requests in flight through the gateway
    this.idleSince = now();    // GPU free of everything but the filler since
    this.ticking = false;
  }

  event(kind, msg, data) { const e = this.store.event(kind, msg, data); this.emit("event", e); return e; }
  get fillMode() { return this.store.setting("fill", "auto"); }
  backend(id) { return this.cfg.backends[id]; }

  // ---------- reading the machine ----------
  async refresh() {
    const { sys, cfg } = this;
    const g = sys.gpu(cfg.gpu?.index ?? 0);
    const backends = {};
    let loaded = null;
    for (const [id, b] of Object.entries(cfg.backends)) {
      if (!sys.unitExists(b.unit, b.scope)) { backends[id] = { installed: false }; continue; }
      const u = sys.unitState(b.unit, b.scope);
      const up = u.active === "active" || u.active === "activating" || u.active === "reloading";
      const ready = up && u.active === "active" ? await sys.probe(b.url, this.backendKey) : false;
      backends[id] = { installed: true, active: u.active, sub: u.sub, pid: u.pid, ready };
      if (up && !loaded) loaded = { id, ready };
    }
    const filler = cfg.fillers.idle;
    const m = sys.unitState(filler.unit, filler.scope);
    const fillerOn = m.active === "active" || m.active === "activating";
    const known = new Set([...Object.values(cfg.backends).map((b) => b.unit), filler.unit]);
    const external = g.procs.filter((p) => !(p.unit && (known.has(p.unit) || p.unit.startsWith("nqd-job-"))) && !(filler.process && p.name.includes(filler.process)));
    if (loaded?.ready) {
      const c = await sys.requestCount(this.backend(loaded.id), this.backendKey);
      if (c) {
        if (this.metrics[loaded.id] != null && c.total !== this.metrics[loaded.id]) this.lastTraffic = this.now();
        if (c.busy > 0) this.lastTraffic = this.now();
        this.metrics[loaded.id] = c.total;
      }
    }
    const gpuJobs = this.store.jobsIn("running").filter((j) => j.spec.vram_mib > 0 || j.spec.exclusive);
    const busy = !!loaded || !!this.switching || gpuJobs.length > 0 || external.length > 0;
    if (busy) this.idleSince = this.now();
    const cache = loaded?.ready ? await sys.cacheInfo(this.backend(loaded.id), this.backendKey) : null;
    this.snap = { ts: this.now(), gpu: g, mem: sys.meminfo(), backends, loaded, cache, switching: this.switching, filler: { on: fillerOn, mode: this.fillMode }, external, gpuJobs: gpuJobs.map((j) => j.id) };
    return this.snap;
  }

  // State in the shape negotiate.resolve wants.
  async negState() {
    const s = this.snap ?? (await this.refresh());
    const loaded = s.loaded;
    const holders = loaded ? this.store.leases(["granted"]).filter((l) => l.profile === loaded.id)
      .map((l) => ({ lease: l.id, role: l.role, priority: l.priority, holder: l.holder, purpose: l.purpose, since: l.created, last: l.last })) : [];
    const cache = loaded?.ready ? (s.cache !== undefined ? s.cache : await this.sys.cacheInfo(this.backend(loaded.id), this.backendKey)) : null;
    return { loaded, switching: this.switching, holders, lastTraffic: this.lastTraffic, cache, now: this.now() };
  }

  // ---------- leases ----------
  async requestLease(req) {
    const role = req.role ?? "anonymous";
    const r = negotiate(this.cfg, await this.negState(), { ...req, role });
    if (req.dry_run) return { dry_run: true, ...r }; // what would happen, nothing done (nq asks before a switch)
    const now = this.now();
    const lease = {
      id: rid(6), token: `nqd_${rid(18)}`, role, holder: req.holder ?? "?", purpose: req.purpose ?? "",
      priority: req.priority ?? this.cfg.roles[role]?.priority ?? 1, request: { ...req, role },
      created: now, last: now, ttl_s: req.ttl_s ?? (role === "interactive" ? 180 : 1800),
    };
    return this.applyOutcome(lease, r);
  }

  async applyOutcome(lease, r) {
    const req = lease.request;
    lease.outcome = r;
    if (r.outcome === "granted" || r.outcome === "alternative") {
      Object.assign(lease, { status: "granted", profile: r.profile, model: r.model });
    } else if (r.outcome === "queued") {
      Object.assign(lease, { status: "queued", profile: r.profile, model: this.backend(r.profile)?.model });
      if (r.action && !this.switching) this.startSwitch(r.profile, `${req.role} lease for ${lease.holder}${req.purpose ? ` (${req.purpose})` : ""}`, r);
    } else if (r.outcome === "conflict" && req.on_conflict === "wait") {
      Object.assign(lease, { status: "waiting", profile: r.profile });
    } else if (r.outcome === "conflict" && req.on_conflict === "ask_owner" && r.options?.some((o) => o.action === "ask_owner")) {
      Object.assign(lease, { status: "approval", profile: r.profile });
      const c = r.switch_cost;
      const text = `${lease.holder} wants ${r.profile} for ${req.role}${req.purpose ? `: ${req.purpose}` : ""}. Loaded: ${c.from ?? "nothing"}` +
        (r.holders?.length ? `, used by ${r.holders.map((h) => `${h.holder} (${h.role})`).join(", ")}` : "") +
        (c.kv_tokens_lost ? `. Switching drops ~${Math.round(c.kv_tokens_lost / 1000)}K cached tokens (~${c.reprefill_min} min to rebuild)` : "") +
        `${c.cold_start_s ? `, cold start ~${c.cold_start_s}s` : ""}.`;
      const a = this.store.addApproval({ lease: lease.id, profile: r.profile, text });
      lease.outcome = { ...r, approval: a.id };
      this.event("approval", text, { approval: a.id, lease: lease.id });
    } else {
      Object.assign(lease, { status: r.outcome === "denied" ? "denied" : "conflict", profile: r.profile ?? null });
    }
    this.store.putLease(lease);
    return this.view(lease);
  }

  view(l) {
    const o = l.outcome ?? {};
    return { lease_id: l.id, token: ["granted", "queued", "waiting", "approval"].includes(l.status) ? l.token : undefined,
      status: l.status, profile: l.profile, model: l.model, ...o, outcome: o.outcome };
  }

  heartbeat(id) { const l = this.store.lease(id); if (!l) return null; this.store.touchLease(id, this.now()); return this.view(this.store.lease(id)); }
  release(id) {
    const l = this.store.lease(id);
    if (!l) return null;
    this.store.putLease({ ...l, status: "released", last: this.now() });
    // A released request must not be acted on later: cancel its pending approval, if any.
    for (const a of this.store.approvals("pending")) if (a.lease === id) this.store.decide(a.id, "cancelled", "release");
    return { lease_id: id, status: "released" };
  }

  // Gateway hit with a lease token: counts as activity.
  touchByToken(token) {
    const l = this.store.leaseByToken(token);
    if (!l) return null;
    this.store.touchLease(l.id, this.now());
    this.lastTraffic = this.now();
    return l;
  }

  async decide(approvalId, allow, by = "api") {
    const a = this.store.approval(approvalId);
    if (!a || a.status !== "pending") return { error: "no pending approval with that id" };
    const l = this.store.lease(a.lease);
    if (l && l.status !== "approval") {
      // The requester gave up (released, expired) while the human was deciding: approving now would switch for nobody.
      this.store.decide(a.id, "cancelled", by);
      this.event("approval", `approval ${a.id} cancelled: lease ${l.id} is ${l.status}`, { approval: a.id });
      return { approval: a.id, status: "cancelled", reason: `lease ${l.id} is ${l.status}` };
    }
    this.store.decide(a.id, allow ? "allowed" : "denied", by);
    this.event("approval", `${allow ? "allowed" : "denied"} by ${by}: ${a.text}`, { approval: a.id });
    if (!l) return { approval: a.id, status: allow ? "allowed" : "denied" };
    if (!allow) { this.store.putLease({ ...l, status: "conflict", outcome: { ...l.outcome, outcome: "conflict", decided: "denied" } }); return { approval: a.id, status: "denied" }; }
    const r = negotiate(this.cfg, await this.negState(), { ...l.request, force: true });
    return { approval: a.id, status: "allowed", lease: await this.applyOutcome({ ...l, request: { ...l.request, force: true } }, r) };
  }

  // ---------- backends ----------
  startSwitch(to, reason, outcome) {
    if (this.switching) return false;
    this.switching = { to, since: this.now(), reason };
    this.event("switch", `switching to ${to}: ${reason}`, { to, cost: outcome?.switch_cost });
    this.doSwitch(to).catch((e) => {
      this.event("error", `switch to ${to} failed: ${e.message}`, { to });
      for (const l of this.store.leases(["queued"]).filter((x) => x.profile === to))
        this.store.putLease({ ...l, status: "conflict", outcome: { ...l.outcome, outcome: "conflict", reason: `switch to ${to} failed: ${e.message.split("\n")[0]}` } });
    }).finally(() => { this.switching = null; });
    return true;
  }

  async doSwitch(to) {
    const { sys } = this;
    const b = this.backend(to);
    if (!sys.unitExists(b.unit, b.scope)) throw new Error(`${b.unit} is not installed`);
    const s = await this.refresh();
    if (s.loaded && s.loaded.id !== to) {
      const old = this.backend(s.loaded.id);
      this.event("backend", `stopping ${s.loaded.id}`);
      await sys.unitAction("stop", old.unit, old.scope);
      for (const l of this.store.leases(["granted"]).filter((x) => x.profile === s.loaded.id))
        this.store.putLease({ ...l, status: "revoked", outcome: { ...l.outcome, revoked: `switched to ${to}` } });
    }
    await this.stopFiller(`${to} needs the GPU`);
    this.event("backend", `starting ${to}`);
    const t0 = this.now();
    await sys.unitAction("start", b.unit, b.scope);
    const limit = Math.max(15 * 60e3, (b.cold_start_s ?? 60) * 5e3);
    while (!(await sys.probe(b.url, this.backendKey))) {
      const u = sys.unitState(b.unit, b.scope);
      if (u.active === "failed" || u.active === "inactive") throw new Error(`${b.unit} exited while loading:\n${sys.journal(b.unit, b.scope, 15)}`);
      if (this.now() - t0 > limit) throw new Error(`${to} not ready after ${Math.round(limit / 60e3)} min`);
      await sys.sleep(2000);
    }
    this.lastTraffic = this.now();
    this.event("backend", `${to} ready in ${Math.round((this.now() - t0) / 1000)}s`, { to, seconds: Math.round((this.now() - t0) / 1000) });
    await this.refresh();
    await this.reconsider();
  }

  // Explicit start/stop from CLI/API/Telegram. Without force: refuse when cached KV or other leases would be lost.
  async startBackend(id, { force = false, by = "api" } = {}) {
    const to = resolveProfile(this.cfg, id);
    if (!to) return { error: `unknown profile ${id}` };
    if (this.switching) return { error: `already switching to ${this.switching.to}` };
    const st = await this.negState();
    if (st.loaded?.id === to) return { ok: true, note: `${to} already ${st.loaded.ready ? "running" : "loading"}` };
    if (st.loaded && !force && (st.cache || st.holders.length)) return { needs_force: true, switch_cost: { from: st.loaded.id, to, kv_tokens_lost: st.cache?.tokens ?? 0, holders: st.holders.map(({ lease, ...h }) => h) } };
    this.startSwitch(to, `requested by ${by}`);
    return { ok: true, switching: to };
  }

  async stopBackend({ force = false, by = "api" } = {}) {
    const st = await this.negState();
    if (!st.loaded) return { ok: true, note: "nothing loaded" };
    if (!force && (st.cache || st.holders.length)) return { needs_force: true, loaded: st.loaded.id, kv_tokens_lost: st.cache?.tokens ?? 0, holders: st.holders.map(({ lease, ...h }) => h) };
    const b = this.backend(st.loaded.id);
    this.event("backend", `stopping ${st.loaded.id} (${by})`);
    await this.sys.unitAction("stop", b.unit, b.scope);
    for (const l of this.store.leases(["granted"]).filter((x) => x.profile === st.loaded.id)) this.store.putLease({ ...l, status: "revoked" });
    await this.refresh();
    return { ok: true, stopped: st.loaded.id };
  }

  // ---------- filler ----------
  async stopFiller(why) {
    const m = this.cfg.fillers.idle;
    if (this.sys.unitState(m.unit, m.scope).active !== "active") return false;
    await this.sys.unitAction("stop", m.unit, m.scope, 60e3);
    this.event("filler", `filler stopped: ${why}`);
    return true;
  }
  async startFiller(why) {
    const m = this.cfg.fillers.idle;
    await this.sys.unitAction("start", m.unit, m.scope, 60e3);
    this.event("filler", `filler started: ${why}`);
  }
  setFill(mode) {
    if (!["auto", "on", "off"].includes(mode)) return { error: "mode is auto, on or off" };
    this.store.setSetting("fill", mode);
    this.event("filler", `fill mode ${mode}`);
    return { ok: true, mode };
  }

  async fillerPolicy(s) {
    const m = this.cfg.fillers.idle;
    const mode = this.fillMode;
    const freeForFiller = s.gpu.ok && s.gpu.free - (this.cfg.gpu?.reserve_mib ?? 512) >= m.vram_mib;
    let want;
    if (mode === "off") want = false;
    else if (mode === "on") want = s.filler.on || (freeForFiller && !this.switching);
    else want = !s.loaded && !this.switching && !s.gpuJobs.length && !s.external.length && this.now() - this.idleSince >= (this.cfg.filler_idle_secs ?? 60) * 1e3 && freeForFiller;
    if (want && !s.filler.on) await this.startFiller(mode === "on" ? "fill on" : "GPU idle");
    else if (!want && s.filler.on) await this.stopFiller(mode === "off" ? "fill off" : s.loaded ? `${s.loaded.id} holds the GPU` : s.external.length ? `external GPU process ${s.external[0].name}` : "GPU needed");
  }

  // ---------- jobs ----------
  submitJob(spec) {
    const kind = spec.kind ?? (spec.task ? "agent" : "cmd");
    if (kind === "cmd" && !spec.cmd) return { error: "cmd is required" };
    if (kind === "agent" && !spec.task) return { error: "task is required" };
    const j = this.store.addJob({ name: spec.name ?? (kind === "agent" ? `agent ${spec.role ?? "worker"}` : String(spec.cmd).slice(0, 40)), kind, spec: { vram_mib: 0, ...spec, kind } });
    this.event("job", `job ${j.id} queued: ${j.name}`, { job: j.id });
    return j;
  }

  async killJob(id) {
    const j = this.store.job(id);
    if (!j) return { error: "no such job" };
    if (j.status === "running" && j.unit) await this.sys.unitAction("stop", j.unit, "user", 60e3).catch(() => {});
    if (j.lease) this.release(j.lease);
    if (!TERMINAL.has(j.status)) this.store.updateJob(id, { status: "killed", ended: this.now() });
    this.event("job", `job ${id} killed`, { job: id });
    return this.store.job(id);
  }

  fitsGpu(s, need) {
    const fillerFree = s.filler.on ? this.cfg.fillers.idle.vram_mib : 0;
    return s.gpu.ok && s.gpu.free + fillerFree - (this.cfg.gpu?.reserve_mib ?? 512) >= need;
  }

  async jobsTick(s) {
    for (const j of this.store.jobsIn("running")) {
      const u = this.sys.unitState(j.unit, "user");
      if (u.active === "active" && u.sub !== "exited") continue;
      if (u.active === "activating") continue;
      const ok = (u.active === "active" && u.sub === "exited" && u.exit === 0) || (u.active === "inactive" && u.result === "success");
      this.store.updateJob(j.id, { status: ok ? "done" : "failed", ended: this.now(), exit: u.exit });
      await this.sys.unitAction(u.active === "failed" ? "reset-failed" : "stop", j.unit, "user", 30e3).catch(() => {});
      if (j.lease) this.release(j.lease);
      this.event("job", `job ${j.id} ${ok ? "done" : `failed (exit ${u.exit})`}: ${j.name}`, { job: j.id, ok });
    }
    for (const j of this.store.jobsIn("queued")) {
      if (this.switching) break;
      const sp = j.spec;
      if (sp.kind === "agent") { await this.agentJob(j); continue; }
      const gpuNeed = sp.exclusive || sp.vram_mib > 0;
      if (gpuNeed) {
        if (sp.exclusive && (s.loaded || s.gpuJobs.length)) continue;
        if (!sp.exclusive && !this.fitsGpu(s, sp.vram_mib)) continue;
        if (s.filler.on && (sp.exclusive || !(s.gpu.free - (this.cfg.gpu?.reserve_mib ?? 512) >= sp.vram_mib))) await this.stopFiller(`job ${j.id} needs the GPU`);
      }
      await this.launch(j, ["bash", "-lc", sp.cmd]);
      s = await this.refresh();
    }
  }

  async agentJob(j) {
    const sp = j.spec;
    let l = j.lease ? this.store.lease(j.lease) : null;
    if (!l) {
      const v = await this.requestLease({ role: sp.role ?? "worker", profile: sp.profile, need_caps: sp.need_caps, holder: `job:${j.id}`, purpose: j.name, on_conflict: "wait", ttl_s: 6 * 3600 });
      this.store.updateJob(j.id, { lease: v.lease_id, note: `${v.status}: ${v.reason ?? ""}` });
      l = this.store.lease(v.lease_id);
    }
    if (!l || l.status === "denied" || l.status === "conflict") { this.store.updateJob(j.id, { status: "failed", ended: this.now(), note: l?.outcome?.reason ?? "no lease" }); return; }
    if (l.status !== "granted") return;
    const pi = sp.pi ?? path.join(process.env.HOME, ".local/bin/pi");
    // Same lean profile as bin/nq; the lease token is the API key, so the gateway counts this job as its holder.
    const args = [pi, "-p", "--provider", "nqd", "--model", l.model, "--api-key", l.token,
      "--session-dir", path.join(this.root, "var/nqd/agent-sessions"), "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp",
      "--tools", sp.tools ?? (sp.role === "scout" ? "read,bash" : "read,bash,edit,write")];
    if (sp.thinking) args.push("--thinking", sp.thinking);
    args.push(sp.task);
    await this.launch(j, args, { PI_CODING_AGENT_DIR: path.join(this.root, "pi-agent"), NINFER_ROOT: this.root });
  }

  async launch(j, argv, env = {}) {
    const sp = j.spec;
    const unit = `nqd-job-${j.id}.service`;
    const props = ["-p", "RemainAfterExit=yes", "-p", `MemoryMax=${sp.mem_max ?? "8G"}`, "-p", "MemorySwapMax=2G"];
    if (sp.cpu_weight) props.push("-p", `CPUWeight=${sp.cpu_weight}`);
    const envArgs = Object.entries({ PATH: process.env.PATH, ...(sp.env ?? {}), ...env, NQD_JOB: String(j.id) }).flatMap(([k, v]) => ["-E", `${k}=${v}`]);
    const r = await this.sys.run("systemd-run", ["--user", "--unit", unit, "--description", `nqd job ${j.id}: ${j.name}`, ...props,
      `--working-directory=${sp.cwd ?? process.env.HOME}`, ...envArgs, "--", ...argv], 30e3);
    if (r.status) { this.store.updateJob(j.id, { status: "failed", ended: this.now(), note: r.stderr.trim() }); this.event("job", `job ${j.id} failed to start: ${r.stderr.trim()}`, { job: j.id }); return; }
    this.store.updateJob(j.id, { status: "running", unit, started: this.now() });
    this.event("job", `job ${j.id} running: ${j.name}`, { job: j.id });
  }

  // ---------- tick ----------
  async reconsider() {
    for (const l of this.store.leases(["waiting", "queued"])) {
      const r = negotiate(this.cfg, await this.negState(), l.request);
      if (r.outcome === "conflict" && l.status === "waiting") continue;
      if (r.outcome === "queued" && l.status === "queued" && !r.action) continue;
      await this.applyOutcome(l, r);
    }
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const l of this.store.leases(["granted", "queued", "waiting"]))
        if (now - l.last > l.ttl_s * 1e3) { this.store.putLease({ ...l, status: "expired" }); this.event("lease", `lease ${l.id} of ${l.holder} expired`); }
      for (const a of this.store.approvals("pending"))
        if (now - a.ts > (this.cfg.approval_timeout_s ?? 300) * 1e3) {
          this.store.decide(a.id, "expired", "timeout");
          const l = this.store.lease(a.lease);
          if (l) this.store.putLease({ ...l, status: "conflict", outcome: { ...l.outcome, decided: "expired: use the role's fallback" } });
          this.event("approval", `approval ${a.id} expired (no answer in ${this.cfg.approval_timeout_s ?? 300}s): fallback`, { approval: a.id });
        }
      let s = await this.refresh();
      if (!this.switching) await this.reconsider();
      s = await this.refresh();
      await this.jobsTick(s);
      await this.fillerPolicy(await this.refresh());
    } catch (e) {
      this.event("error", `tick: ${e.message}`);
    } finally { this.ticking = false; }
  }

  status() {
    const s = this.snap;
    return {
      ...s, lastTraffic: this.lastTraffic, idle_s: s?.loaded ? Math.round((this.now() - this.lastTraffic) / 1000) : null,
      leases: this.store.leases().map((l) => ({ id: l.id, role: l.role, holder: l.holder, purpose: l.purpose, profile: l.profile, status: l.status, since: l.created, last: l.last })),
      jobs: this.store.jobs(10).map((j) => ({ id: j.id, name: j.name, kind: j.kind, status: j.status, note: j.note })),
      approvals: this.store.approvals("pending"),
    };
  }
}
