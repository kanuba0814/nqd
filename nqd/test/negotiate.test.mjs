import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve, resolveProfile } from "../lib/negotiate.mjs";

const cfg = JSON.parse(fs.readFileSync(new URL("../profiles.json", import.meta.url)));
const now = 1_000_000_000_000;
const human = { lease: "l1", role: "interactive", priority: 3, holder: "pi@laptop", purpose: "coding", since: now - 3600e3, last: now - 20e3 };
const st = (o) => ({ loaded: { id: "qwen-vision3", ready: true }, switching: null, holders: [], lastTraffic: 0, cache: null, now, ...o });

test("profile names and aliases resolve", () => {
  assert.equal(resolveProfile(cfg, "qwen"), "qwen-vision3");
  assert.equal(resolveProfile(cfg, "qwen3.8-27b-kvmem"), "qwen-kvmem1");
  assert.equal(resolveProfile(cfg, "strata"), "strata-coder");
  assert.equal(resolveProfile(cfg, "gpt-9"), null);
});

test("scout gets the loaded model and shares lanes with the human", () => {
  const r = resolve(cfg, st({ holders: [human] }), { role: "scout", holder: "claude" });
  assert.equal(r.outcome, "granted");
  assert.equal(r.model, "qwen3.8-27b-local");
  assert.equal(r.sharing, 1);
});

test("Claude asking for strata while the human codes on qwen: alternative (qwen has code)", () => {
  const r = resolve(cfg, st({ holders: [human] }), { role: "scout", profile: "strata-coder", holder: "claude" });
  assert.equal(r.outcome, "alternative");
  assert.equal(r.profile, "qwen-vision3");
  assert.match(r.differs, /ctx|same caps/);
});

test("explicit strata without alternatives: conflict with options, never a silent switch", () => {
  const r = resolve(cfg, st({ holders: [human], cache: { tokens: 41000, seconds: 120 } }),
    { role: "scout", profile: "strata-coder", accept_alternative: false, holder: "claude" });
  assert.equal(r.outcome, "conflict");
  assert.deepEqual(r.options.map((o) => o.action), ["use_loaded", "fallback_cloud", "wait", "ask_owner"]);
  assert.equal(r.switch_cost.kv_tokens_lost, 41000);
  assert.equal(r.holders[0].holder, "pi@laptop");
  assert.equal(r.holders[0].lease, undefined, "lease tokens are not leaked to other clients");
});

test("long-read needs 128K: qwen-vision3 does not fit; a human holds it -> conflict, cloud recommended", () => {
  const r = resolve(cfg, st({ holders: [human] }), { role: "long-read", holder: "claude" });
  assert.equal(r.outcome, "conflict");
  assert.equal(r.profile, "qwen-kvmem1");
  assert.ok(!r.options.some((o) => o.action === "use_loaded"), "64K model does not satisfy long-ctx");
  assert.equal(r.options[0].action, "fallback_cloud");
});

test("long-read switches by itself when nobody holds the GPU and it has been idle", () => {
  const r = resolve(cfg, st({ lastTraffic: now - 3600e3 }), { role: "long-read", holder: "batch" });
  assert.equal(r.outcome, "queued");
  assert.equal(r.action, "switch");
  assert.equal(r.profile, "qwen-kvmem1");
});

test("long-read does not switch while there was traffic a minute ago", () => {
  const r = resolve(cfg, st({ lastTraffic: now - 60e3 }), { role: "long-read", holder: "x" });
  assert.equal(r.outcome, "conflict");
  assert.match(r.reason, /used 60s ago/);
});

test("worker starts qwen on an empty GPU, but never switches a loaded one", () => {
  assert.equal(resolve(cfg, st({ loaded: null }), { role: "worker" }).action, "start");
  const r = resolve(cfg, st({ loaded: { id: "qwen-kvmem1", ready: true } }), { role: "worker", need_caps: ["vision"] });
  assert.equal(r.outcome, "conflict");
});

test("testing profiles are never picked by role, only when named", () => {
  const r = resolve(cfg, st({ loaded: null }), { role: "scout" });
  assert.equal(r.outcome, "conflict"); // scout never starts anything
  const e = resolve(cfg, st({ loaded: null }), { role: "eval", profile: "strata-q2" });
  assert.equal(e.outcome, "queued");
  assert.equal(e.profile, "strata-q2");
});

test("interactive switch with another holder needs force", () => {
  const agent = { ...human, role: "scout", priority: 2, holder: "claude" };
  const s = st({ holders: [agent] });
  assert.equal(resolve(cfg, s, { role: "interactive", profile: "kvmem", accept_alternative: false, holder: "me" }).outcome, "conflict");
  assert.equal(resolve(cfg, s, { role: "interactive", profile: "kvmem", accept_alternative: false, holder: "me", force: true }).outcome, "queued");
});

test("loading backend -> queued, unknown role -> denied", () => {
  assert.equal(resolve(cfg, st({ loaded: { id: "qwen-vision3", ready: false } }), { role: "scout" }).outcome, "queued");
  assert.equal(resolve(cfg, st(), { role: "nope" }).outcome, "denied");
});
