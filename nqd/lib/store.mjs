// SQLite state of nqd (node:sqlite, Node >= 22.5): leases, jobs, approvals, events, settings.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export class Store {
  constructor(file) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, token TEXT UNIQUE, role TEXT, profile TEXT, model TEXT,
        holder TEXT, purpose TEXT, priority INTEGER, status TEXT, request TEXT, outcome TEXT,
        created INTEGER, last INTEGER, ttl_s INTEGER);
      CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, kind TEXT, spec TEXT, status TEXT,
        unit TEXT, lease TEXT, created INTEGER, started INTEGER, ended INTEGER, exit INTEGER, note TEXT);
      CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, lease TEXT, profile TEXT,
        text TEXT, status TEXT, decided_by TEXT, decided_ts INTEGER);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, kind TEXT, msg TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
    `);
  }
  all(sql, ...a) { return this.db.prepare(sql).all(...a); }
  get(sql, ...a) { return this.db.prepare(sql).get(...a); }
  run(sql, ...a) { return this.db.prepare(sql).run(...a); }

  setting(k, dflt) { const r = this.get("SELECT v FROM settings WHERE k = ?", k); return r ? JSON.parse(r.v) : dflt; }
  setSetting(k, v) { this.run("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v)); }

  event(kind, msg, data) {
    const ts = Date.now();
    const r = this.run("INSERT INTO events (ts, kind, msg, data) VALUES (?, ?, ?, ?)", ts, kind, msg, data ? JSON.stringify(data) : null);
    return { id: Number(r.lastInsertRowid), ts, kind, msg, data };
  }
  events(since = 0, limit = 100) {
    return this.all("SELECT * FROM events WHERE id > ? ORDER BY id DESC LIMIT ?", since, limit).reverse()
      .map((e) => ({ ...e, data: e.data ? JSON.parse(e.data) : undefined }));
  }

  lease(id) { const r = this.get("SELECT * FROM leases WHERE id = ?", id); return r && parseLease(r); }
  leaseByToken(t) { const r = this.get("SELECT * FROM leases WHERE token = ?", t); return r && parseLease(r); }
  leases(statuses = ["granted", "queued", "waiting", "approval"]) {
    return this.all(`SELECT * FROM leases WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created`, ...statuses).map(parseLease);
  }
  putLease(l) {
    this.run(`INSERT INTO leases (id, token, role, profile, model, holder, purpose, priority, status, request, outcome, created, last, ttl_s)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET profile = excluded.profile, model = excluded.model, status = excluded.status,
        outcome = excluded.outcome, last = excluded.last`,
      l.id, l.token, l.role, l.profile ?? null, l.model ?? null, l.holder ?? null, l.purpose ?? null, l.priority ?? 1,
      l.status, JSON.stringify(l.request ?? {}), JSON.stringify(l.outcome ?? {}), l.created, l.last, l.ttl_s);
  }
  touchLease(id, ts = Date.now()) { this.run("UPDATE leases SET last = ? WHERE id = ?", ts, id); }

  job(id) { const r = this.get("SELECT * FROM jobs WHERE id = ?", id); return r && parseJob(r); }
  jobs(limit = 50) { return this.all("SELECT * FROM jobs ORDER BY id DESC LIMIT ?", limit).map(parseJob); }
  jobsIn(...statuses) { return this.all(`SELECT * FROM jobs WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY id`, ...statuses).map(parseJob); }
  addJob(j) {
    const r = this.run("INSERT INTO jobs (name, kind, spec, status, created) VALUES (?, ?, ?, 'queued', ?)", j.name, j.kind, JSON.stringify(j.spec), Date.now());
    return this.job(Number(r.lastInsertRowid));
  }
  updateJob(id, f) {
    const keys = Object.keys(f);
    this.run(`UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...keys.map((k) => f[k]), id);
  }

  approval(id) { return this.get("SELECT * FROM approvals WHERE id = ?", id); }
  approvals(status = "pending") { return this.all("SELECT * FROM approvals WHERE status = ? ORDER BY id", status); }
  addApproval(a) {
    const r = this.run("INSERT INTO approvals (ts, lease, profile, text, status) VALUES (?, ?, ?, ?, 'pending')", Date.now(), a.lease, a.profile, a.text);
    return this.approval(Number(r.lastInsertRowid));
  }
  decide(id, status, by) { this.run("UPDATE approvals SET status = ?, decided_by = ?, decided_ts = ? WHERE id = ? AND status = 'pending'", status, by, Date.now(), id); }
}

const parseLease = (r) => ({ ...r, request: JSON.parse(r.request || "{}"), outcome: JSON.parse(r.outcome || "{}") });
const parseJob = (r) => ({ ...r, spec: JSON.parse(r.spec || "{}") });
