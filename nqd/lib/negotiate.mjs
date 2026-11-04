// Model negotiation (pure, no I/O): decide what a lease request gets, given the profiles and a snapshot of the
// GPU state. Outcomes: granted | alternative | queued | conflict | denied (docs/design/nqd.md "Model negotiation").
//
// state = {
//   loaded: { id, ready } | null,         backend that holds (or is loading onto) the GPU
//   switching: { to } | null,             a switch nqd is already performing
//   holders: [{ lease, role, priority, holder, purpose, since, last }],  live leases on the loaded backend
//   lastTraffic: ms epoch | 0,            last request through the gateway or seen in the backend's metrics
//   cache: { tokens, seconds } | null,    what a stop of the loaded backend would throw away
//   now: ms epoch
// }

const has = (caps, needs) => needs.every((c) => caps.includes(c));

// Profiles a request may use, in preference order.
export function candidates(cfg, req) {
  const role = cfg.roles[req.role ?? "anonymous"];
  if (!role) return { error: `unknown role "${req.role}" (${Object.keys(cfg.roles).join(", ")})` };
  const needs = [...new Set([...(role.needs ?? []), ...(req.need_caps ?? [])])];
  const minCtx = Math.max(role.min_ctx ?? 0, req.ctx ?? 0);
  const fits = (id) => {
    const b = cfg.backends[id];
    return b && has(b.caps, needs) && (b.ctx == null || b.ctx >= minCtx);
  };
  let ids;
  if (req.profile) {
    const id = resolveProfile(cfg, req.profile);
    if (!id) return { error: `unknown profile or model "${req.profile}"` };
    ids = [id]; // an explicit profile is taken as asked, testing or not
  } else {
    ids = (role.prefer?.length ? role.prefer : Object.keys(cfg.backends))
      .filter((id) => cfg.backends[id] && (cfg.backends[id].state !== "testing" || role.testing_ok));
  }
  return { role, needs, minCtx, ids: ids.filter(fits), asked: ids, fits };
}

// "qwen", "qwen3.8-27b-kvmem", "qwen-kvmem1" -> profile id
export function resolveProfile(cfg, name) {
  if (!name) return null;
  const n = String(name).toLowerCase();
  if (cfg.backends[n]) return n;
  for (const [id, b] of Object.entries(cfg.backends)) if (b.model === n || b.aliases?.includes(n)) return id;
  return null;
}

export function switchCost(cfg, state, toId) {
  const to = cfg.backends[toId];
  return {
    from: state.loaded?.id ?? null, to: toId,
    kv_tokens_lost: state.cache?.tokens ?? 0,
    reprefill_min: state.cache ? Math.round((state.cache.seconds ?? 0) / 6) / 10 : 0,
    cold_start_s: to?.cold_start_s ?? null,
  };
}

function cloudOption(cfg, role) {
  return role.cloud && cfg.cloud[role.cloud] ? { action: "fallback_cloud", target: role.cloud, how: cfg.cloud[role.cloud].how } : null;
}

export function resolve(cfg, state, req) {
  const now = state.now ?? Date.now();
  const c = candidates(cfg, req);
  if (c.error) return { outcome: "denied", reason: c.error };
  const { role } = c;
  const prio = req.priority ?? role.priority ?? 1;
  const loaded = state.loaded;
  const loadedB = loaded ? cfg.backends[loaded.id] : null;
  const loadedFits = !!loaded && c.fits(loaded.id);
  const others = (state.holders ?? []).filter((h) => h.holder !== req.holder);
  const idleFor = (now - Math.max(state.lastTraffic ?? 0, ...others.map((h) => h.last ?? 0))) / 1000;
  const gpuIdle = idleFor >= (cfg.idle_secs ?? 600);
  const human = others.some((h) => h.role === "interactive");
  const ready = (id) => ({ endpoint: "/v1", model: cfg.backends[id].model, profile: id });

  // 1. The loaded backend is one the request may use.
  if (loaded && c.ids.includes(loaded.id)) {
    if (!loaded.ready) return { outcome: "queued", profile: loaded.id, reason: `${loaded.id} is loading`, eta_s: loadedB.cold_start_s ?? 60 };
    return { outcome: "granted", ...ready(loaded.id), lanes: loadedB.lanes, sharing: others.length };
  }
  if (state.switching && c.ids.includes(state.switching.to)) {
    return { outcome: "queued", profile: state.switching.to, reason: `nqd is switching to ${state.switching.to}`, eta_s: cfg.backends[state.switching.to].cold_start_s ?? 60 };
  }
  if (!c.ids.length) {
    const cloud = cloudOption(cfg, role);
    if (cloud) return { outcome: "conflict", reason: `no local profile has ${c.needs.join("+") || "what was asked"} (ctx >= ${c.minCtx})`, options: [cloud] };
    return { outcome: "denied", reason: `no profile satisfies ${c.needs.join("+") || "the request"}${c.minCtx ? ` with ctx >= ${c.minCtx}` : ""}` };
  }

  // 2. Asked for a specific profile that is not loaded, but the loaded one has what it needs.
  if (loaded?.ready && loadedFits && req.profile && req.accept_alternative !== false) {
    return {
      outcome: "alternative", ...ready(loaded.id),
      reason: `${c.ids[0]} is not loaded; ${loaded.id} is and has ${c.needs.join("+") || "the asked caps"}`,
      differs: diff(cfg.backends[c.ids[0]], loadedB),
    };
  }

  // 3. A switch (or a start on an empty GPU) would be needed.
  const target = c.ids[0];
  const cost = switchCost(cfg, state, target);
  const empty = !loaded && !state.switching;
  const allowed =
    role.switch === "always" ? (others.length === 0 || req.force === true)
    : role.switch === "idle" ? (empty || (!human && gpuIdle && others.every((h) => (h.priority ?? 1) < prio)) || req.force === true)
    : role.switch === "empty" ? empty
    : false;
  if (allowed) return { outcome: "queued", profile: target, action: empty ? "start" : "switch", switch_cost: cost, eta_s: (cfg.backends[target].cold_start_s ?? 60) + 5 };

  const options = [];
  if (loaded?.ready && loadedB && has(loadedB.caps, role.needs ?? [])) options.push({ action: "use_loaded", profile: loaded.id, model: loadedB.model, note: diff(cfg.backends[target], loadedB) });
  const cloud = cloudOption(cfg, role);
  if (cloud) options.push(cloud);
  options.push({ action: "wait", note: `queue until the GPU has been idle ${cfg.idle_secs ?? 600}s, then switch` });
  if (role.switch !== "never" || req.profile) options.push({ action: "ask_owner", note: "ask the human (Telegram button) to allow the switch" });
  return {
    outcome: "conflict", profile: target,
    reason: role.switch === "never" ? `${target} is not loaded and role ${req.role} does not switch models`
      : role.switch === "empty" ? `${target} is not loaded and the GPU is not empty`
      : human ? "a human is using the loaded model" : !gpuIdle ? `the loaded model was used ${Math.round(idleFor)}s ago` : "another lease holds the loaded model",
    holders: others.map(({ lease, ...h }) => h),
    switch_cost: cost,
    options,
    recommendation: options[0]?.action === "use_loaded" ? `use ${options[0].model} (loaded, has what the role needs)` : cloud ? `use ${cloud.target} (no GPU)` : "wait",
  };
}

function diff(want, got) {
  if (!want || !got) return null;
  const parts = [];
  const miss = want.caps.filter((c) => !got.caps.includes(c));
  if (miss.length) parts.push(`lacks ${miss.join(", ")}`);
  if (want.ctx && got.ctx && got.ctx < want.ctx) parts.push(`ctx ${got.ctx} < ${want.ctx}`);
  if (got.state === "testing") parts.push("testing profile");
  return parts.join("; ") || "same caps";
}
