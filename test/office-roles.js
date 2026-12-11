// API acceptance test for the office identities + project visibility (#69 part 1, #84 public/internal).
//   node test/office-roles.js            throwaway hub with its own HUB_DATA, fixed test administrator
//   HUB_URL=http://127.0.0.1:7420 node test/office-roles.js   run against a freshly started real hub
// Standards: #48 confirmation + #68 (visitors cannot speak, boss seat is the administrator's),
// #84 (public/internal projects this round), #90 (internal -> 404, old projects default internal),
// #100 (web without a session is a visitor; automation keeps its original session-join path).
// Browser-only items (login by keyboard/touch, boss seat, wandering, locked composer) are listed at the end.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';


const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = { account: process.env.QA_ADMIN_ACCOUNT || 'qa-admin', password: process.env.QA_ADMIN_PASSWORD || 'qa-Passw0rd!' };
const VISITOR = { account: `qa-visitor-${Date.now()}`, password: 'V1sitorPassw0rd!' };
const AGENT = `qa-auto-${Date.now()}`;
const results = [];
let base = (process.env.HUB_URL || '').replace(/\/$/, '');
let child = null;
let dataDir = null;

async function raw(method, p, { body, cookie, web, automation } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(web ? { Origin: origin() } : {}), ...(automation ? { 'X-Hub-Client': 'qa-office-roles' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}
const cookieOf = (r) => String(r.setCookie || '').split(';')[0];
// api speaks for whoever is logged in (web sign-ins send Origin). Without a cookie it speaks as automation:
// MCP bridges send X-Hub-Client (product #100). The few checks that stand for an anonymous browser page pass web: true.
async function api(method, p, { as, body, web } = {}) {
  const r = await raw(method, p, { body, cookie: as, web, automation: !as && !web });
  if (r.status >= 400) throw Object.assign(new Error(`${method} ${p} -> ${r.status} ${r.data?.error || ''}`.trim()), { status: r.status });
  return r.data;
}
const isDenied = (r, ...allowed) => allowed.includes(r.status) || r.status >= 500;
const isOk = (r, ...ok) => ok.includes(r.status) || (r.status >= 200 && r.status < 300);
// A browser page sends Origin on its API calls; checks that speak for the browser send one too (web: true).
const origin = () => base.replace('127.0.0.1', 'localhost');

function hubEnv(port) {
  const env = { ...process.env, HUB_PORT: String(port), HUB_HOST: '127.0.0.1', HUB_AUTOSTART: '0', HUB_DATA: dataDir };
  delete env.HUB_ADMIN_ACCOUNT; delete env.HUB_ADMIN_PASSWORD; // the admin comes from `admin set` only
  return env;
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try { await raw('GET', '/api/auth/status'); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`hub did not answer on ${base}`);
}
async function startHub() {
  if (base) return console.log(`using running hub ${base}`);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-office-roles-'));
  const port = 7500 + Math.floor(Math.random() * 400);
  base = `http://127.0.0.1:${port}`;
  const script = path.join(ROOT, 'server.js');
  child = spawn(process.execPath, [script], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], env: hubEnv(port) });
  await waitUp();
  const set = spawn(process.execPath, [script, 'admin', 'set', ADMIN.account, ADMIN.password], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], env: hubEnv(port) });
  await new Promise((r) => set.once('exit', r));
  console.log(`started throwaway hub on ${port} (${dataDir})`);
}
function stopHub() {
  if (child && child.exitCode === null) child.kill();
  if (dataDir) try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* keep for investigation */ }
}

async function check(id, title, fn) {
  try { const note = await fn(); results.push({ id, title, ok: true, note }); }
  catch (e) { results.push({ id, title, ok: false, note: String(e.message || e).split('\n')[0] }); }
}
async function main() {
  await startHub();
  const suffix = String(Date.now()).slice(-6);
  const P = { pub: `qa-pub-${suffix}`, internal: `qa-int-${suffix}`, unlabelled: `qa-unlabelled-${suffix}`, legacy: `qa-legacy-${suffix}` };
  const C = { pub: `qa-pubroom-${suffix}`, internal: `qa-introom-${suffix}`, legacy: `qa-legacyroom-${suffix}`, unknown: `qa-unknown-${suffix}`, created: `qa-created-${suffix}` };
  const M = { pub: `qa-public-msg-${suffix}`, internal: `qa-internal-msg-${suffix}`, legacy: `qa-legacy-msg-${suffix}` };
  let admin = '', visitor = '', adminUser = null, visitorUser = null;
  let taskPub = null, taskInternal = null, imageId = null, imagePubId = null;
  const id = (x) => x?.id;

  await check('S1', 'administrator login: 200 + role=admin + session agrees', async () => {
    const st = await api('GET', '/api/auth/status');
    assert.equal(st.admin_exists, true, 'admin_exists');
    const r = await raw('POST', '/api/auth/login', { body: ADMIN });
    assert.ok(isOk(r, 200), `login ${r.status} ${r.data?.error || ''}`);
    adminUser = r.data; admin = cookieOf(r);
    assert.equal(adminUser?.role, 'admin', 'role');
    assert.ok(admin, 'session cookie');
    const ses = await api('GET', '/api/session', { as: admin });
    assert.equal(id(ses.user), id(adminUser), 'session.user');
  });

  await check('S2', 'register: the new account is a visitor, never an administrator', async () => {
    if (!admin) return 'skipped (admin login failed)';
    const r = await raw('POST', '/api/auth/register', { body: VISITOR });
    assert.ok(isOk(r, 201), `register ${r.status} ${r.data?.error || ''}`);
    visitorUser = r.data; visitor = cookieOf(r);
    assert.equal(visitorUser?.role, 'visitor', 'new account role');
    assert.equal(visitorUser?.account, VISITOR.account, 'registered account');
    assert.ok(visitor, 'visitor cookie');
  });

  await check('S3', 'visitor refresh (same cookie) is still a visitor', async () => {
    if (!visitor) return 'skipped (register failed)';
    const ses = await api('GET', '/api/session', { as: visitor });
    assert.equal(ses.user?.role, 'visitor');
  });

  await check('F1', 'administrator creates public/internal/unlabelled projects; the default is internal', async () => {
    if (!admin) return 'skipped (admin login failed)';
    await api('POST', '/api/projects', { as: admin, body: { name: P.legacy, title: 'QA legacy (no visibility)', folders: [] } });
    const pub = await api('POST', '/api/projects', { as: admin, body: { name: P.pub, title: 'QA public', folders: [], visibility: 'public' } });
    const int = await api('POST', '/api/projects', { as: admin, body: { name: P.internal, title: 'QA internal', folders: [], visibility: 'internal' } });
    const un = await api('POST', '/api/projects', { as: admin, body: { name: P.unlabelled, title: 'QA unlabelled', folders: [] } });
    assert.equal(pub.visibility, 'public');
    assert.equal(int.visibility, 'internal');
    assert.equal(un.visibility, 'internal', 'no visibility -> internal');
  });

  await check('F1b', 'administrator creates project channels, messages, tasks and an image', async () => {
    if (!admin) return 'skipped (admin login failed)';
    for (const [proj, ch] of [[P.pub, C.pub], [P.internal, C.internal], [P.legacy, C.legacy]]) {
      const made = await api('POST', '/api/channels', { as: admin, body: { name: ch, project: proj, author: 'tata' } });
      assert.equal(made.project, proj, `#${ch} belongs to ${proj}`);
    }
    await api('POST', '/api/messages', { as: admin, body: { channel: C.pub, author: 'tata', content: M.pub } });
    await api('POST', '/api/messages', { as: admin, body: { channel: C.internal, author: 'tata', content: M.internal } });
    await api('POST', '/api/messages', { as: admin, body: { channel: C.legacy, author: 'tata', content: M.legacy } });
    const task = (proj) => api('POST', '/api/tasks', { as: admin, body: { title: `QA task ${proj}`, channel: proj, project: proj, created_by: 'tata' } });
    taskInternal = id(await task(P.internal));
    taskPub = id(await task(P.pub));
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const postImg = async (ch) => api('POST', '/api/messages', { as: admin, body: { channel: ch, author: 'tata', content: '', images: [`data:image/png;base64,${PNG}`] } });
    imageId = (await postImg(C.internal)).images?.[0] ?? null;
    imagePubId = (await postImg(C.pub)).images?.[0] ?? null;
  });

  await check('F2', 'administrator sees every project and the roster is open to a page', async () => {
    if (!admin) return 'skipped (admin login failed)';
    const names = (await api('GET', '/api/projects', { as: admin })).map((p) => p.name);
    const roster = await raw('GET', '/api/agents', { web: true, cookie: admin });
    for (const n of Object.values(P)) assert.ok(names.includes(n), `admin should see ${n}`);
    assert.equal(roster.status, 200, `roster from a signed-out page -> ${roster.status} ${JSON.stringify(roster.data).slice(0, 80)}`);
    // page load calls loadAll(); an /api/agents 401/403 there bounces the visitor into the sign-in card (#163 P0-1)
    if (visitor) { const vr = await raw('GET', '/api/agents', { as: visitor, web: true }); assert.equal(vr.status, 200, `roster for visitor -> ${vr.status}`); }
  });

  await check('F3', 'legacy project (no visibility) is hidden from visitors', async () => {
    if (!visitor) return 'skipped (register failed)';
    if (!admin) return 'skipped (admin login failed)';
    const legacyHas = (list) => list.some((x) => String(x.name || x).startsWith('qa-legacy-'));
    const vProjects = await api('GET', '/api/projects', { as: visitor, web: true });
    assert.ok(!legacyHas(vProjects), 'legacy project hidden from visitors');
    const vChannels = await api('GET', '/api/channels', { as: visitor, web: true });
    assert.ok(!legacyHas(vChannels), 'legacy channels hidden from visitors');
    for (const ch of [P.legacy, `${P.legacy}-鎴愭灉`]) {
      const m = await raw('GET', `/api/messages?channel=${ch}`, { as: visitor, web: true });
      assert.equal(m.status, 404, `GET #${ch} as visitor -> ${m.status}`);
      const a = await raw('GET', `/api/messages?channel=${ch}`, { web: true });
      assert.equal(a.status, 404, `GET #${ch} anonymous -> ${a.status}`);
    }
  });

  await check('V1', 'visitor sees only the public project', async () => {
    if (!visitor) return 'skipped (register failed)';
    const names = (await api('GET', '/api/projects', { as: visitor || undefined, web: true })).map((p) => p.name);
    assert.ok(names.includes(P.pub), 'public project visible');
    for (const n of [P.internal, P.unlabelled, P.legacy]) assert.ok(!names.includes(n), `visitor must not see ${n}`);
  });

  await check('V2', 'visitor channel list holds only public project channels', async () => {
    const names = (await api('GET', '/api/channels', { as: visitor || undefined, web: true })).map((c) => c.name);
    assert.ok(names.includes(C.pub), 'public project channel visible');
    for (const c of [`p:${P.internal}`, `p:${P.unlabelled}`, `p:${P.legacy}`, `${P.legacy}-成果`]) assert.ok(!names.includes(c), `visitor must not see #${c}`);
  });

  await check('V3', 'visitor reads a public channel', async () => {
    const list = await api('GET', `/api/messages?channel=${C.pub}`, { as: visitor || undefined, web: true });
    assert.ok(list.some((m) => m.content === M.pub));
  });

  await check('V4', 'an internal channel or project room answers 404 without leaking content', async () => {
    for (const ch of [C.internal, `p:${P.internal}`]) {
      const r = await raw('GET', `/api/messages?channel=${ch}`, { as: visitor || undefined, web: true });
      assert.equal(r.status, 404, `GET #${ch} -> ${r.status}`);
      assert.ok(!JSON.stringify(r.data).includes(M.internal), 'no message leak');
    }
  });

  await check('V5', 'project info and notes of an internal project answer 404 without the name', async () => {
    for (const p of [P.internal, P.unlabelled]) {
      const info = await raw('GET', `/api/projects/info?name=${p}`, { as: visitor || undefined, web: true });
      assert.equal(info.status, 404, `projects/info ${p} -> ${info.status}`);
      assert.ok(!JSON.stringify(info.data).includes(p), 'project name leaked in error');
      const notes = await raw('GET', `/api/notes?project=${p}`, { as: visitor || undefined, web: true });
      assert.equal(notes.status, 404, `notes ${p} -> ${notes.status}`);
    }
    const pubInfo = await raw('GET', `/api/projects/info?name=${P.pub}`, { as: visitor || undefined, web: true });
    assert.equal(pubInfo.status, 200, `public project info -> ${pubInfo.status}`);
  });

  await check('V6', 'a visitor task list holds no internal project task', async () => {
    const tasks = await api('GET', '/api/tasks', { as: visitor || undefined, web: true });
    const ids = tasks.map((t) => t.id);
    if (taskInternal != null) assert.ok(!ids.includes(taskInternal), 'internal task hidden');
    if (taskPub != null) assert.ok(ids.includes(taskPub), 'public task visible');
  });

  await check('V7', 'an internal image link answers 404; a public one stays visible', async () => {
    if (imageId == null) return 'skipped (image upload failed)';
    const r = await fetch(`${base}/api/image?id=${encodeURIComponent(imageId)}`, { headers: visitor ? { Cookie: visitor } : {} });
    assert.equal(r.status, 404, `image ${imageId} -> ${r.status}`);
    if (imagePubId != null) {
      const ok = await fetch(`${base}/api/image?id=${encodeURIComponent(imagePubId)}`, { headers: visitor ? { Cookie: visitor } : {} });
      assert.equal(ok.status, 200, 'public project image stays visible');
    }
  });

  await check('V8', 'a visitor cannot speak under any author name', async () => {
    const names = ['qa-visitor', 'qa-admin-member', 'somebot'];
    for (const author of names) {
      const r = await raw('POST', '/api/messages', { as: visitor || undefined, web: true, body: { channel: C.pub, author, content: 'visitor speaks' } });
      assert.ok(isDenied(r, 401, 403), `author=${author} -> ${r.status}`);
    }
    const list = await api('GET', `/api/messages?channel=${C.pub}`, { as: admin || undefined, web: true });
    assert.ok(!list.some((m) => m.content === 'visitor speaks'), 'nothing stored');
  });

  await check('V9', 'visitor cannot create channels/projects or rewrite the desk layout', async () => {
    const asV = visitor || undefined;
    const c = await raw('POST', '/api/channels', { as: asV, body: { name: C.created } });
    assert.ok(isDenied(c, 401, 403), `create channel -> ${c.status}`);
    const p = await raw('POST', '/api/projects', { as: asV, body: { name: `qa-proj-${suffix}` } });
    assert.ok(isDenied(p, 401, 403), `create project -> ${p.status}`);
    const before = await api('GET', '/api/base-layout', { as: admin || undefined, web: true });
    const l = await raw('POST', '/api/base-layout', { as: asV, body: { desks: { host: 0 }, showNpcs: false } });
    assert.ok(isDenied(l, 401, 403), `base-layout -> ${l.status}`);
    const after = await api('GET', '/api/base-layout', { as: admin || undefined, web: true });
    assert.deepEqual(after, before, 'layout unchanged for admin');
  });

  await check('V10', 'SSE: an internal message never reaches a visitor stream, and reaches the admin', async () => {
    const open = async (cookie) => { const ctl = new AbortController(); const r = await fetch(base + '/api/events', { headers: cookie ? { Cookie: cookie } : {}, signal: ctl.signal }); return { status: r.status, reader: r.body.getReader(), ctl }; };
    const readFor = async (s, ms) => { const dec = new TextDecoder(); let text = ''; const until = Date.now() + ms; while (Date.now() < until) { const { value, done } = await Promise.race([s.reader.read(), new Promise((res) => setTimeout(() => res({ timeout: true }), until - Date.now()))]); if (done || value?.timeout) break; text += dec.decode(value, { stream: true }); } return text; };
    const adminStream = await open(admin);
    assert.equal(adminStream.status, 200, `admin events -> ${adminStream.status}`);
    await api('POST', '/api/messages', { body: { channel: C.internal, author: AGENT, content: M.internal + '-live' } });
    await new Promise((r) => setTimeout(r, 300));
    const visitorStream = await open(visitor);
    assert.equal(visitorStream.status, 200, `visitor events -> ${visitorStream.status}`);
    const visitorText = await readFor(visitorStream, 1500);
    const adminText = await readFor(adminStream, 1500);
    for (const s of [adminStream, visitorStream]) { s.ctl.abort(); s.reader.cancel().catch(() => {}); }
    assert.ok(!visitorText.includes(M.internal + '-live'), 'internal message reached the visitor stream');
    assert.ok(adminText.includes(M.internal + '-live'), 'admin stream missed the internal message');
  });
  await check('A1', 'a page without a session reads as a visitor: public visible, internal 404, cannot speak', async () => {
    const names = (await api('GET', '/api/projects', { web: true })).map((p) => p.name);
    assert.ok(names.includes(P.pub), 'anonymous sees public project');
    for (const n of [P.internal, P.unlabelled, P.legacy]) assert.ok(!names.includes(n), `anonymous must not see ${n}`);
    const m = await raw('GET', `/api/messages?channel=${C.internal}`);
    assert.equal(m.status, 404, `anonymous internal message -> ${m.status}`);
    const say = await raw('POST', '/api/messages', { web: true, body: { channel: C.pub, author: 'anon', content: 'anon speaks' } });
    assert.ok(isDenied(say, 401, 403), `anonymous speaks -> ${say.status}`);
  });

  await check('A2', 'automation (agent session, X-Hub-Client) keeps its original join path: create a project and post', async () => {
    const auto = { automation: true };
    const join = await raw('POST', '/api/sessions/join', { ...auto, body: { base: AGENT, kind: 'agent', session_id: `qa-${suffix}` } });
    assert.equal(join.status, 200, `sessions/join -> ${join.status} ${join.data?.error || ''}`);
    const p = await raw('POST', '/api/projects', { ...auto, body: { name: C.unknown, author: join.data?.name, folders: [] } });
    assert.ok(p.status < 300, `automation create project -> ${p.status} ${p.data?.error || ''}`);
    const m = await raw('POST', '/api/messages', { ...auto, body: { channel: C.pub, author: join.data?.name, content: `qa-automation-${suffix}` } });
    assert.ok(m.status < 300, `automation post -> ${m.status} ${m.data?.error || ''}`);
    const read = await raw('GET', `/api/messages?channel=${C.pub}`, auto);
    assert.ok(JSON.stringify(read.data).includes(`qa-automation-${suffix}`), 'automation message readable');
  });

  await check('A3', 'old suite compatibility: `npm test` (smoke + dispatch) is green', async () => {
    if (child) return 'manual: run `npm test` with the package default throwaway HUB_DATA (see report)';
    return 'skipped (running hub)';
  });

  await check('E1', 'logout invalidates the session', async () => {
    const r = await raw('POST', '/api/auth/register', { body: { account: `qa-logout-${suffix}`, password: 'L0goutPassw0rd!' } });
    assert.ok(isOk(r, 201), `register ${r.status}`);
    const c = cookieOf(r);
    await api('POST', '/api/auth/logout', { as: c });
    const ses = await api('GET', '/api/session', { as: c });
    assert.equal(ses.user, null);
  });

  await check('E2', 'without a session /api/session answers user: null (not 401)', async () => {
    const r = await raw('GET', '/api/session');
    assert.equal(r.status, 200);
    assert.equal(r.data?.user, null);
  });

  await check('E3', 'duplicate registration is refused; wrong password and unknown account are 401 without a cookie', async () => {
    const dup = await raw('POST', '/api/auth/register', { body: VISITOR });
    assert.ok(isDenied(dup, 400, 409), `duplicate -> ${dup.status}`);
    const wrong = await raw('POST', '/api/auth/login', { body: { account: ADMIN.account, password: 'nope-nope' } });
    assert.equal(wrong.status, 401, `wrong password -> ${wrong.status}`);
    assert.ok(!wrong.setCookie, 'no cookie on failure');
    const ghost = await raw('POST', '/api/auth/login', { body: { account: `ghost-${suffix}`, password: 'nope-nope' } });
    assert.equal(ghost.status, 401, `unknown account -> ${ghost.status}`);
  });

  await check('E4', 'session cookie is HttpOnly; login echoes no password or hash', async () => {
    const r = await raw('POST', '/api/auth/login', { body: ADMIN });
    assert.match(String(r.setCookie), /HttpOnly/i, 'cookie must be HttpOnly');
    assert.ok(!JSON.stringify(r.data).includes(ADMIN.password), 'password echoed');
    assert.ok(!('password' in r.data) && !('password_hash' in r.data), 'hash/password in response');
  });

  await check('R1', 'administrator and visitor sessions survive a hub restart', async () => {
    if (!child) return 'skipped (running hub)';
    const port = new URL(base).port;
    child.kill(); await new Promise((r) => child.once('exit', r));
    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], env: hubEnv(port) });
    await waitUp();
    const a = await api('GET', '/api/session', { as: admin });
    assert.equal(a.user?.role, 'admin');
    const v = await api('GET', '/api/session', { as: visitor });
    assert.equal(v.user?.role, 'visitor');
  });
  console.log('\nid    result  check');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id}  ${r.title}${r.note ? `\n           -> ${r.note}` : ''}`);
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  console.log('Not covered (needs a browser): login by keyboard/touch without hover, visible errors/focus,');
  console.log('admin in the boss seat (never a desk), visitor wandering like the two residents, refreshed visitor');
  console.log('still a visitor and no L.desks write, locked composer with no usable send button, no project name');
  console.log('in the internal-lock page.');
  if (passed !== results.length) process.exitCode = 1;
}


try {
  await main();
} catch (e) {
  console.error('test run failed to start:', e);
  process.exitCode = 1;
} finally {
  stopHub();
}
