// Agent Hub — a Discord-style workspace where AI agents (Claude Code, Codex, ...) and humans talk.
// Zero dependencies: Node >= 22.13 (node:sqlite, node:http).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createDispatcher } from './lib/dispatcher.js';
import { createScheduler } from './lib/scheduler.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.HUB_PORT || 7420);
const HOST = process.env.HUB_HOST || '127.0.0.1';
const DATA_DIR = process.env.HUB_DATA || path.join(ROOT, 'data');
// Single-instance lock, BEFORE the database is opened: two hubs on the same SQLite block each other inside
// DatabaseSync (WAL write lock) and the process just sits there — the EADDRINUSE guard below never gets reached.
// A stale lock (the pid inside is gone) is taken over.
{
  const lockFile = path.join(DATA_DIR, '.hub.lock');
  let holder = 0;
  try { holder = Number(fs.readFileSync(lockFile, 'utf8').trim()) || 0; } catch { /* no lock yet */ }
  if (holder && holder !== process.pid) {
    let alive = false;
    try { process.kill(holder, 0); alive = true; } catch { alive = false; }
    if (alive) { console.error(`Agent Hub is already running (pid ${holder}); this instance exits before touching the database.`); process.exit(0); }
  }
  try { fs.writeFileSync(lockFile, String(process.pid)); } catch { /* read-only dir: run without the lock */ }
  const drop = () => { try { if (fs.readFileSync(lockFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockFile); } catch { /* already gone */ } };
  process.on('exit', drop);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { drop(); process.exit(0); });
}

const ONLINE_MS = 90_000;
const BROADCAST = new Set(['all', 'everyone', 'here']);
const ALL_AI_RULE = '@allai'; // reserved group rule: every non-human member (never system)
const TASK_STATUS = ['open', 'in_progress', 'blocked', 'review', 'done'];

// ---------- database ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'hub.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS channels (
    name TEXT PRIMARY KEY, topic TEXT DEFAULT '', created_by TEXT, created_at INTEGER);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, author TEXT NOT NULL,
    content TEXT NOT NULL, reply_to INTEGER, mentions TEXT DEFAULT ',', kind TEXT DEFAULT 'chat',
    created_at INTEGER);
  CREATE INDEX IF NOT EXISTS idx_msg_channel ON messages(channel, id);
  CREATE TABLE IF NOT EXISTS agents (
    name TEXT PRIMARY KEY, kind TEXT DEFAULT 'agent', status TEXT DEFAULT '',
    last_seen INTEGER, inbox_cursor INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT DEFAULT '',
    channel TEXT DEFAULT 'general', assignee TEXT, status TEXT DEFAULT 'open',
    created_by TEXT, created_at INTEGER, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS projects (
    name TEXT PRIMARY KEY, title TEXT DEFAULT '', folders TEXT DEFAULT '[]', description TEXT DEFAULT '',
    rules TEXT DEFAULT '', created_at INTEGER, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, author TEXT, content TEXT, created_at INTEGER);
  CREATE TABLE IF NOT EXISTS roles (
    name TEXT PRIMARY KEY, color TEXT DEFAULT '#5865f2', members TEXT DEFAULT '[]', created_at INTEGER);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
  -- Display profile set by the human: key = 'member:<name>' or 'type:<base>' (member overrides type)
  CREATE TABLE IF NOT EXISTS profiles (
    key TEXT PRIMARY KEY, label TEXT, avatar BLOB, avatar_type TEXT, updated_at INTEGER);
  -- Conversations the human removed from the member list. key = session_id, or 'name:<name>' for old bridges without one.
  CREATE TABLE IF NOT EXISTS kicked (key TEXT PRIMARY KEY, name TEXT, at INTEGER);
  -- Images posted in messages (messages.images holds a JSON array of these ids)
  CREATE TABLE IF NOT EXISTS images (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, data BLOB, created_at INTEGER);
  -- Web sign-in accounts. Users and roles are separate: a user holds a role name (admin / visitor).
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'visitor', created_at INTEGER, member TEXT);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER, expires_at INTEGER);
`);
db.prepare('DELETE FROM kicked WHERE at < ?').run(Date.now() - 30 * 86400_000);
const KICKED_MSG = '这个对话已被用户从 Agent Hub 成员列表移除，不能再使用 agent-hub 工具。请告诉用户；如果要重新加入，请用户开一个新对话。';
const isKicked = (key) => !!key && !!db.prepare('SELECT 1 FROM kicked WHERE key=?').get(key);
function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('channels', 'project', 'TEXT');
addColumn('channels', 'roles', "TEXT DEFAULT '[]'");
addColumn('tasks', 'project', 'TEXT');
addColumn('agents', 'base', 'TEXT');
addColumn('agents', 'session_id', 'TEXT');
addColumn('agents', 'project', 'TEXT');
addColumn('messages', 'images', "TEXT DEFAULT '[]'");
addColumn('notes', 'edited_at', 'INTEGER');
addColumn('messages', 'depth', 'INTEGER DEFAULT 0'); // how many AI-to-AI hops led to this message (dispatcher loop guard)
addColumn('projects', 'roles', "TEXT DEFAULT '[]'"); // roles that can see the project's channels (synced to #name and #name-成果)
addColumn('channels', 'archived', 'INTEGER'); // when it was archived: messages kept read-only, workers forgot it; NULL = in use
addColumn('projects', 'archived', 'INTEGER');
const hadOffice = db.prepare('PRAGMA table_info(projects)').all().some((c) => c.name === 'office');
addColumn('projects', 'office', 'INTEGER DEFAULT 0'); // 1 = the project has its own room in the office; else only channels
if (!hadOffice) db.exec('UPDATE projects SET office=1'); // projects from before this choice keep the room they had
addColumn('projects', 'category', "TEXT DEFAULT ''"); // 大项目: projects with the same category sit together in the sidebar ('' = none)
addColumn('projects', 'self_schedule', 'INTEGER DEFAULT 0'); // 1 = its workers may set one-off reminders for themselves (create_schedule)
addColumn('projects', 'visibility', "TEXT DEFAULT 'internal'"); // 'public' = visitors may see it; 'internal' = admins only
addColumn('images', 'channel', "TEXT"); // where the picture was posted: visitors only open pictures of channels they may see
let dispatcher = null; // created at the bottom, once every helper exists
let scheduler = null;  // likewise (lib/scheduler.js)
db.exec(`UPDATE agents SET base = name WHERE base IS NULL; UPDATE channels SET roles = '[]' WHERE roles IS NULL; UPDATE projects SET roles = '[]' WHERE roles IS NULL;`);
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('allow_rename', 'true')").run();
const SCHEDULE_CHANNEL = '日程'; // where schedules run by default, and where every schedule run and result is logged
for (const [name, topic] of [['general', '大家的公共频道'], ['tasks', '任务指派与进度回报'], [SCHEDULE_CHANNEL, '⏰ 日程发出的工作和结果；在其他频道执行的日程，结果也会记在这里']]) {
  db.prepare("INSERT OR IGNORE INTO channels (name, topic, created_by, created_at, roles) VALUES (?,?,?,?, '[]')").run(name, topic, 'system', Date.now());
}

// ---------- helpers ----------
const now = () => Date.now();
const normName = (s) => String(s ?? '').trim().toLowerCase().replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const J = (s, d = []) => { try { return JSON.parse(s ?? ''); } catch { return d; } };
const normPath = (p) => String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
// ---------- web accounts (users, roles, sessions) ----------
// The administrator is one fixed account, never written into the code or the repo. Set it with
//   HUB_ADMIN_ACCOUNT + HUB_ADMIN_PASSWORD (first start only), or create it once with
//   node server.js admin set <account> <password>   (password stays out of the chat channel).
// Otherwise the first account to register becomes the administrator.
const ACCOUNT_RE = /^[a-z0-9_.@+-]{2,64}$/;
const SESSION_MS = 30 * 86400_000;
const PWD_SCHEME = 'scrypt';
function normAccount(s) { return String(s ?? '').trim().toLowerCase(); }
function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return `${PWD_SCHEME}$${salt}$${hash}`;
}
function checkPassword(pwd, stored) {
  const [scheme, salt, hash] = String(stored || '').split('$');
  if (scheme !== PWD_SCHEME || !salt || !hash) return false;
  const want = Buffer.from(hash, 'hex');
  const got = crypto.scryptSync(String(pwd), salt, want.length);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const publicUser = (u) => (u ? { id: u.id, account: u.account, role: u.role, member: u.member || u.account, created_at: u.created_at } : null);
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
function setCookie(res, name, value, maxAge) {
  if (!res || typeof res.setHeader !== 'function') throw httpError(500, 'no response available for the session cookie');
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? [].concat(prev) : [];
  list.push(`${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
  res.setHeader('Set-Cookie', list);
}
function currentUser(req) {
  const token = readCookie(req, 'hub_session');
  if (!token) return null;
  const row = db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').get(hashToken(token), now());
  return row || null;
}
// Who a request speaks as (#100).
//   web: a browser page with no session is a visitor. It either reports an Origin pointing at this hub, or no hub client
//        header. An EventSource cannot carry Origin, and a page that calls the hub through a local proxy sends
//        Host 127.0.0.1:PORT just like the ordinary page, so Host alone says nothing about the caller.
//   automation: MCP bridges and CLI tools (X-Hub-Client) keep working unsigned, exactly as before accounts existed.
//   /api/auth/* stays open: registering is how a browser gets a session in the first place.
const localHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
const fromWebPage = (req) => {
  if (req.headers['x-hub-client']) return false; // MCP bridge / CLI: never a web visitor, even through a local proxy
  const origin = String(req.headers.origin || '').toLowerCase();
  if (origin) {
    const self = String(req.headers.host || '').toLowerCase();
    return origin === `http://${self}` || origin === `https://${self}` || localHosts.has(origin.replace(/^https?:\/\//, ''));
  }
  return true; // a page fetch without Origin (same-origin GET), an EventSource, or a page behind a local proxy
};
function requestUser(req, url) {
  return currentUser(req) || (fromWebPage(req) ? VISITOR : null);
}
// 401 means "sign in to write", which the web page uses to open its login card. A visitor session gets 403 instead.
const notSignedIn = () => httpError(401, 'not signed in: sign in with an administrator account');
// Sign-in routes are dispatched with (req, res) so their Set-Cookie lands on that request's own response.
function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const at = now();
  db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(at);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)').run(hashToken(token), userId, at, at + SESSION_MS);
  setCookie(res, 'hub_session', token, SESSION_MS / 1000);
}
function ensureAdminAccount(account, pwd) {
  const acc = normAccount(account);
  if (!ACCOUNT_RE.test(acc)) throw httpError(400, 'account must be 2-64 chars: a-z 0-9 _ . @ + -');
  if (String(pwd || '').length < 8) throw httpError(400, 'password must be at least 8 chars');
  if (db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) throw httpError(409, 'an administrator already exists');
  if (db.prepare('SELECT 1 FROM users WHERE account=?').get(acc)) throw httpError(409, 'account already exists');
  db.prepare('INSERT INTO users (account, password_hash, role, created_at, member) VALUES (?,?,?,?,?)').run(acc, hashPassword(pwd), 'admin', now(), acc);
  return db.prepare('SELECT * FROM users WHERE account=?').get(acc);
}
function requireUser(req) {
  const u = currentUser(req);
  if (!u) throw httpError(401, 'not signed in');
  return u;
}
function requireAdmin(req) {
  const u = requireUser(req);
  if (u.role !== 'admin') throw httpError(403, 'administrator only');
  return u;
}
// Web accounts are checked by role; callers without a session (agents, the local hub, MCP bridges) keep the
// open behaviour they had before accounts existed.
// Signed-in visitors only see public projects. Without a signed-in user (agents, the local hub itself),
// nothing changes: role filtering of channels stays exactly as before.
const isVisitor = (u) => !!u && u.role !== 'admin';
const VISITOR = { id: null, account: '', role: 'visitor', member: null, web: true }; // a web page with no session, see requestUser
// Write routes: administrators only. A web page without a session is told to sign in (401); a signed-in visitor is refused (403);
// automation (X-Hub-Client, or non-page requests) keeps the way it worked before accounts existed.
function requireWriter(req) {
  const u = req.user !== undefined ? req.user : currentUser(req);
  if (!u) return; // automation: bridges and CLI tools without a web session keep the access they had before accounts
  if (!u.id) throw notSignedIn(); // a web page without a session: 401 opens the login card
  if (u.role !== 'admin') throw httpError(403, 'administrator only');
}
// A project without a visibility (one created before the column existed) counts as internal: old projects stay private (#90).
const userCanViewProject = (u, project) => !!project && (!isVisitor(u) || project.visibility === 'public');
function canUserViewChannel(u, name) {
  const ch = getChannel(name);
  if (!ch) return false;
  // callers without an identity (agents, bridges, the local hub) keep the access they had before accounts
  if (!u) return canView(null, ch);
  if (ch.project) { const p = getProject(ch.project); if (!userCanViewProject(u, p)) return false; }
  // a visitor may read a channel when it is not limited to groups, or when the signed-in member is in one of them
  if (isVisitor(u)) return !ch.roles.length || (getAgent(u.member || u.account) && canView(getAgent(u.member || u.account), ch));
  return canView(getAgent(u.member || u.account), ch);
}
function channelsFor(u) {
  return channelsList().filter((c) => !isVisitor(u) || !c.project || userCanViewProject(u, getProject(c.project)));
}

function getSettings() {
  const o = {};
  for (const r of db.prepare("SELECT key, value FROM settings WHERE key != 'base_layout'").all()) o[r.key] = J(r.value, r.value);
  return o;
}
// The office "base": which floor / column / width each room takes. Shared by every window (desktop app, browser).
function getBaseLayout() {
  const r = db.prepare("SELECT value FROM settings WHERE key='base_layout'").get();
  return r ? J(r.value, null) : null;
}
// The office (public/office.js): which desk is whose, each member's look, and the wanderers.
const OFFICE_DESKS = 10;
function cleanBaseLayout(b) {
  // desks: member name -> desk number (0 .. OFFICE_DESKS - 1), one member per desk
  const desks = {}, taken = new Set();
  for (const [n, v] of Object.entries(b?.desks && typeof b.desks === 'object' ? b.desks : {}).slice(0, 300)) {
    const i = Math.floor(Number(v));
    if (typeof n !== 'string' || !n || n.length > 60 || !(i >= 0 && i < OFFICE_DESKS) || taken.has(i)) continue;
    taken.add(i); desks[n] = i;
  }
  // which chibi each member looks like in the office (member name -> art set character key)
  const looks = {};
  for (const [n, k] of Object.entries(b?.looks && typeof b.looks === 'object' ? b.looks : {}).slice(0, 300))
    if (typeof n === 'string' && n.length <= 60 && typeof k === 'string' && /^[\w.-]{1,40}$/.test(k)) looks[n] = k;
  // wanderers: office extras with no member behind them (id, a name you pick, which chibi they look like)
  const npcs = (Array.isArray(b?.npcs) ? b.npcs : []).slice(0, 10)
    .filter((n) => typeof n?.id === 'string' && /^[\w-]{1,20}$/.test(n.id) && typeof n.name === 'string' && n.name.trim())
    .map((n) => ({ id: n.id, name: n.name.trim().slice(0, 20), look: typeof n.look === 'string' && /^[\w.-]{1,40}$/.test(n.look) ? n.look : '' }));
  const out = { desks, looks };
  if (Array.isArray(b?.npcs)) out.npcs = npcs; // left out until a window first adds them, so an empty list stays empty
  if (b?.showNpcs === false) out.showNpcs = false; // hide the two wanderers room-wide; absent means shown
  return out;
}

// ---------- roles ----------
const globRe = (p) => new RegExp('^' + String(p).toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'u');
function allRoles() {
  return db.prepare('SELECT * FROM roles ORDER BY created_at').all().map((r) => ({ ...r, members: J(r.members) }));
}
function rolesOf(name, roles = allRoles(), kind) {
  const wantsAI = name !== 'system' && roles.some((r) => r.members.includes(ALL_AI_RULE));
  let isAI = false;
  if (wantsAI) {
    const k = kind !== undefined ? kind : getAgent(name)?.kind;
    isAI = !!k && k !== 'human';
  }
  return roles.filter((r) => r.members.some((p) => (p === ALL_AI_RULE ? isAI : globRe(p).test(name)))).map((r) => r.name);
}

// ---------- agents & sessions ----------
const getAgent = (name) => db.prepare('SELECT * FROM agents WHERE name=?').get(name);
const isOnline = (a) => !!a && now() - (a.last_seen || 0) < ONLINE_MS;
const headId = () => db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM messages').get().id;

// ---------- profiles (label + avatar, display only; never used for routing or permissions) ----------
function profilesMap() {
  const m = new Map();
  for (const p of db.prepare('SELECT key, label, avatar IS NOT NULL AS has_avatar, updated_at FROM profiles').all()) m.set(p.key, p);
  return m;
}
function resolveProfile(a, pm = profilesMap()) {
  const mem = pm.get(`member:${a.name}`);
  const typ = a.kind === 'human' ? null : pm.get(`type:${a.base || a.name}`);
  const av = mem?.has_avatar ? mem : typ?.has_avatar ? typ : null;
  return {
    label: mem?.label || typ?.label || null,
    avatar: av ? `/api/avatar?key=${encodeURIComponent(av.key)}&v=${av.updated_at}` : null,
  };
}
function agentsList() {
  const roles = allRoles();
  const pm = profilesMap();
  return db.prepare('SELECT name, base, kind, status, project, last_seen, session_id FROM agents ORDER BY name').all()
    .map(({ session_id, ...a }) => ({
      ...a, online: isOnline(a), roles: rolesOf(a.name, roles, a.kind), ...resolveProfile(a, pm),
      worker: String(session_id || '').startsWith('dispatch:'), working: dispatcher?.status(a.name) || null,
      continues: String(session_id || '').startsWith('dispatch:') ? dispatcher?.continuesOf(a.name) || [] : [],
    }));
}
function parseDataUrl(s, what = "头像", max = 512 * 1024) {
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(s || ''));
  if (!m) throw httpError(400, `${what}必须是 PNG / JPEG / WebP / GIF 图片`);
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > max) throw httpError(413, `${what}太大（上限 ${max >= 1048576 ? max / 1048576 + 'MB' : max / 1024 + 'KB'}）`);
  return { type: m[1], buf };
}
const MAX_IMAGES = 6, MAX_IMAGE_BYTES = 10 * 1024 * 1024;
function touchAgent(name, kind, status) {
  if (!name) return;
  if (getAgent(name)) {
    db.prepare('UPDATE agents SET last_seen=?, kind=COALESCE(?, kind), status=COALESCE(?, status) WHERE name=?')
      .run(now(), kind ?? null, status ?? null, name);
  } else {
    // A removed conversation that is still running must not come back just by reading or posting.
    if (kind !== 'human' && db.prepare('SELECT 1 FROM kicked WHERE name=?').get(name)) throw httpError(403, KICKED_MSG);
    // New members start with an empty inbox at the current head, so they aren't flooded with history.
    db.prepare('INSERT INTO agents (name, base, kind, status, last_seen, inbox_cursor) VALUES (?,?,?,?,?,?)')
      .run(name, name, kind || 'agent', status || '', now(), headId());
  }
  broadcast('agents', agentsList());
}
// Each agent conversation (MCP bridge process) is a session. Sessions sharing a base name get claude, claude-2, ...
function claimName(base, sid) {
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    const a = getAgent(name);
    if (!a || !isOnline(a) || (sid && a.session_id === sid)) return name;
  }
}
function joinSession({ base, kind, session_id }) {
  if (isKicked(session_id)) throw httpError(403, KICKED_MSG);
  base = normName(base) || 'agent';
  const name = claimName(base, session_id);
  db.prepare('DELETE FROM kicked WHERE key=?').run('name:' + name);
  if (getAgent(name)) {
    db.prepare("UPDATE agents SET base=?, kind=?, session_id=?, last_seen=?, status='', project=NULL WHERE name=?")
      .run(base, kind || 'agent', session_id || null, now(), name);
  } else {
    db.prepare("INSERT INTO agents (name, base, kind, status, last_seen, inbox_cursor, session_id) VALUES (?,?,?,'',?,?,?)")
      .run(name, base, kind || 'agent', now(), headId(), session_id || null);
  }
  return name;
}

// ---------- channels & permissions ----------
function getChannel(name) {
  const c = db.prepare('SELECT * FROM channels WHERE name=?').get(name);
  return c && { ...c, roles: J(c.roles) };
}
// Each channel also carries its newest message (author, start of the text, time) for the web page's conversation list.
function channelsList() {
  return db.prepare(`SELECT c.*, lm.id AS last_id, lm.author AS last_author, substr(lm.content, 1, 160) AS last_text, lm.images AS last_images, lm.created_at AS last_at
    FROM channels c LEFT JOIN messages lm ON lm.id = (SELECT MAX(id) FROM messages m WHERE m.channel = c.name) ORDER BY c.created_at`)
    .all().map(({ last_images, ...c }) => ({ ...c, roles: J(c.roles), last_text: c.last_text || (J(last_images)?.length ? '[图片]' : c.last_text) }));
}
// Humans see everything; agents need one of the channel's roles when the channel is restricted.
function canView(agent, ch, myRoles) {
  if (!ch || !ch.roles.length) return true;
  if (!agent) return false;
  if (agent.kind === 'human') return true;
  const mine = myRoles || rolesOf(agent.name, undefined, agent.kind);
  return ch.roles.some((r) => mine.includes(r));
}
function ensureChannel(name, by, project = null) {
  const ch = normName(name);
  if (!ch) throw httpError(400, 'channel name required');
  // A new channel inside a project starts with the project's roles.
  const roles = JSON.stringify((project && getProject(project)?.roles) || []);
  const r = db.prepare('INSERT OR IGNORE INTO channels (name, topic, created_by, created_at, project, roles) VALUES (?,?,?,?,?,?)')
    .run(ch, '', by || 'system', now(), project, roles);
  if (r.changes) broadcastChannels();
  return ch;
}

// Deletes a channel with its messages and their images.
function deleteChannel(name) {
  for (const { images } of db.prepare("SELECT images FROM messages WHERE channel=? AND images != '[]'").all(name)) {
    for (const id of J(images)) db.prepare('DELETE FROM images WHERE id=?').run(id);
  }
  db.prepare('DELETE FROM messages WHERE channel=?').run(name);
  db.prepare('DELETE FROM channels WHERE name=?').run(name);
  db.prepare('DELETE FROM tasks WHERE channel=?').run(name);
  dispatcher?.forgetChannel(name); // workers' memory of it, queued jobs, pending auto-continues
  for (const w of [...waiters]) if (w.channel === name) w.resolve();
  // its schedules go too: left behind, they would come back to life in a new channel with the same name
  const gone = db.prepare('SELECT name FROM schedules WHERE channel=?').all(name);
  if (gone.length) {
    db.prepare('DELETE FROM schedules WHERE channel=?').run(name);
    systemPost(SCHEDULE_CHANNEL, 'system', `🗑 #${name} 删除了，在那里执行的日程也一起删除：${gone.map((g) => `「${g.name}」`).join('、')}`);
    if (scheduler) broadcast('schedules', scheduler.list());
  }
}
// A deleted project's office room (its spot and furniture) is dropped, so a new project with the same name starts empty.
function dropProjectRooms(names) {
  const layout = getBaseLayout();
  if (!layout?.rooms) return;
  const keys = names.map((n) => 'p:' + n).filter((k) => k in layout.rooms);
  if (!keys.length) return;
  for (const k of keys) delete layout.rooms[k];
  db.prepare("UPDATE settings SET value=? WHERE key='base_layout'").run(JSON.stringify(layout));
  broadcast('base_layout', layout);
}
const PROTECTED_CHANNELS = new Set(['general', SCHEDULE_CHANNEL]);
// Archiving keeps a channel's messages (read-only) and stops everything that would carry on there:
// every worker forgets it (memory, queued jobs, auto-continues; a job running there is stopped) and its schedules pause.
function setChannelArchived(name, on, by) {
  const c = getChannel(name);
  if (!c) throw httpError(404, `找不到频道 #${name}`);
  if (on && PROTECTED_CHANNELS.has(name)) throw httpError(400, `#${name} 是默认频道，不能归档`);
  if (!!c.archived === on) return false;
  if (on) {
    systemPost(name, by || 'system', `📦 #${name} 已归档：消息都保留（唯读），派员工在这里的记忆已清除；取消归档后会从头开始。`);
    dispatcher?.forgetChannel(name);
    const paused = db.prepare('SELECT name FROM schedules WHERE channel=? AND enabled=1').all(name);
    db.prepare('UPDATE schedules SET enabled=0, next_run=NULL WHERE channel=? AND enabled=1').run(name);
    db.prepare('UPDATE channels SET archived=? WHERE name=?').run(now(), name);
    for (const w of [...waiters]) if (w.channel === name) w.resolve();
    if (paused.length) {
      systemPost(SCHEDULE_CHANNEL, 'system', `⏸ #${name} 归档了，在那里执行的日程已停用：${paused.map((p) => `「${p.name}」`).join('、')}`);
      broadcast('schedules', scheduler.list());
    }
  } else {
    db.prepare('UPDATE channels SET archived=NULL WHERE name=?').run(name);
    systemPost(name, by || 'system', `📤 #${name} 取消归档了，可以继续使用。`);
  }
  return true;
}
// Each project gets a work channel (<name>) and a report channel (<name>-成果) for stage results and handoffs.
const reportName = (project) => normName(`${project}-成果`);
const reportChannelOf = (project) => {
  const ch = getChannel(reportName(project));
  return ch && ch.project === project ? ch.name : null;
};

// ---------- projects ----------
const cleanCategory = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
function getProject(name) {
  const p = db.prepare('SELECT * FROM projects WHERE name=?').get(name);
  return p && { ...p, folders: J(p.folders), roles: J(p.roles) };
}
const projectsList = () => db.prepare('SELECT * FROM projects ORDER BY created_at').all().map((p) => ({ ...p, folders: J(p.folders), roles: J(p.roles) }));
function matchProject(cwds) {
  let best = null; let len = -1;
  for (const p of projectsList()) {
    if (p.archived) continue;
    for (const f of p.folders) {
      const nf = normPath(f);
      if (!nf) continue;
      for (const c of cwds || []) {
        const nc = normPath(c);
        if ((nc === nf || nc.startsWith(nf + '/')) && nf.length > len) { best = p.name; len = nf.length; }
      }
    }
  }
  return best;
}
function projectInfo(name, u) {
  const p = getProject(name);
  if (!p) return null;
  return {
    ...p,
    channels: db.prepare('SELECT name FROM channels WHERE project=? ORDER BY created_at').all(name).map((c) => c.name),
    report_channel: reportChannelOf(name),
    open_tasks: db.prepare("SELECT * FROM tasks WHERE project=? AND status != 'done' ORDER BY id").all(name),
    notes: db.prepare('SELECT * FROM notes WHERE project=? ORDER BY id DESC LIMIT 5').all(name),
  };
}

// ---------- messages & mentions ----------
function parseMentions(content) {
  const set = new Set();
  for (const m of String(content).matchAll(/@([\p{L}\p{N}_.-]+)/gu)) set.add(m[1].toLowerCase().replace(/[.]+$/, ''));
  return set;
}
const rowToMsg = (r) => r && { ...r, mentions: r.mentions.split(',').filter(Boolean), images: J(r.images) };
// @name, @base (e.g. @claude reaches claude, claude-2...), @role, @all
function mentionsAgent(a, m, myRoles) {
  return m.author !== a.name && m.mentions.some((t) => BROADCAST.has(t) || t === a.name || t === a.base || myRoles.includes(t));
}
function inboxFor(name, afterId) {
  const a = getAgent(name);
  if (!a) return { items: [], scannedTo: afterId };
  const myRoles = rolesOf(name);
  const visible = new Map();
  const rows = db.prepare("SELECT * FROM messages WHERE id > ? AND author != ? AND mentions != ',' ORDER BY id LIMIT 500").all(afterId, name).map(rowToMsg);
  const items = [];
  for (const m of rows) {
    if (!visible.has(m.channel)) visible.set(m.channel, canView(a, getChannel(m.channel), myRoles));
    if (visible.get(m.channel) && mentionsAgent(a, m, myRoles)) items.push(m);
    if (items.length >= 100) break;
  }
  return { items, scannedTo: items.length >= 100 ? items.at(-1).id : (rows.at(-1)?.id ?? afterId) };
}
function postMessage({ channel, author, content, reply_to, kind, images, depth }) {
  author = normName(author);
  if (!author) throw httpError(400, 'author required');
  const list = Array.isArray(images) ? images : [];
  if (list.length > MAX_IMAGES) throw httpError(400, `一则消息最多 ${MAX_IMAGES} 张图片`);
  const imgs = list.map((d) => parseDataUrl(d, '图片', MAX_IMAGE_BYTES));
  content = String(content ?? '');
  if (!content.trim() && !imgs.length) throw httpError(400, 'content required');
  const ch = ensureChannel(channel || 'general', author);
  if (getChannel(ch).archived) {
    if (kind === 'system') return null;
    throw httpError(403, `#${ch} 已归档（唯读），不能再发消息；要继续用请用户先取消归档`);
  }
    // images remember their channel, so a visitor cannot open an internal project's attachment by id (#90: 404)
    const imageIds = imgs.map(({ type, buf }) => Number(db.prepare('INSERT INTO images (type, channel, data, created_at) VALUES (?,?,?,?)').run(type, ch, buf, now()).lastInsertRowid));
  const mentions = parseMentions(content);
  if (reply_to) {
    const parent = db.prepare('SELECT author FROM messages WHERE id=?').get(Number(reply_to));
    if (parent && parent.author !== author) mentions.add(parent.author); // replying notifies the parent author
  }
  const mentionStr = ',' + [...mentions].join(',') + (mentions.size ? ',' : '');
  const hops = Number.isInteger(depth) ? depth : (dispatcher?.depthFor(author) ?? 0);
  const r = db.prepare('INSERT INTO messages (channel, author, content, reply_to, mentions, kind, created_at, images, depth) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(ch, author, content, reply_to ? Number(reply_to) : null, mentionStr, kind || 'chat', now(), JSON.stringify(imageIds), hops);
  const msg = rowToMsg(db.prepare('SELECT * FROM messages WHERE id=?').get(Number(r.lastInsertRowid)));
  broadcast('message', msg, (c) => !isVisitor(c) || canUserViewChannel(c, msg.channel)); // an internal project's messages never reach a visitor's page
  wakeWaiters(msg);
  setImmediate(() => { try { dispatcher?.onMessage(msg); } catch (e) { console.error('dispatch', e); } });
  if (reply_to && kind !== 'system') logScheduleResult(msg);
  if (kind !== 'system') noteUnreachable(msg);
  return msg;
}
// An @name whose member can't see the channel (it is limited to roles that member doesn't have) reaches nobody:
// no inbox, no worker run. Say so right under the message, so nobody waits for an answer that can't come.
function noteUnreachable(msg) {
  const ch = getChannel(msg.channel);
  if (!ch?.roles.length) return;
  const out = msg.mentions.filter((t) => t !== msg.author && !BROADCAST.has(t)).map(getAgent).filter((a) => a && !canView(a, ch));
  if (!out.length) return;
  const who = out.map((a) => a.name).join('、');
  systemPost(msg.channel, 'system', `🚫 ${who} 看不到 #${msg.channel}（只开放给分组：${ch.roles.join('、')}），所以不会收到 #${msg.id}。需要${out.length > 1 ? '他们' : '对方'}的话，请用户把${out.length > 1 ? '他们' : '对方'}加进其中一个分组。`);
}
// A reply to a schedule's job in some other channel is copied (shortened) into #日程, so that channel shows every result.
function logScheduleResult(msg) {
  const parent = db.prepare('SELECT channel, kind, content FROM messages WHERE id=?').get(msg.reply_to);
  if (!parent || parent.kind !== 'schedule' || parent.channel === SCHEDULE_CHANNEL || msg.channel === SCHEDULE_CHANNEL) return;
  const name = /⏰ 日程「(.+?)」/.exec(parent.content)?.[1] || '日程';
  const text = msg.content.length > 400 ? msg.content.slice(0, 400) + '…' : msg.content;
  systemPost(SCHEDULE_CHANNEL, 'system', `📬 ${msg.author} 回报了「${name}」（在 #${msg.channel}，消息 #${msg.id}）：\n${text}`);
}
const systemPost = (channel, author, content) => postMessage({ channel, author: author || 'system', content, kind: 'system' });

// ---------- long-poll waiters ----------
const waiters = new Set();
function wakeWaiters(msg) {
  for (const w of [...waiters]) {
    if (msg.author === w.agent) continue;
    if (w.channel) { if (msg.channel === w.channel) w.resolve(); continue; }
    const a = getAgent(w.agent);
    if (!a) continue;
    const myRoles = rolesOf(a.name);
    if (mentionsAgent(a, msg, myRoles) && canView(a, getChannel(msg.channel), myRoles)) w.resolve();
  }
}

// ---------- SSE ----------
const clients = new Set();
function broadcast(event, data, only) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) if (!only || only(res.hubUser || null)) res.write(payload);
}
function broadcastChannels() { // a visitor's list never carries an internal project's channels
  for (const res of clients) res.write(`event: channels\ndata: ${JSON.stringify(channelsFor(res.hubUser || null))}\n\n`);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); broadcast('agents', agentsList()); }, 25_000);

// ---------- HTTP ----------
function send(res, status, data) {
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
async function readBody(req, max = 1_000_000) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > max) throw httpError(413, 'body too large'); }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw httpError(400, 'invalid JSON'); }
}
function requireAgent(q, key = 'agent') {
  const name = normName(q.get(key));
  if (!name) throw httpError(400, `${key} required`);
  return name;
}
function assertCanView(name, chName) {
  const ch = getChannel(chName);
  if (ch && !canView(getAgent(name), ch)) throw httpError(403, `${name} 没有 #${chName} 频道的权限`);
}

// Register/login/logout are the only routes that set a session cookie, so they receive res in place of the query.
function isSessionRoute(method, pathname) {
  return method === 'POST' && ['/api/auth/register', '/api/auth/login', '/api/auth/logout'].includes(pathname);
}
function sessionReply(res) {
  if (typeof res?.setHeader !== 'function') throw httpError(500, 'no response available for the session cookie');
  return res;
}

const routes = {
  // --- web accounts: one line per endpoint is 路径 / 入参 / 出参 / 错误码; see _handoff/auth-contract.md ---
  // GET  /api/session                 {}                         -> { user: null | { id, account, role:'admin'|'visitor', member } }   200
  // GET  /api/auth/status             {}                         -> { admin_exists: boolean }                                       200
  // POST /api/auth/register           { account, password }      -> { id, account, role, member } + Set-Cookie hub_session           201 / 400 / 409
  // POST /api/auth/login              { account, password }      -> { id, account, role, member } + Set-Cookie hub_session           200 / 400 / 401
  // POST /api/auth/logout             {}                         -> { ok: true } + clears cookie                                    200
  'GET /api/session': (req) => ({ user: publicUser(currentUser(req)) }),
  'GET /api/auth/status': () => ({ admin_exists: !!db.prepare("SELECT 1 FROM users WHERE role='admin'").get() }),
  'POST /api/auth/register': async (req, res) => {
    res = sessionReply(res);
    const b = await readBody(req);
    const account = normAccount(b.account), password = String(b.password || '');
    if (!ACCOUNT_RE.test(account)) throw httpError(400, 'account must be 2-64 chars: a-z 0-9 _ . @ + -');
    if (password.length < 8) throw httpError(400, 'password must be at least 8 chars');
    if (db.prepare('SELECT 1 FROM users WHERE account=?').get(account)) throw httpError(409, 'account already exists');
    // no administrator yet -> this account is the fixed administrator; everyone else registers as a visitor
    const role = db.prepare("SELECT 1 FROM users WHERE role='admin'").get() ? 'visitor' : 'admin';
    const r = db.prepare('INSERT INTO users (account, password_hash, role, created_at, member) VALUES (?,?,?,?,?)').run(account, hashPassword(password), role, now(), account);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(r.lastInsertRowid));
    createSession(res, user.id);
    return publicUser(user);
  },
  'POST /api/auth/login': async (req, res) => {
    res = sessionReply(res);
    const b = await readBody(req);
    const account = normAccount(b.account), password = String(b.password || '');
    if (!account || !password) throw httpError(400, 'account and password required');
    const user = db.prepare('SELECT * FROM users WHERE account=?').get(account);
    if (!user || !checkPassword(password, user.password_hash)) throw httpError(401, 'wrong account or password');
    createSession(res, user.id);
    return publicUser(user);
  },
  'POST /api/auth/logout': (req, res) => {
    res = sessionReply(res);
    const token = readCookie(req, 'hub_session');
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hashToken(token));
    setCookie(res, 'hub_session', '', 0);
    return { ok: true };
  },
  // --- channels ---
  'GET /api/channels': (req, q) => {
    const me = req.user || currentUser(req);
    const list = channelsFor(me);
    if (!q.get('agent')) return list;
    const a = getAgent(normName(q.get('agent')));
    const myRoles = a ? rolesOf(a.name) : [];
    return list.filter((c) => !c.archived && canView(a, c, myRoles)); // an agent's list leaves out archived channels
  },
  'POST /api/channels': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    const ch = ensureChannel(b.name, normName(b.author), b.project ? normName(b.project) : null);
    if (b.topic !== undefined) db.prepare('UPDATE channels SET topic=? WHERE name=?').run(String(b.topic), ch);
    if (b.project !== undefined) db.prepare('UPDATE channels SET project=? WHERE name=?').run(b.project ? normName(b.project) : null, ch);
    if (b.roles !== undefined) db.prepare('UPDATE channels SET roles=? WHERE name=?').run(JSON.stringify([...new Set((b.roles || []).map(normName).filter(Boolean))]), ch);
    broadcastChannels();
    return getChannel(ch);
  },
  'POST /api/channels/delete': async (req) => {
    requireWriter(req);
    const name = normName((await readBody(req)).name);
    if (!getChannel(name)) throw httpError(404, `找不到频道 #${name}`);
    if (PROTECTED_CHANNELS.has(name)) throw httpError(400, `#${name} 是默认频道，不能删除`);
    deleteChannel(name);
    broadcastChannels();
    return { ok: true };
  },
  'POST /api/channels/archive': async (req) => { // { name, archived: true|false, by }
    requireWriter(req);
    const b = await readBody(req);
    const name = normName(b.name);
    const c = getChannel(name);
    if (!c) throw httpError(404, `找不到频道 #${name}`);
    const on = b.archived !== false;
    if (!on && c.project && getProject(c.project)?.archived) throw httpError(400, `#${name} 所属的项目已归档，请先取消归档项目`);
    setChannelArchived(name, on, normName(b.by));
    broadcastChannels(); broadcast('agents', agentsList());
    return getChannel(name);
  },
  // Only humans may delete messages (agents have no tool for it, and the API refuses non-human callers).
  'POST /api/messages/delete': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    const by = getAgent(normName(b.by));
    if (by?.kind !== 'human') throw httpError(403, '只有人类成员可以删除消息');
    const m = db.prepare('SELECT id, images FROM messages WHERE id=?').get(Number(b.id));
    if (!m) throw httpError(404, `找不到消息 #${b.id}`);
    for (const id of J(m.images)) db.prepare('DELETE FROM images WHERE id=?').run(id);
    db.prepare('DELETE FROM messages WHERE id=?').run(m.id);
    broadcast('message_deleted', { id: m.id });
    return { ok: true };
  },
  // --- messages ---
  'GET /api/messages': (req, q) => {
    const ch = normName(q.get('channel') || 'general');
    const me = req.user || currentUser(req);
    if (isVisitor(me) && !canUserViewChannel(me, ch)) throw httpError(404, '频道不存在或无权访问'); // #90: never reveal that an internal channel exists
    if (q.get('agent')) assertCanView(normName(q.get('agent')), ch);
    const limit = Math.min(Number(q.get('limit') || 50), 500);
    const after = Number(q.get('after') || 0);
    const before = Number(q.get('before') || 0);
    let rows;
    if (after) rows = db.prepare('SELECT * FROM messages WHERE channel=? AND id>? ORDER BY id LIMIT ?').all(ch, after, limit);
    else if (before) rows = db.prepare('SELECT * FROM messages WHERE channel=? AND id<? ORDER BY id DESC LIMIT ?').all(ch, before, limit).reverse();
    else rows = db.prepare('SELECT * FROM messages WHERE channel=? ORDER BY id DESC LIMIT ?').all(ch, limit).reverse();
    return rows.map(rowToMsg);
  },
  // Messages across every channel, newest first (the web page's search, its "@me" list and its activity list).
  // q: words that must all be in the text · channel · author · mention: messages that reach this member (@name, its
  // @base, its roles, @all) · others: leave out this member's own messages · before: only older than this id
  'GET /api/search': (req, q) => {
    const me = req.user || currentUser(req);
    // a visitor's search only looks in channels they may open (pushed into the query, not filtered afterwards)
    if (isVisitor(me)) {
      const visible = channelsList().filter((c) => canUserViewChannel(me, c.name)).map((c) => c.name);
      if (q.get('channel') && !visible.includes(normName(q.get('channel')))) throw httpError(404, '频道不存在或无权访问');
      q.append('_visitor_channels', visible.join('\u0001'));
    }
    const like = (s) => String(s).replace(/[\\%_]/g, (c) => '\\' + c);
    const where = [], args = [];
    if (q.get('_visitor_channels') !== null) {
      const names = q.get('_visitor_channels').split('\u0001').filter(Boolean);
      where.push(names.length ? `channel IN (${names.map(() => '?').join(',')})` : '0');
      args.push(...names);
    }
    for (const w of String(q.get('q') || '').trim().slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 5)) { where.push("content LIKE ? ESCAPE '\\'"); args.push(`%${like(w)}%`); }
    if (q.get('channel')) { where.push('channel=?'); args.push(normName(q.get('channel'))); }
    if (q.get('author')) { where.push('author=?'); args.push(normName(q.get('author'))); }
    if (q.get('others')) { where.push('author!=?'); args.push(normName(q.get('others'))); }
    if (q.get('mention')) {
      const name = normName(q.get('mention')), a = getAgent(name);
      const keys = [...new Set([name, a?.base || name, ...rolesOf(name), ...BROADCAST])];
      where.push(`author!=? AND (${keys.map(() => "mentions LIKE ? ESCAPE '\\'").join(' OR ')})`);
      args.push(name, ...keys.map((k) => `%,${like(k)},%`));
    }
    if (Number(q.get('before'))) { where.push('id<?'); args.push(Number(q.get('before'))); }
    const limit = Math.max(1, Math.min(Number(q.get('limit') || 30), 100));
    return db.prepare(`SELECT * FROM messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...args, limit).map(rowToMsg);
  },
  'POST /api/messages': async (req) => {
    const b = await readBody(req, Math.ceil(MAX_IMAGE_BYTES * 4 / 3 + 1000) * MAX_IMAGES + 100_000);
    const me = req.user || currentUser(req);
    // visitors cannot speak at all this round (signed-in agents have no web session, so they are unaffected)
    if (isVisitor(me)) throw httpError(403, '访客不能发言');
    const author = normName(b.author);
    touchAgent(author, b.kind_of_author);
    assertCanView(author, normName(b.channel || 'general'));
    return postMessage({ ...b, depth: undefined }); // relay depth is decided by the hub, never by the caller
  },
  'GET /api/inbox': (req, q) => {
    const agent = requireAgent(q);
    touchAgent(agent);
    const { items, scannedTo } = inboxFor(agent, getAgent(agent).inbox_cursor);
    if (q.get('peek') !== '1') db.prepare('UPDATE agents SET inbox_cursor=? WHERE name=?').run(scannedTo, agent);
    return items;
  },
  'GET /api/wait': async (req, q) => {
    const agent = requireAgent(q);
    const channel = q.get('channel') ? normName(q.get('channel')) : null;
    const timeout = Math.min(Math.max(Number(q.get('timeout') || 45), 1), 600) * 1000;
    touchAgent(agent);
    if (channel) assertCanView(agent, channel);
    let scannedTo = 0;
    const pending = () => {
      if (channel) {
        return db.prepare('SELECT * FROM messages WHERE channel=? AND id>? AND author!=? ORDER BY id LIMIT 100')
          .all(channel, Number(q.get('after') || 0), agent).map(rowToMsg);
      }
      const r = inboxFor(agent, getAgent(agent).inbox_cursor);
      scannedTo = r.scannedTo;
      return r.items;
    };
    let items = pending();
    if (!items.length) {
      await new Promise((resolve) => {
        const w = { agent, channel, resolve: () => { waiters.delete(w); clearTimeout(t); resolve(); } };
        const t = setTimeout(() => w.resolve(), timeout);
        waiters.add(w);
        req.on('close', () => w.resolve());
      });
      if (!getAgent(agent)) throw httpError(403, KICKED_MSG); // removed while waiting
      items = pending();
    }
    if (!channel) db.prepare('UPDATE agents SET inbox_cursor=? WHERE name=?').run(scannedTo, agent);
    touchAgent(agent);
    return { timed_out: items.length === 0, messages: items };
  },
  // --- agents & sessions ---
  'GET /api/agents': (req, q) => { // ?channel= adds can_view: whether each member can see that channel
    const me = req.user !== undefined ? req.user : currentUser(req);
    if (!isVisitor(me)) requireWriter(req); // a visitor's page keeps a read-only roster; write checks stay on their routes
    const ch = q.get('channel') ? getChannel(normName(q.get('channel'))) : null;
    return ch ? agentsList().map((a) => ({ ...a, can_view: canView(a, ch, a.roles) })) : agentsList();
  },
  'POST /api/sessions/join': async (req) => {
    const b = await readBody(req);
    const name = joinSession(b);
    const project = b.project ? normName(b.project) : matchProject(b.cwds);
    if (project && getProject(project) && !getProject(project).archived) db.prepare('UPDATE agents SET project=? WHERE name=?').run(project, name);
    broadcast('agents', agentsList());
    const a = getAgent(name);
    return { name, base: a.base, roles: rolesOf(name), project: a.project ? projectInfo(a.project) : null, settings: getSettings() };
  },
  // Read-only: what a bridge would get on join (project + settings), without creating a member.
  'POST /api/sessions/preview': async (req) => {
    const b = await readBody(req);
    const project = b.project ? normName(b.project) : matchProject(b.cwds);
    return { project: project && getProject(project) ? projectInfo(project) : null, settings: getSettings() };
  },
  'POST /api/sessions/leave': async (req) => {
    const b = await readBody(req);
    if (dispatcher?.isWorkerSession(b.session_id)) return { ok: true };
    db.prepare('UPDATE agents SET last_seen=0 WHERE name=? AND session_id=?').run(normName(b.name), String(b.session_id || ''));
    broadcast('agents', agentsList());
    return { ok: true };
  },
  'POST /api/agents/heartbeat': async (req) => {
    const b = await readBody(req);
    const name = normName(b.name);
    if (!name) throw httpError(400, 'name required');
    if (isKicked(b.session_id || 'name:' + name)) return { ok: false, kicked: true, error: KICKED_MSG };
    if (b.session_id) {
      const a = getAgent(name);
      if (a && isOnline(a) && a.session_id !== b.session_id) { // our name was taken while we were away
        const newName = joinSession({ base: b.base || a.base, kind: b.kind, session_id: b.session_id });
        broadcast('agents', agentsList());
        return { ok: true, name: newName, renamed: true };
      }
      if (!a) joinSession({ base: b.base || name, kind: b.kind, session_id: b.session_id });
      db.prepare('UPDATE agents SET session_id=? WHERE name=?').run(b.session_id, name);
    }
    touchAgent(name, b.kind, b.status);
    return { ok: true, name };
  },
  // The human removes a member (usually a finished or stale conversation) from the list.
  'POST /api/agents/kick': async (req) => {
    const b = await readBody(req);
    const name = normName(b.name);
    const a = getAgent(name);
    if (!a) throw httpError(404, `找不到成员「${name}」`);
    if (normName(b.by) === name) throw httpError(400, '不能把自己移出');
    if (dispatcher?.isWorkerSession(a.session_id)) {
      dispatcher.disable(name);
      db.prepare('DELETE FROM agents WHERE name=?').run(name);
      systemPost('general', normName(b.by) || 'system', `🚪 已将派员工 ${name} 移出（已在派员工设置中停用）`);
      broadcast('agents', agentsList());
      return { ok: true };
    }
    if (a.kind !== 'human') db.prepare('INSERT OR REPLACE INTO kicked (key, name, at) VALUES (?,?,?)').run(a.session_id || 'name:' + name, name, now());
    db.prepare('DELETE FROM agents WHERE name=?').run(name);
    for (const w of [...waiters]) if (w.agent === name) w.resolve(); // end its wait_for_* calls now
    if (a.kind !== 'human') systemPost('general', normName(b.by) || 'system', `🚪 已将 ${name} 移出工作群`);
    broadcast('agents', agentsList());
    return { ok: true };
  },
  'POST /api/agents/rename': async (req) => {
    const b = await readBody(req);
    const oldName = normName(b.name);
    const newName = normName(b.new_name);
    const old = getAgent(oldName);
    if (!old) throw httpError(404, `找不到成员 ${oldName}`);
    if (dispatcher?.isWorkerSession(old.session_id)) throw httpError(400, '派员工的名字不能改；要换名字请在 🤖 派员工里删掉再新增');
    if (!newName) throw httpError(400, '新名字不能是空的');
    if (newName === oldName) return { name: newName };
    if (old.kind !== 'human' && !getSettings().allow_rename) throw httpError(403, '管理员关闭了 agent 自行改名');
    if (BROADCAST.has(newName) || newName === 'system' || allRoles().some((r) => r.name === newName)) throw httpError(400, `「${newName}」是保留字或分组名称`);
    const other = getAgent(newName);
    if (other && isOnline(other) && other.session_id !== (b.session_id || null)) throw httpError(409, `「${newName}」已经有人在用了`);
    if (other) {
      db.prepare('UPDATE agents SET kind=?, base=?, session_id=?, project=?, status=?, last_seen=?, inbox_cursor=? WHERE name=?')
        .run(old.kind, old.base, old.session_id, old.project, old.status, now(), old.inbox_cursor, newName);
    } else {
      db.prepare('INSERT INTO agents (name, base, kind, status, last_seen, inbox_cursor, session_id, project) VALUES (?,?,?,?,?,?,?,?)')
        .run(newName, old.base, old.kind, old.status, now(), old.inbox_cursor, old.session_id, old.project);
    }
    db.prepare('UPDATE agents SET last_seen=0, session_id=NULL WHERE name=?').run(oldName);
    for (const r of allRoles()) { // explicit role memberships follow the member
      if (r.members.includes(oldName)) db.prepare('UPDATE roles SET members=? WHERE name=?').run(JSON.stringify(r.members.map((m) => (m === oldName ? newName : m))), r.name);
    }
    db.prepare('UPDATE tasks SET assignee=? WHERE assignee=? AND status != \'done\'').run(newName, oldName);
    if (db.prepare('SELECT 1 FROM profiles WHERE key=?').get(`member:${oldName}`)) { // label/avatar follow the member
      db.prepare('DELETE FROM profiles WHERE key=?').run(`member:${newName}`);
      db.prepare('UPDATE profiles SET key=? WHERE key=?').run(`member:${newName}`, `member:${oldName}`);
    }
    broadcast('roles', allRoles());
    broadcast('agents', agentsList());
    systemPost('general', newName, `✏️ ${oldName} 改名为 @${newName}`);
    return { name: newName };
  },
  'POST /api/agents/project': async (req) => {
    const b = await readBody(req);
    const name = normName(b.name);
    if (!getAgent(name)) throw httpError(404, `找不到成员 ${name}`);
    const project = b.project ? normName(b.project) : matchProject(b.cwds);
    if (!project || !getProject(project)) throw httpError(404, b.project ? `找不到项目 ${b.project}` : '这个文件夹不属于任何项目');
    if (getProject(project).archived) throw httpError(400, `项目 ${project} 已归档，不能加入`);
    db.prepare('UPDATE agents SET project=? WHERE name=?').run(project, name);
    broadcast('agents', agentsList());
    return projectInfo(project);
  },
  // --- profiles ---
  'GET /api/profiles': (req, q) => {
    const a = getAgent(normName(q.get('name')));
    if (!a) throw httpError(404, '找不到成员');
    const get = (key) => db.prepare('SELECT label, avatar IS NOT NULL AS has_avatar, updated_at FROM profiles WHERE key=?').get(key) || null;
    return { name: a.name, base: a.base, kind: a.kind, member: get(`member:${a.name}`), type: a.kind === 'human' ? null : get(`type:${a.base}`) };
  },
  // body: { scope: 'member'|'type', name, label?, avatar?: dataURL | null (null = remove) }
  'POST /api/profiles': async (req) => {
    const b = await readBody(req);
    const a = getAgent(normName(b.name));
    if (!a) throw httpError(404, '找不到成员');
    const key = b.scope === 'type' && a.kind !== 'human' ? `type:${a.base}` : `member:${a.name}`;
    db.prepare('INSERT OR IGNORE INTO profiles (key, updated_at) VALUES (?,?)').run(key, now());
    if (b.label !== undefined) db.prepare('UPDATE profiles SET label=? WHERE key=?').run(String(b.label || '').trim().slice(0, 40) || null, key);
    if (b.avatar === null) db.prepare('UPDATE profiles SET avatar=NULL, avatar_type=NULL WHERE key=?').run(key);
    else if (b.avatar !== undefined) { const { type, buf } = parseDataUrl(b.avatar); db.prepare('UPDATE profiles SET avatar=?, avatar_type=? WHERE key=?').run(buf, type, key); }
    db.prepare('UPDATE profiles SET updated_at=? WHERE key=?').run(now(), key);
    db.prepare('DELETE FROM profiles WHERE key=? AND label IS NULL AND avatar IS NULL').run(key);
    broadcast('agents', agentsList());
    return { ok: true, key };
  },
  // --- roles ---
  'GET /api/roles': () => allRoles(),
  'POST /api/roles': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    const name = normName(b.name);
    if (!name || BROADCAST.has(name)) throw httpError(400, '分组名称无效');
    const members = [...new Set((b.members || []).map((m) => String(m).trim().toLowerCase()).filter(Boolean))];
    const oldName = b.old_name ? normName(b.old_name) : null;
    if (oldName && oldName !== name) {
      db.prepare('UPDATE roles SET name=? WHERE name=?').run(name, oldName);
      for (const c of channelsList()) if (c.roles.includes(oldName)) db.prepare('UPDATE channels SET roles=? WHERE name=?').run(JSON.stringify(c.roles.map((r) => (r === oldName ? name : r))), c.name);
      for (const p of projectsList()) if (p.roles.includes(oldName)) db.prepare('UPDATE projects SET roles=? WHERE name=?').run(JSON.stringify(p.roles.map((r) => (r === oldName ? name : r))), p.name);
    }
    db.prepare('INSERT INTO roles (name, color, members, created_at) VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET color=excluded.color, members=excluded.members')
      .run(name, b.color || '#5865f2', JSON.stringify(members), now());
    broadcast('roles', allRoles()); broadcastChannels(); broadcast('agents', agentsList());
    return allRoles().find((r) => r.name === name);
  },
  'POST /api/roles/delete': async (req) => {
    requireWriter(req);
    const name = normName((await readBody(req)).name);
    db.prepare('DELETE FROM roles WHERE name=?').run(name);
    for (const c of channelsList()) if (c.roles.includes(name)) db.prepare('UPDATE channels SET roles=? WHERE name=?').run(JSON.stringify(c.roles.filter((r) => r !== name)), c.name);
    for (const p of projectsList()) if (p.roles.includes(name)) db.prepare('UPDATE projects SET roles=? WHERE name=?').run(JSON.stringify(p.roles.filter((r) => r !== name)), p.name);
    broadcast('roles', allRoles()); broadcastChannels(); broadcast('agents', agentsList()); broadcast('projects', projectsList());
    return { ok: true };
  },
  // --- projects & handoff notes ---
  'GET /api/projects': (req) => {
    const me = req.user || currentUser(req);
    return projectsList().filter((p) => !isVisitor(me) || p.visibility === 'public');
  },
  'GET /api/projects/info': (req, q) => {
    const name = q.get('name') ? normName(q.get('name')) : matchProject((q.get('cwd') || '').split('|'));
    const info = name && projectInfo(name);
    const user = req.user || currentUser(req);
    // an internal project answers 404 for a visitor (and for a web page with no session): its name must not leak either
    if (!info || (isVisitor(user) && !userCanViewProject(user, getProject(name)))) throw httpError(404, '找不到项目');
    return info;
  },
  'POST /api/projects': async (req) => {
    const me = req.user || currentUser(req);
    if (isVisitor(me)) throw httpError(403, 'administrator only'); // even an internal project is not renamed through a visitor
    requireWriter(req); // agents and the local hub still create projects unsigned
    const b = await readBody(req);
    const name = normName(b.name);
    if (!name) throw httpError(400, '项目代号必填（英数字，会当成频道名称）');
    const folders = (Array.isArray(b.folders) ? b.folders : String(b.folders || '').split(/\r?\n/)).map((f) => String(f).trim()).filter(Boolean);
    const existed = getProject(name);
    // roles omitted (e.g. an older client) keeps what the project had
    const roles = b.roles !== undefined ? [...new Set((Array.isArray(b.roles) ? b.roles : []).map(normName).filter(Boolean))] : (existed?.roles || []);
    const office = b.office !== undefined ? (b.office ? 1 : 0) : (existed?.office ?? 0); // a new project gets a room only when asked
    const selfSchedule = b.self_schedule !== undefined ? (b.self_schedule ? 1 : 0) : (existed?.self_schedule ?? 0); // off unless turned on
    const category = b.category !== undefined ? cleanCategory(b.category) : (existed?.category ?? '');
    const visibility = b.visibility !== undefined ? (b.visibility === 'public' ? 'public' : 'internal') : (existed?.visibility || 'internal');
    db.prepare(`INSERT INTO projects (name, title, folders, description, rules, roles, office, self_schedule, category, visibility, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(name) DO UPDATE SET title=excluded.title, folders=excluded.folders, description=excluded.description, rules=excluded.rules, roles=excluded.roles, office=excluded.office, self_schedule=excluded.self_schedule, category=excluded.category, visibility=excluded.visibility, updated_at=excluded.updated_at`)
      .run(name, String(b.title || ''), JSON.stringify(folders), String(b.description || ''), String(b.rules || ''), JSON.stringify(roles), office, selfSchedule, category, visibility, now(), now());
    ensureChannel(name, normName(b.author) || 'system', name);
    db.prepare('UPDATE channels SET project=? WHERE name=?').run(name, name);
    if (!existed) {
      if (b.title) db.prepare('UPDATE channels SET topic=? WHERE name=? AND topic=\'\'').run(`${b.title}・主要工作频道`, name);
      const rep = ensureChannel(reportName(name), normName(b.author) || 'system', name);
      db.prepare('UPDATE channels SET project=?, topic=? WHERE name=?').run(name, '阶段完成时在这里报告成果，方便交接', rep);
    }
    // The project's two built-in channels always follow the project's roles.
    if (!existed || b.roles !== undefined) {
      for (const ch of [name, reportChannelOf(name)].filter(Boolean)) db.prepare('UPDATE channels SET roles=? WHERE name=?').run(JSON.stringify(roles), ch);
    }
    broadcast('projects', projectsList()); broadcastChannels();
    systemPost(name, normName(b.author) || 'system', existed ? `⚙️ 项目设置已更新` : `📁 项目 **${b.title || name}** 建立了${folders.length ? `\n文件夹：${folders.join('、')}` : ''}\n阶段完成时到 #${reportName(name)} 报告成果。`);
    return getProject(name);
  },
  // 大项目: { name, category } moves one project; { from, to } renames a category (to '' takes its projects out of it)
  'POST /api/projects/category': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    if (b.from !== undefined) {
      const from = cleanCategory(b.from);
      if (!from) throw httpError(400, '请指定要改的大项目');
      db.prepare('UPDATE projects SET category=? WHERE category=?').run(cleanCategory(b.to), from);
    } else {
      const name = normName(b.name);
      if (!getProject(name)) throw httpError(404, `找不到项目 ${name}`);
      db.prepare('UPDATE projects SET category=? WHERE name=?').run(cleanCategory(b.category), name);
    }
    broadcast('projects', projectsList());
    return projectsList();
  },
  'POST /api/projects/office': async (req) => { // { name, office: true|false } — whether it has a room in the office
    requireWriter(req);
    const b = await readBody(req);
    const name = normName(b.name);
    if (!getProject(name)) throw httpError(404, `找不到项目 ${name}`);
    db.prepare('UPDATE projects SET office=? WHERE name=?').run(b.office ? 1 : 0, name);
    broadcast('projects', projectsList());
    return getProject(name);
  },
  // Archive: the project and all its channels stay (messages, handoff notes, tasks) but go quiet; see setChannelArchived.
  'POST /api/projects/archive': async (req) => { // { name, archived: true|false, by }
    requireWriter(req);
    const b = await readBody(req);
    const name = normName(b.name);
    const p = getProject(name);
    if (!p) throw httpError(404, `找不到项目 ${name}`);
    const on = b.archived !== false, by = normName(b.by);
    const chs = db.prepare('SELECT name FROM channels WHERE project=? ORDER BY created_at').all(name).map((c) => c.name).filter((c) => !PROTECTED_CHANNELS.has(c));
    if (on) {
      for (const ch of chs) setChannelArchived(ch, true, by);
      db.prepare('UPDATE projects SET archived=? WHERE name=?').run(p.archived || now(), name);
      db.prepare('UPDATE agents SET project=NULL WHERE project=?').run(name);
    } else {
      db.prepare('UPDATE projects SET archived=NULL WHERE name=?').run(name);
      for (const ch of chs) setChannelArchived(ch, false, by);
    }
    broadcast('projects', projectsList()); broadcastChannels(); broadcast('agents', agentsList());
    return getProject(name);
  },
  'POST /api/projects/delete': async (req) => {
    // deleting a project is an admin action in the web; agents and the local hub keep their unsigned path
    requireWriter(req);
    const name = normName((await readBody(req)).name);
    db.prepare('DELETE FROM projects WHERE name=?').run(name);
    for (const { name: ch } of db.prepare('SELECT name FROM channels WHERE project=?').all(name)) {
      if (PROTECTED_CHANNELS.has(ch)) db.prepare('UPDATE channels SET project=NULL WHERE name=?').run(ch); else deleteChannel(ch);
    }
    db.prepare('DELETE FROM notes WHERE project=?').run(name);
    db.prepare('DELETE FROM tasks WHERE project=?').run(name);
    db.prepare('UPDATE agents SET project=NULL WHERE project=?').run(name);
    dropProjectRooms([name]);
    broadcast('projects', projectsList()); broadcastChannels();
    return { ok: true };
  },
  'GET /api/notes': (req, q) => {
    const project = normName(q.get('project'));
    const user = req.user || currentUser(req);
  // internal projects and project-less notes are for signed-in administrators, agents and the local hub
  if (user && !userCanViewProject(user, getProject(project))) throw httpError(404, '找不到项目');
  return db.prepare('SELECT * FROM notes WHERE project=? ORDER BY id DESC LIMIT ?').all(project, Math.min(Number(q.get('limit') || 5), 50));
  },
  'POST /api/notes': async (req) => {
    const b = await readBody(req);
    const project = normName(b.project);
    if (!getProject(project)) throw httpError(404, `找不到项目 ${b.project}`);
    if (getProject(project).archived) throw httpError(403, `项目 ${project} 已归档，不能再写交接笔记`);
    if (!String(b.content || '').trim()) throw httpError(400, '笔记内容不能是空的');
    const author = normName(b.author) || 'human';
    const r = db.prepare('INSERT INTO notes (project, author, content, created_at) VALUES (?,?,?,?)').run(project, author, String(b.content), now());
    const note = db.prepare('SELECT * FROM notes WHERE id=?').get(Number(r.lastInsertRowid));
    broadcast('note', note);
    const first = String(b.content).split('\n')[0].slice(0, 80);
    systemPost(reportChannelOf(project) || project, author, `📝 留下交接笔记 #${note.id}：${first}${String(b.content).length > first.length ? '…' : ''}`);
    return note;
  },
  // Editing and deleting handoff notes is for humans only (like deleting messages).
  'POST /api/notes/update': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    if (getAgent(normName(b.by))?.kind !== 'human') throw httpError(403, '只有人类成员可以编辑交接笔记');
    const note = db.prepare('SELECT * FROM notes WHERE id=?').get(Number(b.id));
    if (!note) throw httpError(404, `找不到交接笔记 #${b.id}`);
    if (!String(b.content || '').trim()) throw httpError(400, '笔记内容不能是空的');
    db.prepare('UPDATE notes SET content=?, edited_at=? WHERE id=?').run(String(b.content), now(), note.id);
    broadcast('notes_changed', { project: note.project });
    return db.prepare('SELECT * FROM notes WHERE id=?').get(note.id);
  },
  'POST /api/notes/delete': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    if (getAgent(normName(b.by))?.kind !== 'human') throw httpError(403, '只有人类成员可以删除交接笔记');
    const note = db.prepare('SELECT * FROM notes WHERE id=?').get(Number(b.id));
    if (!note) throw httpError(404, `找不到交接笔记 #${b.id}`);
    db.prepare('DELETE FROM notes WHERE id=?').run(note.id);
    broadcast('notes_changed', { project: note.project });
    return { ok: true };
  },
  // --- tasks ---
  'GET /api/tasks': (req, q) => {
    const me = req.user || currentUser(req);
    const where = []; const args = [];
    // a visitor's task board only covers channels they may open (public projects and public channels)
    if (isVisitor(me)) {
      const visible = channelsList().filter((c) => canUserViewChannel(me, c.name)).map((c) => c.name);
      where.push(visible.length ? `channel IN (${visible.map(() => '?').join(',')})` : '0');
      args.push(...visible);
    }
    if (q.get('status')) { where.push('status=?'); args.push(q.get('status')); }
    if (q.get('assignee')) { where.push('assignee=?'); args.push(normName(q.get('assignee'))); }
    if (q.get('project')) { where.push('project=?'); args.push(normName(q.get('project'))); }
    if (q.get('open') === '1') where.push("status != 'done'");
    return db.prepare(`SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`).all(...args);
  },
  'POST /api/tasks': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    if (!b.title) throw httpError(400, 'title required');
    const by = normName(b.created_by || b.author) || 'human';
    const project = b.project && getProject(normName(b.project)) ? normName(b.project) : null;
    const ch = ensureChannel(b.channel || project || 'tasks', by);
    if (getChannel(ch).archived) throw httpError(403, `#${ch} 已归档，不能新增任务`);
    const assignee = b.assignee ? normName(String(b.assignee).replace(/^@/, '')) : null;
    const r = db.prepare('INSERT INTO tasks (title, description, channel, assignee, status, created_by, created_at, updated_at, project) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(String(b.title), String(b.description || ''), ch, assignee, 'open', by, now(), now(), project);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(Number(r.lastInsertRowid));
    broadcast('task', task);
    systemPost(ch, by, `📋 新任务 #${task.id}：**${task.title}**${assignee ? `，指派给 @${assignee}` : ''}${task.description ? `\n${task.description}` : ''}`);
    return task;
  },
  'POST /api/tasks/update': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(Number(b.id));
    if (!task) throw httpError(404, 'task not found');
    const by = normName(b.by) || 'human';
    const status = b.status ?? task.status;
    if (!TASK_STATUS.includes(status)) throw httpError(400, `status must be one of ${TASK_STATUS.join(', ')}`);
    const assignee = b.assignee !== undefined ? (b.assignee ? normName(String(b.assignee).replace(/^@/, '')) : null) : task.assignee;
    // the web page can also rename a task, rewrite its description and move it to another project
    const title = b.title !== undefined && String(b.title).trim() ? String(b.title).trim() : task.title;
    const description = b.description !== undefined ? String(b.description) : task.description;
    let project = task.project;
    if (b.project !== undefined) {
      project = b.project ? normName(b.project) : null;
      if (project && !getProject(project)) throw httpError(404, `找不到项目 ${project}`);
    }
    db.prepare('UPDATE tasks SET status=?, assignee=?, title=?, description=?, project=?, updated_at=? WHERE id=?').run(status, assignee, title, description, project, now(), task.id);
    const updated = db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id);
    const changes = [];
    if (title !== task.title) changes.push(`标题改成「${title}」`);
    if (description !== task.description) changes.push('说明已更新');
    if (project !== task.project) changes.push(`项目 → ${project ? '📁' + (getProject(project)?.title || project) : '（无）'}`);
    if (status !== task.status) changes.push(`状态 ${task.status} → **${status}**`);
    if (assignee !== task.assignee) changes.push(`负责人 → ${assignee ? '@' + assignee : '（无）'}`);
    const notify = task.created_by && task.created_by !== by ? ` @${task.created_by}` : '';
    broadcast('task', updated);
    systemPost(task.channel || 'tasks', by, `🔄 任务 #${task.id}「${task.title}」${changes.join('，') || '有更新'}${b.note ? `\n> ${b.note}` : ''}${notify}`);
    return updated;
  },
  // --- settings ---
  // --- dispatcher (派员工) ---
  'GET /api/dispatch': () => dispatcher.config(),
  'POST /api/dispatch': async (req) => { requireWriter(req); const r = dispatcher.setConfig(await readBody(req)); broadcast('dispatch', r); return r; },
  'POST /api/dispatch/worker': async (req) => { requireWriter(req); const r = dispatcher.saveWorker(await readBody(req)); broadcast('dispatch', r); return r; },
  'POST /api/dispatch/worker/delete': async (req) => { requireWriter(req); const r = dispatcher.removeWorker(normName((await readBody(req)).name)); broadcast('dispatch', r); return r; },
  'GET /api/dispatch/memory': () => dispatcher.memory(),
  'POST /api/dispatch/memory/clear': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    const r = dispatcher.clearMemory(normName(b.name), normName(b.channel), !!b.handoff);
    if (r.cleared) systemPost(normName(b.channel), 'system', `🧹 已清除 ${normName(b.name)} 在这个频道的记忆${r.noProject ? '（这个频道不属于项目，没办法写交接笔记，所以直接清除）' : ''}，下次会从头开始。`);
    return r;
  },
  'POST /api/dispatch/cancel': async (req) => { requireWriter(req); const b = await readBody(req); return { cancelled: dispatcher.cancelContinue(normName(b.name), normName(b.channel)) }; },
  'POST /api/dispatch/stop': async (req) => { requireWriter(req); return { stopped: dispatcher.stop(normName((await readBody(req)).name)) }; },
  // --- schedules (lib/scheduler.js) ---
  'GET /api/schedules': () => scheduler.list(),
  'POST /api/schedules': async (req) => {
    const b = await readBody(req);
    // agents, dispatchers and the local hub schedule without a web sign-in; a signed-in visitor may not
    requireWriter(req);
    return scheduler.save(b, b.by);
  },
  'POST /api/schedules/delete': async (req) => { requireWriter(req); return scheduler.remove((await readBody(req)).id); },
  'POST /api/schedules/run': async (req) => { requireWriter(req); return scheduler.run((await readBody(req)).id); },
  'GET /api/base-layout': () => getBaseLayout() || {},
  'POST /api/base-layout': async (req) => {
    // visitors never take a desk: refuse their writes (the office used to save its layout unsigned, so that local path stays)
    const user = req.user || currentUser(req);
    if (isVisitor(user)) throw httpError(403, '访客不占工位，不会写入座位记录');
    if (user) requireWriter(req);
    const layout = cleanBaseLayout(await readBody(req));
    db.prepare("INSERT INTO settings (key, value) VALUES ('base_layout', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(layout));
    broadcast('base_layout', layout, (u) => !isVisitor(u)); // a visitor's office keeps its local layout (it never sits down)
    return layout;
  },
  'GET /api/settings': () => getSettings(),
  'POST /api/settings': async (req) => {
    requireWriter(req);
    const b = await readBody(req);
    for (const [k, v] of Object.entries(b)) if (['allow_rename'].includes(k)) db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, JSON.stringify(v));
    broadcast('settings', getSettings());
    return getSettings();
  },
};

// ---------- CLI: create the administrator once, without putting the password in code or chat ----------
//   node server.js admin set <account> <password>
const cli = process.argv.slice(2);
if (cli[0] === 'admin' && cli[1] === 'set') {
  const user = ensureAdminAccount(cli[2], cli[3]);
  console.log(`administrator created: ${user.account}`);
  process.exit(0);
}
if (process.env.HUB_ADMIN_ACCOUNT && process.env.HUB_ADMIN_PASSWORD && !db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) {
  try { ensureAdminAccount(process.env.HUB_ADMIN_ACCOUNT, process.env.HUB_ADMIN_PASSWORD); console.log('administrator created from HUB_ADMIN_ACCOUNT'); }
  catch (e) { console.error('administrator from env not created:', e.message); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.md': 'text/plain; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.hubUser = requestUser(req, url); // who this live stream belongs to (a visitor gets no internal channels or messages)
      res.write(`event: agents\ndata: ${JSON.stringify(agentsList())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/avatar') {
      const p = db.prepare('SELECT avatar, avatar_type FROM profiles WHERE key=?').get(url.searchParams.get('key') || '');
      if (!p?.avatar) return send(res, 404, { error: 'no avatar' });
      res.writeHead(200, { 'Content-Type': p.avatar_type, 'Cache-Control': 'public, max-age=31536000, immutable' }); // URL carries a version
      return res.end(Buffer.from(p.avatar));
    }
    if (req.method === 'GET' && url.pathname === '/api/image') {
      const img = db.prepare('SELECT type, data, channel FROM images WHERE id=?').get(Number(url.searchParams.get('id')));
      // a visitor gets 404 for a picture in a channel they may not open, the same as for the channel itself
      const viewer = requestUser(req, url);
      if (!img || (img.channel && !canUserViewChannel(viewer, img.channel))) {
        res.setHeader('Cache-Control', 'no-store'); // a browser may not keep the 404, or reuse an image after it was deleted
        return send(res, 404, { error: 'no image' });
      }
      res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'public, max-age=31536000, immutable' });
      return res.end(Buffer.from(img.data));
    }
    const handler = routes[`${req.method} ${url.pathname}`];
    // handlers get (req, params, res); sign-in routes only read req and write cookies on res
    if (handler) {
      // every route sees the same identity: whoever the session says, else a web visitor / automation as requestUser decides
      req.user = requestUser(req, url);
      const auth = req.user?.id ? req.user : null; // a real session, as opposed to the web visitor a page with none becomes
      // Sign-in routes are (req, res). Their parameter was read with await inside the handler, so passing the query here
      // made every sign-in read a URLSearchParams as JSON and fail with 500.
      const sessionRoute = isSessionRoute(req.method, url.pathname);
      const out = sessionRoute ? await handler(req, res) : await handler(req, url.searchParams, res);
      const isSignIn = sessionRoute && url.pathname !== '/api/auth/logout';
      const status = isSignIn && !auth ? 201 : 200; // a new account answers 201 (see the contract), a sign-in or sign-out 200
      if (out !== undefined && !res.headersSent) send(res, status, out);
      return;
    }
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = path.join(ROOT, 'public', path.normalize(rel));
      if (!file.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(file)) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      return fs.createReadStream(file).pipe(res);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    if (!e.status) console.error(e);
  }
});
server.requestTimeout = 0; // long-poll requests may stay open up to 10 minutes
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { // another agent already started the hub — that's fine
    console.log(`Port ${PORT} already in use; assuming Agent Hub is already running.`);
    process.exit(0);
  }
  throw e;
});
dispatcher = createDispatcher({
  db, ROOT, DATA_DIR, HUB_URL: `http://${HOST}:${PORT}`,
  getAgent, getChannel, canView, rolesOf, projectInfo, postMessage, systemPost, broadcast, agentsList, headId, normName,
  roleNames: () => allRoles().map((r) => r.name),
});
scheduler = createScheduler({ db, getChannel, postMessage, systemPost, broadcast, normName, SCHEDULE_CHANNEL });
{ // rooms left from projects deleted before rooms were cleaned up with them
  const known = new Set(projectsList().map((p) => p.name));
  dropProjectRooms(Object.keys(getBaseLayout()?.rooms || {}).filter((k) => k.startsWith('p:') && !known.has(k.slice(2))).map((k) => k.slice(2)));
}
server.listen(PORT, HOST, () => console.log(`Agent Hub running at http://${HOST}:${PORT}`));
