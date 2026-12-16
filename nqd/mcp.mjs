#!/usr/bin/env node
// nqd-mcp: MCP server (stdio, JSON-RPC 2.0, one message per line) that lets Claude Code use the local GPU models on
// debian-ai as sub-agents, through nqd's model negotiation (docs/design/nqd.md "Claude Code side").
// Claude never switches the model a human is using: on a conflict it gets the options and picks one.
//   claude mcp add -s user nqd -- node /home/user/ninfer-qwen/nqd/mcp.mjs
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import * as C from "./client.mjs";

const PI = process.env.PI_BIN || path.join(os.homedir(), ".npm-global/bin/pi");
const SUMMARY_MAX = 6000;

const INSTRUCTIONS = `nqd runs the local GPU models on debian-ai (2080 Ti): one model is loaded at a time, shared by the user's own
pi sessions, Telegram agents and you. Switching the loaded model drops its KV cache and may take it from a human.
- Prefer run_subagent with a role (scout = read-only search/summaries, worker = edits in cwd, long-read = >64K input,
  vision = images). The role decides which model is acceptable; you do not need to name one.
- If the answer is "conflict": take "use_loaded" when it is offered (the loaded model has what the role needs),
  otherwise "fallback_cloud" (the pi-loadout skill / pl, no GPU). Use on_conflict "ask_owner" only when that
  specific model is essential; it sends the user a Telegram button and may take minutes or be denied.
- Local models are a 27B dense Qwen (64K, vision) or the same with 256K sparse context, and Strata (testing):
  slower and weaker than you; give them small, explicit tasks with exact paths.`;

const TOOLS = [
  {
    name: "gpu_status",
    description: "What runs on the debian-ai GPU: loaded model, who holds it (leases), filler, jobs, pending approvals.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "model_request",
    description: "Ask nqd for a local model without running anything (planning, or to check before run_subagent). Returns granted / alternative / queued / conflict / denied with holders, switch cost and options.",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["scout", "worker", "long-read", "vision", "batch", "eval"], description: "what the model is for" },
        profile: { type: "string", description: "a specific profile/model (qwen-vision3, qwen-kvmem1, strata-coder); omit to let the role decide" },
        need_caps: { type: "array", items: { type: "string" }, description: "extra caps: code, tools, vision, long-ctx" },
        purpose: { type: "string" },
        accept_alternative: { type: "boolean", description: "with profile: accept the loaded model if it has the caps (default true)" },
        on_conflict: { type: "string", enum: ["return", "wait", "ask_owner"], description: "default return" },
        dry_run: { type: "boolean", description: "only report what would happen (default true here)" },
      },
      required: ["role"],
    },
  },
  {
    name: "run_subagent",
    description: "Run a pi agent on a local GPU model for one task in cwd (this machine) and return its final answer. Negotiates a lease first; on conflict it does not run and returns the options instead.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "complete, self-contained task with exact paths and what 'done' means" },
        cwd: { type: "string", description: "absolute working directory on this machine" },
        role: { type: "string", enum: ["scout", "worker", "long-read", "vision"], description: "scout/long-read/vision get read-only tools; worker may edit files in cwd" },
        profile: { type: "string" },
        on_conflict: { type: "string", enum: ["return", "wait", "ask_owner"], description: "default return" },
        max_wait_s: { type: "number", description: "how long to wait for a queued/approved lease (default 600)" },
        thinking: { type: "string", enum: ["off", "low", "medium", "high", "xhigh"] },
        timeout_s: { type: "number", description: "max run time (default 900)" },
      },
      required: ["task", "cwd", "role"],
    },
  },
  {
    name: "lease_release",
    description: "Release a lease taken with model_request.",
    inputSchema: { type: "object", properties: { lease_id: { type: "string" } }, required: ["lease_id"] },
  },
];

function explain(v) {
  const L = [`outcome: ${v.outcome ?? v.status}${v.profile ? ` · profile ${v.profile}` : ""}${v.model ? ` · model ${v.model}` : ""}`];
  if (v.reason) L.push(`reason: ${v.reason}`);
  if (v.differs) L.push(`differs from the asked one: ${v.differs}`);
  for (const h of v.holders ?? []) L.push(`held by: ${h.holder} (${h.role}${h.purpose ? `, ${h.purpose}` : ""})`);
  const c = v.switch_cost;
  if (c) L.push(`switch cost: ${c.from ?? "nothing"} -> ${c.to}${c.kv_tokens_lost ? `, drops ~${Math.round(c.kv_tokens_lost / 1000)}K cached tokens (~${c.reprefill_min} min)` : ""}${c.cold_start_s ? `, cold start ~${c.cold_start_s}s` : ""}`);
  for (const o of v.options ?? []) L.push(`option ${o.action}${o.model ? ` (${o.model})` : o.target ? ` (${o.target})` : ""}${o.note ? `: ${o.note}` : ""}${o.how ? ` -> ${o.how}` : ""}`);
  if (v.recommendation) L.push(`recommendation: ${v.recommendation}`);
  if (v.lease_id && ["granted", "queued", "waiting", "approval"].includes(v.status)) L.push(`lease_id: ${v.lease_id}`);
  return L.join("\n");
}

function runPi({ cwd, model, token, task, role, thinking, timeout_s = 900 }) {
  const tools = role === "worker" ? "read,bash,edit,write" : "read,grep,find,ls";
  const args = ["-p", "--provider", "nqd", "--model", model, "--api-key", token, "--no-session",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--tools", tools];
  if (thinking) args.push("--thinking", thinking);
  args.push(task);
  return new Promise((resolve) => {
    const p = spawn(PI, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NINFER_ROOT: C.ROOT, PI_CODING_AGENT_DIR: path.join(C.ROOT, "pi-agent") } });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => p.kill("SIGTERM"), timeout_s * 1e3);
    p.on("close", (code, sig) => { clearTimeout(t); resolve({ code, sig, out, err }); });
    p.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
  });
}

async function call(name, a) {
  if (name === "gpu_status") { const s = await C.status(); return C.describe(s); }
  if (name === "lease_release") return JSON.stringify(await C.release(a.lease_id));
  const holder = `claude-code@${os.hostname()}`;
  if (name === "model_request") {
    const v = await C.lease({ ...a, holder, dry_run: a.dry_run ?? true, accept_alternative: a.accept_alternative ?? true });
    return explain(v) + (v.dry_run ? "\n(dry run: nothing reserved; run_subagent or dry_run=false takes the lease)" : "");
  }
  if (name === "run_subagent") {
    const t0 = Date.now();
    let v = await C.lease({ role: a.role, profile: a.profile, holder, purpose: a.task.slice(0, 80), accept_alternative: true, on_conflict: a.on_conflict ?? "return", ttl_s: (a.timeout_s ?? 900) + 120 });
    if (["queued", "waiting", "approval"].includes(v.status)) v = await C.waitGranted(v.lease_id, { timeoutMs: (a.max_wait_s ?? 600) * 1e3 });
    if (v.status !== "granted") { if (v.lease_id) await C.release(v.lease_id).catch(() => {}); return { text: `not run.\n${explain(v)}`, isError: false }; }
    const token = v.token ?? (await C.getLease(v.lease_id)).token;
    try {
      const r = await runPi({ cwd: a.cwd, model: v.model, token, task: a.task, role: a.role, thinking: a.thinking, timeout_s: a.timeout_s });
      const body = r.out.trim();
      const clipped = body.length > SUMMARY_MAX ? `…(first ${body.length - SUMMARY_MAX} chars cut)\n${body.slice(-SUMMARY_MAX)}` : body;
      const head = `model ${v.model} (${v.profile}${v.outcome === "alternative" ? ", alternative" : ""}) · ${Math.round((Date.now() - t0) / 1000)}s · exit ${r.code ?? r.sig}`;
      const failed = r.code !== 0; // null when killed by a signal (timeout): that is a failure too
      return { text: `${head}\n\n${clipped || "(no output)"}${failed ? `\n\nstderr:\n${r.err.slice(-1500)}` : ""}`, isError: failed };
    } finally { await C.release(v.lease_id).catch(() => {}); }
  }
  throw new Error(`unknown tool ${name}`);
}

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  const reply = (result) => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code, message) => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, error: { code, message } });
  try {
    switch (m.method) {
      case "initialize":
        return reply({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "nqd", version: "0.1.0" }, instructions: INSTRUCTIONS });
      case "notifications/initialized": case "notifications/cancelled": return;
      case "ping": return reply({});
      case "tools/list": return reply({ tools: TOOLS });
      case "tools/call": {
        const r = await call(m.params.name, m.params.arguments ?? {});
        const { text, isError } = typeof r === "string" ? { text: r, isError: false } : r;
        return reply({ content: [{ type: "text", text }], isError });
      }
      default: return fail(-32601, `method not found: ${m.method}`);
    }
  } catch (e) {
    return reply({ content: [{ type: "text", text: `nqd error: ${e.message}` }], isError: true });
  }
});
