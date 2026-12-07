# nqd: GPU scheduler + model negotiation for debian-ai (design, 2026-11-04)

Status (11-04 afternoon): P1-P4 implemented and running on debian-ai (see "Implementation status" at the end);
pi tool parity (P5) is in `pi-ext/cc.ts`; KV vault and Strata profiles are not. Open decisions are at the end.

## Why
- The 2080 Ti 22 GB on debian-ai is shared by ninfer (18.6 GB at 64K), an idle filler job (4.5 GB), Strata (coming) and ad-hoc jobs.
  They do not fit together; today the filler is stopped by hand (decision 11-03: ninfer full config, filler only when idle).
- Several clients want models at the same time: `nq`/pi interactive coding, Telegram agents, Claude Code delegating
  sub-agents over MCP. Only one model backend fits on the card, so a request for model B while a human codes on model A
  must be *negotiated*, not silently answered by switching (KV is lost on every switch; kvmem re-prefill ~12 min/100K).

## Architecture
```
 Telegram ──(outbound long poll)───┐
 laptop nq / curl / Claude Code MCP ──┤ tailnet only, Bearer token
                                      ▼
 debian-ai  nqd (systemd --user, Node 24 copied from the laptop, node:sqlite)
   ├─ API  :8090/api   jobs, backends, gpu, leases, approvals, events (SSE); admin token
   ├─ model gateway :8090/v1  OpenAI + Anthropic compatible, routes by model name, counts activity per lease
   ├─ scheduler    VRAM ledger (nvidia-smi reconciled every 5 s), priorities, queue, preemption
   (Telegram bridge = separate unit nq-rc on the same host, an nqd client: buttons, notices, agents)
   └─ executors    systemd-run --user transient units (MemoryMax, journal, SIGTERM), adopt on restart
        service:ninfer-local | ninfer-kvmem | strata(-coder|-q2) | idle-filler   job:batch   job:agent (pi)
 laptop  nqd-node (later): 3070 8 GB, Blender stays local; ComfyUI adapter later (interface only now)
```
- Priorities: `interactive` (a human is attached) > `agent` (pi/Claude sub-agents) > `batch` > `idle` (filler).
- GPU processes nqd did not start are `external`: counted in the ledger, never touched.
- Stopping a model backend always asks first (CLI prompt / Telegram button / API `force`), because KV is lost.
- Keeps holding `/tmp/yt_gpu.lock` for compatibility with existing scripts.

## Model profiles (`nqd/profiles.json`)
The GPU holds **one LLM backend at a time** (ninfer 18.6 GB and Strata both want the card); the filler fills what is
left. Host RAM (31 GiB) is in the ledger too: Strata-Coder keeps ~23 GB of experts in RAM, kvmem 5 GiB host KV.
A profile = model + engine config, with measured numbers (P0 fills the `?`):

| profile | model | ctx | lanes | VRAM | RAM | decode | cold start | caps | state |
|---|---|---|---|---|---|---|---|---|---|
| `qwen-vision3` | Qwen3.8-27B dense, ninfer-local --vision | 64K (79K pool) | 3 | 18.6 GB | small | 36-47 tok/s single, 50 agg | 9 s + prefill | code, vision, tools | stable |
| `qwen-local3` | same, text | 64K (109K pool) | 3 | 18.6 GB | small | same | 9 s | code, tools | stable |
| `qwen-kvmem1` | same, kvmem sparse | 256K | 1 | ~19.3 GB | 5 GiB + SSD | 30-34 flat | ? | code, long-ctx | stable |
| `strata-coder` | Qwen3.8-Flash-Next Coder IQ1_M (256 of 512 experts) | ? (128K+) | 1 (`parallel` 2?) | ? elastic | ~23 GB experts | ? | minutes | code, long-ctx?, vision? | **testing** |
| `strata-q2` | Flash-Next Q2_0, experts streamed from SSD | ? | 1 | ? elastic | page cache | ? | minutes | general, vision? | **testing** |
| `cloud-luna` / `cloud-sol` | gpt-team via `pl` | large | many | 0 | 0 | fast | 0 | code, web, judgment | stable, free |

- `testing` profiles are never chosen automatically; only an explicit request or the `eval` role uses them. A testing
  profile is promoted after the P0 Strata qualification (speed, tool calls, needle, the same pi tasks as qwen).
- Strata's `vram_elastic` (`POST /v1/vram {reserve_mib}`) shrinks its expert cache: with Strata loaded and idle, nqd can
  reserve ~4.6 GB for the filler and grow it back on the next request. ninfer has no such knob (filler only when it is stopped).
- Strata's own `/health`, SIGTERM stop and llama-swap notes fit the executor model; its management IPC
  (`python -m strata_control.management`) is used for setup/inspection only. Strata answers OpenAI + Anthropic APIs; it
  needs `STRATA_ALLOWED_HOSTS` or an `api_key` behind the gateway.

## KV persistence on disk (asked 11-04: keep KV on disk, clean up after 3 days)
What the engines can do (read from source/docs 11-04, not yet run on debian-ai):
| engine | binary | across restarts | notes |
|---|---|---|---|
| ninfer-sm75 (today's `ninfer-local`, vision) | `src/ninfer-sm75/build/apps/ninfer-serve` | **no** | no slot or disk-tier flags |
| kvmem tree, dense mode (no `--kvmem`) | `src/kvmem/build-backends/ninfer/apps/ninfer-serve` | **yes** | `--disk-kv-path` + `--disk-kv-restore` (automatic, LRU by `--disk-kv-gib`, resident sessions written at shutdown <=60 s), `--slot-save-path` + `--auto-save-evicted` (named session files, `POST /slots/{id}?action=save/restore/erase`), `--model-suspend` (free VRAM while idle, KV kept in host RAM), `--vision` exists |
| kvmem tree, `--kvmem` 256K | same binary | **no** for its own SSD tier (in-process only); native disk tier/slots with `--kvmem` unverified; `--model-suspend` refused | test in P0, maybe engine patch |
| Strata | `serve/server.py` | **yes** | `slot_save_path`, session files, slot 0 only, not with `parallel` > 1 |

A file restores only on the same artifact, weight formats, KV dtype, spec backend, draft tokens/head: nqd keeps a
profile fingerprint per file and drops mismatches. Size: >= ~300 MB per session (one ~150 MB recurrent StateImage per
checkpoint) plus KV pages; long sessions several GB (P0 measures). Disk tier = one mmapped store file + `.idx` with LRU
stamps, so it has no per-entry age.

Design ("KV vault" in nqd):
- Dense qwen profiles move to the kvmem-tree binary if P0 shows parity with ninfer-sm75 (speed, vision, tool calls);
  `ninfer-sm75` stays as fallback profile.
- **Named sessions** (main mechanism, carries the 3-day rule): the gateway maps lease -> pi session id; nqd saves the
  slot as `<profile-fp>/<session>.slot` when the session is idle 5 min, before any stop/switch/suspend and on `nq` exit;
  restores it before the first request after a restart, a switch back, or `nq -c/-r`. SQLite index: session, profile,
  tokens, bytes, last_used.
- **Cleanup**: hourly timer: delete files unused > 72 h, then LRU down to the size cap; never a file of an active lease;
  report in `/gpu` and Telegram `/kv`.
- **Disk tier** as the automatic safety net (prefixes of anything, also non-pi clients), bounded by `--disk-kv-gib`;
  strict 3-day expiry for it needs a small engine patch (wall-clock stamp in `.idx`, drop on load/periodically): later, only if wanted.
- Effects on the rest: `switch_cost` becomes save + restore time instead of lost KV, so model epochs and Strata tests get
  cheap; for dense qwen the idle policy can be `suspend` (filler gets the VRAM; on the next request the gateway stops the
  filler, then the engine auto-resumes) instead of stop.
- Storage: not on `bigpool` (`/data/models`, 93 % full HDD, txg stalls); `/data/strata` is full, `/data/ninfer` 11 GB
  free, root 19 GB free. Needs an SSD volume (see open decisions); root disk only for the P0 test.

## Agent roles: how agents use models
Clients do not name a model by default; they name a **role**. The role gives required caps, a preference list and
whether it may cause a switch. Resolution order for every role: loaded profile that satisfies the caps
-> free lane later (queue, if `max_wait` allows) -> cloud fallback -> switch (only if allowed and no human holds the GPU).

| role | who | needs | preference | may switch? | cloud fallback |
|---|---|---|---|---|---|
| `interactive` | you in `nq`/pi, Telegram chat | what you picked | pinned profile | yes, it is you (asks if others hold leases) | no |
| `scout` | read-only search, summaries, Claude sub-agents | code, >=32K | any loaded qwen/strata | no | `cloud-luna` |
| `worker` | single-writer implementation | code, tools | `qwen-*` (dense, measured), then `strata-coder` once promoted | no | `cloud-sol` |
| `long-read` | >64K inputs, whole-repo reading | long-ctx | `qwen-kvmem1`, `strata-*` | only when GPU is idle | `cloud-luna` |
| `vision` | screenshots, `nq --vm` | vision | `qwen-vision3` | only when GPU is idle | yes |
| `batch` | overnight evals, bulk tasks with a deadline | per task | per task | yes, in a **model epoch** | optional |
| `eval` | Strata qualification, benchmarks | the named profile | exact | yes, idle only | no |

- **Model epochs**: queued work for a profile that is not loaded is grouped and run in one switch when the GPU is
  idle (no interactive lease, no traffic for N min, or a night window), instead of switching per request.
- Same profile -> lanes are shared (your pi on lane 1, a Claude scout on lane 2); a lane-starved interactive request
  can make the scheduler park agent leases (they get `queued`, never killed mid-answer).
- Quality preference is data: the P0/P5 runs of the same pi tasks on every profile decide the order in the table.

## Model negotiation (leases)
Every model user takes a **lease**; traffic goes through the gateway with the lease token.
```
POST /leases {role | profile, need_caps, ctx, priority, purpose, holder, accept_alternative, max_wait_s}
```
nqd answers with exactly one outcome:
| outcome | when | body |
|---|---|---|
| `granted` | requested model loaded and a lane free | `endpoint`, `model`, `lease_id`, `expires` (heartbeat) |
| `alternative` | requested profile not loaded, the loaded one has the required `need_caps` | loaded model, how it differs, `lease_id` if accepted |
| `queued` | lanes busy or a switch is approved but pending | `position`, `eta_s` |
| `conflict` | a switch would preempt a higher/equal holder | `holder` (who, purpose, since, last activity), `switch_cost` (KV tokens lost, cold start s, re-prefill min), `options` |
| `denied` | model unknown / caps impossible | reason |

`options` in a conflict are concrete actions, e.g. `use_loaded` (lease the current model), `fallback_cloud`
(`pl run scout/luna-readonly ...`, gpt-team, no GPU), `wait` (queue until the holder is idle), `ask_owner`
(Telegram button to the human: "Claude Code wants strata-coder for <purpose>; switch drops pi's 41K-token KV. Allow / Deny / Allow after idle").

Rules:
- `interactive` leases are never preempted without the human's approval; `agent` never auto-preempts `interactive`.
- Same model requested -> share lanes (pi on lane 1, a Claude sub-agent on lane 2) instead of switching.
- Idle = no gateway traffic on any lease for N min (policy, see open decisions); `idle`-class jobs (filler) fill the GPU,
  beside an idle Strata via `vram_elastic`, or only with no backend for ninfer.
- `nq` takes an interactive lease when a session starts (heartbeat from the pi process), releases on exit, so nqd
  knows "the user is coding on qwen3.8-27b right now". Raw API clients without a lease still work (counted as anonymous
  activity) for compatibility with `ninfer-remote` providers.
- Gateway error for an unloaded model: HTTP 409 with the same structured conflict body, so even a plain client sees why.

### Claude Code side (MCP server `nqd-mcp`, stdio, runs on the laptop, talks to the API over tailnet)
Tools, with results written for the model to decide on:
- `gpu_status()` -> loaded model, lanes in use, who holds what, queue.
- `model_request(role | profile, need_caps, purpose, accept_alternative, max_wait_s)` -> one outcome above, with a one-line
  recommendation ("qwen3.8-27b is loaded and the user is coding on it; it has code+64K, use it, or use pl for no-GPU").
- `run_subagent(task, cwd, role = scout|worker|long-read, profile?, loadout?)` -> requests a lease, runs `pi -p` on the granted model, returns a
  <=2KB summary + record path (same contract as pl); on conflict returns the options instead of running.
- `lease_release(lease_id)`.
A short instruction in the MCP server tells Claude: on `conflict`, prefer `use_loaded` when caps match, else
`fallback_cloud`; only `ask_owner` when the specific model is essential.

## Entry points
- API (`:8090/api`, tailnet + localhost, `var/nqd/token`): `POST/GET/DELETE /jobs`, `GET /jobs/:id/logs` (SSE), `GET /gpu`,
  `POST /services/:name/{start,stop}`, `/leases`, `POST /agents`. Optional `tailscale whois` check of the peer.
- CLI (laptop): `nq gpu`, `nq job run|ls|logs|kill`, `nq lease` (debug); thin API client.
- Telegram: see "Bot migration".

## Bot migration (decided 11-04: bot moves to debian-ai)
- tg-bridge v2 becomes the `tg` module of nqd on debian-ai (Telegram long poll is outbound only; no inbound
  port). The laptop unit `nq-rc` stays stopped/disabled: two `getUpdates` pollers on one token conflict (HTTP 409).
- Needs on the server: Node 24 (copied from the laptop), pi-coding-agent + the `pi-agent/` profile, `var/tg/config.env`
  (copied by hand, never committed).
- Agents started from Telegram run on debian-ai with the `interactive` role (a chat is a human), workspaces on the
  server; laptop repos via pi's `--ssh` workspace over tailnet if wanted.
- New commands: `/gpu`, `/jobs`, `/run <template>`, `/kill`, `/fill on|off`, `/profile <name>` (switch, with cost shown);
  approval buttons for `ask_owner` and preemption (timeout -> the role's fallback); done/failed and "Claude wants X" notices.

## Laptop and later adapters
- Blender (and other 3070 jobs) stay on the laptop under `/tmp/yt_gpu.lock`; not scheduled by nqd in v1. Later a small
  `nqd-node` on the laptop reports its GPU and runs `batch` jobs there (the ledger is per node from the start).
- ComfyUI: adapter interface reserved (`start/stop/health/vram/idle`), written when ComfyUI moves to a node.

## Agents (pi-coding-agent)
- Job type `agent`: `pi --mode rpc` or `-p` with a profile, holding an `agent` lease (depends on a model, not on raw VRAM).
- `pi-ext/gpu.ts`: `gpu_status`, `gpu_job(submit|status|logs)`, `model_request` for pi itself (pi can queue a render and wait).

## Claude-Code-like tools for pi
Lean own extensions in `pi-ext/` or reviewed catalog packages; measure prompt tokens per tool and the 27B's tool-call
success before enabling; profiles `nq --tools lean|full`.
| Claude Code | plan | prio |
|---|---|---|
| TodoWrite | own minimal `todo` tool + status line | high |
| background Bash / Monitor | `pi-background-tasks` subset (start/logs/kill) | high |
| AskUserQuestion | `rpiv-ask-user-question`, also via Telegram buttons | high |
| grep/find/ls | enable builtins or fff | high |
| permission modes | extension gating bash/write: allow / ask / deny rules | high |
| Task sub-agents | `pi-subagents`, lane-limited through leases | mid |
| plan mode | plan-mode extension or prompt template | mid |
| checkpoints / rewind | git snapshot before mutating tools, `/rewind` | mid |
| status line (ctx, KV, lease) | from servers.mjs + nqd | mid |
| hooks, slash commands, skills, MCP | built into pi; config + examples | low |

## Phases (each: test, commit, findings into NOTES.md)
- P0 measure + qualify: Node 24 + pi on debian-ai; cold start / VRAM / RAM of every profile; filler stop/start; Strata
  setup (`setup.sh --no-start`, both quants), speed, tool calls, needle, `vram_elastic` shrink/grow with the filler, the same
  pi tasks as qwen -> fills the profile table, decides promotion. Every stop of a running backend is asked first.
- P0 KV: kvmem-tree dense vs ninfer-sm75 parity; slot save/restore and disk tier across a restart (sizes, times at
  8K/32K/64K); `--model-suspend` + filler; whether `--kvmem` accepts slots/disk tier; Strata session files.
- P1 nqd core: ledger (VRAM + RAM), profiles, executors, ninfer/strata/filler adapters, `nq gpu|job|profile`.
- P2 API + token + SSE; model gateway, leases, roles, model epochs, KV vault + 3-day cleanup.
- P3 bot moved into nqd (approvals, notices); `nqd-mcp` for Claude Code.
- P4 agent jobs, `pi-ext/gpu.ts`.
- P5 pi tool parity, one tool per commit with token/success measurements.
- Later: laptop `nqd-node`, ComfyUI adapter.

## Decided (11-04)
- Strata is a first-class backend (testing until qualified); agents ask by role, not by model.
- Telegram bot moves to debian-ai; Blender stays local; ComfyUI later.

## Open decisions (user)
1. Idle policy for ninfer: fill only when no backend runs, or stop an idle backend after N min and cold-start on demand
   (KV lost; with Strata elastic VRAM the filler can instead run beside an idle Strata).
2. Night window for model epochs (e.g. 01:00-08:00) and the idle N minutes.
3. KV vault storage: a new pve SSD volume for debian-ai (size? 64-128 GB) or part of an existing disk.
4. Default on an unanswered approval button: role fallback (recommended) or wait.

## Implementation status (2026-11-04)
Code: `nqd/` (`main.mjs` daemon, `lib/negotiate.mjs` pure resolution, `lib/scheduler.mjs`, `lib/server.mjs` API +
gateway, `lib/system.mjs` machine access, `lib/store.mjs` SQLite, `client.mjs`, `mcp.mjs`), `nqd/test/` (node --test,
18 cases on a fake machine), `tg-bridge/nqd-adapter.mjs`, `pi-ext/nqd.ts`, units + `scripts/debian-ai/deploy-nqd.sh`.
- Running on debian-ai: `nqd.service` and `nq-rc.service` (systemd --user, enabled, Linger=yes). Node 24.18.0 in
  `~/.local/opt` (official tarball, sha256 checked), pi 1.4.0 in `~/.local/opt/npm-global`.
- Tokens in `var/nqd/` on both machines: `token` (admin: API + gateway), `client-token` (gateway only; the pi
  provider `nqd` reads it), lease tokens `nqd_...` (gateway + own heartbeat/release).
- `nq` switches to nqd mode when `var/nqd/token` exists: an interactive lease before pi starts (asks before a switch
  that drops KV or takes the model from another holder), heartbeat from `pi-ext/nqd.ts`; `nq gpu|job|fill|approve|lease`,
  `nq server start|stop|status|logs` go through nqd.
- Claude Code: `claude mcp add -s user nqd -- node .../nqd/mcp.mjs` (done 11-04).
- Checked on the real server: status parsing, gateway OpenAI + Anthropic shapes, 409 with options for an unloaded
  model, leases, a CPU job, a pi scout job (lease -> run -> release), MCP over stdio, laptop `nq -p` with a lease, the
  bridge's `nq --no-server --mode rpc` agents. **Not yet exercised on the real GPU**: a backend switch, the filler
  start/stop policy, a GPU job, approvals from the Telegram buttons (all covered only by the fake-machine tests).
- Differences from the design above: one port (8090) for API and gateway; the bot stays its own process; the night
  window and per-lane admission are not implemented (lanes are shared, the backend queues); KV vault not started.
- P5 (11-04): `pi-ext/cc.ts` = todo, ask_user, bg_run/bg_output/bg_kill, task (nqd sub-agent), permission guard,
  per-prompt git checkpoints + /rewind, /plan, /todos; +607 prompt tokens; built-in grep/find/ls off (+624). Measured
  and checked results in docs/NOTES.md. Not done: hooks/skills examples, status line with KV/lease.
