// System layer for nqd: nvidia-smi, /proc, systemd (system units via sudo, user units), HTTP probes.
// Everything that touches the machine is here, so the scheduler logic can be tested with a fake.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

export const sh = (cmd, args, opt = {}) => spawnSync(cmd, args, { encoding: "utf8", timeout: 30e3, ...opt });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Async variant for slow commands (systemctl start/stop of a model server can take a minute).
export function run(cmd, args, timeoutMs = 120e3) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("close", (code) => { clearTimeout(t); resolve({ status: code, stdout: out, stderr: err }); });
  });
}

// Reading needs no privileges; actions on system units go through passwordless sudo.
const ctl = (scope, write = false) => (scope === "system" ? (write ? ["sudo", "-n", "systemctl"] : ["systemctl"]) : ["systemctl", "--user"]);

export function unitState(unit, scope) {
  const [c, ...a] = ctl(scope);
  // key=value: `--value` prints in systemd's own property order, not the order asked for
  const r = sh(c, [...a, "show", unit, "-p", "ActiveState,SubState,MainPID,Result,ExecMainStatus"]);
  const p = Object.fromEntries(r.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { active: p.ActiveState || "unknown", sub: p.SubState, pid: Number(p.MainPID) || 0, result: p.Result, exit: Number(p.ExecMainStatus) || 0 };
}

export async function unitAction(action, unit, scope, timeoutMs = 180e3) {
  const [c, ...a] = ctl(scope, true);
  if (action === "start") await run(c, [...a, "reset-failed", unit], 10e3);
  const r = await run(c, [...a, action, unit], timeoutMs);
  if (r.status) throw new Error(`systemctl ${action} ${unit}: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`);
}

export const unitExists = (unit, scope) => {
  const [c, ...a] = ctl(scope);
  return sh(c, [...a, "cat", unit]).status === 0;
};

// GPU totals and compute processes: { total, used, free, util, procs: [{ pid, name, mib, unit }] }
export function gpu(index = 0) {
  const q = sh("nvidia-smi", ["-i", String(index), "--query-gpu=memory.total,memory.used,memory.free,utilization.gpu", "--format=csv,noheader,nounits"]);
  const [total, used, free, util] = q.stdout.trim().split(",").map((s) => Number(s.trim()));
  const p = sh("nvidia-smi", ["-i", String(index), "--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"]);
  const procs = p.stdout.trim().split("\n").filter(Boolean).map((l) => {
    const [pid, name, mib] = l.split(",").map((s) => s.trim());
    return { pid: Number(pid), name: name.split("/").pop(), mib: Number(mib) || 0, unit: unitOfPid(Number(pid)) };
  });
  return { ok: q.status === 0 && Number.isFinite(total), total, used, free, util, procs };
}

// systemd unit that owns a pid, from its cgroup path (".../ninfer-local.service" or ".../app.slice/idle-filler.service")
export function unitOfPid(pid) {
  try {
    const cg = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
    const m = cg.match(/\/([^/\n]+\.(?:service|scope))\s*$/m);
    return m ? m[1] : null;
  } catch { return null; }
}

export function meminfo() {
  const t = fs.readFileSync("/proc/meminfo", "utf8");
  const g = (k) => Number(t.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] || 0) / 1024;
  return { total_mib: Math.round(g("MemTotal")), available_mib: Math.round(g("MemAvailable")), swap_free_mib: Math.round(g("SwapFree")) };
}

export function readKey(file) {
  try { return fs.readFileSync(file, "utf8").trim(); } catch { return null; }
}

// Is the server answering? /v1/models works on ninfer and Strata.
export async function probe(url, key) {
  try {
    const r = await fetch(`${url}/v1/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(2500) });
    return r.ok;
  } catch { return false; }
}

// What a stop would throw away. ninfer: Prometheus gauges; kvmem: /stats. -> { tokens, seconds } | null
export async function cacheInfo(b, key) {
  const h = key ? { authorization: `Bearer ${key}` } : {};
  try {
    if (b.unit.startsWith("ninfer-kvmem")) {
      const k = (await (await fetch(`${b.url}/stats`, { headers: h, signal: AbortSignal.timeout(2500) })).json()).kvmem;
      const tokens = k?.checkpoint_tokens ?? 0;
      return tokens ? { tokens, seconds: tokens / (b.prefill_tps || 150), sessions: (k.retained_sessions ?? 0) + (k.active_sessions ?? 0) } : null;
    }
    const t = await (await fetch(`${b.url}/metrics`, { headers: h, signal: AbortSignal.timeout(2500) })).text();
    const g = (name) => Number(t.match(new RegExp(`^\\S*${name}\\S* (\\S+)$`, "m"))?.[1] || 0);
    const tokens = g("device_kv_used_pages") * 64;
    return tokens ? { tokens, seconds: tokens / (b.prefill_tps || 350) } : null;
  } catch { return null; }
}

// Request counters, for activity of clients that bypass the gateway (ninfer-remote providers):
// { total, busy } from ninfer's Prometheus text (ninfer:requests_total, llamacpp:requests_processing/deferred).
export async function requestCount(b, key) {
  try {
    const t = await (await fetch(`${b.url}/metrics`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(2500) })).text();
    const g = (re) => { const m = t.match(re); return m ? Number(m[1]) : null; };
    const total = g(/^ninfer:requests_total (\S+)$/m) ?? g(/^llamacpp:n_decode_total (\S+)$/m);
    const busy = (g(/^llamacpp:requests_processing (\S+)$/m) ?? 0) + (g(/^llamacpp:requests_deferred (\S+)$/m) ?? 0);
    return total == null ? null : { total, busy };
  } catch { return null; }
}

export const journal = (unit, scope, n = 30) =>
  sh("journalctl", [...(scope === "user" ? ["--user"] : []), "-u", unit, "-n", String(n), "--no-pager", "-o", "short-iso"]).stdout;
