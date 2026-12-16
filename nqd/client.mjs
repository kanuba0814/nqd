// Small client for the nqd API, used by nq (laptop and server), the Telegram bridge and the MCP server.
//   NQD_URL   default http://127.0.0.1:8090 (from another machine: the server's tailnet address)
//   token     $NQD_TOKEN or var/nqd/token (admin), client token var/nqd/client-token (gateway only)
import fs from "node:fs";
import path from "node:path";

export const ROOT = process.env.NINFER_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const URL_ = process.env.NQD_URL || "http://127.0.0.1:8090";
const read = (f) => { try { return fs.readFileSync(path.join(ROOT, "var/nqd", f), "utf8").trim(); } catch { return null; } };
export const adminToken = () => process.env.NQD_TOKEN || read("token");
export const clientToken = () => process.env.NQD_CLIENT_TOKEN || read("client-token");
export const configured = () => !!adminToken();

export async function api(method, p, body, { timeout = 15e3 } = {}) {
  const t = adminToken();
  if (!t) throw new Error(`no nqd token (var/nqd/token or NQD_TOKEN); copy it from debian-ai:~/ninfer-qwen/var/nqd/token`);
  let r;
  try {
    r = await fetch(`${URL_}/api${p}`, {
      method, signal: AbortSignal.timeout(timeout),
      headers: { authorization: `Bearer ${t}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) { throw new Error(`nqd at ${URL_} not reachable: ${e.cause?.code || e.message}`); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok && !j.nqd) throw new Error(`nqd ${method} ${p}: ${r.status} ${j.error?.message ?? j.error ?? ""}`);
  return j;
}

export const status = () => api("GET", "/status");
export const profiles = () => api("GET", "/profiles");
export const lease = (req) => api("POST", "/leases", req);
export const getLease = (id) => api("GET", `/leases/${id}`);
export const heartbeat = (id) => api("POST", `/leases/${id}/heartbeat`, {});
export const release = (id) => api("DELETE", `/leases/${id}`);
export const startBackend = (id, force, by) => api("POST", `/backends/${id}/start`, { force, by }, { timeout: 30e3 });
export const stopBackend = (force, by) => api("POST", "/backend/stop", { force, by }, { timeout: 200e3 });
export const fill = (mode) => api("POST", "/fill", { mode });
export const jobs = (n = 20) => api("GET", `/jobs?n=${n}`);
export const job = (id) => api("GET", `/jobs/${id}`);
export const submit = (spec) => api("POST", "/jobs", spec);
export const kill = (id) => api("DELETE", `/jobs/${id}`);
export const jobLogs = (id, n = 200) => api("GET", `/jobs/${id}/logs?n=${n}`);
export const approvals = () => api("GET", "/approvals");
export const decide = (id, allow, by) => api("POST", `/approvals/${id}`, { allow, by });
export const events = (since = 0) => api("GET", `/events?since=${since}`);

// Server-sent events: calls onEvent(e) for every nqd event; reconnects; returns stop().
export function subscribe(onEvent, onError = () => {}) {
  let stopped = false, ctrl = null;
  (async () => {
    while (!stopped) {
      try {
        ctrl = new AbortController();
        const r = await fetch(`${URL_}/api/events/stream`, { headers: { authorization: `Bearer ${adminToken()}` }, signal: ctrl.signal });
        if (!r.ok) throw new Error(`events: HTTP ${r.status}`);
        let buf = "";
        for await (const chunk of r.body) {
          buf += Buffer.from(chunk).toString("utf8");
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
            if (data) { try { onEvent(JSON.parse(data)); } catch (e) { onError(e); } }
          }
        }
      } catch (e) { if (!stopped) onError(e); }
      if (!stopped) await new Promise((r) => setTimeout(r, 5000));
    }
  })();
  return () => { stopped = true; ctrl?.abort(); };
}

// Wait until a queued lease is granted (or fails). onProgress(view) on every change.
export async function waitGranted(id, { timeoutMs = 20 * 60e3, onProgress = () => {} } = {}) {
  const t0 = Date.now();
  let last = "";
  for (;;) {
    const v = await getLease(id);
    const k = `${v.status}:${v.reason ?? ""}`;
    if (k !== last) { last = k; onProgress(v); }
    if (v.status === "granted") return v;
    if (!["queued", "waiting", "approval"].includes(v.status)) return v;
    if (Date.now() - t0 > timeoutMs) return { ...v, status: "timeout" };
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const ago = (ts) => { const s = Math.round((Date.now() - ts) / 1000); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };

// Human-readable status block (CLI and Telegram)
export function describe(s, { zh = false } = {}) {
  const g = s.gpu, L = [];
  const loaded = s.loaded ? `${s.loaded.id}${s.loaded.ready ? "" : zh ? "（加载中）" : " (loading)"}` : zh ? "无" : "nothing";
  L.push(`${zh ? "GPU" : "GPU"} ${(g.used / 1024).toFixed(1)}/${(g.total / 1024).toFixed(1)} GB · util ${g.util}% · ${zh ? "后端" : "backend"} ${loaded}` +
    (s.switching ? ` · ${zh ? "切换到" : "switching to"} ${s.switching.to}` : "") +
    ` · ${zh ? "填充任务" : "filler"} ${s.filler.on ? "on" : "off"} (${s.filler.mode})`);
  if (s.loaded && s.idle_s != null) L.push(`${zh ? "最后请求" : "last request"} ${s.idle_s}s ${zh ? "前" : "ago"} · RAM ${(s.mem.available_mib / 1024).toFixed(1)} GB ${zh ? "可用" : "free"}`);
  if (s.external?.length) L.push(`${zh ? "外部 GPU 进程" : "external GPU"}: ${s.external.map((p) => `${p.name} ${p.mib}M`).join(", ")}`);
  for (const l of s.leases ?? []) L.push(`${zh ? "租约" : "lease"} ${l.id} ${l.status} · ${l.role} · ${l.holder}${l.purpose ? ` (${l.purpose})` : ""} · ${l.profile ?? "-"} · ${ago(l.last)}`);
  for (const a of s.approvals ?? []) L.push(`${zh ? "待批准" : "approval"} #${a.id}: ${a.text}`);
  const active = (s.jobs ?? []).filter((j) => ["queued", "running"].includes(j.status));
  for (const j of active) L.push(`job ${j.id} ${j.status} · ${j.name}${j.note ? ` · ${j.note}` : ""}`);
  return L.join("\n");
}
