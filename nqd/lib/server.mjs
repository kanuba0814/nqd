// nqd HTTP: management API under /api (admin token) and a model gateway under /v1 (OpenAI + Anthropic shapes),
// one port, bound to localhost + the tailnet address only.
//
// Gateway auth: a lease token (nqd_...), the client token (gateway only, for pi providers) or the admin token. The request's "model" picks the backend:
//   - a lease token: the lease's profile must be loaded; the model name is rewritten to it (an accepted alternative
//     works for clients with a fixed model name);
//   - "nqd:<role>" (e.g. nqd:scout): negotiated on the fly, granted -> forwarded;
//   - a model/alias of a profile: forwarded if that profile is loaded.
// Anything else answers 409 with the negotiation outcome (holders, switch cost, options), never a silent switch.
import http from "node:http";
import { resolve as negotiate, resolveProfile } from "./negotiate.mjs";

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body, null, 1));
};
const readBody = (req, limit = 64 << 20) => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on("data", (c) => { n += c.length; if (n > limit) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => resolve(Buffer.concat(chunks)));
  req.on("error", reject);
});
const bearer = (req) => (req.headers.authorization?.match(/^Bearer\s+(\S+)/i)?.[1] ?? req.headers["x-api-key"] ?? null);

export function createServer({ sched, adminToken, clientToken, backendKey }) {
  const cfg = sched.cfg;

  async function api(req, res, url) {
    const p = url.pathname.replace(/^\/api/, "") || "/";
    const tok = bearer(req);
    // A lease token may keep its own lease alive or release it (pi-ext/nqd.ts heartbeats with it).
    const own = tok?.startsWith("nqd_") && p.match(/^\/leases\/([\w-]+)(\/heartbeat)?$/);
    if (own) {
      const l = sched.store.lease(own[1]);
      if (!l || l.token !== tok) return json(res, 403, { error: "not your lease" });
      if (req.method === "POST" && own[2]) return json(res, 200, sched.heartbeat(l.id));
      if (req.method === "DELETE" && !own[2]) return json(res, 200, sched.release(l.id));
      if (req.method === "GET" && !own[2]) return json(res, 200, sched.view(l));
    }
    if (tok !== adminToken) return json(res, 401, { error: "admin token required" });
    const body = ["POST", "PUT"].includes(req.method) ? JSON.parse((await readBody(req)).toString() || "{}") : {};
    const m = (re) => p.match(re);
    let r;
    if (req.method === "GET" && p === "/status") return json(res, 200, sched.status());
    if (req.method === "GET" && p === "/profiles") return json(res, 200, { backends: cfg.backends, roles: cfg.roles, cloud: cfg.cloud });
    if (req.method === "GET" && p === "/events") return json(res, 200, sched.store.events(Number(url.searchParams.get("since") || 0)));
    if (req.method === "GET" && p === "/events/stream") return sse(req, res, (send) => { const f = (e) => send(e); sched.on("event", f); return () => sched.off("event", f); });
    if (req.method === "POST" && p === "/leases") return json(res, 200, await sched.requestLease(body));
    if (req.method === "GET" && p === "/leases") return json(res, 200, sched.store.leases(["granted", "queued", "waiting", "approval"]).map((l) => sched.view(l)));
    if ((r = m(/^\/leases\/([\w-]+)$/))) {
      if (req.method === "GET") { const l = sched.store.lease(r[1]); return l ? json(res, 200, sched.view(l)) : json(res, 404, { error: "no such lease" }); }
      if (req.method === "DELETE") return json(res, 200, sched.release(r[1]) ?? { error: "no such lease" });
    }
    if (req.method === "POST" && (r = m(/^\/leases\/([\w-]+)\/heartbeat$/))) return json(res, 200, sched.heartbeat(r[1]) ?? { error: "no such lease" });
    if (req.method === "POST" && (r = m(/^\/backends\/([\w.-]+)\/start$/))) return json(res, 200, await sched.startBackend(r[1], { force: !!body.force, by: body.by ?? "api" }));
    if (req.method === "POST" && p === "/backend/stop") return json(res, 200, await sched.stopBackend({ force: !!body.force, by: body.by ?? "api" }));
    if (req.method === "POST" && p === "/fill") return json(res, 200, sched.setFill(body.mode));
    if (req.method === "GET" && p === "/approvals") return json(res, 200, sched.store.approvals("pending"));
    if (req.method === "POST" && (r = m(/^\/approvals\/(\d+)$/))) return json(res, 200, await sched.decide(Number(r[1]), !!body.allow, body.by ?? "api"));
    if (req.method === "POST" && p === "/jobs") return json(res, 200, sched.submitJob(body));
    if (req.method === "GET" && p === "/jobs") return json(res, 200, sched.store.jobs(Number(url.searchParams.get("n") || 30)));
    if ((r = m(/^\/jobs\/(\d+)$/))) {
      if (req.method === "GET") return json(res, 200, sched.store.job(Number(r[1])) ?? { error: "no such job" });
      if (req.method === "DELETE") return json(res, 200, await sched.killJob(Number(r[1])));
    }
    if (req.method === "GET" && (r = m(/^\/jobs\/(\d+)\/logs$/))) {
      const j = sched.store.job(Number(r[1]));
      if (!j?.unit) return json(res, 404, { error: "job has no unit (not started)" });
      return json(res, 200, { unit: j.unit, log: sched.sys.journal(j.unit, "user", Number(url.searchParams.get("n") || 200)) });
    }
    if (req.method === "GET" && (r = m(/^\/backends\/([\w.-]+)\/logs$/))) {
      const b = cfg.backends[r[1]];
      if (!b) return json(res, 404, { error: "no such profile" });
      return json(res, 200, { unit: b.unit, log: sched.sys.journal(b.unit, b.scope, Number(url.searchParams.get("n") || 50)) });
    }
    return json(res, 404, { error: `no route ${req.method} ${p}` });
  }

  function sse(req, res, subscribe) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 20e3);
    const off = subscribe(send);
    req.on("close", () => { clearInterval(ping); off(); });
  }

  async function gateway(req, res, url) {
    const tok = bearer(req);
    let lease = tok?.startsWith("nqd_") ? sched.touchByToken(tok) : null;
    if (!lease && tok !== adminToken && tok !== clientToken) return json(res, 401, { error: { type: "authentication_error", message: "nqd: a lease token or the client token is required" } });
    if (lease && !["granted", "queued"].includes(lease.status)) return json(res, 409, { error: { type: "lease_not_active", message: `lease ${lease.id} is ${lease.status}`, nqd: lease.outcome } });
    const s = sched.snap;
    const loaded = s?.loaded;

    if (req.method === "GET" && /^\/v1\/models\/?$/.test(url.pathname)) {
      const data = loaded?.ready ? [{ id: cfg.backends[loaded.id].model, object: "model", owned_by: "nqd", nqd_profile: loaded.id }] : [];
      for (const role of Object.keys(cfg.roles)) data.push({ id: `nqd:${role}`, object: "model", owned_by: "nqd" });
      return json(res, 200, { object: "list", data });
    }

    const raw = req.method === "POST" ? await readBody(req) : Buffer.alloc(0);
    let body = null;
    try { body = raw.length ? JSON.parse(raw) : null; } catch { return json(res, 400, { error: { message: "body is not JSON" } }); }
    const asked = body?.model ?? null;
    let target = null, note = null;

    if (lease) {
      if (lease.status !== "granted") return json(res, 409, { error: { type: "lease_queued", message: `lease ${lease.id} waits: ${lease.outcome?.reason ?? "switch pending"}`, nqd: sched.view(lease) } });
      target = lease.profile;
    } else if (asked?.startsWith("nqd:")) {
      const v = await sched.requestLease({ role: asked.slice(4), holder: req.headers["x-nqd-holder"] ?? `gateway:${req.socket.remoteAddress}`, purpose: "gateway request", ttl_s: 120 });
      if (v.status !== "granted") return json(res, 409, { error: { type: "model_unavailable", message: v.reason ?? v.status, nqd: v } });
      target = v.profile; note = v.lease_id;
    } else {
      target = resolveProfile(cfg, asked);
      if (!target && loaded?.ready && !asked) target = loaded.id;
    }
    if (!target || !loaded?.ready || loaded.id !== target) {
      const v = negotiate(cfg, await sched.negState(), { role: req.headers["x-nqd-role"] ?? "anonymous", profile: asked ?? undefined, accept_alternative: false });
      return json(res, 409, { error: { type: "model_unavailable", message: `nqd: ${asked ?? "(no model)"} is not loaded${loaded ? ` (loaded: ${loaded.id}${loaded.ready ? "" : ", loading"})` : ""}`, nqd: v } });
    }

    const b = cfg.backends[target];
    if (body && body.model !== b.model) body.model = b.model;
    const payload = body ? Buffer.from(JSON.stringify(body)) : raw;
    sched.inflight[target] = (sched.inflight[target] ?? 0) + 1;
    sched.lastTraffic = Date.now();
    const headers = { ...req.headers, host: new URL(b.url).host, "content-length": String(payload.length) };
    delete headers.authorization; delete headers["x-api-key"];
    if (backendKey) headers.authorization = `Bearer ${backendKey}`;
    const up = http.request(`${b.url}${url.pathname}${url.search}`, { method: req.method, headers }, (ur) => {
      const h = { ...ur.headers, "x-nqd-profile": target };
      if (note) h["x-nqd-lease"] = note;
      res.writeHead(ur.statusCode, h);
      ur.pipe(res);
      ur.on("end", done);
    });
    let finished = false;
    function done() { if (finished) return; finished = true; sched.inflight[target]--; sched.lastTraffic = Date.now(); if (note) sched.release(note); }
    up.on("error", (e) => { done(); if (!res.headersSent) json(res, 502, { error: { message: `nqd: backend ${target}: ${e.message}` } }); else res.destroy(); });
    res.on("close", () => { if (!res.writableEnded) up.destroy(); done(); }); // client went away mid-answer
    up.end(payload);
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (url.pathname === "/health") return json(res, 200, { ok: true, loaded: sched.snap?.loaded ?? null });
      if (url.pathname.startsWith("/api/") || url.pathname === "/api") return await api(req, res, url);
      if (url.pathname.startsWith("/v1/") || url.pathname === "/v1") return await gateway(req, res, url);
      json(res, 404, { error: "nqd: /api/... (management) or /v1/... (models)" });
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: e.message }); else res.destroy();
    }
  });
}
