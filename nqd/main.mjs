#!/usr/bin/env node
// nqd daemon: GPU scheduler + model negotiation + gateway for debian-ai (docs/design/nqd.md).
// Runs as the systemd --user unit nqd.service. State in var/nqd/ (SQLite, admin token).
//   NQD_OBSERVE=1   never start/stop units or launch jobs (logs "would ..."); for a first deploy.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as sys from "./lib/system.mjs";
import { Scheduler } from "./lib/scheduler.mjs";
import { Store } from "./lib/store.mjs";
import { createServer } from "./lib/server.mjs";

const ROOT = process.env.NINFER_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const VAR = path.join(ROOT, "var/nqd");
const cfg = JSON.parse(fs.readFileSync(process.env.NQD_PROFILES || path.join(ROOT, "nqd/profiles.json"), "utf8"));
fs.mkdirSync(VAR, { recursive: true, mode: 0o700 });

// token = admin (API + gateway), client-token = gateway only (pi providers, Claude Code): both 0600 in var/nqd/.
const secret = (name, prefix) => {
  const f = path.join(VAR, name);
  if (!fs.existsSync(f)) fs.writeFileSync(f, `${prefix}${crypto.randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
  return fs.readFileSync(f, "utf8").trim();
};
const adminToken = secret("token", "nqa_");
const clientToken = secret("client-token", "nqc_");
const backendKey = sys.readKey(process.env.NINFER_API_KEY_FILE || "/etc/ninfer/api-key");

const observe = process.env.NQD_OBSERVE === "1";
const machine = { ...sys };
if (observe) {
  machine.unitAction = async (a, u) => { console.log(`[observe] would systemctl ${a} ${u}`); };
  machine.run = async (c, a) => { console.log(`[observe] would run ${c} ${a.join(" ").slice(0, 200)}`); return { status: 1, stdout: "", stderr: "observe mode" }; };
}

const store = new Store(path.join(VAR, "nqd.db"));
const sched = new Scheduler({ cfg, sys: machine, store, root: ROOT, backendKey });
sched.on("event", (e) => console.log(`[${e.kind}] ${e.msg}`));

const server = createServer({ sched, adminToken, clientToken, backendKey });
await sched.refresh();
const listen = (process.env.NQD_LISTEN?.split(",") ?? cfg.listen);
for (const host of listen) {
  const s = host === listen[0] ? server : createServer({ sched, adminToken, clientToken, backendKey });
  // At boot the Tailscale address may not exist yet (EADDRNOTAVAIL): keep retrying instead of serving only 127.0.0.1
  // (11-30..12-08 the Telegram bridge crash-looped 38K times on exactly that).
  const bind = () => s.listen(cfg.port, host);
  s.on("listening", () => console.log(`nqd listening on ${host}:${cfg.port}${observe ? " (observe mode)" : ""}`));
  s.on("error", (e) => { console.error(`listen ${host}:${cfg.port}: ${e.message}; retry in 10 s`); setTimeout(bind, 10000).unref(); });
  bind();
}
sched.event("nqd", `nqd started${observe ? " in observe mode" : ""}; loaded: ${sched.snap.loaded?.id ?? "nothing"}; filler ${sched.snap.filler.on ? "on" : "off"} (${sched.fillMode})`);

const loop = setInterval(() => sched.tick(), 5000);
const bye = () => { clearInterval(loop); process.exit(0); };
process.on("SIGTERM", bye);
process.on("SIGINT", bye);
