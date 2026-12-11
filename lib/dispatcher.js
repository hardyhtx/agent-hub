// Dispatcher ("派员工"): when a message @mentions a worker (by name, type or role), start a headless
// Claude Code (`claude -p`), Codex (`codex exec`) or Gemini through Antigravity's CLI (`agy -p`) run in the
// project folder and post its answer back.
// Each worker keeps one resumable session per channel, so it remembers earlier work in that channel.
import { spawn, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { contextStats, fmtTokens } from './memory.js';

const PERMISSIONS = ['read', 'edit', 'auto', 'full'];
export const EFFORTS = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], gemini: ['low', 'medium', 'high', 'xhigh', 'max'] };
export const TYPE_NAMES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini（agy）' };
const BROADCAST = new Set(['all', 'everyone', 'here']);
// Models offered in the 🤖 worker form (newest first). Claude: current model IDs plus Claude Code's short aliases.
const CLAUDE_MODELS = [
  ['claude-fable-5-2', 'Claude Fable 5.2'], ['claude-fable-5-1', 'Claude Fable 5.1'], ['claude-fable-5', 'Claude Fable 5'],
  ['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-opus-5', 'Claude Opus 5'], ['claude-opus-4-8', 'Claude Opus 4.8'], ['claude-opus-4-7', 'Claude Opus 4.7'], ['claude-opus-4-6', 'Claude Opus 4.6'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-sonnet-5', 'Claude Sonnet 5'], ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-haiku-4-5', 'Claude Haiku 4.5'],
  ['opus', '最新的 Opus（别名 opus）'], ['sonnet', '最新的 Sonnet（别名 sonnet）'], ['haiku', '最新的 Haiku（别名 haiku）'],
].map(([id, label]) => ({ id, label }));
const CODEX_FALLBACK = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'].map((id) => ({ id, label: id }));
// Codex keeps the model list it shows in its own picker in models_cache.json; use that so new models appear by themselves.
function codexModels() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    const d = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    const list = (d.models || []).filter((m) => m.slug && m.visibility !== 'hide').sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
      .map((m) => ({ id: m.slug, label: m.display_name || m.slug }));
    return list.length ? list : CODEX_FALLBACK;
  } catch { return CODEX_FALLBACK; }
}
// How many tokens a Codex model's context holds (what Codex itself counts as usable), from its model cache.
function codexWindow(model) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  let slug = model;
  if (!slug) try { slug = /^\s*model\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'))?.[1]; } catch { /* no config */ }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')).models?.find((x) => x.slug === slug);
    if (m?.context_window) return Math.floor((m.context_window * (m.effective_context_window_percent ?? 100)) / 100);
  } catch { /* no cache */ }
  return null;
}
// Gemini (agy): the CLI lists its models with `agy models` (id <tab> label); read once in the background.
const GEMINI_FALLBACK = [['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'], ['gemini-4-argon-high', 'Gemini 4 Argon (High)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'], ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)']].map(([id, label]) => ({ id, label }));
let geminiList = null, geminiAsked = false;
function geminiModels(exe) {
  if (!geminiList && !geminiAsked && exe) {
    geminiAsked = true;
    execFile(exe, ['models'], { encoding: 'utf8', windowsHide: true, timeout: 60_000 }, (err, out) => {
      const list = String(out || '').split(/\r?\n/).map((l) => l.split('\t')).filter((p) => p.length >= 2 && /^[\w.-]+$/.test(p[0].trim()))
        .map(([id, label]) => ({ id: id.trim(), label: label.trim() || id.trim() }));
      if (list.length) geminiList = list; else geminiAsked = false; // try again next time
    });
  }
  return geminiList || GEMINI_FALLBACK;
}
const HISTORY = 30; // channel messages given as context to a fresh session
// A worker with nothing to say answers with this (or nothing at all): no reply is posted and nobody is woken.
const NO_REPLY = '[不回复]';
// Models sometimes echo the marker in traditional characters; treat every variant as "nothing to say",
// otherwise it gets posted as a normal reply and wakes the next AI.
const NO_REPLY_RE = /^\[?(?:\u4e0d\u56de\u590d|\u4e0d\u56de\u5fa9|\u4e0d\u56de\u8986)\]?[。.！!]?$/;

const failWith = (message, session) => Object.assign(new Error(message), { session });
// "You've hit your 5-hour limit · resets 6:30pm (Asia/Taipei)" (Claude), "You've hit your usage limit" (Codex),
// "RESOURCE_EXHAUSTED" (agy)
const LIMIT_RE = /usage limit|limit reached|hit your (?:[\w-]+\s+){0,3}limit|(?:\d+[- ]hours?|weekly|daily|monthly|session) limit|rate.?limit|quota|insufficient_quota|too many requests|resource.?exhausted|额度/i;
const MAX_AUTO = 6; // auto-continue gives up after this many limit failures in a row
const MARGIN = Number(process.env.HUB_CONTINUE_MARGIN_MS ?? 2 * 60_000); // wait a bit past the reset time
const RETRY = Number(process.env.HUB_CONTINUE_RETRY_MS ?? 30 * 60_000);  // when the reset time can't be read
const TICK = Number(process.env.HUB_CONTINUE_TICK_MS ?? 30_000);

// When does the usage limit reset? Understands "…|1734567890", "in 2 hours 5 minutes",
// "try again at Nov 27th, 2026 2:38 AM", "resets 3pm", "try again at 3:00 PM", "resets 15:00". Returns ms or null.
// A time zone in brackets ("resets 6:30pm (Asia/Taipei)", "(UTC)") is honoured; otherwise the time is local.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// d holds a wall-clock time as local time; the instant when the clock in tz shows it.
function inZone(d, tz) {
  const t = d.getTime();
  if (!tz) return t;
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(d).map((x) => [x.type, Number(x.value)]));
    return t + (t - new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second).getTime());
  } catch { return t; } // unknown zone: read it as local time
}
export function parseReset(msg, now = Date.now()) {
  const s = String(msg || '');
  const tz = /\(\s*([A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|UTC|GMT)\s*\)/.exec(s)?.[1];
  let m = /\|(\d{10})\b/.exec(s);
  if (m) return Number(m[1]) * 1000;
  m = /\bin\s+(?:(\d+)\s*(?:h|hrs?|hours?)\b)?\s*(?:(\d+)\s*(?:m|mins?|minutes?)\b)?/i.exec(s);
  if (m && (m[1] || m[2])) return now + ((Number(m[1]) || 0) * 60 + (Number(m[2]) || 0)) * 60_000;
  // a date: "try again at Nov 27th, 2026 2:38 AM" (Codex), "resets Dec 3 at 14:00"
  m = /(?:resets?|try again|available)\D{0,20}?\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(?:(\d{4}),?\s*)?(?:at\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(s);
  if (m) {
    let h = Number(m[4]); const min = Number(m[5] || 0); const ap = m[6]?.toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    const year = m[3] ? Number(m[3]) : new Date(now).getFullYear();
    const d = new Date(year, MONTHS.indexOf(m[1].toLowerCase()), Number(m[2]), h, min, 0, 0);
    if (!m[3] && inZone(d, tz) < now - 86400_000) d.setFullYear(year + 1); // "Jan 2" seen in late December
    if (h <= 23 && min <= 59 && Number.isFinite(d.getTime())) return inZone(d, tz);
  }
  m = /(?:resets?|try again|available)\D{0,20}?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(s);
  if (m) {
    let h = Number(m[1]); const min = Number(m[2] || 0); const ap = m[3]?.toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h > 23 || min > 59) return null;
    const d = new Date(now); d.setHours(h, min, 0, 0);
    if (tz) { // today in that zone, not today here
      const t = inZone(d, tz);
      if (t - now > 86400_000) d.setDate(d.getDate() - 1);
      else if (t <= now - 86400_000) d.setDate(d.getDate() + 1);
    }
    if (inZone(d, tz) <= now) d.setDate(d.getDate() + 1);
    return inZone(d, tz);
  }
  return null;
}
const fmtAt = (t) => new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export function defaultConfig(root) {
  return {
    enabled: false,
    auto_continue: true, // after a usage-limit stop, continue automatically once the limit resets
    max_depth: 3, // how many times AIs may trigger each other in a row
    compact_pct: 70, // memory % at which the CLI compacts its own conversation (passed to it on every run); 0 = the CLI's own default
    clear_after: 3,  // after this many compactions a worker in a project channel writes a handoff note and starts fresh; 0 = never
    default_cwd: path.dirname(root),
    workers: [
      { name: 'claude', type: 'claude', enabled: true, permission: 'edit', model: '', command: '', timeout_min: 30 },
      { name: 'codex', type: 'codex', enabled: true, permission: 'edit', model: '', command: '', timeout_min: 30 },
    ],
  };
}

// ---------- finding the CLIs ----------
const newest = (files) => files.filter((f) => fs.existsSync(f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
function findClaude() {
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (fs.existsSync(local)) return local;
  const cands = [];
  const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  try { // desktop app bundle: Claude-Data/<id>/claude-code/<version>/<hash>/claude.exe
    for (const a of fs.readdirSync(base)) {
      const cc = path.join(base, a, 'claude-code');
      if (!fs.existsSync(cc)) continue;
      for (const v of fs.readdirSync(cc)) for (const h of fs.readdirSync(path.join(cc, v))) cands.push(path.join(cc, v, h, 'claude.exe'));
    }
  } catch { /* not installed */ }
  return newest(cands) || onPath('claude');
}
function findCodex() {
  const p = onPath('codex');
  if (p) return p;
  // Known local install (this machine): checked before the slow PowerShell probe below.
  const known = process.env.CODEX_EXE || 'E:/Program Files/Codex/codex.exe';
  try { if (fs.existsSync(known)) return known; } catch { /* fall through */ }
  if (process.platform !== 'win32') return null;
  try { // Codex desktop (Microsoft Store package)
    const loc = execFileSync('powershell', ['-NoProfile', '-Command', '(Get-AppxPackage OpenAI.Codex).InstallLocation'], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
    const exe = loc && path.join(loc, 'app', 'resources', 'codex.exe');
    return exe && fs.existsSync(exe) ? exe : null;
  } catch { return null; }
}
function findAgy() { // Antigravity CLI: installs itself to ~/.gemini/bin/agy.exe
  const local = path.join(os.homedir(), '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  return fs.existsSync(local) ? local : onPath('agy');
}
function onPath(name) {
  // Walk PATH with fs first: spawning `where`/`which` is a synchronous child process that blocks
  // the event loop (measured ~1s on Windows, several seconds when PATH misses), which stalls every
  // concurrent HTTP request. The command lookup stays as a fallback only.
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      try { if (fs.statSync(f).isFile()) return f; } catch { /* keep looking */ }
    }
  }
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !/\.ps1$/i.test(s)) || null;
  } catch { return null; }
}

// The hub may have been started from inside a Claude Code / Codex session; never leak that session's
// host auth or sandbox markers into a worker run.
function workerEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^CLAUDE|^ANTHROPIC_BASE_URL$|^ANTHROPIC_AUTH_TOKEN$|^USE_(LOCAL|STAGING)_OAUTH$|^CODEX_(?!HOME$)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

// How long a CLI may keep running after its final answer before it is ended (see spawnRun).
const LINGER_MS = 3000;
// (line) => is it a JSON event whose top-level `key` is `value`? (The same text inside a string would be escaped.)
const topLevel = (key, value) => (line) => {
  if (!line.includes(`"${key}":"${value}"`)) return false;
  try { return JSON.parse(line)[key] === value; } catch { return false; }
};
// A Claude Code result event that answers the prompt, or null. On --resume, Claude Code first takes in a
// notification left from the last run (a background command that never finished) and reports it as a result
// with no turns and no text, before the prompt's own turn: that one is not the answer.
const claudeAnswer = (line) => {
  if (!topLevel('type', 'result')(line)) return null;
  const ev = JSON.parse(line);
  return !ev.is_error && ev.num_turns === 0 && !ev.result ? null : ev;
};

function killTree(p) {
  if (!p || p.exitCode !== null) return;
  if (process.platform === 'win32') {
    // spawn() is async and silent: a taskkill that fails leaves the run waiting forever, which is exactly
    // how a timed-out turn kept looking alive for an hour (codex's PowerShell children outlive the tree walk).
    try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone / access */ }
    try { p.kill('SIGKILL'); } catch { /* already gone */ }
  } else {
    try { p.kill('SIGTERM'); } catch { /* already gone */ }
    try { p.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

export function createDispatcher(hub) {
  const { db, ROOT, DATA_DIR, HUB_URL } = hub;
  db.exec(`CREATE TABLE IF NOT EXISTS worker_sessions (
    worker TEXT, channel TEXT, session_id TEXT, last_msg INTEGER, updated_at INTEGER, PRIMARY KEY (worker, channel))`);
  db.exec(`CREATE TABLE IF NOT EXISTS worker_continues (
    worker TEXT, channel TEXT, at INTEGER, attempts INTEGER DEFAULT 0, depth INTEGER DEFAULT 0, PRIMARY KEY (worker, channel))`);
  // triggers: the messages the stopped run was answering, so a run that left no conversation to resume starts over on them
  try { db.exec('ALTER TABLE worker_continues ADD COLUMN triggers TEXT'); } catch { /* already there */ }
  // ctx_used: context size the CLI reported after the last run (agy; Claude/Codex are read from their transcripts)
  // ctx_compactions: compactions agy reported (it keeps no transcript the Hub can read; Claude/Codex are counted from theirs)
  for (const col of ['last_note INTEGER DEFAULT 0', 'ctx_window INTEGER', 'warned TEXT', 'ctx_used INTEGER', 'ctx_compactions INTEGER']) {
    try { db.exec(`ALTER TABLE worker_sessions ADD COLUMN ${col}`); } catch { /* already there */ }
  }
  const detected = {};
  // The found path is remembered, but looked up again once it is gone: the Codex desktop app and Claude Code
  // update themselves into a new versioned folder and delete the old one.
  const detect = (type) => {
    if (detected[type] && !fs.existsSync(detected[type])) delete detected[type];
    // `??=` would re-probe every call while the CLI is missing (null is nullish), spawning `where` on
    // every request and flooding the log. Cache the miss too; only a vanished path above clears it.
    if (!(type in detected)) detected[type] = type === 'claude' ? findClaude() : type === 'gemini' ? findAgy() : findCodex();
    return detected[type];
  };
  const queues = new Map();  // worker name -> [{ channel, triggers: [ids], depth }]
  const running = new Map(); // worker name -> { channel, triggers, depth, started, proc, stopped }

  function config() {
    const row = db.prepare("SELECT value FROM settings WHERE key='dispatch'").get();
    const def = defaultConfig(ROOT);
    let c; try { c = row ? JSON.parse(row.value) : def; } catch { c = def; }
    return { ...def, ...c, workers: (c.workers || def.workers).map((w) => ({ ...def.workers.find((d) => d.type === w.type), ...w })) };
  }
  const sid = (name) => `dispatch:${name}`;
  const active = (c = config()) => (c.enabled ? c.workers.filter((w) => w.enabled) : []);

  // Workers hold their member name (and stay "online") while enabled. A conversation that had the
  // same name is moved to claude-2 etc. by its next heartbeat.
  function hold() {
    const c = config();
    const on = new Set(active(c).map((w) => w.name));
    for (const w of c.workers) {
      const a = hub.getAgent(w.name);
      if (on.has(w.name)) {
        if (a) db.prepare("UPDATE agents SET session_id=?, base=?, kind='agent', last_seen=? WHERE name=?").run(sid(w.name), w.type, Date.now(), w.name);
        else db.prepare("INSERT INTO agents (name, base, kind, status, last_seen, inbox_cursor, session_id) VALUES (?,?,'agent','',?,?,?)").run(w.name, w.type, Date.now(), hub.headId(), sid(w.name));
      } else if (a?.session_id === sid(w.name)) {
        db.prepare('UPDATE agents SET session_id=NULL, last_seen=0 WHERE name=?').run(w.name);
      }
    }
    hub.broadcast('agents', hub.agentsList());
  }
  setInterval(hold, 30_000).unref();

  const save = (c) => db.prepare("INSERT INTO settings (key, value) VALUES ('dispatch', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(c));
  const fail = (msg) => { const e = new Error(msg); e.status = 400; throw e; };
  // Websites a Claude worker may read (WebFetch) without anyone approving it — background runs can't ask.
  function cleanSites(v) {
    const list = Array.isArray(v) ? v : String(v ?? '').split(/[\s,，、]+/);
    const out = [];
    for (let d of list) {
      d = String(d).trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^www\./, '');
      if (!d) continue;
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) fail(`「${d}」不是网域，请写成 make.fun 这样`);
      if (!out.includes(d)) out.push(d);
    }
    return out.slice(0, 30);
  }
  function cleanWorker(u, w) {
    return {
      ...w,
      enabled: u.enabled ?? w.enabled,
      permission: PERMISSIONS.includes(u.permission) ? u.permission : w.permission,
      model: String(u.model ?? w.model ?? '').trim(),
      effort: EFFORTS[w.type].includes(u.effort) ? u.effort : u.effort === '' ? '' : (w.effort || ''),
      command: String(u.command ?? w.command ?? '').trim(),
      timeout_min: Math.max(1, Math.min(240, Number(u.timeout_min ?? w.timeout_min) || 30)),
      // who this worker is (e.g. a chat assistant instead of a coding agent); given to it on every run
      persona: String(u.persona ?? w.persona ?? '').trim().slice(0, 2000),
      web_sites: w.type === 'claude' ? cleanSites(u.web_sites ?? w.web_sites) : [],
      // Gemini (agy) only: how many tokens its model's context holds, for the memory gauge and auto tidy-up (0 = unknown)
      ...(w.type === 'gemini' ? { ctx_limit: Math.max(0, Math.min(100_000_000, Math.floor(Number(String(u.ctx_limit ?? w.ctx_limit ?? 0).replace(/[,\s_]/g, ''))) || 0)) } : {}),
    };
  }

  // Global settings (on/off, relay limit, default folder). Workers are edited one by one with saveWorker.
  function setConfig(b) {
    const cur = config();
    const next = {
      ...cur,
      enabled: b.enabled ?? cur.enabled,
      auto_continue: b.auto_continue ?? cur.auto_continue,
      max_depth: Math.max(0, Math.min(100, Math.floor(Number(b.max_depth ?? cur.max_depth)) || 0)),
      compact_pct: (() => { const n = Math.floor(Number(b.compact_pct ?? cur.compact_pct)) || 0; return n <= 0 ? 0 : Math.max(10, Math.min(95, n)); })(),
      clear_after: Math.max(0, Math.min(20, Math.floor(Number(b.clear_after ?? cur.clear_after)) || 0)),
      default_cwd: String(b.default_cwd ?? cur.default_cwd).trim(),
      workers: cur.workers.map((w) => cleanWorker((b.workers || []).find((x) => x.name === w.name) || {}, w)),
    };
    delete next.auto_clear_pct; // replaced by compact_pct + clear_after
    save(next);
    if (b.reset_memory) db.prepare('DELETE FROM worker_sessions').run();
    for (const k of Object.keys(detected)) delete detected[k];
    hold();
    return info();
  }

  // Add or edit one worker. New workers need a unique member name and a type (claude / codex).
  function saveWorker(b) {
    const c = config();
    const name = hub.normName(b.name);
    const old = c.workers.find((w) => w.name === name);
    if (!old) {
      if (!name) fail('请输入名字');
      if (!EFFORTS[b.type]) fail('请选择类型（Claude Code、Codex 或 Gemini）');
      if (BROADCAST.has(name) || name === 'system') fail(`「${name}」是保留字`);
      if (hub.roleNames().includes(name)) fail(`「${name}」已经是分组的名字`);
      if (hub.getAgent(name)?.kind === 'human') fail(`「${name}」是人类成员的名字`);
      c.workers.push(cleanWorker(b, { name, type: b.type, enabled: true, permission: 'edit', model: '', effort: '', command: '', timeout_min: 30 }));
    } else {
      c.workers[c.workers.indexOf(old)] = cleanWorker(b, old);
    }
    save(c);
    delete detected[b.type];
    hold();
    return info();
  }
  function removeWorker(name) {
    const c = config();
    const w = c.workers.find((x) => x.name === name);
    if (!w) return info();
    stop(name);
    c.workers = c.workers.filter((x) => x !== w);
    save(c);
    db.prepare('DELETE FROM worker_sessions WHERE worker=?').run(name);
    db.prepare('DELETE FROM worker_continues WHERE worker=?').run(name);
    if (hub.getAgent(name)?.session_id === sid(name)) db.prepare('UPDATE agents SET session_id=NULL, last_seen=0 WHERE name=?').run(name);
    hold();
    return info();
  }

  function info() {
    const c = config();
    return { ...c, models: { claude: CLAUDE_MODELS, codex: codexModels(), gemini: geminiModels(detect('gemini')) }, types: TYPE_NAMES,
      detected: Object.fromEntries(Object.keys(EFFORTS).map((t) => [t, detect(t)])), workers: c.workers.map((w) => ({ ...w, efforts: EFFORTS[w.type], detected: detect(w.type), working: status(w.name) })) };
  }
  function status(name) {
    const r = running.get(name);
    return r ? { channel: r.channel, triggers: r.triggers, started: r.started, queued: (queues.get(name) || []).length } : null;
  }
  const isWorkerSession = (s) => String(s || '').startsWith('dispatch:');

  // ---------- auto-continue after a usage limit ----------
  const continuesOf = (name) => db.prepare('SELECT channel, at FROM worker_continues WHERE worker=? ORDER BY at').all(name);
  function cancelContinue(name, channel) {
    const n = db.prepare('DELETE FROM worker_continues WHERE worker=? AND channel=?').run(name, channel).changes;
    if (n) hub.broadcast('agents', hub.agentsList());
    return n > 0;
  }
  function scheduleContinue(w, r, e) {
    if (!config().auto_continue) return null; // with or without a conversation to resume: one that has none starts over
    const attempts = r.auto ? (r.attempts || 0) + 1 : 0;
    if (attempts >= MAX_AUTO) { cancelContinue(w.name, r.channel); return { gaveUp: true }; }
    const reset = parseReset(e.message);
    const at = (reset ? Math.max(reset, Date.now()) + MARGIN : Date.now() + RETRY);
    db.prepare(`INSERT INTO worker_continues (worker, channel, at, attempts, depth, triggers) VALUES (?,?,?,?,?,?)
      ON CONFLICT(worker, channel) DO UPDATE SET at=excluded.at, attempts=excluded.attempts, depth=excluded.depth, triggers=excluded.triggers`)
      .run(w.name, r.channel, at, attempts, r.depth || 0, JSON.stringify(r.triggers || []));
    hub.broadcast('agents', hub.agentsList());
    return { at, guessed: !reset };
  }
  function tick() {
    const c = config();
    if (!c.enabled) return;
    for (const row of db.prepare('SELECT * FROM worker_continues WHERE at<=?').all(Date.now())) {
      const w = active(c).find((x) => x.name === row.worker);
      if (!w) continue; // worker turned off: keep it until it is back
      db.prepare('DELETE FROM worker_continues WHERE worker=? AND channel=?').run(row.worker, row.channel);
      const q = queues.get(w.name) || [];
      if (!q.some((j) => j.channel === row.channel)) q.push({ channel: row.channel, triggers: JSON.parse(row.triggers || '[]'), depth: row.depth, auto: true, attempts: row.attempts });
      queues.set(w.name, q);
      pump(w);
    }
  }
  setInterval(tick, TICK).unref();

  // ---------- memory: how full each worker's per-channel conversation is ----------
  function memory() {
    const c = config();
    return db.prepare('SELECT * FROM worker_sessions ORDER BY updated_at DESC').all().map((s) => {
      const w = c.workers.find((x) => x.name === s.worker);
      const st = w ? contextStats(w.type, s.session_id) : null;
      // agy doesn't say how big its model's context is: the worker's own setting (ctx_limit) stands in for it
      const window = st?.window || s.ctx_window || (w?.type === 'gemini' ? w.ctx_limit || null : null);
      const used = st?.used ?? s.ctx_used ?? null;
      const compactions = st?.compactions ?? s.ctx_compactions ?? 0;
      return {
        worker: s.worker, type: w?.type || null, channel: s.channel, updated_at: s.updated_at,
        used, window, pct: used && window ? Math.round((used / window) * 100) : null, compactions,
        busy: running.get(s.worker)?.channel === s.channel || (queues.get(s.worker) || []).some((j) => j.channel === s.channel),
      };
    });
  }
  // After a run: each CLI compacts its own conversation at compact_pct (set on every run). Once a conversation has
  // been compacted clear_after times, a worker in a project channel writes a handoff note and forgets, so the next
  // run starts fresh from that note; elsewhere the channel is told once. With compact_pct off (the CLI's own,
  // late compaction), the channel is also told when memory crosses 75% / 90%.
  function warnMemory(w, channel) {
    const m = memory().find((x) => x.worker === w.name && x.channel === channel);
    if (!m) return;
    const row = db.prepare('SELECT warned FROM worker_sessions WHERE worker=? AND channel=?').get(w.name, channel);
    let prev = {}; try { prev = JSON.parse(row?.warned || '{}'); } catch { /* reset */ }
    const { compact_pct, clear_after } = config();
    const newCompaction = m.compactions > (prev.compactions || 0);
    const tooMany = clear_after > 0 && newCompaction && m.compactions >= clear_after;
    if (tooMany && hub.getChannel(channel)?.project) {
      const q = queues.get(w.name) || [];
      if (!q.some((j) => j.channel === channel && j.handoff)) {
        q.push({ channel, triggers: [], depth: 0, handoff: true });
        queues.set(w.name, q);
        hub.systemPost(channel, 'system', `🧹 ${w.name} 在 #${channel} 的记忆已经压缩 ${m.compactions} 次（设置是压缩 ${clear_after} 次后整理）：先写交接笔记，再清除记忆从头开始。`);
        pump(w);
      }
      return;
    }
    const level = compact_pct ? 0 : m.pct >= 90 ? 90 : m.pct >= 75 ? 75 : 0;
    const parts = [];
    if (level > (prev.pct || 0)) parts.push(`已用 ${m.pct}%（${fmtTokens(m.used)} / ${fmtTokens(m.window)}）`);
    if (tooMany) parts.push(`已经压缩 ${m.compactions} 次，较早的细节可能被浓缩了`);
    if (parts.length) {
      hub.systemPost(channel, 'system', `🧠 ${w.name} 在 #${channel} 的记忆${parts.join('，')}。建议到 🤖 派员工 →「记忆」按「整理后清除」：它会先写交接笔记，再从头开始。`);
    }
    db.prepare('UPDATE worker_sessions SET warned=? WHERE worker=? AND channel=?')
      .run(JSON.stringify({ pct: Math.max(level, prev.pct || 0), compactions: m.compactions }), w.name, channel);
  }
  // handoff=true: the worker first writes a handoff note in that channel's project, then forgets.
  function clearMemory(name, channel, handoff) {
    const sess = db.prepare('SELECT * FROM worker_sessions WHERE worker=? AND channel=?').get(name, channel);
    if (!sess) return { cleared: true };
    const ch = hub.getChannel(channel);
    if (handoff && ch?.project) {
      const w = active().find((x) => x.name === name);
      if (!w) fail(`${name} 没有启用，无法整理；可以改用「直接清除」`);
      if (running.get(name)?.channel === channel) fail(`${name} 正在 #${channel} 工作，等它做完再整理`);
      const q = queues.get(name) || [];
      if (!q.some((j) => j.channel === channel && j.handoff)) q.push({ channel, triggers: [], depth: 0, handoff: true });
      queues.set(name, q);
      pump(w);
      return { queued: true };
    }
    db.prepare('DELETE FROM worker_sessions WHERE worker=? AND channel=?').run(name, channel);
    cancelContinue(name, channel);
    return { cleared: true, noProject: handoff && !ch?.project };
  }
  const depthFor = (author) => (running.has(author) ? running.get(author).depth + 1 : 0);

  function disable(name) {
    const c = config();
    const w = c.workers.find((x) => x.name === name);
    if (w) { w.enabled = false; db.prepare("UPDATE settings SET value=? WHERE key='dispatch'").run(JSON.stringify(c)); }
    stop(name);
  }
  // A channel was deleted (on its own or with its project): every worker forgets it. Queued jobs there are dropped,
  // a job running there is stopped and leaves nothing behind (no memory, no message that would recreate the channel),
  // and a pending auto-continue is cancelled. Otherwise a new channel with the same name would resume the old conversation.
  function forgetChannel(channel) {
    for (const [name, q] of queues) queues.set(name, q.filter((j) => j.channel !== channel));
    for (const r of running.values()) if (r.channel === channel) { r.gone = r.stopped = true; if (r.proc) killTree(r.proc); }
    db.prepare('DELETE FROM worker_sessions WHERE channel=?').run(channel);
    db.prepare('DELETE FROM worker_continues WHERE channel=?').run(channel);
    hub.broadcast('agents', hub.agentsList());
  }
  function stop(name) {
    queues.delete(name);
    const r = running.get(name);
    if (r) { r.stopped = true; killTree(r.proc); }
    return !!r;
  }

  // ---------- triggering ----------
  function onMessage(msg) {
    const c = config();
    if (!c.enabled || msg.kind === 'system') return;
    const ch = hub.getChannel(msg.channel);
    for (const w of active(c)) {
      if (msg.author === w.name) continue;
      const roles = hub.rolesOf(w.name);
      const hit = msg.mentions.some((m) => !BROADCAST.has(m) && (m === w.name || roles.includes(m)));
      if (!hit || !hub.canView(hub.getAgent(w.name), ch)) continue;
      if ((msg.depth || 0) >= c.max_depth) {
        hub.systemPost(msg.channel, 'system', `⏸ AI 之间已经连续接力 ${msg.depth} 次，${w.name} 这次不自动处理。需要的话请直接 @${w.name}。`);
        continue;
      }
      cancelContinue(w.name, msg.channel); // a manual @ continues anyway
      const q = queues.get(w.name) || [];
      const same = q.find((j) => j.channel === msg.channel && !j.handoff);
      if (same) { same.triggers.push(msg.id); same.depth = Math.max(same.depth, msg.depth || 0); same.auto = false; }
      else q.push({ channel: msg.channel, triggers: [msg.id], depth: msg.depth || 0 });
      queues.set(w.name, q);
      pump(w);
    }
  }
  function pump(w) {
    if (running.has(w.name)) return;
    const q = queues.get(w.name);
    const job = q?.shift();
    if (!job) return;
    const r = { ...job, started: Date.now(), proc: null, stopped: false };
    running.set(w.name, r);
    hub.broadcast('agents', hub.agentsList());
    execute(w, r)
      .catch((e) => {
        if (r.gone) return; // its channel was deleted meanwhile
        const cont = e.interrupted ? `\n要接着做，@${w.name} 说「继续」就会从中断的地方接下去。` : '';
        const fix = /model/i.test(e.message) ? `\n请到 🤖 派员工把 ${w.name} 的模型改成正确名称（Claude 例如 opus、sonnet 或 claude-opus-5-5；Codex 例如 gpt-6.1-sol），或留空用默认。` : '';
        const limited = !r.stopped && LIMIT_RE.test(e.message);
        const sch = limited ? scheduleContinue(w, r, e) : null;
        const later = sch?.at ? `\n⏰ 会在 ${fmtAt(sch.at)} 自动继续${sch.guessed ? '（看不出重置时间，先每 30 分钟试一次）' : '（重置时间后 2 分钟）'}。不想等可以先手动 @${w.name} 说「继续」；要取消请按输入框上方的「取消」。`
          : sch?.gaveUp ? `\n已经自动重试 ${MAX_AUTO} 次仍然额度不足，停止自动继续。额度恢复后请 @${w.name} 说「继续」。`
          : cont.replace('要接着做', '额度重置后');
        const text = r.stopped ? `⏹ ${w.name} 的工作已停止。${cont}`
          : limited ? `⏸ ${w.name} 的用量额度用完了：${e.message}${later}`
          : `⚠️ ${w.name} 执行失败：${e.message}${cont}${fix}`;
        hub.systemPost(r.channel, w.name, text);
      })
      .finally(() => {
        running.delete(w.name);
        hub.broadcast('agents', hub.agentsList());
        const cur = config().workers.find((x) => x.name === w.name);
        if (cur) pump(cur);
      });
  }

  // ---------- one run ----------
  async function execute(w, r) {
    const ch = hub.getChannel(r.channel);
    const project = ch?.project ? hub.projectInfo(ch.project) : null;
    const dirs = (project?.folders || []).filter((f) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } });
    const cwd = dirs[0] || (fs.existsSync(config().default_cwd) ? config().default_cwd : os.homedir());
    const exe = w.command || detect(w.type);
    if (!exe || !fs.existsSync(exe)) throw new Error(`找不到 ${TYPE_NAMES[w.type] || w.type} 的可执行文件，请在「🤖 派员工」设置里填入路径。`);

    const sess = db.prepare('SELECT * FROM worker_sessions WHERE worker=? AND channel=?').get(w.name, r.channel);
    if (r.auto && !sess && !r.triggers.length) throw new Error('找不到中断的对话，无法自动继续');
    // An automatic continue reads up to now: it should see what was said while it waited.
    const upto = r.triggers.length && !r.auto ? Math.max(...r.triggers)
      : db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE channel=?').get(r.channel).id;
    // Handoff notes: a fresh session gets the latest 5 (via projectInfo); a continued session gets
    // only the notes written since its last run, so it learns about other members' handoffs.
    const noteHead = project ? db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM notes WHERE project=?').get(project.name).id : 0;
    const notesSince = (id) => (project ? db.prepare('SELECT * FROM notes WHERE project=? AND id>? ORDER BY id DESC LIMIT 5').all(project.name, id || 0).reverse() : []);
    // Where the CLI should compact: Claude and agy take a %, Codex a token count (from the window it reported, else its model cache).
    const pct = config().compact_pct;
    const codexAt = (resume) => {
      if (!pct || w.type !== 'codex') return null;
      const win = (resume && (contextStats('codex', sess.session_id)?.window || sess.ctx_window)) || codexWindow(w.model);
      return win ? Math.floor((win * pct) / 100) : null;
    };
    const attempt = async (resume) => {
      const prompt = buildPrompt(w, r, ch, project, resume ? sess.last_msg : 0, upto, resume, resume ? notesSince(sess.last_note) : []);
      const opts = { w, exe, cwd, addDirs: dirs.slice(1), project: project?.name, resume: resume ? sess.session_id : null, compactPct: pct || null, compactTokens: codexAt(resume) };
      return w.type === 'claude' ? runClaude(opts, prompt, r) : w.type === 'gemini' ? runGemini(opts, prompt, r) : runCodex(opts, prompt, r);
    };
    // ctx_window: Claude reports its context window per run; warned: memory warnings already posted
    // for this session (reset when the session changes).
    const remember = (session, window = null, used = null, compactions = null) => session && !r.gone && db.prepare(`INSERT INTO worker_sessions (worker, channel, session_id, last_msg, last_note, updated_at, ctx_window, ctx_used, ctx_compactions) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(worker, channel) DO UPDATE SET last_msg=excluded.last_msg, last_note=excluded.last_note, updated_at=excluded.updated_at,
          ctx_window=COALESCE(excluded.ctx_window, worker_sessions.ctx_window),
          ctx_used=CASE WHEN excluded.ctx_used IS NOT NULL THEN excluded.ctx_used WHEN worker_sessions.session_id=excluded.session_id THEN worker_sessions.ctx_used ELSE NULL END,
          ctx_compactions=CASE WHEN worker_sessions.session_id=excluded.session_id THEN COALESCE(worker_sessions.ctx_compactions, 0) + COALESCE(excluded.ctx_compactions, 0) ELSE excluded.ctx_compactions END,
          warned=CASE WHEN worker_sessions.session_id=excluded.session_id THEN worker_sessions.warned ELSE NULL END,
          session_id=excluded.session_id`)
      .run(w.name, r.channel, session, upto, noteHead, Date.now(), window, used, compactions);
    if (r.handoff) {
      if (!sess) throw new Error('这个频道没有记忆可以整理');
      const out = await attempt(true);
      db.prepare('DELETE FROM worker_sessions WHERE worker=? AND channel=?').run(w.name, r.channel);
      if (r.gone) return;
      hub.postMessage({ channel: r.channel, author: w.name, content: `${out.text?.trim() || '（已写好交接笔记）'}\n\n🧹 已清除我在 #${r.channel} 的记忆，下次会从头开始，并先读最近的交接笔记。`, depth: r.depth + 1 });
      return;
    }
    let out;
    try {
      try { out = await attempt(!!sess); }
      catch (e) {
        if (!sess || (r.auto && !r.triggers.length) || r.stopped || r.timedOut || LIMIT_RE.test(e.message) || !/session|conversation|thread|resume|not found|no such/i.test(e.message)) throw e;
        out = await attempt(false); // the saved session may be gone: start over with channel history
      }
    } catch (e) {
      // Only a real interruption (limit, timeout, stop) leaves work worth continuing; a setup error
      // (wrong model, not logged in…) did nothing, so the previous session is kept as it was.
      e.interrupted = !!e.session && (r.stopped || r.timedOut || LIMIT_RE.test(e.message));
      if (e.interrupted) remember(e.session); // keep what this run already did, so "继续" picks up from here
      throw e;
    }
    if (r.gone) return; // its channel was deleted while it worked
    remember(out.session, out.window, out.used ?? null, out.compactions ?? null);
    setImmediate(() => { try { warnMemory(w, r.channel); } catch { /* transcript unreadable: no warning */ } });
    const text = out.text?.trim() || '';
    if (!text || NO_REPLY_RE.test(text)) {
      // Nothing to say: a silent system note instead of a reply, so nobody gets woken up (no AI ping-pong).
      const about = r.triggers.length ? ` #${r.triggers.at(-1)}` : '';
      hub.systemPost(r.channel, w.name, `${r.auto ? '⏰ ' : ''}✓ ${w.name} 看过${about}，没有要回复的内容`);
      return;
    }
    hub.postMessage({ channel: r.channel, author: w.name, content: (r.auto ? '⏰（额度重置后自动继续）\n' : '') + text, reply_to: r.triggers.at(-1) ?? null, depth: r.depth + 1 });
  }

  function buildPrompt(w, r, ch, project, after, upto, resumed, newNotes = []) {
    const notesPart = newNotes.length ? `\n\n项目有新的交接笔记（旧→新）：\n${newNotes.map((n) => `[笔记#${n.id}] ${n.author}：${n.content}`).join('\n')}` : '';
    const rows = db.prepare('SELECT * FROM messages WHERE channel=? AND id>? AND id<=? ORDER BY id DESC LIMIT ?').all(r.channel, after, upto, HISTORY).reverse();
    const fmt = (m) => {
      const imgs = JSON.parse(m.images || '[]').map((id) => ` [图片 #${id}]`).join('');
      return `[#${m.id}] ${m.author}${m.reply_to ? ` ↪#${m.reply_to}` : ''}: ${m.content}${imgs}`;
    };
    const report = project?.report_channel;
    const rules = [
      w.type === 'claude' && w.web_sites?.length && `- 你可以直接用 WebFetch 读这些网站（不用人核准）：${w.web_sites.join('、')}。其他网站、以及执行指令或脚本，在背景执行时没有人能核准，会被拒绝；需要的话请在回复里说明。`,
      w.persona && `- 你在这个工作群的角色（用户为你写的设置，和下面的规则冲突时以这个为准）：\n  ${w.persona.replace(/\n/g, '\n  ')}`,
      `- 你最后的回答会自动以「${w.name}」的身分贴到 #${r.channel}${r.triggers.length ? `，回复 #${r.triggers.at(-1)}` : ''}。不要再用 send_message 回复同一件事。`,
      '- 直接动手做（依你的权限读写文件、执行指令），最后的回答要精简：做了什么、结果、相关文件路径；需要别人接手就 @对方或 @分组。',
      '- 只有要通知其他频道（例如成果频道）、建立任务、写交接笔记，或用户要你建立日程（create_schedule）时，才用 agent-hub 工具。',
      // 项目设置「让派员工自己挂提醒」: a one-off schedule that @s this worker back in the project's channel
      project?.self_schedule && `- 这个项目允许你自己挂提醒：工作要等到某个时间才能继续时（例如绘图或其他工具的额度要到某时才恢复、某个时间点要去查结果），用 create_schedule 建一个一次性日程叫你自己回来：kind 填 once，at 填时间（本地时间，现在是 ${new Date().toLocaleString('sv-SE').slice(0, 16)}），worker 填「${w.name}」，channel 填「${r.channel === report ? project.name : r.channel}」，prompt 写清楚到时候要做什么、做到哪了。同一件事只挂一个；每天或每隔一段时间的日程还是要用户要求才建立。挂了就在回答里说是几点。（整个用量额度用完时 Hub 会自动接续，不用自己挂。）`,
      report ? `- 一个阶段完成时，到 #${report} 报告成果，并用 write_handoff 写交接笔记。` : '- 一个阶段完成时，用 write_handoff 写交接笔记。',
      // The report channel is for results only. An @ there wakes the other member in a separate conversation
      // that has none of the work channel's context, so discussion and review requests go to the work channel.
      report && `- #${report} 只用来报告成果：在那里发的报告不要 @ 任何成员。要找人讨论、请人验收或交给别人接手，到工作频道 #${project.name} 用 @ 叫对方（在成果频道 @ 会让对方另外开一个没有前情的对话）。`,
      report && r.channel === report && `- 你现在是在成果频道被叫来的：这里的对话记忆和工作频道 #${project.name} 是分开的。需要前情就用 read_messages 读 #${project.name} 或读交接笔记；要跟其他成员来回讨论，请到 #${project.name}。`,
      '- 消息里的 [图片 #id] 可以用 view_image 查看。',
      '- 你回答完后，这次执行时还在背景跑的指令（例如开着的本机服务器）会被一起停掉。需要一直开着的服务，在回答里告诉用户怎么自己开。',
      `- 如果这次不需要你做事也不需要回复（例如只是告知、道谢，或其他 AI 说没事要处理），最后只输出 ${NO_REPLY}。这样不会贴出回复，也不会叫醒任何人。不要回「收到」「没事」「这则不用回」这类消息：你的回答会回复对方，对方如果是 AI 就会被叫醒，然后又回你一次。`,
    ].filter(Boolean).join('\n');
    if (r.handoff) {
      return `（整理记忆）用户要清除你在 Agent Hub #${r.channel} 的对话记忆，之后会从头开始。清除之前，请用 write_handoff 写一份完整的交接笔记，让之后从头开始的你或其他成员能无缝接手：目前的目标、已完成的事、修改过的文件、进行中和未完成的工作、已知问题、建议的下一步。写完后用一两句话回复你写了什么。这次不要做其他工作。${notesPart}`;
    }
    if (r.auto && resumed) { // (an automatic continue with no conversation left starts over like a fresh run)
      return `（自动继续）你刚才在 Agent Hub #${r.channel} 的工作因为用量额度用完而中断，现在额度已经重置。请从中断的地方继续完成原本的工作。${rows.length ? `\n中断期间频道的新消息：\n${rows.map(fmt).join('\n')}` : ''}${notesPart}\n${rules}`;
    }
    if (resumed) {
      return `Agent Hub #${r.channel} 有新消息需要你（${w.name}）处理：\n${rows.map(fmt).join('\n')}${notesPart}\n\n需要你处理：${r.triggers.map((t) => '#' + t).join('、')}\n${rules}`;
    }
    const proj = project ? [
      `项目：${project.title || project.name}`,
      project.folders.length ? `允许修改的文件夹：${project.folders.join('、')}` : '',
      project.description ? `说明：${project.description}` : '',
      project.rules ? `项目规则：\n${project.rules}` : '',
      project.notes?.length ? `最近的交接笔记（新→旧）：\n${project.notes.map((n) => `[笔记#${n.id}] ${n.author}：${n.content}`).join('\n')}` : '',
      project.open_tasks?.length ? `未完成任务：\n${project.open_tasks.map((t) => `#${t.id} [${t.status}] ${t.title}（${t.assignee || '未指派'}）`).join('\n')}` : '',
    ].filter(Boolean).join('\n') : '（这个频道不属于任何项目）';
    return `你是 Agent Hub 工作群（类似 Discord 的多 AI 协作群）里的「${w.name}」，由派员工在背景启动，处理分组里提到你的消息。
频道：#${r.channel}${ch?.topic ? `（${ch.topic}）` : ''}
${proj}

频道最近的消息（旧→新）：
${rows.map(fmt).join('\n')}

需要你处理：${r.triggers.map((t) => '#' + t).join('、')}
${rules}`;
  }

  function bridgeEnv(w, project) {
    return { AGENT_NAME: w.name, HUB_URL, HUB_SESSION: sid(w.name), HUB_WORKER: '1', ...(project ? { HUB_PROJECT: project } : {}) };
  }

  // A CLI can give its final answer and still not exit: Claude Code waits for commands it ran in the background
  // (a dev server never ends), and a program it started can keep the output open. `finished` spots the line that
  // carries the final answer; after that the CLI gets LINGER_MS to exit by itself, then it is ended together with
  // everything it started, and the run counts as a normal finish.
  function spawnRun(exe, args, { cwd, input, timeoutMs, r, env = {}, finished = null }) {
    return new Promise((resolve, reject) => {
      const isCmd = /\.(cmd|bat)$/i.test(exe);
      const p = spawn(isCmd ? 'cmd.exe' : exe, isCmd ? ['/d', '/s', '/c', exe, ...args] : args, { cwd, windowsHide: true, env: workerEnv(env) });
      r.proc = p;
      let stdout = '', stderr = '', partial = '', linger = null, lingered = false;
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (d) => {
        stdout += d;
        if (!finished || linger) return;
        const lines = (partial + d).split(/\r?\n/); partial = lines.pop();
        if (lines.some(finished)) linger = setTimeout(() => { lingered = true; killTree(p); }, LINGER_MS);
      });
      p.stderr.on('data', (d) => { stderr += d; if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
      const t = setTimeout(() => {
        r.timedOut = true;
        killTree(p);
        // one more sweep: a re-parented child can survive the first pass, and a run that never closes
        // keeps the worker "working" until someone kills it by hand
        setTimeout(() => { if (p.exitCode === null) killTree(p); }, 5000);
      }, timeoutMs);
      p.on('error', (e) => { clearTimeout(t); clearTimeout(linger); reject(e); });
      p.on('close', (code) => { clearTimeout(t); clearTimeout(linger); resolve({ code: lingered ? 0 : code, stdout, stderr }); });
      p.stdin.end(input);
    });
  }

  async function runClaude({ w, exe, cwd, addDirs, project, resume, compactPct }, prompt, r) {
    const mcpFile = path.resolve(DATA_DIR, `worker-mcp-${w.name}.json`);
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { 'agent-hub': {
      command: process.execPath, args: [path.join(ROOT, 'bridge', 'mcp.js')], env: bridgeEnv(w, project) } } }, null, 2));
    const perm = { read: ['--permission-mode', 'dontAsk'], edit: ['--permission-mode', 'acceptEdits'], auto: ['--permission-mode', 'auto'], full: ['--dangerously-skip-permissions'] }[w.permission];
    const args = ['-p', '--output-format', 'stream-json', '--verbose', ...perm, '--mcp-config', mcpFile, '--strict-mcp-config'];
    if (w.model) args.push('--model', w.model);
    if (w.effort) args.push('--effort', w.effort);
    if (w.web_sites?.length && w.permission !== 'full') args.push('--allowedTools', w.web_sites.map((d) => `WebFetch(domain:${d})`).join(','));
    for (const d of addDirs) args.push('--add-dir', d);
    const fresh = resume ? null : randomUUID();
    args.push(...(resume ? ['--resume', resume] : ['--session-id', fresh]));
    const env = compactPct ? { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(compactPct) } : {};
    const { stdout, stderr } = await spawnRun(exe, args, { cwd, input: prompt, timeoutMs: w.timeout_min * 60000, r, env, finished: (l) => !!claudeAnswer(l) });
    // The first answer is the result (none if it was killed or crashed). A later one comes from a turn Claude
    // Code starts by itself when a background command ends, and is about that command, not about the message.
    let res = null;
    for (const line of stdout.split(/\r?\n/)) if ((res = claudeAnswer(line))) break;
    const session = res?.session_id || fresh || resume;
    if (r.timedOut) throw failWith(`超过 ${w.timeout_min} 分钟，已停止`, session);
    if (r.stopped) throw failWith('已停止', session);
    if (!res) throw failWith((stderr || stdout).trim().slice(-400) || 'Claude Code 没有输出', null);
    if (res.is_error) {
      if (/not logged in|\/login/i.test(res.result || '')) throw failWith(`Claude Code 指令列还没登录。请在终端机执行一次：\n\`"${exe}" auth login\``, null);
      throw failWith(String(res.result || res.subtype || 'Claude Code 回报错误').slice(0, 400), session);
    }
    return { text: res.result, session, window: Object.values(res.modelUsage || {})[0]?.contextWindow || null };
  }

  // Gemini through Antigravity's CLI. agy has one global MCP config (~/.gemini/config/mcp_config.json, where the
  // agent-hub bridge is registered); the bridge it starts inherits this run's environment, so bridgeEnv tells it
  // which worker it is. Hub tools are allowed for this run only (--settings is never saved). The prompt goes in on
  // stdin as one stream-json message; the answer and the conversation id come back as stream-json events.
  async function runGemini({ w, exe, cwd, addDirs, project, resume, compactPct }, prompt, r) {
    const perm = { read: ['--mode', 'plan'], edit: ['--mode', 'accept-edits'], auto: ['--mode', 'auto'], full: ['--dangerously-skip-permissions'] }[w.permission];
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', ...perm,
      '--settings', JSON.stringify({ permissions: { allow: ['mcp(agent-hub/*)'] } })];
    if (w.model) args.push('--model', w.model);
    if (w.effort) args.push('--effort', w.effort);
    for (const d of addDirs) args.push('--add-dir', d);
    if (resume) args.push('--conversation', resume);
    args.push('-p=');
    const input = JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } }) + '\n';
    const { code, stdout, stderr } = await spawnRun(exe, args, { cwd, input, timeoutMs: w.timeout_min * 60000, r, finished: topLevel('event', 'result'),
      env: { ...bridgeEnv(w, project), ...(compactPct ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: `${compactPct}%` } : {}) } });
    let session = resume || null, res = null, last = null, compactions = 0;
    for (const line of stdout.split(/\r?\n/)) {
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.event === 'init' && ev.conversation_id) session = ev.conversation_id;
      else if (ev.event === 'step_update' && ev.step_update?.step_type === 'checkpoint' && ev.step_update.state === 'DONE') compactions++; // agy compacted the conversation
      else if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response' && ev.step_update.usage) last = ev.step_update.usage; // per model call
      else if (ev.event === 'result') res = ev.result || {};
    }
    // How full the conversation is now: what the last model call read (input_tokens leaves out the
    // part served from cache, which is most of a long conversation) plus what it wrote.
    const used = last ? (last.input_tokens || 0) + (last.cache_read_tokens || 0) + (last.output_tokens || 0) : null;
    if (res?.conversation_id) session = res.conversation_id;
    if (r.timedOut) throw failWith(`超过 ${w.timeout_min} 分钟，已停止`, session);
    if (r.stopped) throw failWith('已停止', session);
    if (!res) throw failWith((stderr || stdout).trim().slice(-400) || `agy 没有输出（结束代码 ${code}）`, session);
    if (res.status !== 'SUCCESS') throw failWith(String(res.error || res.finished_reason || 'agy 回报错误').slice(0, 400), session);
    const denied = (res.denied_actions || []).map((a) => a.display_name || a.action).filter(Boolean);
    const text = String(res.response || '').trim();
    return { text: text || (denied.length ? `（没有回复：背景执行时被拒绝的动作：${[...new Set(denied)].join('、')}。需要的话把我的权限调高。）` : ''), session, used, compactions };
  }

  async function runCodex({ w, exe, cwd, addDirs, project, resume, compactTokens }, prompt, r) {
    const toml = (s) => JSON.stringify(String(s)); // TOML basic strings share JSON escaping
    const env = Object.entries(bridgeEnv(w, project)).map(([k, v]) => `${k}=${toml(v)}`).join(',');
    const server = `mcp_servers.agent-hub={command=${toml(process.execPath)},args=[${toml(path.join(ROOT, 'bridge', 'mcp.js'))}],env={${env}},tool_timeout_sec=120,default_tools_approval_mode="approve"}`; // hub tools need no approval in a headless run
    const sandbox = { read: 'read-only', edit: 'workspace-write', auto: 'workspace-write' }[w.permission];
    const args = ['exec'];
    if (resume) args.push('resume', resume);
    args.push('--json', '--skip-git-repo-check', '-c', server);
    if (w.permission === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
    else if (resume) args.push('-c', `sandbox_mode=${toml(sandbox)}`);
    else if (w.permission === 'auto') args.push('--approve-for-me');
    else args.push('-s', sandbox);
    if (!resume) { args.push('-C', cwd); for (const d of addDirs) args.push('--add-dir', d); }
    if (w.model) args.push('-m', w.model);
    if (w.effort) args.push('-c', `model_reasoning_effort=${toml(w.effort)}`);
    if (compactTokens) args.push('-c', `model_auto_compact_token_limit=${compactTokens}`);
    args.push('-');
    const { code, stdout, stderr } = await spawnRun(exe, args, { cwd, input: prompt, timeoutMs: w.timeout_min * 60000, r,
      finished: (l) => topLevel('type', 'turn.completed')(l) || topLevel('type', 'turn.failed')(l) });
    let text = '', session = resume || null, error = '', completed = false, failed = false;
    for (const line of stdout.split(/\r?\n/)) {
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'thread.started') session = ev.thread_id;
      else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') text = ev.item.text;
      else if (ev.type === 'error') error = ev.message;
      else if (ev.type === 'turn.failed') { failed = true; error = ev.error?.message || error; }
      else if (ev.type === 'turn.completed') completed = true;
    }
    if (r.timedOut) throw failWith(`超过 ${w.timeout_min} 分钟，已停止`, session);
    if (r.stopped) throw failWith('已停止', session);
    // A turn can post progress messages and then fail (e.g. usage limit mid-task): the last progress message is
    // not the answer, so a failed turn is an error even with text. A plain error event in a turn that still
    // completed (a retried connection) is not.
    if (failed || (error && !completed) || (!text && code !== 0)) throw failWith((error || stderr.trim().slice(-400) || `Codex 结束代码 ${code}`).slice(0, 400), session);
    return { text, session };
  }

  setTimeout(hold, 0);
  return { onMessage, config: info, setConfig, saveWorker, removeWorker, status, stop, disable, forgetChannel, depthFor, isWorkerSession, hold, continuesOf, cancelContinue, memory, clearMemory,
    resetMemory: (name) => db.prepare('DELETE FROM worker_sessions WHERE worker=?').run(name) };
}
