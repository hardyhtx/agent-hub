// Scheduler ("日程"): at set times, post a message in a channel that @-mentions a worker, so the dispatcher
// runs the job there with that channel's memory, project folder and handoff notes — or, with no worker,
// just @-mention a person as a reminder (the desktop app turns that into a notification).
// Kinds: daily (HH:MM, optionally only on some weekdays), interval (every N minutes), once (at a date and time).
// With a watch_url (网页监控), each run the hub first reads the page itself and only posts when it changed
// (lib/webwatch.js) — unchanged checks cost no worker quota.
import { fetchLines, joinLines, diffLines, fmtDiff } from './webwatch.js';
const fail = (msg) => { throw Object.assign(new Error(msg), { status: 400 }); };
const J = (s, d = []) => { try { return JSON.parse(s ?? ''); } catch { return d; } };
const KINDS = ['daily', 'interval', 'once'];
const LATE_DAILY_MS = 6 * 3600_000; // a daily job missed by more than this (hub was off) is skipped, not run late

export function parseAt(v) { // "2026-11-25 09:00", ISO strings or epoch ms; local time
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v;
  const t = Date.parse(String(v).trim().replace(' ', 'T'));
  return Number.isFinite(t) ? t : null;
}

export function createScheduler(hub) {
  const { db } = hub;
  db.exec(`CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, worker TEXT, notify TEXT, channel TEXT, prompt TEXT,
    kind TEXT, time TEXT, days TEXT DEFAULT '[]', every INTEGER, at INTEGER, enabled INTEGER DEFAULT 1,
    next_run INTEGER, last_run INTEGER, last_msg INTEGER, created_by TEXT, created_at INTEGER)`);
  const cols = new Set(db.prepare('PRAGMA table_info(schedules)').all().map((c) => c.name));
  for (const [c, t] of [['watch_url', 'TEXT'], ['watch_match', 'TEXT'], ['watch_text', 'TEXT'], ['watch_checked', 'INTEGER'], ['watch_status', 'TEXT']]) {
    if (!cols.has(c)) db.exec(`ALTER TABLE schedules ADD COLUMN ${c} ${t}`);
  }
  const checking = new Set(); // ids whose page is being read right now
  const TICK = Number(process.env.HUB_SCHEDULE_TICK_MS || 20_000);

  const row = (r) => { if (!r) return r; const { watch_text, ...rest } = r; return { ...rest, days: J(r.days), enabled: !!r.enabled }; }; // the page text stays in the db
  const get = (id) => row(db.prepare('SELECT * FROM schedules WHERE id=?').get(Number(id)));
  const list = () => db.prepare('SELECT * FROM schedules ORDER BY id').all().map(row);
  const changed = () => hub.broadcast('schedules', list());

  // When should it run next, looking from `from` (ms)?
  function nextRun(s, from) {
    if (s.kind === 'once') return s.at && s.at > (s.last_run || 0) ? s.at : null;
    if (s.kind === 'interval') { const step = s.every * 60_000; return s.last_run ? Math.max(s.last_run + step, from) : from + step; }
    const [hh, mm] = s.time.split(':').map(Number);
    for (let i = 0; i < 8; i++) {
      const d = new Date(from); d.setDate(d.getDate() + i); d.setHours(hh, mm, 0, 0);
      if (d.getTime() > from && (!s.days.length || s.days.includes(d.getDay()))) return d.getTime();
    }
    return null;
  }

  function save(b, by) {
    const old = b.id ? get(b.id) : null;
    if (b.id && !old) fail(`找不到日程 #${b.id}`);
    const s = {
      name: String(b.name ?? old?.name ?? '').trim().slice(0, 60),
      worker: hub.normName(b.worker ?? old?.worker ?? '') || null,
      notify: hub.normName(b.notify ?? old?.notify ?? '') || null,
      channel: hub.normName(b.channel ?? old?.channel ?? ''),
      prompt: String(b.prompt ?? old?.prompt ?? '').trim().slice(0, 4000),
      kind: b.kind ?? old?.kind,
      time: String(b.time ?? old?.time ?? '').trim(),
      days: [...new Set((b.days ?? old?.days ?? []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort(),
      every: Math.floor(Number(b.every ?? old?.every)) || null,
      at: b.at !== undefined ? parseAt(b.at) : old?.at ?? null,
      enabled: b.enabled ?? old?.enabled ?? true,
      watch_url: String(b.watch_url ?? old?.watch_url ?? '').trim() || null,
      watch_match: String(b.watch_match ?? old?.watch_match ?? '').trim().slice(0, 200) || null,
    };
    if (s.watch_url) {
      let u; try { u = new URL(s.watch_url); } catch { fail('网址看起来不对，请贴完整网址（https:// 开头）'); }
      if (!/^https?:$/.test(u.protocol)) fail('只能监控 http:// 或 https:// 网址');
      if (!s.prompt) s.prompt = s.worker ? '看看这次网页变了什么（变化在上面），用几句话整理重点。' : '网页有变化，变化在上面。';
    }
    if (!s.name) fail('请输入日程名称');
    if (!s.prompt) fail(s.worker ? '请写要它做什么' : '请写提醒内容');
    if (!s.channel || !hub.getChannel(s.channel)) fail(`找不到频道 #${s.channel || '(未选)'}`);
    if (s.enabled && hub.getChannel(s.channel).archived) fail(`#${s.channel} 已归档，日程不能在那里执行；请换频道，或先取消归档`);
    if (!KINDS.includes(s.kind)) fail('请选择什么时候执行（每天／每隔一段时间／只一次）');
    if (s.kind === 'daily') {
      const m = /^(\d{1,2}):(\d{2})$/.exec(s.time);
      if (!m || +m[1] > 23 || +m[2] > 59) fail('时间请写成 09:00 这样');
      s.time = `${m[1].padStart(2, '0')}:${m[2]}`;
    }
    if (s.kind === 'interval' && !(s.every >= 5 && s.every <= 10080)) fail('间隔请填 5～10080 分钟（最长一周）');
    if (s.kind === 'once' && !s.at) fail('日期时间请写成 2026-11-25 09:00 这样');
    if (s.kind === 'once' && s.watch_url) fail('网页监控请选「每隔一段时间」或「每天固定时间」');
    const next = s.enabled ? nextRun({ ...s, last_run: old?.last_run }, Date.now()) : null;
    const vals = [s.name, s.worker, s.notify, s.channel, s.prompt, s.kind, s.time, JSON.stringify(s.days), s.every, s.at, s.enabled ? 1 : 0, next, s.watch_url, s.watch_match];
    let id = old?.id;
    if (old) {
      db.prepare('UPDATE schedules SET name=?, worker=?, notify=?, channel=?, prompt=?, kind=?, time=?, days=?, every=?, at=?, enabled=?, next_run=?, watch_url=?, watch_match=? WHERE id=?').run(...vals, id);
      if (old.watch_url !== s.watch_url || old.watch_match !== s.watch_match) // another page (or filter): start over from its current content
        db.prepare('UPDATE schedules SET watch_text=NULL, watch_checked=NULL, watch_status=NULL WHERE id=?').run(id);
    } else id = Number(db.prepare('INSERT INTO schedules (name, worker, notify, channel, prompt, kind, time, days, every, at, enabled, next_run, watch_url, watch_match, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(...vals, hub.normName(by) || 'system', Date.now()).lastInsertRowid);
    changed();
    return get(id);
  }

  // Post the job (or reminder) now. Returns the message, or null when its channel is gone.
  function fire(s, change = '') {
    if (!hub.getChannel(s.channel) || hub.getChannel(s.channel).archived) {
      db.prepare('UPDATE schedules SET enabled=0, next_run=NULL WHERE id=?').run(s.id);
      return null;
    }
    const who = s.worker || s.notify || s.created_by;
    const what = change ? '：网页有变化' : '';
    const head = s.worker ? `⏰ 日程「${s.name}」${what}（这是日程自动发出的工作，做完请直接回报结果）` : `⏰ 提醒「${s.name}」${what}`;
    const body = change ? `网址：${s.watch_url}${s.watch_match ? `（只看含「${s.watch_match}」的行）` : ''}\n${change}\n\n${s.prompt}` : s.prompt;
    // kind 'schedule' (not 'system') so the dispatcher still wakes the @-mentioned worker
    const msg = hub.postMessage({ channel: s.channel, author: 'system', content: `${who && who !== 'system' ? `@${who} ` : ''}${head}\n${body}`, kind: 'schedule' });
    // #日程 keeps a line for every run, also when the job itself runs in another channel (its result is copied there too)
    if (hub.SCHEDULE_CHANNEL && s.channel !== hub.SCHEDULE_CHANNEL) {
      hub.systemPost(hub.SCHEDULE_CHANNEL, 'system', `⏰ ${s.worker ? `「${s.name}」已发给 @${s.worker}` : `已提醒「${s.name}」`}（在 #${s.channel}，消息 #${msg.id}）${s.worker ? '，结果回报后会记在这里' : ''}`);
    }
    return msg;
  }
  function done(s, msg, now) { // record a run and work out the next one
    const last = { ...s, last_run: now };
    const next = s.kind === 'once' ? null : nextRun(last, now);
    db.prepare('UPDATE schedules SET last_run=?, last_msg=?, next_run=?, enabled=? WHERE id=?')
      .run(now, msg?.id ?? s.last_msg ?? null, next, s.kind === 'once' ? 0 : (s.enabled ? 1 : 0), s.id);
  }
  // 网页监控: read the page, compare with last time, and post only when it changed. Returns { message, status }.
  async function check(s, manual = false) {
    const prev = db.prepare('SELECT watch_text, watch_status FROM schedules WHERE id=?').get(s.id) || {};
    const note = (t) => hub.systemPost(hub.SCHEDULE_CHANNEL || s.channel, 'system', `👀 「${s.name}」${t}`);
    const store = (status, text) => db.prepare(`UPDATE schedules SET watch_checked=?, watch_status=?${text !== undefined ? ', watch_text=?' : ''} WHERE id=?`)
      .run(Date.now(), status, ...(text !== undefined ? [text] : []), s.id);
    const wasDown = String(prev.watch_status || '').startsWith('读不到');
    let text;
    try { text = joinLines(await fetchLines(s.watch_url, s.watch_match)); } catch (e) {
      const status = `读不到：${e.message}`;
      store(status);
      if (manual || !wasDown) note(`读不到网页：${e.message}\n${s.watch_url}${manual ? '' : '\n（之后一直读不到也不会每次通知，恢复时会说）'}`);
      return { message: null, status };
    }
    if (prev.watch_text == null) {
      const n = text ? text.split('\n').length : 0;
      const status = `已记下目前内容（${n} 行）`;
      store(status, text);
      note(`开始监控 ${s.watch_url}：已记下目前内容（${n} 行${s.watch_match ? `，只看含「${s.watch_match}」的行` : ''}），之后有变化才会通知`);
      return { message: null, status };
    }
    const d = diffLines(prev.watch_text, text);
    if (!d.added.length && !d.removed.length) {
      store('没有变化');
      if (wasDown) note('又读得到网页了，内容跟之前一样');
      return { message: null, status: '没有变化' };
    }
    const status = `有变化（＋${d.added.length} －${d.removed.length} 行）`;
    store(status, text);
    const message = fire(s, fmtDiff(d));
    if (message) db.prepare('UPDATE schedules SET last_msg=? WHERE id=?').run(message.id, s.id);
    return { message, status };
  }
  async function watchRun(s, now, manual = false) {
    if (checking.has(s.id)) return { message: null, status: '正在读网页…' };
    checking.add(s.id);
    try {
      if (!hub.getChannel(s.channel) || hub.getChannel(s.channel).archived) { db.prepare('UPDATE schedules SET enabled=0, next_run=NULL WHERE id=?').run(s.id); return { message: null, status: `#${s.channel} 已经不存在，日程已停用` }; }
      done(s, null, now); // the next run is set before the (slow) page read, so the timer doesn't start it twice
      return await check(s, manual);
    } finally { checking.delete(s.id); changed(); }
  }

  async function run(id) {
    const s = get(id);
    if (!s) fail(`找不到日程 #${id}`);
    if (s.watch_url) { const r = await watchRun(s, Date.now(), true); return { ...r, watch: r.status, schedule: get(id) }; }
    const msg = fire(s);
    if (!msg) fail(`#${s.channel} 已经不存在或已归档，日程已停用`);
    if (s.kind === 'once') db.prepare('UPDATE schedules SET last_run=?, last_msg=? WHERE id=?').run(Date.now(), msg.id, s.id); // running a one-off early keeps it scheduled
    else done(s, msg, Date.now());
    changed();
    return { message: msg, schedule: get(id) };
  }
  function remove(id) {
    db.prepare('DELETE FROM schedules WHERE id=?').run(Number(id));
    changed();
    return { ok: true };
  }
  function tick() {
    const now = Date.now();
    const due = db.prepare('SELECT * FROM schedules WHERE enabled=1 AND next_run IS NOT NULL AND next_run<=?').all(now).map(row);
    for (const s of due) {
      if (s.kind === 'daily' && now - s.next_run > LATE_DAILY_MS) { // a long-missed daily run is skipped, not run late
        db.prepare('UPDATE schedules SET next_run=? WHERE id=?').run(nextRun(s, now), s.id);
        continue;
      }
      if (s.watch_url) { watchRun(s, now).catch((e) => console.error('schedule watch', s.id, e)); continue; }
      try { done(s, fire(s), now); } catch (e) { console.error('schedule', s.id, e); }
    }
    if (due.length) changed();
  }
  setInterval(tick, TICK).unref();
  setTimeout(tick, 3000).unref(); // catch up shortly after the hub starts
  return { list, get, save, run, remove, tick };
}
