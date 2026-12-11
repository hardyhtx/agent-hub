/* Agent Hub web page: everything around the office — the top bar, the team roster, the member card, the conversation
   panel, the dock, the big windows (tasks, projects, handoff notes, schedules, workers), search (Ctrl K),
   notifications and toasts. Talks to the hub over /api and listens on /api/events.
   A plain script on purpose: office.js and the desktop app use its globals (state, me, api, esc, loadChannel, openForm…). */

// ---------- basics ----------
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  json(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
};
const state = {
  channel: 'general', channels: [], messages: new Map(), agents: [], tasks: [], roles: [], projects: [], settings: {},
  unread: {}, replyTo: null, lastSeen: store.json('hub.lastSeen', {}), recent: store.json('hub.recent', []), drafts: store.json('hub.drafts', {}),
  mentions: [], feed: null, events: [], schedules: null, dispatch: null, memory: null, older: {}, lastNote: {}, notes: {},
};
let me = store.get('hub.name', '');
// Web sign-in (GET /api/session). Until it answers nothing may be edited; a visitor may only look.
let session = { loaded: false, error: false, user: null };
let authNotice = ''; // shown above the sign-in card (signed out, session expired, …)
const isVisitorUser = () => !!session.user && session.user.role !== 'admin';
const isAdminUser = () => !!session.user && session.user.role === 'admin';
const roleLabel = (u) => (u?.role === 'admin' ? '管理员' : u?.role === 'visitor' ? '访客' : '未登录');
const saysVisitor = (msg) => /访客|visitor/i.test(String(msg || ''));
const adminOnlyMsg = '这个操作需要管理员权限，请用管理员账号登录。';
function isAdminOnlyPath(path) {
  if (/^\/api\/(dispatch(\/|$)|schedules|base-layout|settings|roles|profiles)/.test(path)) return true;
  if (/^\/api\/(channels|projects)\/(delete|archive)$/.test(path)) return true;
  if (/^\/api\/messages\/delete$/.test(path)) return true;
  if (/^\/api\/projects\/(office|category)$/.test(path)) return true;
  if (/^\/api\/(agents\/(kick|rename|project))$/.test(path)) return true;
  return false;
}
// admin-only actions made by a visitor (or by nobody yet) stay in the page instead of bouncing off a 403
function needsAdmin(path) {
  if (session.loaded && !session.user) { openAuth('请先登录，再用管理员账号执行这个操作。'); return true; }
  if (isVisitorUser() && isAdminOnlyPath(path)) { alert(adminOnlyMsg); return true; }
  return false;
}
const BROADCAST = new Set(['all', 'everyone', 'here']);
const ALL_AI_RULE = '@allai'; // server-reserved working-group rule: every non-human member
const FIXED_CH = new Set(['general', '日程']); // can't be deleted or archived
const SCHED_CH = '日程';
const enc = encodeURIComponent;

const api = async (method, path, body) => {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let d = null;
  try { d = await r.json(); } catch {}
  if (!r.ok) {
    const err = new Error(d?.error || `请求失败（${r.status}）`); err.status = r.status;
    // the sign-in itself answers 401 for a wrong password: leave that to the form
    // Only 401 means the session is gone: a 403 (an admin-only read or a visitor write) keeps the page read-only.
    if (r.status === 401 && session.loaded && !/^\/api\/auth\//.test(path)) signedOut();
    // A visitor's background heartbeat is a write the server refuses: drop it here instead of on every tick.
    if (r.status === 403 && isVisitorUser() && /^\/api\/agents\/heartbeat$/.test(path)) return null;
    throw err;
  }
  return d;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s || '').trim().toLowerCase().replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^-+|-+$/g, '');
const plain = (s) => String(s || '').replace(/```[\s\S]*?```/g, '[代码]').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();
const saveSeen = () => store.set('hub.lastSeen', JSON.stringify(state.lastSeen));

// ---------- colours, names, avatars ----------
const PALETTE = ['#5865f2', '#eb459e', '#3ba55c', '#faa61a', '#ed4245', '#9b59b6', '#1abc9c', '#e67e22', '#3498db'];
const KNOWN = { claude: '#d97757', codex: '#10a37f', gemini: '#4285f4', system: '#6d7682' };
const hashOf = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7);
const hashColor = (name) => PALETTE[hashOf(name) % PALETTE.length];
function color(name) {
  const a = agentOf(name);
  const role = a?.roles?.length && state.roles.find((r) => r.name === a.roles[0]);
  if (role) return role.color;
  const base = a?.base || String(name).replace(/-\d+$/, '');
  return KNOWN[name] || KNOWN[base] || hashColor(name);
}
const PCOLORS = ['#e2683c', '#c9922e', '#3d7be0', '#2fa58b', '#9b59b6', '#d14d8a', '#5b8c3a', '#7a6fd8', '#c0563d', '#2b8fb3'];
const projColor = (name) => PCOLORS[hashOf(name) % PCOLORS.length];
const initial = (name) => (name === 'system' ? '⚙' : [...String(name)][0]?.toUpperCase() || '?');
const agentOf = (name) => state.agents.find((a) => a.name === name);
const chan = (name) => state.channels.find((c) => c.name === name);
const proj = (name) => name && state.projects.find((p) => p.name === name);
// an archived project shows only in the projects panel's archive: its channels, tasks, notes and messages stay out of the rest
const shelved = (project) => !!proj(project)?.archived;
const liveCh = (name) => { const c = chan(name); return !!c && !shelved(c.project); };
const roleColor = (name) => state.roles.find((r) => r.name === name)?.color;
// what the small line under a name shows: the member's label, else the default identity
const labelOf = (a) => a?.label || (a?.kind === 'human' ? '人类' : a?.base || 'AI');
// Offline auto-numbered sessions (codex-2, codex-3…) are just released name slots: hidden everywhere.
const isSlot = (a) => a.kind !== 'human' && !a.online && !a.worker && a.name !== a.base && /^.+-\d+$/.test(a.name) && a.name.startsWith(a.base + '-');
const isTemp = (a) => a.kind !== 'human' && !a.worker && !!a.base && a.name !== a.base && a.name.startsWith(a.base + '-') && /-\d+$/.test(a.name);
const people = () => state.agents.filter((a) => a.name !== 'system' && !isSlot(a));
function avatarHtml(name, cls = '', o = {}) {
  const url = o.src !== undefined ? o.src : agentOf(name)?.avatar;
  const st = o.st ? ` data-st="${o.st}"` : '';
  const ic = o.ic ? `<i class="ic">${o.ic}</i>` : '';
  return url ? `<span class="av img ${cls}"${st}><img src="${esc(url)}" alt="">${ic}</span>`
    : `<span class="av ${cls}" style="--c:${color(name)}"${st}>${esc(initial(name))}${ic}</span>`;
}
function ptag(name, { btn = false, short = false } = {}) {
  const p = proj(name); if (!p) return '';
  const t = esc(p.title || p.name);
  return `<${btn ? 'button type="button"' : 'span'} class="ptag" data-proj="${esc(p.name)}" style="--pc:${projColor(p.name)}" title="项目：${t}">${short ? '' : '📁 '}${t}</${btn ? 'button' : 'span'}>`;
}
const CHEV = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'; // a small chevron pointing down; rotate it for other directions
const chIcon = (c) => (c?.archived ? '📦' : c?.roles?.length ? '🔒' : '#');
const chips = (roles) => (roles?.length ? `<div class="chips">${roles.map((r) => `<span class="chip"><i style="background:${roleColor(r)}"></i>${esc(r)}</span>`).join('')}</div>` : '');

// ---------- time ----------
const pad = (n) => String(n).padStart(2, '0');
const hm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
function fmtTime(ms) { return (sameDay(ms, Date.now()) ? '今天 ' : new Date(ms).toLocaleDateString() + ' ') + hm(ms); }
function dayWord(t) { return sameDay(t, Date.now()) ? '今天' : sameDay(t, Date.now() + 86400000) ? '明天' : sameDay(t, Date.now() - 86400000) ? '昨天' : `${new Date(t).getMonth() + 1}/${new Date(t).getDate()}`; }
const whenAt = (t) => (sameDay(t, Date.now()) ? '' : dayWord(t) + ' ') + hm(t);
function ago(t) {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return dayWord(t) === '昨天' ? '昨天' : dayWord(t);
}
function agoShort(t) {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  return s < 60 ? '刚刚' : s < 3600 ? `${Math.floor(s / 60)} 分` : s < 86400 ? `${Math.floor(s / 3600)} 小时` : dayWord(t);
}
const dur = (t) => { const m = Math.floor((Date.now() - t) / 60000); return m < 1 ? '不到 1 分钟' : m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`; };
const mins = dur; // office.js
function dayLabel(t) { const w = '日一二三四五六'[new Date(t).getDay()]; return sameDay(t, Date.now()) ? '今天' : sameDay(t, Date.now() - 86400000) ? '昨天' : `${new Date(t).getMonth() + 1} 月 ${new Date(t).getDate()} 日（${w}）`; }

// ---------- images ----------
// crop to a centered square and shrink, so avatars stay small (~10-30KB)
function resizeImage(file, size = 256) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(img.width, img.height);
      const c = document.createElement('canvas'); c.width = c.height = size;
      c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
      URL.revokeObjectURL(img.src);
      const webp = c.toDataURL('image/webp', 0.85);
      resolve(webp.startsWith('data:image/webp') ? webp : c.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('无法读取这张图片'));
    img.src = URL.createObjectURL(file);
  });
}
// Big photos are scaled down before sending (max 2560px, server limit 10MB). Small files are sent as-is.
function prepImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const max = 2560;
      if (img.width <= max && img.height <= max && file.size <= 4 * 1024 * 1024) {
        const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => reject(new Error('无法读取这张图片')); r.readAsDataURL(file);
      } else {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        const webp = c.toDataURL('image/webp', 0.9);
        resolve(webp.startsWith('data:image/webp') ? webp : c.toDataURL('image/jpeg', 0.9));
      }
      URL.revokeObjectURL(img.src);
    };
    img.onerror = () => reject(new Error('无法读取这张图片'));
    img.src = URL.createObjectURL(file);
  });
}
function showImage(src) { const v = $('#viewer'); v.querySelector('img').src = src; v.querySelector('a').href = src; v.classList.add('on'); }

function md(text) {
  const blocks = [];
  let s = String(text).replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => { blocks.push(code.replace(/\n$/, '')); return `\u0000${blocks.length - 1}\u0000`; });
  s = esc(s)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|\n)&gt; ?([^\n]*)/g, '$1<blockquote>$2</blockquote>')
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[^\w/])@([\p{L}\p{N}_.-]+)/gu, (_, pre, n) => {
      const rc = roleColor(n.toLowerCase());
      return `${pre}<span class="ment-t" ${rc ? `style="background:${rc}2e;color:${rc}"` : ''}>@${n}</span>`;
    });
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<pre><code>${esc(blocks[i])}</code></pre>`).replace(/<\/blockquote>\n/g, '</blockquote>');
}

// ---------- day / night ----------
const darkMq = matchMedia('(prefers-color-scheme: dark)');
const themePref = () => store.get('hub.theme', 'auto');
function applyTheme() {
  const p = themePref(), dark = p === 'dark' || (p === 'auto' && darkMq.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const b = $('#htheme'); if (b) { b.textContent = dark ? '☀️' : '🌙'; b.title = dark ? '换成白天（浅色）' : '换成夜晚（深色）'; }
}
function setTheme(p) { store.set('hub.theme', p); applyTheme(); }
const toggleTheme = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
darkMq.addEventListener?.('change', applyTheme);
applyTheme();

// ---------- who is doing what ----------
const myRoles = () => agentOf(me)?.roles || [];
const reachesMe = (m) => !!me && m.author !== me && m.mentions.some((x) => x === me || BROADCAST.has(x) || myRoles().includes(x));
const unreadMentions = () => state.mentions.filter((m) => m.id > (state.lastSeen[m.channel] || 0));
function asks() { // AI members whose @-me hasn't been read yet: name -> their newest such message
  const map = new Map();
  for (const m of unreadMentions()) { const a = agentOf(m.author); if (a && a.kind !== 'human' && !map.has(a.name)) map.set(a.name, m); }
  return map;
}
function stOf(a, ask = asks()) { // work | sleep | call (asked you something) | idle | off
  if (!a) return 'off';
  if (a.working) return 'work';
  if (a.continues?.length) return 'sleep';
  if (ask.has(a.name)) return 'call';
  return a.online || a.worker ? 'idle' : 'off'; // a dispatch worker with nothing to do is always around
}
const TYPE_TITLE = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini（agy）' };
const workerOf = (name) => state.dispatch?.workers?.find((w) => w.name === name);
function activityHtml(a, st, ask) {
  if (st === 'work') return `⌨ <b>#${esc(a.working.channel)}</b> · ${dur(a.working.started)}${a.working.queued ? ` · 排队 ${a.working.queued}` : ''}`;
  if (st === 'sleep') { const c = a.continues[0]; return `💤 ${whenAt(c.at)} 回 #${esc(c.channel)} 继续`; }
  if (st === 'call') return `📣 在 #${esc(ask.get(a.name).channel)} 找你`;
  if (st === 'idle') {
    if (a.name === me) { const n = unreadMentions().length; return n ? `📣 ${n} 则 @你还没看` : '💻 在线'; }
    if (a.kind === 'human') return '💻 在线';
    return a.status ? `💬 ${esc(a.status)}` : a.worker ? '🚶 待命中' : '🚶 在线，没有工作';
  }
  return `🌙 ${a.last_seen ? ago(a.last_seen) + '离开' : '离线'}`;
}

// ---------- modal form ----------
// fields: {key, label, type: text|textarea|color|checkbox|checks|select|html|avatar, value, options:[{value,label,color}], hint, placeholder}
function openForm({ title, fields, okText = '保存', deletable = false, deleteText = '删除', deleteConfirm = '确定要删除吗？', required = false, cancelText = '取消', onSubmit }) {
  const form = $('#dlgform');
  fields = fields.filter(Boolean);
  form.innerHTML = `<h3>${esc(title)}</h3>` + fields.map((f) => {
    const id = 'f_' + f.key;
    if (f.type === 'html') return `<div class="f">${f.label ? `<span class="flabel">${esc(f.label)}</span>` : ''}${f.html}</div>`;
    if (f.type === 'checkbox') return `<label class="f inline"><input type="checkbox" id="${id}" ${f.value ? 'checked' : ''}> ${esc(f.label)}</label>${f.hint ? `<small style="color:var(--ink3);margin-top:-8px">${esc(f.hint)}</small>` : ''}`;
    if (f.type === 'avatar') return `<label class="f">${esc(f.label)}<div class="avedit"><span id="${id}_prev">${avatarHtml(f.name, 'l', { src: f.value || null })}</span><div class="col2"><input type="file" id="${id}" accept="image/png,image/jpeg,image/webp,image/gif"><label class="f inline"><input type="checkbox" id="${id}_rm"> 移除头像</label></div></div></label>`;
    let input;
    if (f.type === 'textarea') input = `<textarea id="${id}" rows="${f.rows || 3}" placeholder="${esc(f.placeholder || '')}">${esc(f.value || '')}</textarea>`;
    else if (f.type === 'color') input = `<input type="color" id="${id}" value="${esc(f.value || '#5865f2')}">`;
    else if (f.type === 'select') input = `<select id="${id}">${f.options.map((o) => `<option value="${esc(o.value)}" ${o.value === (f.value ?? '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
    else if (f.type === 'checks') input = `<div class="checks" id="${id}">${f.options.length ? f.options.map((o) => `<label><input type="checkbox" value="${esc(o.value)}" ${(f.value || []).includes(o.value) ? 'checked' : ''}>${o.color ? `<i style="width:10px;height:10px;border-radius:50%;background:${o.color}"></i>` : ''}${esc(o.label)}</label>`).join('') : `<span style="color:var(--ink3)">${esc(f.empty || '（没有选项）')}</span>`}</div>`;
    else input = `<input id="${id}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}" ${f.readonly ? 'readonly style="opacity:.6"' : ''}${f.list ? ` list="${id}_dl" autocomplete="off"` : ''}>${f.list ? `<datalist id="${id}_dl">${f.list.map((o) => `<option value="${esc(o)}">`).join('')}</datalist>` : ''}`;
    return `<label class="f">${esc(f.label)}${f.hint ? ` <small>${esc(f.hint)}</small>` : ''}${input}</label>`;
  }).join('') + `<div class="err" id="dlgerr"></div><div class="btns">${deletable ? `<button type="button" class="del" id="dlgdel">${esc(deleteText)}</button>` : ''}<button type="button" class="cancel" id="dlgcancel">${esc(cancelText)}</button><button class="ok" value="ok">${esc(okText)}</button></div>`;
  const d = $('#dlg');
  const read = () => Object.fromEntries(fields.filter((f) => f.type !== 'html').map((f) => {
    const el = $('#f_' + f.key);
    if (f.type === 'checkbox') return [f.key, el.checked];
    if (f.type === 'avatar') return [f.key, { file: el.files[0] || null, remove: $('#f_' + f.key + '_rm').checked }];
    if (f.type === 'checks') return [f.key, [...el.querySelectorAll('input:checked')].map((i) => i.value)];
    return [f.key, el.value.trim()];
  }));
  const run = async (values) => {
    const ok = form.querySelector('.ok'); ok.disabled = true;
    try { await onSubmit(values); if (form.dataset.gen === gen) d.close(); } catch (e) { $('#dlgerr').textContent = e.message; } finally { ok.disabled = false; }
  };
  const gen = String(Math.random()); form.dataset.gen = gen; // a submit that opens another form must not close it
  form.onsubmit = (e) => { e.preventDefault(); run(read()); };
  $('#dlgcancel').onclick = () => d.close();
  $('#dlgcancel').style.display = required ? 'none' : '';
  d.oncancel = required ? (e) => e.preventDefault() : null;
  if (deletable) $('#dlgdel').onclick = () => { if (confirm(deleteConfirm)) run({ __delete: true }); };
  for (const f of fields.filter((x) => x.type === 'avatar')) {
    $('#f_' + f.key).onchange = (e) => {
      const file = e.target.files[0];
      if (file) { $('#f_' + f.key + '_prev').innerHTML = avatarHtml(f.name, 'l', { src: URL.createObjectURL(file) }); $('#f_' + f.key + '_rm').checked = false; }
    };
  }
  if (!d.open) d.showModal();
  form.querySelector('input:not([readonly]):not([type=checkbox]):not([type=file]),textarea')?.focus();
}
const closeForm = () => $('#dlg').open && $('#dlg').close();

// ---------- top bar ----------
let hlFilter = null, hoverName = null; // which members the office lights up: a status filter, or the roster row under the mouse
function applyHighlight() {
  const names = hlFilter ? people().filter((a) => stOf(a) === hlFilter && !(hlFilter === 'idle' && a.kind === 'human')).map((a) => a.name) : hoverName ? [hoverName] : null;
  window.office?.highlight?.(names);
}
function renderHud() {
  const ps = people(), ask = asks();
  const n = { work: 0, idle: 0, sleep: 0 };
  for (const a of ps) { const s = stOf(a, ask); if (s === 'work') n.work++; else if (s === 'sleep') n.sleep++; else if (s === 'idle' && a.kind !== 'human') n.idle++; }
  const um = unreadMentions().length;
  const pill = (k, cls, text, title) => `<button class="stp ${cls}${hlFilter === k ? ' on' : ''}" data-hl="${k}" title="${title}">${text}</button>`;
  let html = '';
  if (n.work) html += pill('work', 'st-work', `⌨ ${n.work} 工作中`, '在办公室标出正在工作的人（再按一次取消）');
  if (um) html += pill('call', 'st-call', `📣 ${um} 找你`, '有人 @ 你，还没看');
  if (n.idle) html += pill('idle', 'st-idle', `🚶 ${n.idle} 闲着`, '在办公室标出没事做的 AI（再按一次取消）');
  if (n.sleep) html += pill('sleep', 'st-sleep', `💤 ${n.sleep} 等额度`, '额度用完、等重置后自动继续（再按一次取消）');
  $('#hstats').innerHTML = html || `<span class="st-none">${ps.some((a) => a.online && a.name !== me) ? '☕ 大家都闲着' : '🌙 大家都不在'}</span>`;
  if (hlFilter && hlFilter !== 'call' && !html.includes(`data-hl="${hlFilter}"`)) { hlFilter = null; applyHighlight(); }
  $('#hbelln').hidden = !um; $('#hbelln').textContent = um > 99 ? '99+' : um;
  $('#meav').innerHTML = me ? avatarHtml(me, 's') : '';
  $('#mename').textContent = me ? `${me} · ${roleLabel(session.user)}` : '';
}
$('#hstats').onclick = (e) => {
  const b = e.target.closest('[data-hl]'); if (!b) return;
  if (b.dataset.hl === 'call') return openNotif('me');
  hlFilter = hlFilter === b.dataset.hl ? null : b.dataset.hl;
  renderHud(); renderRoster(); applyHighlight();
};
$('#hc').onclick = () => openPal();
$('#htheme').onclick = toggleTheme;
$('#hbell').onclick = () => (isNotifOpen() ? closeNotif() : openNotif());
$('#hroster').onclick = () => setShowRoster(!document.body.classList.contains('show-roster'));
function setShowRoster(on) { document.body.classList.toggle('show-roster', on); $('#hroster').classList.toggle('on', on); } // narrow screens: the team list full-screen
$('#hme').onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect(), p = themePref();
  const admin = isAdminUser(), who = session.user?.account || '';
  openCtx(r.right - 220, r.bottom + 6, `${me}（你）· ${roleLabel(session.user)}`, [
    ...(admin ? [
      { icon: '🖼', label: '我的头像和标签', run: () => editProfile(me) },
      { icon: '✏️', label: '改名', run: renameMe },
      '-',
    ] : []),
    { icon: '☀️', label: '白天（浅色）', chk: p === 'light', run: () => setTheme('light') },
    { icon: '🌙', label: '夜晚（深色）', chk: p === 'dark', run: () => setTheme('dark') },
    { icon: '🖥', label: '跟电脑设置一样', chk: p === 'auto', run: () => setTheme('auto') },
    ...(admin ? ['-', { icon: '🏷', label: '分组', run: editRoles }, { icon: '⚙', label: '设置', run: editSettings }] : []),
    '-',
    { icon: '🚪', label: `退出登录${who ? `（${who}）` : ''}`, run: signOut },
  ]);
};
$('#brand').onclick = () => window.office?.fit();

// ---------- team roster ----------
const ST_LABEL = { work: '工作中', call: '找你', idle: '在线', sleep: '休息', off: '不在' };
const ST_ORDER = { work: 0, call: 1, idle: 2, sleep: 3, off: 4 };
const roleMembers = (name) => people().filter((a) => a.roles?.includes(name));
function rosterFoldDefault(key) {
  if (key.startsWith('role:')) return true; // a named group starts folded, so the roster stays readable
  if (key === 'sec:offline') return store.get('hub.showOff', '1') !== '1'; // keep the old "hide offline" preference
  return false;
}
function isRosterFolded(key) {
  const saved = store.json('hub.rfold', {});
  return saved && typeof saved === 'object' && Object.prototype.hasOwnProperty.call(saved, key) ? !!saved[key] : rosterFoldDefault(key);
}
function setRosterFolded(key, folded) {
  const saved = store.json('hub.rfold', {});
  const next = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  next[key] = folded;
  store.set('hub.rfold', JSON.stringify(next));
}
function toggleRosterFold(key) { setRosterFolded(key, !isRosterFolded(key)); renderRoster(); }
function rosterHead(key, label, count, { role = null, top = false } = {}) {
  const folded = isRosterFolded(key);
  return `<div class="rsec${top ? ' rtop' : ''}${role ? ' rgroup' : ''}${folded ? ' folded' : ''}"><button type="button" class="rfold" data-rfold="${esc(key)}" title="${folded ? '展开' : '收起'}${esc(label)}" aria-label="${folded ? '展开' : '收起'}${esc(label)}" aria-expanded="${!folded}">${CHEV}</button>${role ? `<button type="button" class="rseclabel group" data-role-open="${esc(role.name)}" title="查看并编辑 @${esc(role.name)}"><i style="background:${esc(role.color)}"></i><span>@${esc(role.name)}</span></button>` : `<button type="button" class="rseclabel" data-rfold="${esc(key)}"><span>${esc(label)}</span></button>`}<span class="rnum">${esc(count)}</span>${role ? `<button type="button" class="rfold redit" data-role-edit="${esc(role.name)}" title="编辑 @${esc(role.name)}">✎</button>` : ''}</div>`;
}
function rosterMember(a, st, ask, role) {
  const w = workerOf(a.name);
  const auto = !!role && !(role.members || []).includes(a.name);
  const tags = `${a.label && a.label !== a.name ? `<span class="tag">${esc(a.label)}</span>` : ''}${a.name === me ? '<span class="tag">你</span>' : ''}${isTemp(a) ? '<span class="tag">临时</span>' : ''}${a.worker ? '<span title="派员工：被 @ 时自动在背景开工">🤖</span>' : ''}${auto ? '<span class="tag" title="符合这个分组的自动加入规则">自动</span>' : ''}`;
  const dim = hlFilter && hlFilter !== 'call' && (st !== hlFilter || (hlFilter === 'idle' && a.kind === 'human'));
  return `<div class="mem${cardName === a.name ? ' sel' : ''}${dim ? ' dim' : ''}" data-member="${esc(a.name)}" title="${esc(a.name)}${w && !w.enabled ? '（派员工停用中）' : ''}">${avatarHtml(a.name, '', { st, ic: st === 'sleep' ? '💤' : st === 'call' ? '📣' : '' })}<div><div class="nm"><span class="x">${esc(a.name)}</span>${tags}</div><div class="ac ${st}">${activityHtml(a, st, ask)}</div></div></div>`;
}
function renderRoster() {
  if (isVisitorUser()) { rosterForVisitor(); return; }
  const ask = asks(), ps = people();
  $('#edgeL').classList.toggle('alert', ask.size > 0); // the hidden team list's edge lights up when someone is calling you
  const online = ps.filter((a) => stOf(a, ask) !== 'off').sort((x, y) => ST_ORDER[stOf(x, ask)] - ST_ORDER[stOf(y, ask)] || (x.kind === 'human') - (y.kind === 'human') || x.name.localeCompare(y.name));
  const offline = ps.filter((a) => stOf(a, ask) === 'off').sort((x, y) => (x.kind === 'human') - (y.kind === 'human') || x.name.localeCompare(y.name));
  let html = rosterHead('sec:online', '在线', online.length, { top: true });
  if (!isRosterFolded('sec:online')) html += online.map((a) => rosterMember(a, stOf(a, ask), ask)).join('');
  html += rosterHead('sec:offline', '不在', offline.length, { top: true });
  if (!isRosterFolded('sec:offline')) html += offline.map((a) => rosterMember(a, 'off', ask)).join('');
  html += rosterHead('sec:groups', '分组', `${state.roles.length} 组`, { top: true });
  if (!isRosterFolded('sec:groups')) {
    html += state.roles.map((r) => {
      const key = 'role:' + r.name;
      const list = roleMembers(r.name).sort((x, y) => ST_ORDER[stOf(x, ask)] - ST_ORDER[stOf(y, ask)] || (x.kind === 'human') - (y.kind === 'human') || x.name.localeCompare(y.name));
      return rosterHead(key, '@' + r.name, list.length, { role: r }) + (isRosterFolded(key) ? '' : (list.length ? list.map((a) => rosterMember(a, stOf(a, ask), ask, r)).join('') : '<div class="rempty">这个分组还没有成员</div>'));
    }).join('') || '<div class="rempty">还没有分组。从团队菜单 → 分组里新增。</div>';
  }
  $('#rlist').innerHTML = html || '<div class="nempty">还没有成员</div>';
  $('#rcount').textContent = `${ps.length} 人 · ${ps.filter((a) => a.online).length} 在线`;
}
function openRolePanel(name) {
  const r = state.roles.find((x) => x.name === name); if (!r) return editRoles();
  const members = roleMembers(name).sort((x, y) => ST_ORDER[stOf(x)] - ST_ORDER[stOf(y)] || x.name.localeCompare(y.name));
  const allAI = (r.members || []).includes(ALL_AI_RULE);
  const list = members.map((a) => {
    const st = stOf(a), auto = !(r.members || []).includes(a.name);
    return `<button type="button" class="rp-member" data-role-member="${esc(a.name)}" title="打开 ${esc(a.name)} 的成员卡">${avatarHtml(a.name, '', { st })}<span class="rp-text"><b>${esc(a.name)}</b><small>${esc(labelOf(a))}${a.worker ? ' · 派员工' : ''}${auto ? ' · 自动加入' : ' · 直接加入'}</small></span><span class="rp-state">${esc(ST_LABEL[st])}</span></button>`;
  }).join('');
  openForm({
    title: `分组：@${r.name}（${members.length} 人）`, okText: '编辑分组', cancelText: '关闭',
    fields: [{ key: 'members', type: 'html', html: `<small class="faint">这里是实际生效的成员，包含自动加入规则匹配到的人。${allAI ? '<span class="rp-rule">allAI · 所有 AI 自动加入</span>' : ''}点成员可打开成员卡。</small><div class="rp-list">${list || '<div class="rp-empty">这个分组还没有成员。点下方「编辑分组」添加成员或自动加入规则。</div>'}</div>` }],
    onSubmit: async () => editRole(name, 'panel'),
  });
  $('#dlgform .rp-list').onclick = (e) => {
    const m = e.target.closest('[data-role-member]'); if (!m) return;
    closeForm(); openMember(m.dataset.roleMember, { locate: true });
  };
}
$('#rlist').onclick = (e) => {
  const fold = e.target.closest('[data-rfold]'); if (fold) return toggleRosterFold(fold.dataset.rfold);
  const edit = e.target.closest('[data-role-edit]'); if (edit) return editRole(edit.dataset.roleEdit, 'panel');
  const role = e.target.closest('[data-role-open]'); if (role) return openRolePanel(role.dataset.roleOpen);
  const m = e.target.closest('[data-member]'); if (m) openMember(m.dataset.member, { locate: true });
};
$('#rlist').onmouseover = (e) => { const n = e.target.closest('[data-member]')?.dataset.member || null; if (n !== hoverName) { hoverName = n; if (!hlFilter) applyHighlight(); } };
$('#rlist').onmouseleave = () => { hoverName = null; if (!hlFilter) applyHighlight(); };
function setRosterMini(on) {
  $('#roster').classList.toggle('mini', on);
  $('#rmini').textContent = on ? '»' : '«'; $('#rmini').title = on ? '展开团队列表' : '收成头像列';
  store.set('hub.rmini', on ? '1' : '0');
}
$('#rmini').onclick = () => setRosterMini(!$('#roster').classList.contains('mini'));
$('#rmenu').onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect(), offFolded = isRosterFolded('sec:offline');
  openCtx(r.left, r.bottom + 6, '团队', [
    { icon: '🏷', label: '分组', hint: `${state.roles.length} 个`, run: editRoles },
    { icon: '🌙', label: '显示不在的成员', chk: !offFolded, run: () => { setRosterFolded('sec:offline', !offFolded); renderRoster(); } },
    ahItems()[0],
    '-',
    { icon: '🪑', label: '调整座位', run: () => toggleSeats(true) },
  ]);
};

// ---------- member card ----------
let cardName = null, cardRecent = null;
function openMember(name, { locate = false } = {}) {
  if (isVisitorUser()) { alert('访客模式：成员卡只对管理员开放。'); return; } // the roster is admin-only, so no card opens for a visitor
  if (!name) return;
  if (name.startsWith('npc:')) return window.office?.npcInfo?.(name.slice(4));
  if (!agentOf(name)) return;
  const fresh = cardName !== name || $('#card').hidden;
  cardName = name;
  $('#card').hidden = false;
  if (fresh) {
    cardRecent = null; renderCard(true);
    api('GET', `/api/search?author=${enc(name)}&limit=3`).then((l) => { if (cardName === name) { cardRecent = notShelved(l); renderCardRecent(); } }).catch(() => {});
  }
  if (locate) window.office?.locate?.(name, { zoom: false }); // a flash where they are (the 📍 button zooms in)
  renderRoster();
  setShowRoster(false);
}
function closeMember() { if (!cardName) return; cardName = null; $('#card').hidden = true; renderRoster(); }
function cardChannels(a) { // conversations this member can see (and post in)
  return state.channels.filter((c) => !c.archived && (a.kind === 'human' || !c.roles.length || c.roles.some((r) => a.roles.includes(r))));
}
function renderCard(full = false) {
  const a = agentOf(cardName);
  if (!a) return closeMember();
  const st = stOf(a), seat = window.office?.seatOf?.(a.name), w = workerOf(a.name);
  const kind = a.kind === 'human' ? '👤 人类' : a.worker ? `🤖 派员工${w ? ' · ' + (TYPE_TITLE[w.type] || w.type) : ''}` : `🧠 ${esc(a.base)} 对话`;
  const seatText = !seat ? '' : seat.boss ? ' · 🏢 角落办公室' : seat.desk != null ? ` · 🪑 ${seat.desk + 1} 号工位${seat.temp ? '（临时）' : ''}` : seat.temp ? ' · 🪑 没有空位，在茶水区等' : '';
  const hd = `<div class="hd">${avatarHtml(a.name, 'l', { st })}<div style="min-width:0;flex:1"><div class="nm"><span style="overflow:hidden;text-overflow:ellipsis">${esc(a.name)}</span>${a.label && a.label !== a.name ? `<span class="tag">${esc(a.label)}</span>` : ''}${a.name === me ? '<span class="tag">你</span>' : ''}<span class="sp"></span><button class="ib" data-cact="close" title="关闭（Esc）">✕</button></div><div class="sub">${kind}${seatText}</div>${chips(a.roles)}</div></div>`;
  let box;
  if (st === 'work') box = `<div class="stbox work"><div style="flex:1"><div class="big">⌨ 正在处理 #${esc(a.working.channel)}</div><div class="small">已经 ${dur(a.working.started)}${a.working.queued ? ` · 后面还有 ${a.working.queued} 件排队` : ''}</div></div>${a.worker ? '<button class="btn warn sm" data-cact="stop">⏹ 停止</button>' : ''}</div>`;
  else if (st === 'sleep') { const c = a.continues[0]; box = `<div class="stbox sleep"><div style="flex:1"><div class="big">💤 额度用完，在休息</div><div class="small">${whenAt(c.at)} 回 #${esc(c.channel)} 自动继续</div></div><button class="btn sm ghost" data-cact="cancel" data-ch2="${esc(c.channel)}">取消</button></div>`; }
  else if (st === 'call') { const m = asks().get(a.name); box = `<div class="stbox call"><div style="flex:1"><div class="big">📣 在 #${esc(m.channel)} 找你</div><div class="small">${esc(plain(m.content).slice(0, 70))}</div></div><button class="btn sm" data-cact="goask">去看</button></div>`; }
  else if (st === 'idle') box = `<div class="stbox idle"><div class="big">${a.name === me ? '💻 这是你' : a.kind === 'human' ? '💻 在线' : a.worker ? '🚶 待命中，被 @ 就会开工' : '🚶 在线，现在没有工作'}</div></div>`;
  else box = `<div class="stbox"><div class="big">🌙 不在${a.last_seen ? ` · ${ago(a.last_seen)}离开` : ''}</div></div>`;
  const say = a.status ? `<div class="say">💬 ${a.kind === 'human' ? '状态' : '它说'}：${esc(a.status)}</div>` : '';
  const target = a.working?.channel || a.continues?.[0]?.channel;
  const acts = `${target ? `<button class="btn" data-cact="go" data-ch2="${esc(target)}">💬 到 #${esc(target)}</button>` : ''}<button class="btn" data-cact="locate">📍 在办公室找出来</button><button class="btn" data-cact="more">⋯ 更多</button>`;
  if (full) {
    const chs = cardChannels(a);
    const def = [a.working?.channel, a.continues?.[0]?.channel, a.project, state.channel, 'general'].find((n) => n && chs.some((c) => c.name === n));
    const human = a.kind === 'human';
    const assign = a.name === me ? '' : `<div class="assign"><div class="lbl" style="margin:0">${human ? `留言给 ${esc(a.name)}` : '交代工作'}</div><textarea id="ctext" rows="2" placeholder="${human ? '想跟他说什么…' : `例如：帮我看一下…（会在选的对话里 @${esc(a.name)}）`}"></textarea><div class="row"><select id="cch" title="在哪个对话说">${chs.map((c) => `<option value="${esc(c.name)}" ${c.name === def ? 'selected' : ''}>在 #${esc(c.name)}</option>`).join('')}</select><span class="sp"></span><span class="done" id="cdone"></span><button class="btn pri sm" id="csend">@${esc(a.name)} 送出</button></div></div>`;
    $('#card').innerHTML = `<div id="chd">${hd}</div><div id="cst">${box}${say}</div>${assign}<div id="crecent"></div><div class="acts" id="cacts">${acts}</div>`;
    renderCardRecent();
  } else {
    $('#chd').innerHTML = hd; $('#cst').innerHTML = box + say; $('#cacts').innerHTML = acts;
  }
}
function renderCardRecent() {
  const el = $('#crecent'); if (!el) return;
  el.innerHTML = !cardRecent ? '' : cardRecent.length
    ? `<div class="lbl">最近说的话</div><div class="recent">${cardRecent.map((m) => `<div data-mjump="${m.id}" data-mch="${esc(m.channel)}" title="跳到这则消息"><span>${agoShort(m.created_at)}</span><span><b>#${esc(m.channel)}</b>　${esc(plain(m.content).slice(0, 90) || (m.images?.length ? '[图片]' : ''))}</span></div>`).join('')}</div>`
    : '<div class="faint" style="font-size:12px">还没说过话</div>';
}
async function sendAssign() {
  const a = agentOf(cardName), t = $('#ctext'), ch = $('#cch')?.value, text = t?.value.trim();
  if (!a || !text || !ch) return t?.focus();
  $('#csend').disabled = true;
  try {
    await api('POST', '/api/messages', { channel: ch, author: me, content: `@${a.name} ${text}`, kind_of_author: 'human' });
    t.value = ''; $('#cdone').textContent = `✓ 已送到 #${ch}`;
    if (state.channel !== ch || !chatOpen()) loadChannel(ch, { quiet: true }).then(() => setChat(true));
  } catch (e) { alert('送出失败：' + e.message); }
  $('#csend').disabled = false;
}
$('#card').addEventListener('click', (e) => {
  if (e.target.closest('#csend')) return sendAssign();
  const j = e.target.closest('[data-mjump]'); if (j) return jumpToMessage(j.dataset.mch, Number(j.dataset.mjump));
  const b = e.target.closest('[data-cact]'); if (!b) return;
  const a = agentOf(cardName); if (!a) return;
  const act = b.dataset.cact;
  if (act === 'close') closeMember();
  else if (act === 'stop') stopWork(a.name);
  else if (act === 'cancel') cancelContinue(a.name, b.dataset.ch2);
  else if (act === 'goask') { const m = asks().get(a.name); if (m) jumpToMessage(m.channel, m.id); }
  else if (act === 'go') loadChannel(b.dataset.ch2);
  else if (act === 'locate') window.office?.locate?.(a.name);
  else if (act === 'more') { const r = b.getBoundingClientRect(); openCtx(r.left, r.bottom + 6, a.name, memberMenu(a.name).filter((it) => !it || it === '-' || it.label !== '打开成员卡')); }
});
$('#card').addEventListener('keydown', (e) => { if (e.target.id === 'ctext' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendAssign(); } });
function stopWork(name) { if (confirm(`停止 ${name} 目前的工作？`)) api('POST', '/api/dispatch/stop', { name }).catch((err) => alert(err.message)); }
function cancelContinue(name, channel) {
  api('POST', '/api/dispatch/cancel', { name, channel }).then(() => api('GET', '/api/agents')).then((d) => { state.agents = d; renderPeople(); }).catch((err) => alert(err.message));
}
function kickMember(name) {
  const a = agentOf(name); if (!a) return;
  const ask = a.kind !== 'human'
    ? `把 ${name} 移出工作群？\n\n这个对话之后不能再使用 agent-hub 工具（AI 会收到「已被移除」的提示）。名字会空出来给新对话使用，消息纪录会保留。`
    : `把 ${name} 从成员列表移除？（如果那个人的网页还开着，重新整理后会再出现）`;
  if (confirm(ask)) api('POST', '/api/agents/kick', { name, by: me }).then(() => { if (cardName === name) closeMember(); }).catch((err) => alert(err.message));
}

// ---------- the conversation panel ----------
const chatOpen = () => document.body.classList.contains('chat-open');
function setChat(open) {
  const was = chatOpen();
  if (open) setShowRoster(false);
  document.body.classList.toggle('chat-open', open);
  store.set('hub.chat', open ? '1' : '0');
  if (open && !was) { pushRecent(state.channel); markSeen(state.channel); renderMessages.done = false; renderMessages(); renderChatBits(); renderUnread(); setTimeout(() => $('#input').focus(), 0); }
  if (!open) closePicker();
  if (open !== was) { renderDock(); window.office?.render(); }
}
// quiet: switch the panel's conversation without opening it or moving the office camera (start-up, the desktop app)
let loadTok = 0;
async function loadChannel(name, { quiet = false } = {}) {
  if (!chan(name)) name = 'general';
  saveDraft();
  const tok = ++loadTok;
  if (!quiet) { setChat(true); window.office?.focus(name); closeSheet(); }
  if (state.channel !== name) setReply(null);
  state.channel = name;
  pushRecent(name);
  closePicker();
  renderChatBits(); restoreDraft();
  const msgs = await api('GET', `/api/messages?channel=${enc(name)}&limit=120`);
  if (tok !== loadTok) return;
  for (const m of msgs) state.messages.set(m.id, m);
  state.older[name] = msgs.length >= 120;
  if (chatOpen() || quiet) markSeen(name);
  store.set('hub.channel', name);
  renderMessages.done = false;
  renderMessages(); renderChatBits(); renderUnread(); // what was unread here is read now: badges, 📣, the team list
}
async function loadOlder(keep = true) {
  const ch = state.channel;
  let oldest = Infinity;
  for (const m of state.messages.values()) if (m.channel === ch && m.id < oldest) oldest = m.id;
  if (!isFinite(oldest)) return;
  const box = $('#messages'), h = box.scrollHeight, top = box.scrollTop;
  const msgs = await api('GET', `/api/messages?channel=${enc(ch)}&before=${oldest}&limit=150`);
  for (const m of msgs) state.messages.set(m.id, m);
  state.older[ch] = msgs.length >= 150;
  if (keep && ch === state.channel) { renderMessages(); box.scrollTop = box.scrollHeight - h + top; }
}
async function jumpToMessage(ch, id) {
  if (!chan(ch)) return;
  if (state.channel !== ch || !chatOpen()) await loadChannel(ch);
  for (let n = 0; !state.messages.has(id) && state.older[ch] && n < 20; n++) await loadOlder(false);
  renderMessages(); jumpTo(id);
}
function jumpTo(id) {
  const el = $('#m' + id); if (!el) return;
  el.scrollIntoView({ block: 'center' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}
function markSeen(ch) {
  let last = chan(ch)?.last_id || 0;
  for (const m of state.messages.values()) if (m.channel === ch && m.id > last) last = m.id;
  if (last > (state.lastSeen[ch] || 0)) { state.lastSeen[ch] = last; saveSeen(); }
  state.unread[ch] = 0;
}
function markRead(names) {
  for (const n of names) { state.unread[n] = 0; const last = chan(n)?.last_id; if (last) state.lastSeen[n] = Math.max(state.lastSeen[n] || 0, last); }
  saveSeen(); renderUnread();
}
function pushRecent(name) { // the row of tabs keeps its order; a new conversation goes in front
  if (state.recent.includes(name)) return;
  state.recent = [name, ...state.recent].slice(0, 8);
  store.set('hub.recent', JSON.stringify(state.recent));
}
function dropRecent(name) { state.recent = state.recent.filter((n) => n !== name); store.set('hub.recent', JSON.stringify(state.recent)); renderTabs(); }
function closeTab(name) { // closing the open conversation moves to the tab beside it; with no tab left the chat folds away
  if (name !== state.channel) return dropRecent(name);
  const tabs = state.recent.filter(liveCh), i = tabs.indexOf(name), next = tabs[i + 1] || tabs[i - 1];
  dropRecent(name);
  if (next) loadChannel(next); else setChat(false);
}
function renderChatBits() { renderChatHead(); renderTabs(); renderWorking(); renderComposer(); }
function renderChatHead() {
  const c = chan(state.channel);
  $('#chicon').textContent = chIcon(c);
  $('#chname').textContent = state.channel;
  $('#chproj').innerHTML = c?.project ? ptag(c.project, { btn: true }) + `<span class="crumb">${CHEV}</span>` : ''; // 📁 project › conversation
  $('#chtopic').hidden = !c?.topic; $('#chtopic').textContent = c?.topic || '';
  $('#chsw').title = c?.roles?.length ? `切换对话（这个对话限：${c.roles.map((r) => '@' + r).join(' ')}）` : '切换对话';
}
// a tab's name; a short ending such as "-成果" stays whole when the rest has to be cut to "…"
const tabName = (n) => { const m = n.match(/^(.+?)(-[^-]{1,4})$/); return `<span class="nm"><span class="n">${esc(m ? m[1] : n)}</span>${m ? `<span>${esc(m[2])}</span>` : ''}</span>`; };
function renderTabs() {
  const working = new Set(state.agents.map((a) => a.working?.channel).filter(Boolean));
  const tabs = state.recent.filter(liveCh);
  $('#chtabs').innerHTML = tabs.map((n) => {
    const c = chan(n), u = state.unread[n] || 0;
    return `<button class="ct${n === state.channel ? ' on' : ''}${u ? ' unread' : ''}" data-ch="${esc(n)}" title="${esc(c.topic || '#' + n)}">${working.has(n) ? '<span class="wdot" title="有人在做"></span>' : ''}${chIcon(c)}${tabName(n)}${u ? `<span class="cnt">${u > 99 ? '99+' : u}</span>` : ''}${n === state.channel ? '' : `<span class="cx" data-untab="${esc(n)}" title="从这排拿掉">✕</span>`}</button>`;
  }).join('');
  const r = $('#chtabs'), on = r.querySelector('.ct.on');
  r.classList.add('measure'); // tabs may shrink, but never below their full width or 104px, whichever is less
  for (const b of r.querySelectorAll('.ct:not(.on)')) b.style.minWidth = Math.min(b.offsetWidth, 104) + 'px';
  r.classList.remove('measure');
  // keep the open conversation's tab in view
  if (on) {
    if (on.offsetLeft < r.scrollLeft) r.scrollLeft = on.offsetLeft - 28;
    else if (on.offsetLeft + on.offsetWidth > r.scrollLeft + r.clientWidth) r.scrollLeft = on.offsetLeft + on.offsetWidth - r.clientWidth + 28;
  }
  syncTabEdges();
}
// when the tabs don't fit: fade the side that has more, show an arrow there, and let the mouse wheel scroll sideways
function syncTabEdges() {
  const r = $('#chtabs'), max = r.scrollWidth - r.clientWidth;
  r.parentElement.classList.toggle('ml', r.scrollLeft > 1);
  r.parentElement.classList.toggle('mr', r.scrollLeft < max - 1);
}
$('#chtabs').addEventListener('scroll', syncTabEdges, { passive: true });
new ResizeObserver(syncTabEdges).observe($('#chtabs'));
$('#chtabs').addEventListener('wheel', (e) => {
  const r = e.currentTarget; if (r.scrollWidth <= r.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  r.scrollLeft += e.deltaY; e.preventDefault();
}, { passive: false });
for (const [id, dir] of [['#tabl', -1], ['#tabr', 1]]) $(id).onclick = () => { const r = $('#chtabs'); r.scrollBy({ left: dir * r.clientWidth * 0.7, behavior: 'smooth' }); };
$('#tabplus').onclick = () => openPicker();
$('#chtabs').onclick = (e) => {
  const x = e.target.closest('[data-untab]'); if (x) { e.stopPropagation(); return closeTab(x.dataset.untab); }
  const t = e.target.closest('[data-ch]'); if (t) loadChannel(t.dataset.ch);
};
$('#chtabs').addEventListener('auxclick', (e) => { const t = e.target.closest('[data-ch]'); if (e.button === 1 && t) closeTab(t.dataset.ch); });
function renderMessages() {
  const box = $('#messages');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const list = [...state.messages.values()].filter((m) => m.channel === state.channel).sort((a, b) => a.id - b.id);
  let html = state.older[state.channel] ? '<button class="btn sm older" id="older">⬆ 载入更早的消息</button>' : '';
  list.forEach((m, i) => {
    const prev = list[i - 1];
    if (!prev || !sameDay(prev.created_at, m.created_at)) html += `<div class="daysep">${dayLabel(m.created_at)}</div>`;
    html += msgHtml(m, prev && sameDay(prev.created_at, m.created_at) ? prev : null);
  });
  box.innerHTML = list.length ? html : `<div class="empty">#${esc(state.channel)} 还没有消息，打个招呼吧 👋</div>`;
  if (atBottom || !renderMessages.done) box.scrollTop = box.scrollHeight;
  renderMessages.done = true;
}
function msgHtml(m, prev) {
  if (m.kind === 'system') return `<div class="msg sys" id="m${m.id}"><div class="sysb">${m.author !== 'system' ? `<b>${esc(m.author)}</b>　` : ''}${md(m.content)}<span class="tm">${hm(m.created_at)}</span></div></div>`;
  const first = !prev || prev.author !== m.author || prev.kind === 'system' || m.created_at - prev.created_at > 5 * 60_000 || m.reply_to;
  const a = agentOf(m.author);
  const parent = m.reply_to && state.messages.get(m.reply_to);
  const reply = m.reply_to ? `<div class="replyref" data-jump="${m.reply_to}">↪ ${parent ? `<b>${esc(parent.author)}</b> ${esc(plain(parent.content).slice(0, 80) || (parent.images?.length ? '[图片]' : ''))}` : `回复 #${m.reply_to}`}</div>` : '';
  const tag = a && (a.label || a.kind !== 'human') ? `<span class="tag">${esc(labelOf(a))}</span>` : '';
  return `<div class="msg${first ? ' first' : ''}${reachesMe(m) ? ' ment' : ''}" id="m${m.id}">${reply}${avatarHtml(m.author)}<div style="min-width:0"><div class="mt"><span class="au" style="color:${color(m.author)}" data-member="${esc(m.author)}">${esc(m.author)}</span>${tag}<span class="tm">${fmtTime(m.created_at)}</span><span class="mid">#${m.id}</span></div>${m.content ? `<div class="mb">${md(m.content)}</div>` : ''}${m.images?.length ? `<div class="imgs">${m.images.map((id) => `<img src="/api/image?id=${id}" data-img="${id}" loading="lazy" alt="图片 #${id}">`).join('')}</div>` : ''}</div>`
    + `<div class="mact">${isVisitorUser() ? '' : `<button data-reply="${m.id}" title="回复">↩</button>`}${m.author !== me && m.author !== 'system' && !isVisitorUser() ? `<button data-at="${esc(m.author)}" title="@${esc(m.author)}">@</button>` : ''}<button data-copy="${m.id}" title="复制编号 #${m.id}">#</button>${isAdminUser() ? `<button data-del="${m.id}" class="danger" title="删除（按住 Shift 点可以不用确认）">🗑</button>` : ''}</div></div>`;
}
$('#messages').onclick = (e) => {
  if (e.target.closest('#older')) return loadOlder().catch((err) => alert(err.message));
  const im = e.target.closest('[data-img]'); if (im) return showImage(im.src);
  const del = e.target.closest('[data-del]');
  if (del) {
    const id = Number(del.dataset.del);
    if (e.shiftKey || confirm(`删除消息 #${id}？（无法复原。按住 Shift 点 🗑 可以不用确认）`)) api('POST', '/api/messages/delete', { id, by: me }).catch((err) => alert('删除失败：' + err.message));
    return;
  }
  const r = e.target.closest('[data-reply]'); if (r) return setReply(Number(r.dataset.reply));
  const at = e.target.closest('[data-at]'); if (at) return insertText(`@${at.dataset.at} `);
  const c = e.target.closest('[data-copy]'); if (c) return copy('#' + c.dataset.copy);
  const j = e.target.closest('[data-jump]'); if (j) return jumpTo(Number(j.dataset.jump));
  const pf = e.target.closest('[data-member]'); if (pf) return openMember(pf.dataset.member, { locate: true });
};
function renderWorking() {
  const list = state.agents.filter((a) => a.working?.channel === state.channel);
  const later = state.agents.flatMap((a) => (a.continues || []).filter((c) => c.channel === state.channel).map((c) => ({ name: a.name, at: c.at })));
  $('#working').innerHTML = list.map((a) => `<div class="w"><span class="wdot"></span><span><b>${esc(a.name)}</b> 正在处理 · ${dur(a.working.started)}${a.working.queued ? ` · 还有 ${a.working.queued} 件排队` : ''}</span>${a.worker && !isVisitorUser() ? `<button data-stopw="${esc(a.name)}">停止</button>` : ''}</div>`).join('')
    + later.map((c) => `<div class="w later">💤 <span><b>${esc(c.name)}</b> ${whenAt(c.at)} 自动回来继续</span>${isVisitorUser() ? '' : `<button data-cancelw="${esc(c.name)}">取消</button>`}</div>`).join('');
}
$('#working').onclick = (e) => {
  const cw = e.target.closest('[data-cancelw]'); if (cw) return cancelContinue(cw.dataset.cancelw, state.channel);
  const s = e.target.closest('[data-stopw]'); if (s) stopWork(s.dataset.stopw);
};
function renderComposer() {
  const c = chan(state.channel), ro = !!c?.archived, locked = isVisitorUser();
  const signed = session.loaded && !session.error;
  $('#input').disabled = ro || locked || !signed; $('#attach').disabled = ro || locked || !signed; $('#send').disabled = ro || locked || !signed;
  $('#composer').classList.toggle('visitor-locked', locked);
  $('#send').title = locked ? '访客只能查看，不能发言' : '送出（Enter；Shift+Enter 换行）';
  const narrow = $('#chat').clientWidth < 420; // one line only: the hint goes when there's no room for it
  $('#input').placeholder = locked ? '访客只能查看，不能发言'
    : ro ? `#${state.channel} 已归档（唯读）${narrow ? '' : '。右键点对话可以取消归档'}` : `传消息到 #${state.channel}${narrow ? '' : '　（@ 叫人，可以贴图）'}`;
  $('#input').setAttribute('aria-label', locked ? '访客不能发言' : '输入消息');
}
addEventListener('resize', () => renderComposer());
$('#chsw').onclick = () => (isPickerOpen() ? closePicker() : openPicker());
$('#chsettings').onclick = () => editChannel(state.channel);
$('#chsearch').onclick = () => openPal(`#${state.channel} `);
$('#chclose').onclick = () => setChat(false);
$('#chwide').onclick = () => { document.body.classList.toggle('chat-wide'); store.set('hub.wide', document.body.classList.contains('chat-wide') ? '1' : '0'); };
$('#chproj').onclick = (e) => { const b = e.target.closest('[data-proj]'); if (!b) return; if (isVisitorUser()) { alert(`📁 ${proj(b.dataset.proj)?.title || b.dataset.proj}（访客只读）`); return; } const r = b.getBoundingClientRect(); openCtx(r.left, r.bottom + 6, `📁 ${proj(b.dataset.proj)?.title || b.dataset.proj}`, projectMenu(b.dataset.proj)); };
// Drag the panel's left edge to set its width (remembered); double-click the edge for the default width.
const setChatWidth = (w) => {
  if (w) document.documentElement.style.setProperty('--chat-w', Math.round(w) + 'px'); else document.documentElement.style.removeProperty('--chat-w');
  store.set('hub.chatW', w ? String(Math.round(w)) : '');
};
if (+store.get('hub.chatW', '') > 0) setChatWidth(+store.get('hub.chatW', ''));
if (store.get('hub.wide', '0') === '1') document.body.classList.add('chat-wide');
$('#chatgrip').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  const grip = e.currentTarget, right = innerWidth - $('#chat').getBoundingClientRect().right;
  grip.setPointerCapture(e.pointerId);
  document.body.classList.add('chat-resizing');
  document.body.classList.remove('chat-wide'); store.set('hub.wide', '0');
  const move = (ev) => { setChatWidth(Math.max(340, Math.min(innerWidth - 340, innerWidth - right - ev.clientX))); };
  const up = () => { document.body.classList.remove('chat-resizing'); grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); grip.removeEventListener('pointercancel', up); };
  grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
});
$('#chatgrip').addEventListener('dblclick', () => { setChatWidth(0); document.body.classList.remove('chat-wide'); store.set('hub.wide', '0'); });

// the conversation picker: every conversation, newest activity first
let pickF = 'all', pickSel = 0;
const isPickerOpen = () => !$('#picker').hidden;
function openPicker() { closePal(); $('#picker').hidden = false; $('#chsw').classList.add('on'); $('#pq').value = ''; pickF = 'all'; pickSel = 0; renderPicker(); setTimeout(() => $('#pq').focus(), 0); }
function closePicker() { $('#picker').hidden = true; $('#chsw').classList.remove('on'); }
function pickList() {
  const q = $('#pq').value.trim().toLowerCase();
  const working = new Set(state.agents.map((a) => a.working?.channel).filter(Boolean));
  let list = state.channels.filter((c) => !shelved(c.project) && (pickF === 'arch' ? c.archived : !c.archived));
  if (pickF === 'unread') list = list.filter((c) => state.unread[c.name]);
  if (pickF === 'work') list = list.filter((c) => working.has(c.name));
  if (q) list = list.filter((c) => [c.name, c.topic, proj(c.project)?.title].some((s) => String(s || '').toLowerCase().includes(q)));
  return list.sort((a, b) => (b.last_id || 0) - (a.last_id || 0));
}
function convHtml(c, sel, w) {
  const u = state.unread[c.name] || 0;
  const pv = c.last_author ? `${c.last_author === 'system' ? '' : esc(c.last_author) + '：'}${esc(plain(c.last_text))}` : '还没有消息';
  return `<div class="conv${sel ? ' sel' : ''}${c.name === state.channel ? ' cur' : ''}${u ? ' unread' : ''}${c.archived ? ' arch' : ''}" data-ch="${esc(c.name)}"><div class="n">${chIcon(c)} <span class="x">${esc(c.name)}</span>${c.project ? ptag(c.project, { short: true }) : ''}${w ? '<span class="wdot" title="有人在做"></span>' : ''}</div><div class="t">${agoShort(c.last_at)}</div><div class="pv">${pv}</div>${u ? `<span class="cnt u">${u > 99 ? '99+' : u}</span>` : '<span></span>'}</div>`;
}
function renderPicker() {
  if (!isPickerOpen()) return;
  const working = new Set(state.agents.map((a) => a.working?.channel).filter(Boolean));
  const vis = state.channels.filter((c) => !shelved(c.project)), live = vis.filter((c) => !c.archived), na = vis.length - live.length;
  $('#pfil').innerHTML = [['all', '全部'], ['unread', `未读 ${live.filter((c) => state.unread[c.name]).length}`], ['work', `有人在做 ${live.filter((c) => working.has(c.name)).length}`], na && ['arch', `📦 归档 ${na}`]]
    .filter(Boolean).map(([k, l]) => `<button data-pf="${k}" class="${pickF === k ? 'on' : ''}">${l}</button>`).join('');
  const list = pickList();
  pickSel = Math.max(0, Math.min(pickSel, list.length - 1));
  $('#plist').innerHTML = list.map((c, i) => convHtml(c, i === pickSel, working.has(c.name))).join('') || '<div class="nempty">找不到对话</div>';
  $('#plist .sel')?.scrollIntoView({ block: 'nearest' });
}
$('#pq').oninput = () => { pickSel = 0; renderPicker(); };
$('#pq').onkeydown = (e) => {
  const list = pickList();
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); pickSel = (pickSel + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % Math.max(1, list.length); renderPicker(); }
  else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (list[pickSel]) loadChannel(list[pickSel].name); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); }
};
$('#pfil').onclick = (e) => { const b = e.target.closest('[data-pf]'); if (b) { pickF = b.dataset.pf; pickSel = 0; renderPicker(); $('#pq').focus(); } };
$('#plist').onclick = (e) => { const c = e.target.closest('[data-ch]'); if (c) loadChannel(c.dataset.ch); };
$('#pnewch').onclick = () => { closePicker(); editChannel(null); };
$('#pnewproj').onclick = () => { closePicker(); editProject(null); };

// ---------- composer & @autocomplete ----------
const ac = { items: [], sel: 0, start: -1 };
function acCandidates(prefix) {
  const p = prefix.toLowerCase();
  const out = [];
  for (const r of state.roles) out.push({ v: r.name, label: '@' + r.name, sub: '分组', color: r.color });
  const bases = new Set();
  for (const a of state.agents) {
    if (a.name === 'system' || a.name === me || isSlot(a)) continue;
    const family = !a.worker && state.agents.some((x) => x.base === a.name && x.name !== a.name && !isSlot(x));
    out.push({ v: a.name, label: '@' + a.name, sub: a.worker ? '🤖 派员工 · 被 @ 会自动开工' : (a.online ? '在线' : '离线') + (family ? ` · 也会通知所有 ${a.name} 对话` : ''), color: color(a.name) });
    if (a.base && a.base !== a.name) bases.add(a.base);
  }
  for (const b of bases) if (!out.some((o) => o.v === b)) out.push({ v: b, label: '@' + b, sub: `所有 ${b} 对话`, color: KNOWN[b] || hashColor(b) });
  out.push({ v: 'all', label: '@all', sub: '所有人', color: '#949ba4' });
  return out.filter((o) => o.v.startsWith(p)).slice(0, 12);
}
function updateAc() {
  const t = $('#input'); const before = t.value.slice(0, t.selectionStart);
  const m = before.match(/(^|\s)@([\p{L}\p{N}_.-]*)$/u);
  if (!m) return hideAc();
  ac.start = before.length - m[2].length - 1;
  ac.items = acCandidates(m[2]);
  if (!ac.items.length) return hideAc();
  ac.sel = Math.min(ac.sel, ac.items.length - 1);
  $('#ac').innerHTML = ac.items.map((o, i) => `<div class="it ${i === ac.sel ? 'sel' : ''}" data-i="${i}"><span class="sw" style="background:${o.color}"></span>${esc(o.label)}<small>${esc(o.sub)}</small></div>`).join('');
  $('#ac').classList.add('on');
}
function hideAc() { $('#ac').classList.remove('on'); ac.items = []; ac.sel = 0; }
function pickAc(i) {
  const t = $('#input'); const o = ac.items[i]; if (!o) return;
  const end = t.selectionStart;
  t.value = t.value.slice(0, ac.start) + '@' + o.v + ' ' + t.value.slice(end);
  const pos = ac.start + o.v.length + 2; t.setSelectionRange(pos, pos); hideAc(); t.focus(); saveDraft();
}
$('#ac').onmousedown = (e) => { const it = e.target.closest('[data-i]'); if (it) { e.preventDefault(); pickAc(Number(it.dataset.i)); } };
function setReply(id) {
  state.replyTo = id;
  const m = id && state.messages.get(id);
  $('#replying').classList.toggle('on', !!id);
  $('#replytext').innerHTML = m ? `↩ 回复 <b>${esc(m.author)}</b>：${esc(plain(m.content).slice(0, 60))}` : '';
  if (id) { setChat(true); $('#input').focus(); }
}
const pending = []; // data URLs waiting to be sent
function renderPending() {
  $('#pending').classList.toggle('on', pending.length > 0);
  $('#pending').innerHTML = pending.map((d, i) => `<div class="pi"><img src="${d}" alt=""><button type="button" data-unpend="${i}" title="移除">✕</button></div>`).join('');
}
async function addImages(files) {
  if (isVisitorUser()) { alert('访客本期不能发言。'); return; }
  for (const file of [...files].filter((x) => x.type.startsWith('image/'))) {
    if (pending.length >= 6) { alert('一则消息最多 6 张图片'); break; }
    try { pending.push(await prepImage(file)); } catch (e) { alert(e.message); }
  }
  renderPending(); $('#input').focus();
}
async function sendCurrent() {
  if (!session.user) { openAuth('请先登录再发言。'); return; }
  if (isVisitorUser()) { alert('访客本期不能发言。'); return; }
  const input = $('#input'); const content = input.value.trim();
  if ((!content && !pending.length) || input.disabled) return;
  const images = pending.splice(0), ch = state.channel;
  input.value = ''; autosize(); renderPending(); delete state.drafts[ch]; saveDrafts();
  try { await api('POST', '/api/messages', { channel: ch, author: me, content, images, reply_to: state.replyTo, kind_of_author: 'human' }); setReply(null); }
  catch (e) { alert('送出失败：' + e.message); input.value = content; pending.push(...images); renderPending(); saveDraft(); }
}
// what you were typing stays with each conversation (also across reloads)
let draftTimer = 0;
const saveDrafts = () => store.set('hub.drafts', JSON.stringify(state.drafts));
function saveDraft() {
  const v = $('#input').value;
  if (v.trim()) state.drafts[state.channel] = v; else delete state.drafts[state.channel];
  clearTimeout(draftTimer); draftTimer = setTimeout(saveDrafts, 400);
}
function restoreDraft() { $('#input').value = state.drafts[state.channel] || ''; autosize(); }
// A hidden conversation measures 0: leave the height to CSS then, or the box stays a thin line once it opens.
function autosize() { const t = $('#input'); t.style.height = 'auto'; t.style.height = t.scrollHeight ? t.scrollHeight + 'px' : ''; }
function insertText(t) { // put text into the message box (opening the panel) and focus it
  setChat(true);
  const el = $('#input');
  el.value += (el.value && !/\s$/.test(el.value) ? ' ' : '') + t;
  autosize(); el.focus(); el.setSelectionRange(el.value.length, el.value.length); saveDraft();
}
$('#attach').onclick = () => $('#file').click();
$('#send').onclick = sendCurrent;
$('#file').onchange = (e) => { addImages(e.target.files); e.target.value = ''; };
$('#pending').onclick = (e) => { const b = e.target.closest('[data-unpend]'); if (b) { pending.splice(Number(b.dataset.unpend), 1); renderPending(); } };
$('#input').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.some((x) => x.type.startsWith('image/'))) { e.preventDefault(); addImages(files); }
});
for (const ev of ['dragenter', 'dragover']) $('#chat').addEventListener(ev, (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); $('#composer').classList.add('drag'); } });
$('#chat').addEventListener('dragleave', (e) => { if (!e.relatedTarget || !$('#chat').contains(e.relatedTarget)) $('#composer').classList.remove('drag'); });
$('#chat').addEventListener('drop', (e) => { if (e.dataTransfer.files.length) { e.preventDefault(); $('#composer').classList.remove('drag'); addImages(e.dataTransfer.files); } });
$('#viewer').onclick = (e) => { if (e.target.tagName !== 'A') $('#viewer').classList.remove('on'); };
$('#input').addEventListener('keydown', (e) => {
  if (ac.items.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); ac.sel = (ac.sel + (e.key === 'ArrowDown' ? 1 : -1) + ac.items.length) % ac.items.length; return updateAc(); }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) { e.preventDefault(); return pickAc(ac.sel); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return hideAc(); }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendCurrent(); }
  if (e.key === 'Escape' && state.replyTo) { e.stopPropagation(); setReply(null); }
});
$('#input').addEventListener('input', () => { autosize(); updateAc(); saveDraft(); });
$('#input').addEventListener('blur', () => setTimeout(hideAc, 150));
$('#cancelreply').onclick = () => setReply(null);

// ---------- dock ----------
function setBadge(k, n, title) {
  const b = $(`.dk[data-dock="${k}"] .badge`); if (!b) return;
  b.hidden = !n; b.textContent = n > 99 ? '99+' : n;
  if (title !== undefined) b.parentElement.title = n ? `${b.parentElement.dataset.tip}（${title}）` : b.parentElement.dataset.tip;
}
function renderDock() {
  const unread = Object.entries(state.unread).reduce((n, [c, k]) => n + (c === state.channel && chatOpen() ? 0 : k || 0), 0);
  setBadge('chat', unread);
  const review = state.tasks.filter((t) => t.status === 'review').length;
  setBadge('tasks', review, `${review} 件待审`);
  $('#edgeB').classList.toggle('alert', unread + review > 0);
  $$('.dk').forEach((b) => { const k = b.dataset.dock; b.classList.toggle('on', k === 'chat' ? chatOpen() && !sheet : k === 'seats' ? !!window.office?.editing : sheet?.name === k); });
}
$('#dock').onclick = (e) => {
  const b = e.target.closest('[data-dock]'); if (!b) return;
  const k = b.dataset.dock;
  if (k === 'chat') { if (sheet) { closeSheet(); setChat(true); } else setChat(!chatOpen()); }
  else if (k === 'fit') window.office?.fit();
  else if (k === 'seats') toggleSeats();
  else openSheet(k);
};
function renderUnread() { renderTabs(); renderDock(); renderPicker(); renderHud(); renderRoster(); if (cardName) renderCard(); if (isNotifOpen()) renderNotif(); }

// ---------- auto-hide (like the Windows taskbar): the team list, the dock and the search slide away; touching that edge brings them back ----------
const AH = { roster: { key: 'hub.ahRoster', zone: '#edgeL', panel: '#roster', also: '#card' }, dock: { key: 'hub.ahDock', zone: '#edgeB', panel: '#dock' },
  search: { key: 'hub.ahSearch', zone: '#edgeT', panel: '#hc' } };
const ahTimer = {};
const autoHide = (k) => document.body.classList.contains('ah-' + k);
const peeking = (k) => document.body.classList.contains('peek-' + k);
function setAutoHide(k, on) {
  store.set(AH[k].key, on ? '1' : '0');
  document.body.classList.toggle('ah-' + k, on);
  clearTimeout(ahTimer[k]); document.body.classList.remove('peek-' + k);
}
function peek(k, on, wait = on ? 60 : 450) { // out a moment after the edge is touched; away a moment after the mouse leaves
  clearTimeout(ahTimer[k]);
  ahTimer[k] = setTimeout(() => {
    // stay out while one of its menus is open or you are typing in it
    if (!on && (ctx.classList.contains('on') || $(AH[k].panel).contains(document.activeElement))) return peek(k, false);
    document.body.classList.toggle('peek-' + k, on);
  }, wait);
}
for (const [k, a] of Object.entries(AH)) {
  if (store.get(a.key, '0') === '1') document.body.classList.add('ah-' + k);
  const panel = $(a.panel), on = (f) => () => { if (autoHide(k)) f(); };
  $(a.zone).addEventListener('pointerenter', on(() => peek(k, true)));
  $(a.zone).addEventListener('pointerleave', on(() => peek(k, false)));
  panel.addEventListener('pointerenter', on(() => peek(k, true, 0)));
  panel.addEventListener('pointerleave', on(() => peek(k, false)));
  panel.addEventListener('focusin', on(() => peek(k, true, 0)));
  if (a.also) { // the member card sits beside the team list: moving onto it keeps the list out, but doesn't bring it out
    $(a.also).addEventListener('pointerenter', on(() => { if (peeking(k)) clearTimeout(ahTimer[k]); }));
    $(a.also).addEventListener('pointerleave', on(() => { if (peeking(k)) peek(k, false); }));
  }
}
// Each hidden panel comes out once the mouse is within AH_REACH of its edge (not only on the last few pixels:
// left edge for the team list, bottom middle for the dock, top middle for the search), and goes away when the
// mouse moves clear of it without ever touching it. Read from pointer moves, so nothing covers the office there.
const AH_REACH = 72;
const AH_ZONE = { // near: close enough to bring it out; clear: far enough to send it away. r = the panel's box.
  dock: { near: (x, y, r) => y >= innerHeight - AH_REACH && x >= r.left - 40 && x <= r.right + 40, clear: (x, y, r) => y < innerHeight - r.height - AH_REACH },
  roster: { near: (x, y) => x <= AH_REACH && y >= 60, clear: (x, y, r) => x > r.width + AH_REACH },
  search: { near: (x, y, r) => y <= AH_REACH && x >= r.left - 40 && x <= r.right + 40, clear: (x, y, r) => y > r.height + AH_REACH },
};
const ahWant = {};
document.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch') return;
  for (const [k, z] of Object.entries(AH_ZONE)) {
    if (!autoHide(k)) continue;
    const panel = $(AH[k].panel), r = panel.getBoundingClientRect();
    const over = panel.contains(e.target) || (AH[k].also && $(AH[k].also).contains(e.target));
    if (z.near(e.clientX, e.clientY, r)) { ahWant[k] = 'out'; if (!peeking(k)) peek(k, true, 0); }
    // going away waits a moment: start that wait once, so a stream of moves doesn't keep restarting it
    else if (!over && z.clear(e.clientX, e.clientY, r) && peeking(k) && ahWant[k] !== 'away') { ahWant[k] = 'away'; peek(k, false); }
  }
}, { passive: true });
const ahItems = () => [
  { icon: '🚶', label: '显示常驻访客', chk: window.office?.getShowNpcs?.() !== false,
    hint: '小闲和小逛这两个四处走动的小人',
    run: () => window.office?.setShowNpcs?.(!window.office?.getShowNpcs?.()) },
  { icon: '⇤', label: '自动隐藏团队列表', chk: autoHide('roster'), hint: '移到左边缘才滑出', run: () => setAutoHide('roster', !autoHide('roster')) },
  { icon: '⤓', label: '自动隐藏工具列', chk: autoHide('dock'), hint: '移到下缘才滑出', run: () => setAutoHide('dock', !autoHide('dock')) },
  { icon: '⤒', label: '自动隐藏搜索列', chk: autoHide('search'), hint: '移到上缘中间才滑出；Ctrl K 照样能搜索', run: () => setAutoHide('search', !autoHide('search')) },
];

// ---------- seats ----------
let chatBeforeSeats = false;
function toggleSeats(on = !window.office?.editing) {
  if (!window.office || on === !!window.office.editing) return;
  window.office.setEditing(on);
  $('#editbar').hidden = !on;
  if (on) { closeSheet(); closeMember(); chatBeforeSeats = chatOpen(); setChat(false); }
  else if (chatBeforeSeats) setChat(true);
  renderDock();
}
$('#hedit').onclick = () => toggleSeats(false);
$('#hreset').onclick = () => window.office?.reset();

// ---------- big windows ----------
let sheet = null; // { name, ...that window's own state }
function openSheet(name, opts = {}) {
  if (sheet?.name === name && !opts.keep) return closeSheet();
  closePal(); closeNotif(); closePicker();
  sheet = { name, ...opts };
  document.body.classList.add('sheet-open');
  renderSheet(); renderDock();
}
function closeSheet() { if (!sheet) return; sheet = null; document.body.classList.remove('sheet-open'); $('#sheet').innerHTML = ''; renderDock(); }
function renderSheet() {
  if (!sheet) return;
  const sc = $('.sbody', $('#sheet'))?.scrollTop || 0;
  ({ tasks: sheetTasks, projects: sheetProjects, notes: sheetNotes, sched: sheetSched, workers: sheetWorkers })[sheet.name]?.();
  const b = $('.sbody', $('#sheet')); if (b) b.scrollTop = sc;
}
const closeBtn = '<button class="ib" data-close title="关闭（Esc）">✕</button>';
const selHtml = (id, opts, value) => `<select id="${id}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
$('#scrim').onclick = () => { if (!$('#pal').hidden) closePal(); else closeSheet(); };

// 📋 tasks: a board, drag a card to another column to change its status
const STATUS = { open: '待处理', in_progress: '进行中', blocked: '卡住', review: '待审', done: '完成' };
const SCOL = { open: 'var(--ink3)', in_progress: 'var(--work)', blocked: 'var(--call)', review: 'var(--sleep)', done: 'var(--idle)' };
function taskCard(t) {
  const a = t.assignee && agentOf(t.assignee);
  return `<div class="tk" draggable="${!isVisitorUser()}" data-task="${t.id}" title="${isVisitorUser() ? '' : '点一下编辑'}"><div class="tt"><span>#${t.id}</span>${esc(t.title)}</div>${t.description ? `<div class="de">${esc(t.description)}</div>` : ''}<div class="row">${t.project ? ptag(t.project, { short: true }) : ''}<span class="who">${t.assignee ? `${avatarHtml(t.assignee, 'xs')}${esc(t.assignee)}${a?.working ? ' ⌨' : ''}` : '<span class="faint">未指派</span>'}</span></div></div>`;
}
function sheetTasks() {
  const s = sheet;
  s.proj ??= ''; s.who ??= '';
  const projOpts = [['', '📁 所有项目'], ['-', '不属于项目'], ...state.projects.filter((p) => !p.archived || p.name === s.proj).map((p) => [p.name, p.title || p.name])];
  const whoOpts = [['', '👤 所有人'], [me, '我'], ['-', '未指派'], ...people().filter((a) => a.name !== me).map((a) => [a.name, a.name])];
  const match = (t) => (!s.proj || (s.proj === '-' ? !t.project : t.project === s.proj)) && (!s.who || (s.who === '-' ? !t.assignee : t.assignee === s.who))
    && (t.project === s.proj || !shelved(t.project));
  const tasks = state.tasks.filter(match);
  const col = (k) => {
    const all = tasks.filter((t) => t.status === k).sort((a, b) => b.updated_at - a.updated_at);
    const list = k === 'done' && !s.done ? all.slice(0, 3) : all;
    return `<div class="col ${k}" data-col="${k}"><h4><i style="background:${SCOL[k]}"></i>${STATUS[k]} <small>${all.length}</small></h4>${list.map(taskCard).join('')}${all.length > list.length ? `<div class="more">还有 ${all.length - list.length} 件，勾「显示已完成」看全部</div>` : ''}${k === 'open' && !isVisitorUser() ? '<button class="addtk" data-addtask>＋ 新任务</button>' : ''}</div>`;
  };
  $('#sheet').innerHTML = `<div class="shead"><h2>📋 任务</h2>${selHtml('tproj', projOpts, s.proj)}${selHtml('twho', whoOpts, s.who)}<label><input type="checkbox" id="tdone" ${s.done ? 'checked' : ''}> 显示已完成</label><span class="sp"></span><span class="faint" style="font-size:12px">${isVisitorUser() ? '访客可以查看任务，只有管理员能改' : '拖曳卡片改状态 · 点一下编辑'}</span>${isVisitorUser() ? '' : '<button class="btn pri" data-addtask>＋ 新任务</button>'}${closeBtn}</div>
    <div class="sbody"><div class="board${s.done ? ' alldone' : ''}">${Object.keys(STATUS).map(col).join('')}</div></div>`;
}
function editTask(id) {
  const t = state.tasks.find((x) => x.id === id); if (!t) return;
  openForm({
    title: `任务 #${t.id}`,
    fields: [
      { key: 'title', label: '标题', value: t.title },
      { key: 'description', label: '说明', type: 'textarea', rows: 4, value: t.description },
      { key: 'status', label: '状态', type: 'select', value: t.status, options: Object.entries(STATUS).map(([value, label]) => ({ value, label })) },
      { key: 'assignee', label: '负责人', type: 'select', value: t.assignee || '', options: [{ value: '', label: '（未指派）' }, ...agentOptions()] },
      { key: 'project', label: '项目', type: 'select', value: t.project || '', options: projectOptions() },
      { key: 'info', type: 'html', html: `<small class="faint">${esc(t.created_by || '')} 在 ${esc(fmtTime(t.created_at))} 建立；改动会在 #${esc(t.channel || 'tasks')} 留一则通知</small>` },
    ],
    onSubmit: async (v) => {
      if (!v.title) throw new Error('请输入标题');
      const changed = Object.fromEntries(['title', 'description', 'status', 'assignee', 'project'].filter((k) => (v[k] || '') !== (t[k] || '')).map((k) => [k, v[k]]));
      if (Object.keys(changed).length) await api('POST', '/api/tasks/update', { id: t.id, ...changed, by: me });
    },
  });
}
function setTaskStatus(id, status) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t || t.status === status) return;
  const was = t.status; t.status = status; t.updated_at = Date.now(); renderSheet(); renderDock();
  api('POST', '/api/tasks/update', { id, status, by: me }).catch((err) => { t.status = was; renderSheet(); renderDock(); alert(err.message); });
}

// 📁 projects
function projCard(p) {
  const chs = state.channels.filter((c) => c.project === p.name);
  const busy = state.agents.filter((a) => a.working && chan(a.working.channel)?.project === p.name);
  const open = state.tasks.filter((t) => t.project === p.name && t.status !== 'done').length;
  const n = state.lastNote[p.name];
  const res = chan(p.name + '-成果');
  return `<div class="ccard${p.archived ? ' arch' : ''}" data-proj="${esc(p.name)}"><h3>${ptag(p.name)}<span class="faint" style="font-size:12px;font-weight:600;white-space:nowrap">#${esc(p.name)}</span><span class="sp"></span>${isVisitorUser() ? '' : `<button class="ib" data-editproj="${esc(p.name)}" title="项目设置">⚙</button>`}</h3>
    ${p.folders.length ? `<div class="fold">${p.folders.map(esc).join('<br>')}</div>` : '<div class="faint" style="font-size:12px">尚未设置文件夹</div>'}
    ${p.description ? `<div class="desc">${esc(p.description)}</div>` : ''}
    <div class="stats"><span><b>${busy.length}</b>人在做</span><span><b>${open}</b>件未完成</span><span><b>${chs.length}</b>个对话</span></div>
    ${busy.length ? `<div class="chips">${busy.map((a) => `<span class="chip">${avatarHtml(a.name, 'xs')}${esc(a.name)} · #${esc(a.working.channel)}</span>`).join('')}</div>` : ''}
    ${n ? `<div class="note"><b>最新交接</b>（${esc(n.author)}，${ago(n.created_at)}）\n${esc(n.content.slice(0, 260))}</div>` : n === null ? '<div class="note">还没有交接笔记</div>' : ''}
    <div class="acts">${p.archived ? `<button class="btn sm" data-unarch="${esc(p.name)}">📤 取消归档</button>` : `${chan(p.name) ? `<button class="btn sm" data-goch="${esc(p.name)}">💬 工作频道</button>` : ''}${res ? `<button class="btn sm" data-goch="${esc(res.name)}">🏁 成果</button>` : ''}<button class="btn sm" data-ptasks="${esc(p.name)}">📋 任务</button>`}<button class="btn sm" data-pnotes="${esc(p.name)}">📚 笔记</button></div></div>`;
}
function sheetProjects() {
  const s = sheet;
  if (!s.loaded) {
    s.loaded = true;
    Promise.all(state.projects.map((p) => api('GET', `/api/notes?project=${enc(p.name)}&limit=1`).then((n) => { state.lastNote[p.name] = n[0] || null; }).catch(() => {})))
      .then(() => { if (sheet === s) renderSheet(); });
  }
  const act = state.projects.filter((p) => !p.archived), arch = state.projects.filter((p) => p.archived);
  const cats = categories().map((c) => { // projects sharing a category: together under one heading that folds
    const ps = act.filter((p) => p.category === c), folded = catFolded(c);
    return `<div class="secth cat${folded ? ' folded' : ''}" data-cat="${esc(c)}" title="大项目（点一下收合；右键：改名、放进项目、解散）">🗂️ ${esc(c)}<small>${ps.length}</small><i class="rule"></i><span class="chev">${CHEV}</span></div>${folded ? '' : `<div class="grid3">${ps.map(projCard).join('')}</div>`}`;
  }).join('');
  $('#sheet').innerHTML = `<div class="shead"><h2>📁 项目</h2><span class="faint" style="font-size:13px">每个项目有自己的文件夹、规则、工作频道和成果频道</span><span class="sp"></span><button class="btn pri" data-newproj>＋ 新项目</button>${closeBtn}</div>
    <div class="sbody"><div class="grid3">${act.filter((p) => !p.category).map(projCard).join('')}${isAdminUser() ? '<button class="newcard" data-newproj>＋ 新项目</button>' : ''}${isVisitorUser() && !act.length && !arch.length ? '<div class="visitor-empty"><strong>暂没有公开项目</strong><span>访客只能看到管理员设为公开的项目。</span></div>' : ''}</div>${cats}
    ${arch.length ? `<div class="secth">📦 归档（消息、交接笔记、任务都保留，唯读）</div><div class="grid3">${arch.map(projCard).join('')}</div>` : ''}</div>`;
}

// 📚 handoff notes: one tab per project; the newest five are what a worker reads when it starts there
function sheetNotes() {
  const s = sheet;
  const ps = state.projects.filter((p) => !p.archived || p.name === s.project); // an archived one only when opened from its card
  const head = `<div class="shead"><h2>📚 交接笔记</h2><span class="faint" style="font-size:13px">做了什么、改了哪些文件、还没做完的；派员工在项目开新对话时会先读最新 5 则</span><span class="sp"></span>${ps.length && !isVisitorUser() ? '<button class="btn pri" data-addnote>＋ 写交接笔记</button>' : ''}${closeBtn}</div>`;
  if (!ps.length) { $('#sheet').innerHTML = head + `<div class="sbody"><div class="nempty">${state.projects.length ? '没有进行中的项目。归档的项目的笔记在 📁 项目的归档区，从项目卡片的「📚 笔记」打开。' : '还没有项目。交接笔记跟着项目走：先建立项目，AI 就会把交接写在这里。'}</div></div>`; return; }
  const has = (n) => ps.some((p) => p.name === n);
  if (!has(s.project)) s.project = [chan(state.channel)?.project, store.get('hub.arcTab')].find((n) => n && has(n)) || ps[0].name;
  s.limit ||= 20; s.q ??= '';
  const key = `${s.project}:${s.limit}`;
  if (s.key !== key) {
    s.key = key; s.list = null;
    store.set('hub.arcTab', s.project);
    api('GET', `/api/notes?project=${enc(s.project)}&limit=${s.limit}`).then((n) => { if (sheet === s && s.key === key) { s.list = n; state.notes[s.project] = n; renderSheet(); } }).catch((err) => alert(err.message));
  }
  const q = s.q.trim().toLowerCase();
  const list = (s.list || []).map((n, i) => ({ n, i })).filter(({ n }) => !q || n.content.toLowerCase().includes(q) || n.author.includes(q));
  const card = ({ n, i }) => `${i === 5 && !q ? '<div class="ncut">更早的笔记（新对话不会读到）</div>' : ''}<div class="ncard${i >= 5 ? ' old' : ''}" data-note="${n.id}"><div class="nh">${avatarHtml(n.author, 'xs')}<b style="color:${color(n.author)}">${esc(n.author)}</b><span>${esc(fmtTime(n.created_at))}${n.edited_at ? '（已编辑）' : ''} · #${n.id}</span><span class="sp"></span>${isVisitorUser() ? '' : `<button class="ib" data-editnote="${n.id}" title="编辑">✏️</button><button class="ib" data-delnote="${n.id}" title="删除">🗑</button>`}</div><div class="nb" title="点一下展开／收起">${esc(n.content)}</div></div>`;
  $('#sheet').innerHTML = head + `<div class="sbody"><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:14px"><div class="ntabs">${ps.map((p) => `<button data-ntab2="${esc(p.name)}" class="${p.name === s.project ? 'on' : ''}">${p.archived ? '📦 ' : ''}${esc(p.title || p.name)}</button>`).join('')}</div><span class="sp"></span><input id="nq" placeholder="在这个项目的笔记里找…" value="${esc(s.q)}" style="width:220px"></div>
    <div class="nlist">${s.list === null ? '<div class="nempty">读取中…</div>' : list.length ? list.map(card).join('') : `<div class="nempty">${q ? '找不到符合的笔记' : '这个项目还没有交接笔记'}</div>`}
    ${s.list && s.list.length >= s.limit && s.limit < 50 ? '<button class="btn sm" data-nmore style="align-self:flex-start">显示更早的笔记</button>' : ''}</div></div>`;
}
function addNote(project) {
  const p = project || sheet?.project || chan(state.channel)?.project;
  if (!proj(p)) return alert('交接笔记要写在项目里：先打开一个项目的对话，或在 📚 笔记选一个项目。');
  openForm({
    title: `交接笔记：${proj(p).title || p}`, okText: '写入',
    fields: [{ key: 'content', label: '内容', type: 'textarea', rows: 8, placeholder: '目前进度、做了什么、还没完成的、注意事项…' }],
    onSubmit: async (v) => { if (!v.content) throw new Error('请输入内容'); if (needsAdmin('/api/notes')) throw new Error(adminOnlyMsg); await api('POST', '/api/notes', { project: p, author: me, content: v.content }); },
  });
}
function editNote(id) {
  const n = [...(sheet?.list || []), ...Object.values(state.notes).flat()].find((x) => x.id === id); if (!n) return;
  openForm({
    title: `编辑交接笔记 #${n.id}`, deletable: true, deleteText: '删除笔记', deleteConfirm: `删除交接笔记 #${n.id}？无法复原。`,
    fields: [{ key: 'content', label: `内容（${n.author}，${fmtTime(n.created_at)}）`, type: 'textarea', rows: 12, value: n.content }],
    onSubmit: async (v) => {
      if (v.__delete) return api('POST', '/api/notes/delete', { id: n.id, by: me });
      if (!v.content) throw new Error('请输入内容');
      await api('POST', '/api/notes/update', { id: n.id, content: v.content, by: me });
    },
  });
}

// ⏰ schedules
const WEEK = '日一二三四五六';
const schedWhen = (s) => (s.kind === 'daily' ? `${s.days.length ? '每周' + s.days.map((d) => WEEK[d]).join('、') : '每天'} ${s.time}` : s.kind === 'interval' ? `每 ${s.every >= 60 && s.every % 60 === 0 ? s.every / 60 + ' 小时' : s.every + ' 分钟'}` : `一次：${fmtTime(s.at)}`);
const hostOf = (u) => { try { const x = new URL(u); return x.host + (x.pathname.length > 1 ? x.pathname.slice(0, 30) + (x.pathname.length > 30 ? '…' : '') : ''); } catch { return u; } };
// Starting points for the kinds of job people usually schedule; picking one fills the form.
const SCHED_TEMPLATES = [
  { key: 'news', label: '🔎 搜索追踪：每天找某个主题的新消息', name: '每日新闻追踪', kind: 'daily', time: '09:00', days: [], prompt: '搜索关于「（在这里写主题）」过去 24 小时的最新消息，挑 3～5 则重点，每则用一两句说明并附上来源链接。跟之前已经报过的重复就不要再列。' },
  { key: 'digest', label: '📰 频道摘要：每天傍晚整理今天的讨论', name: '每日摘要', kind: 'daily', time: '18:00', days: [], prompt: '整理这个频道今天的讨论：做了哪些决定、完成了什么、还有什么待办或卡住的事，写成 5 行以内的摘要。不要 @ 其他成员。' },
  { key: 'progress', label: '📋 进度检查：平日早上看任务和交接笔记', name: '每日进度检查', kind: 'daily', time: '10:00', days: [1, 2, 3, 4, 5], prompt: '看这个项目未完成的任务（list_tasks）和最近的交接笔记，列出卡住、很久没更新或还没人负责的项目，并建议下一步。不要 @ 其他成员。' },
  { key: 'tidy', label: '🗂️ 数据整理：每周五整理项目文件夹', name: '每周文件夹整理', kind: 'daily', time: '20:00', days: [5], prompt: '检查项目文件夹，列出这周新增或修改的文件，以及可能可以清理的暂存档或重复档。只列出建议，不要删除或搬移任何文件。' },
  { key: 'web', label: '🌐 网页监控：网页有变化才叫派员工整理（没变不用额度）', name: '网页监控', kind: 'interval', every: 60, web: true, prompt: '看看这次网页变了什么（变化在上面），用几句话整理重点。如果只是无关紧要的小变动（例如日期、浏览数、广告），就只输出 [不回复]。' },
  { key: 'webping', label: '🔔 网页有变化就提醒我（完全不用派员工）', name: '网页变化提醒', kind: 'interval', every: 30, web: true, worker: '', prompt: '网页有变化，变化在上面。' },
  { key: 'watch', label: '👀 定时检查：每隔几小时看某件事有没有变化', name: '定时检查', kind: 'interval', every: 180, prompt: '检查「（在这里写要看的东西，例如某个文件、某个程序的状态）」，跟上次比有没有变化。没有变化就只输出 [不回复]；有变化才简短说明变了什么。（要看网页的话，用「🌐 网页监控」比较省额度）' },
  { key: 'remind', label: '⏰ 提醒我：到时间 @ 我一下', name: '提醒', kind: 'once', worker: '', prompt: '（在这里写要提醒的事）' },
];
function schedCard(x) {
  const next = x.enabled && x.next_run ? x.next_run : null;
  return `<div class="scard${x.enabled ? '' : ' off'}" data-sched="${x.id}"><div class="when">${next ? `<b>${hm(next)}</b>${dayWord(next)}` : '<b>—</b>不会再执行'}</div>
    <div class="what"><b>${esc(x.name)}</b><div>${esc(schedWhen(x))} · ${x.worker ? '叫 @' + esc(x.worker) : '提醒 @' + esc(x.notify || x.created_by)} · #${esc(x.channel)}</div>
    ${x.watch_url ? `<div>🌐 ${esc(hostOf(x.watch_url))}${x.watch_match ? ` · 只看「${esc(x.watch_match)}」` : ''}${x.watch_checked ? ` · ${esc(ago(x.watch_checked))}看过 ${esc(x.watch_status || '')}` : ' · 还没看过'}</div>` : ''}
    <div>${x.last_run ? `上次 ${esc(fmtTime(x.last_run))}` : '还没执行过'}${x.last_msg ? ` · <a href="#" data-slast="${x.last_msg}" data-sch="${esc(x.channel)}">看结果</a>` : ''}</div></div>
    ${isVisitorUser() ? '' : `<div class="sa"><button class="btn sm" data-srun="${x.id}" ${x.enabled ? '' : 'disabled'}>${x.watch_url ? '▶ 看一次' : '▶ 执行'}</button><button class="switch${x.enabled ? ' on' : ''}" data-stoggle="${x.id}" title="${x.enabled ? '停用' : '启用'}"></button><button class="ib" data-sedit="${x.id}" title="编辑">✏️</button></div>`}</div>`;
}
function sheetSched() {
  const s = sheet;
  if (!s.loaded) { s.loaded = true; Promise.all([api('GET', '/api/schedules').then((l) => { state.schedules = l; }), loadDispatch()]).catch(() => {}).then(() => { if (sheet === s) renderSheet(); }); }
  const list = state.schedules ? [...state.schedules].sort((a, b) => (b.enabled - a.enabled) || ((a.enabled ? a.next_run || Infinity : 0) - (b.enabled ? b.next_run || Infinity : 0)) || a.id - b.id) : null;
  $('#sheet').innerHTML = `<div class="shead"><h2>⏰ 日程</h2><span class="faint" style="font-size:13px">时间到时在指定对话 @ 派员工去做事，或 @ 你提醒你</span><span class="sp"></span>${chan(SCHED_CH) ? `<button class="btn" data-goch="${SCHED_CH}">💬 #${SCHED_CH}</button>` : ''}${isVisitorUser() ? '' : '<button class="btn pri" data-snew>＋ 新日程</button>'}${closeBtn}</div>
    <div class="sbody">${state.dispatch && !state.dispatch.enabled ? '<div class="banner">⚠ 派员工目前关闭：日程时间到只会贴出消息，不会有人去做。到「🤖 派员工」打开。</div>' : ''}
    <div class="slist">${list === null ? '<div class="nempty">读取中…</div>' : list.length ? list.map(schedCard).join('') : '<div class="nempty">还没有日程。按「＋ 新日程」，可以从模板开始。</div>'}</div></div>`;
}
function editSchedule(s) {
  const d = state.dispatch || { workers: [] };
  const workers = (d.workers || []).map((w) => ({ value: w.name, label: `@${w.name}（${TYPE_TITLE[w.type] || w.type}）${w.enabled && d.enabled ? '' : '（未启用）'}` }));
  const curCh = chan(SCHED_CH) ? SCHED_CH : 'general'; // schedules live in #日程 unless the job needs a project's folder and notes
  const dt = (t) => { const x = new Date(t); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())} ${pad(x.getHours())}:${pad(x.getMinutes())}`; };
  openForm({
    title: s ? `日程：${s.name}` : '新增日程', deletable: !!s, deleteText: '删除日程', deleteConfirm: s ? `删除日程「${s.name}」？` : '',
    fields: [
      !s && { key: 'template', label: '从模板开始', type: 'select', value: '', options: [{ value: '', label: '（不用模板）' }, ...SCHED_TEMPLATES.map((t) => ({ value: t.key, label: t.label }))] },
      { key: 'name', label: '名称', value: s?.name, placeholder: '例如 每日 BTC 新闻追踪' },
      { key: 'worker', label: '叫谁去做', type: 'select', value: s ? (s.worker || '') : (workers[0]?.value || ''), options: [...workers, { value: '', label: '（不叫派员工，只是提醒）' }], hint: '它会在下面选的对话被 @，用那个对话的记忆和项目文件夹做事' },
      { key: 'notify', label: '提醒谁', type: 'select', value: s?.notify || me, options: agentOptions() },
      { key: 'channel', label: '在哪个对话', type: 'select', value: s?.channel || curCh, options: state.channels.filter((c) => !c.archived || c.name === s?.channel).map((c) => ({ value: c.name, label: `#${c.name}${c.project ? `（📁 ${proj(c.project)?.title || c.project}）` : ''}${c.archived ? '（📦 已归档）' : ''}` })), hint: '默认 #日程，结果都会在那里；要用项目文件夹或交接笔记的工作，选项目的工作频道（结果也会记一份到 #日程）' },
      { key: 'watch_url', label: '🌐 监控网页（选填）', value: s?.watch_url || '', placeholder: 'https://…', hint: '填了网址：每次时间到，Hub 会先自己读这个网页，跟上次比，有变化才把「变了什么」交给派员工（或提醒你）；没变化就什么都不做、不用额度。要登录或要执行 JavaScript 才有内容的网页读不到' },
      { key: 'watch_match', label: '只看含这些字的行', value: s?.watch_match || '', placeholder: '例如 价格, 库存（用逗号分开；不填 = 整页）', hint: '网页上常常有一直在变的东西（时间、浏览数、广告），只看你在意的部分可以少很多误报' },
      { key: 'prompt', label: '要做什么', type: 'textarea', rows: 5, value: s?.prompt, placeholder: '例如：搜索关于 BTC ETF 过去 24 小时的新闻，挑 3～5 则重点并附链接。' },
      { key: 'kind', label: '什么时候', type: 'select', value: s?.kind || 'daily', options: [{ value: 'daily', label: '每天固定时间（可以只选星期几）' }, { value: 'interval', label: '每隔一段时间' }, { value: 'once', label: '只执行一次' }] },
      { key: 'time', label: '几点', value: s?.time || '09:00', placeholder: '09:00' },
      { key: 'days', label: '只在星期几', type: 'checks', value: (s?.days || []).map(String), options: [1, 2, 3, 4, 5, 6, 0].map((n) => ({ value: String(n), label: '星期' + WEEK[n] })), hint: '都不勾 = 每天' },
      { key: 'every', label: '每隔几分钟', value: String(s?.every || 60), placeholder: '60', hint: '最少 5 分钟；180 = 每 3 小时。注意：每次执行都会用到派员工的额度' },
      { key: 'at', label: '日期时间', value: s?.at ? dt(s.at) : dt(Date.now() + 3600_000), placeholder: '2026-11-25 09:00' },
      s && { key: 'enabled', label: '启用', type: 'checkbox', value: s.enabled },
    ],
    onSubmit: async (v) => {
      if (v.__delete) await api('POST', '/api/schedules/delete', { id: s.id });
      else await api('POST', '/api/schedules', { id: s?.id, name: v.name, worker: v.worker, notify: v.notify, channel: v.channel, prompt: v.prompt, watch_url: v.watch_url, watch_match: v.watch_match, kind: v.kind, time: v.time, days: v.days.map(Number), every: Number(v.every), at: v.at, enabled: s ? v.enabled : true, by: me });
    },
  });
  const field = (k) => $('#f_' + k)?.closest('.f');
  const sync = () => { // show only the fields that matter for this kind of schedule
    const k = $('#f_kind').value;
    field('time').style.display = k === 'daily' ? '' : 'none';
    field('days').style.display = k === 'daily' ? '' : 'none';
    field('every').style.display = k === 'interval' ? '' : 'none';
    field('at').style.display = k === 'once' ? '' : 'none';
    field('notify').style.display = $('#f_worker').value ? 'none' : '';
    field('watch_match').style.display = $('#f_watch_url').value.trim() ? '' : 'none';
  };
  $('#f_kind').onchange = sync; $('#f_worker').onchange = sync; $('#f_watch_url').oninput = sync;
  if (!s) $('#f_template').onchange = () => {
    const t = SCHED_TEMPLATES.find((x) => x.key === $('#f_template').value);
    if (!t) return;
    $('#f_name').value = t.name; $('#f_prompt').value = t.prompt; $('#f_kind').value = t.kind;
    if (t.time) $('#f_time').value = t.time;
    if (t.every) $('#f_every').value = String(t.every);
    $$('#f_days input').forEach((i) => { i.checked = (t.days || []).includes(Number(i.value)); });
    if (t.web) setTimeout(() => $('#f_watch_url').focus(), 0);
    else $('#f_watch_url').value = '';
    if (t.worker === '') $('#f_worker').value = '';
    else if (!$('#f_worker').value && workers[0]) $('#f_worker').value = workers[0].value; // a job template needs someone to do it
    sync();
  };
  sync();
}

// 🤖 workers
const PERMS = [
  { value: 'read', label: '唯读：只能看文件、回答问题' },
  { value: 'edit', label: '可改档：能修改项目文件夹的文件' },
  { value: 'auto', label: '自动判断：安全的指令自动放行' },
  { value: 'full', label: '完全放行：不经确认执行任何指令（危险）' },
];
const PERM_SHORT = { read: '唯读', edit: '可改档', auto: '自动判断', full: '完全放行' };
const tok = (n) => (n == null ? '?' : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const barColor = (p) => (p >= 90 ? 'var(--call)' : p >= 75 ? 'var(--work)' : 'var(--idle)');
async function loadDispatch() { try { state.dispatch = await api('GET', '/api/dispatch'); } catch { /* no dispatcher */ } return state.dispatch; }
async function loadMemory() { try { state.memory = await api('GET', '/api/dispatch/memory'); } catch {} return state.memory; }
function workerCard(w, d) {
  const a = agentOf(w.name), on = w.enabled && d.enabled;
  const mem = (state.memory || []).filter((m) => m.worker === w.name);
  let box;
  if (a?.working) box = `<div class="stbox work"><div style="flex:1;font-size:13px"><b>⌨ #${esc(a.working.channel)}</b> · ${dur(a.working.started)}${a.working.queued ? ` · 排队 ${a.working.queued}` : ''}</div><button class="btn warn sm" data-wstop="${esc(w.name)}">⏹ 停止</button></div>`;
  else if (a?.continues?.length) box = `<div class="stbox sleep"><div style="flex:1;font-size:13px">💤 额度用完 · ${whenAt(a.continues[0].at)} 回 #${esc(a.continues[0].channel)} 继续</div></div>`;
  else box = `<div class="say">${!d.enabled ? '⏸ 派员工整体关闭中' : w.enabled ? '🚶 待命中，被 @ 就会开工' : '停用中：被 @ 也不会开工'}</div>`;
  const memHtml = mem.length ? `<div class="memr"><div class="lbl" style="margin:0">记忆（每个对话各一份）</div>${mem.map((m) => `<div class="mrow2"><b>#${esc(m.channel)}</b>${m.pct != null ? ` ${m.pct}%` : ''}<span class="faint">${m.used == null ? '读不到用量' : `${tok(m.used)} / ${tok(m.window)}`} · 压缩 ${m.compactions}${d.clear_after ? `/${d.clear_after}` : ''} 次${m.busy ? ' · ⏳' : ''}</span><button class="ib" data-memmenu="${esc(w.name)}" data-mch="${esc(m.channel)}" title="整理或清除这份记忆">⋯</button></div><div class="bar"><i style="width:${Math.min(100, m.pct || 0)}%;background:${barColor(m.pct)}"></i></div>`).join('')}</div>`
    : '<div class="faint" style="font-size:12px">还没有记忆：第一次在某个对话工作时才会建立</div>';
  return `<div class="ccard${on ? '' : ' off'}" data-wname="${esc(w.name)}"><h3>${avatarHtml(w.name, '', { st: on ? stOf(a) : 'off' })}<span style="overflow:hidden;text-overflow:ellipsis">${esc(w.name)}</span><span class="sp"></span><button class="switch${w.enabled ? ' on' : ''}" data-wtoggle="${esc(w.name)}" title="${w.enabled ? '停用这位派员工' : '启用这位派员工'}"></button></h3>
    <div class="chips"><span class="chip">${esc(TYPE_TITLE[w.type] || w.type)}</span><span class="chip">${esc(w.model || '默认模型')}</span>${w.effort ? `<span class="chip">${esc(w.effort)}</span>` : ''}<span class="chip">${PERM_SHORT[w.permission] || esc(w.permission)}</span>${w.persona ? '<span class="chip" title="有角色设置">🎭 角色设置</span>' : ''}</div>
    ${box}${memHtml}<div class="acts"><button class="btn sm" data-wedit="${esc(w.name)}">✏️ 编辑</button></div></div>`;
}
function sheetWorkers() {
  const s = sheet;
  if (!s.loaded) { s.loaded = true; Promise.all([loadDispatch(), loadMemory()]).then(() => { if (sheet === s) renderSheet(); }); }
  const d = state.dispatch;
  if (!d) { $('#sheet').innerHTML = `<div class="shead"><h2>🤖 派员工</h2><span class="sp"></span>${closeBtn}</div><div class="sbody"><div class="nempty">读取中…</div></div>`; return; }
  const mem = state.memory || [];
  $('#sheet').innerHTML = `<div class="shead"><h2>🤖 派员工</h2><button class="switch${d.enabled ? ' on' : ''}" data-wall title="${d.enabled ? '关闭所有派员工' : '启用派员工'}"></button><b style="font-size:13px">${d.enabled ? '启用中' : '关闭中'}</b><span class="faint" style="font-size:13px">被 @ 名字或它所在的分组时，自动在背景开工（会用到你的 Claude / Codex 额度）</span><span class="sp"></span><button class="ib" data-wrefresh title="重新读取记忆用量">🔄</button><button class="btn" data-wadv>⚙ 进阶设置</button><button class="btn pri" data-wadd>＋ 新增派员工</button>${closeBtn}</div>
    <div class="sbody"><div class="gset"><span>AI 互相 @ 最多接力 ${d.max_depth} 次</span><span>${d.compact_pct ? `记忆用到 ${d.compact_pct}% 自动压缩` : '记忆压缩交给指令列自己决定'}</span>${d.clear_after ? `<span>压缩 ${d.clear_after} 次后整理并清除</span>` : ''}<span>额度用完：${d.auto_continue !== false ? '重置后自动继续' : '不自动继续'}</span><span title="不属于项目的对话用的工作文件夹">📂 ${esc(d.default_cwd || '（没设置默认文件夹）')}</span></div>
    <div class="grid3">${d.workers.map((w) => workerCard(w, d)).join('')}${isAdminUser() ? '<button class="newcard" data-wadd>＋ 新增派员工</button>' : ''}</div>
    ${mem.length ? `<div style="margin-top:16px">${isVisitorUser() ? '' : `<button class="btn warn sm" data-memall title="一次全部清掉、不写交接笔记（交接笔记和消息本身不受影响）">🗑 清除全部 ${mem.length} 份记忆…</button>`}</div>` : ''}</div>`;
}
function editDispatchSettings() {
  const d = state.dispatch; if (!d) return loadDispatch().then((x) => x && editDispatchSettings());
  openForm({
    title: '🤖 派员工：进阶设置',
    fields: [
      { key: 'auto_continue', label: '额度用完时，等重置后自动继续', type: 'checkbox', value: d.auto_continue !== false, hint: '派员工做到一半额度用完时，会读出重置时间，时间到了自动接着做（会在你不在时使用额度）。你先手动 @ 它，日程就会取消。' },
      { key: 'max_depth', label: 'AI 互相 @ 的接力上限（次数）', value: String(d.max_depth), placeholder: '例如 5', hint: '你 @ 一次就从 0 开始算；AI 每回复一次 +1，算到上限就不再自动叫醒下一位。0 = AI 不能叫醒其他 AI；上限 100。' },
      { key: 'compact_pct', label: '记忆压缩门槛（%）', value: String(d.compact_pct ?? 0), placeholder: '例如 70', hint: '派员工的对话记忆用到这个 % 时，由它自己的指令列（Claude Code、Codex、agy）把较早的内容压缩成摘要，继续同一个对话。0 = 用指令列自己的时机（很晚才压缩），并在用到 75%／90% 时提醒。范围 10～95。' },
      { key: 'clear_after', label: '压缩几次后整理并清除', value: String(d.clear_after ?? 0), placeholder: '例如 3', hint: '同一个对话压缩到这个次数时，自动「整理后清除」：先写交接笔记，再清除记忆从头开始。只对项目的对话有效，其他对话只提醒。0 = 只压缩、不清除；上限 20。' },
      { key: 'default_cwd', label: '不属于项目的对话用的工作文件夹', value: d.default_cwd },
    ],
    onSubmit: async (v) => {
      const int = (x, lo, hi, msg) => { const n = Number(x || 0); if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(msg); return n; };
      const compact = int(v.compact_pct, 0, 95, '记忆压缩门槛请输入 0 或 10～95 的整数');
      if (compact > 0 && compact < 10) throw new Error('记忆压缩门槛请输入 0 或 10～95 的整数');
      state.dispatch = await api('POST', '/api/dispatch', { auto_continue: v.auto_continue, max_depth: int(v.max_depth, 0, 100, '接力上限请输入 0～100 的整数'), compact_pct: compact, clear_after: int(v.clear_after, 0, 20, '压缩几次后整理请输入 0～20 的整数'), default_cwd: v.default_cwd });
      renderSheet();
    },
  });
}
// One worker (new when w is null).
function editWorker(w) {
  const d = state.dispatch; if (!d) return loadDispatch().then((x) => x && editWorker(w));
  const type = w?.type || 'claude';
  const effortOpts = (t) => [{ value: '', label: '默认' }, ...(t === 'codex' ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] : ['low', 'medium', 'high', 'xhigh', 'max']).map((e) => ({ value: e, label: e }))];
  // every model the CLI offers (from the hub; Codex's list comes from its own model cache), newest first
  const modelOpts = (t, cur) => {
    const list = (d.models?.[t] || []).map((m) => ({ value: m.id, label: m.label === m.id ? m.id : `${m.label}（${m.id}）` }));
    if (cur && !list.some((o) => o.value === cur)) list.unshift({ value: cur, label: `${cur}（目前设置）` });
    return [{ value: '', label: '默认：指令列的默认模型（不是 App 里选的）' }, ...list];
  };
  const detected = (t) => d.detected?.[t] || d.workers.find((x) => x.type === t)?.detected;
  openForm({
    title: w ? `派员工：${w.name}` : '新增派员工',
    deletable: !!w, deleteText: '删除派员工',
    deleteConfirm: w ? `删除派员工 ${w.name}？\n\n它会停止工作并离线，在各对话的记忆也会清除。消息纪录会保留。` : '',
    fields: [
      { key: 'name', label: '名字', value: w?.name, readonly: !!w, placeholder: '例如 claude-art、codex-review', hint: w ? '' : '在分组里用 @名字 叫它；也可以把它加进分组，用 @分组 一起叫' },
      { key: 'type', label: '类型', type: 'select', value: type, options: Object.entries(TYPE_TITLE).map(([value, label]) => ({ value, label })), hint: w ? '类型建立后不能改' : 'Gemini 通过 Antigravity 的指令列 agy 执行，用你在 agy 登录的 Gemini 账号' },
      { key: 'enabled', label: '启用', type: 'checkbox', value: w ? w.enabled : true },
      { key: 'permission', label: '权限', type: 'select', value: w?.permission || 'edit', options: PERMS, hint: '要跑 Godot 之类的指令，需要「自动判断」或「完全放行」' },
      { key: 'model', label: '模型', type: 'select', value: w?.model || '', options: modelOpts(type, w?.model), hint: '派员工不会跟着你在 App 里选的模型走，建议选清楚' },
      { key: 'effort', label: '推理强度', type: 'select', value: w?.effort || '', options: effortOpts(type), hint: '越高越聪明，但越慢、越耗用量' },
      { key: 'persona', label: '角色设置', type: 'textarea', rows: 4, value: w?.persona, placeholder: '例如：你是工作群里的聊天助理 ChatGPT，负责讨论点子、润色文字、回答问题。不要写程序或改文件，回答口语、精简。', hint: '每次叫它都会给它看，用来决定它是什么角色、怎么回话；留空 = 一般的工作成员' },
      { key: 'web_sites', label: '可以读的网站', value: (w?.web_sites || []).join(', '), placeholder: '例如 make.fun, github.com（用逗号分开）', hint: '派员工在背景执行时没有人能核准，平常读网页会被拒绝。列在这里的网站可以直接读（WebFetch），其他权限不变。权限是「完全放行」时不需要填' },
      { key: 'ctx_limit', label: '记忆上限（token）', value: w?.ctx_limit ? String(w.ctx_limit) : '', placeholder: '例如 1000000', hint: 'agy 不会告诉 Hub 模型能记多少，所以填在这里（用模型的上下文上限，例如 100 万），记忆才能显示用了几 %。留空 = 只显示用量' },
      { key: 'timeout_min', label: '单次最长时间（分钟）', value: String(w?.timeout_min || 30) },
      { key: 'command', label: '可执行文件路径', value: w?.command, placeholder: detected(type) ? `自动找到：${detected(type)}` : '留空 = 自动寻找', hint: '留空会自动寻找。Claude Code 第一次使用前，要在终端机用它的可执行文件跑一次 auth login 登录' },
    ],
    onSubmit: async (v) => {
      if (v.__delete) state.dispatch = await api('POST', '/api/dispatch/worker/delete', { name: w.name });
      else {
        const limit = v.ctx_limit.replace(/[,\s_]/g, '');
        if (limit && !/^\d+$/.test(limit)) throw new Error('记忆上限请填数字，例如 1000000');
        state.dispatch = await api('POST', '/api/dispatch/worker', { ...v, ctx_limit: Number(limit || 0), name: w?.name || v.name, type: w?.type || v.type, timeout_min: Number(v.timeout_min) });
      }
      renderSheet(); renderRoster();
    },
  });
  const sel = $('#f_type');
  const byType = () => { // fields only one type of worker has
    $('#f_web_sites').closest('.f').style.display = sel.value === 'claude' ? '' : 'none';
    $('#f_ctx_limit').closest('.f').style.display = sel.value === 'gemini' ? '' : 'none';
  };
  byType();
  if (w) sel.disabled = true;
  else sel.onchange = () => { // switching type updates the type-specific choices
    byType();
    $('#f_effort').innerHTML = effortOpts(sel.value).map((o) => `<option value="${o.value}">${o.label}</option>`).join('');
    $('#f_model').innerHTML = modelOpts(sel.value).map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    $('#f_command').placeholder = detected(sel.value) ? `自动找到：${detected(sel.value)}` : '留空 = 自动寻找';
  };
}
async function clearMemory(name, channel, handoff) {
  const ask = handoff ? `请 ${name} 先写 #${channel} 的交接笔记，然后清除它在这个对话的记忆？\n\n（会用到一次额度；结果会贴在 #${channel}）` : `直接清除 ${name} 在 #${channel} 的记忆？\n\n不会写交接笔记，它下次从头开始时只看得到对话最近的消息和既有的交接笔记。`;
  if (!confirm(ask)) return;
  try { await api('POST', '/api/dispatch/memory/clear', { name, channel, handoff: !!handoff }); await loadMemory(); renderSheet(); } catch (err) { alert(err.message); }
}

// one click handler for every big window
$('#sheet').addEventListener('click', async (e) => {
  const t = e.target, at = (sel) => t.closest(sel);
  // A visitor is read-only: a write control that slipped through still stops here.
  if (isVisitorUser() && t.closest('[data-task],[data-addtask],[data-newproj],[data-editproj],[data-addnote],[data-editnote],[data-delnote],[data-snew],[data-sedit],[data-stoggle],[data-srun],[data-unarch],[data-memall]')) { alert(adminOnlyMsg); return; }
  let b;
  if (at('[data-close]')) return closeSheet();
  // tasks
  if (at('[data-addtask]')) return addTask();
  if ((b = at('[data-task]'))) return editTask(Number(b.dataset.task));
  // projects
  if (at('[data-newproj]')) return editProject(null);
  if ((b = at('[data-cat]'))) { setCatFolded(b.dataset.cat, !catFolded(b.dataset.cat)); return renderSheet(); }
  if ((b = at('[data-editproj]'))) return editProject(b.dataset.editproj);
  if ((b = at('[data-goch]'))) return loadChannel(b.dataset.goch);
  if ((b = at('[data-ptasks]'))) return openSheet('tasks', { proj: b.dataset.ptasks, keep: true });
  if ((b = at('[data-pnotes]'))) return openSheet('notes', { project: b.dataset.pnotes, keep: true });
  if ((b = at('[data-unarch]'))) return archiveProject(b.dataset.unarch, false);
  // notes
  if (at('[data-addnote]')) return addNote(sheet.project);
  if ((b = at('[data-ntab2]'))) { sheet.project = b.dataset.ntab2; sheet.limit = 20; sheet.q = ''; return renderSheet(); }
  if (at('[data-nmore]')) { sheet.limit = Math.min(50, sheet.limit + 15); return renderSheet(); }
  if ((b = at('[data-editnote]'))) return editNote(Number(b.dataset.editnote));
  if ((b = at('[data-delnote]'))) { if (confirm(`删除交接笔记 #${b.dataset.delnote}？无法复原。`)) api('POST', '/api/notes/delete', { id: Number(b.dataset.delnote), by: me }).catch((err) => alert(err.message)); return; }
  if ((b = at('.nb'))) return b.parentElement.classList.toggle('open');
  // schedules
  if (at('[data-snew]')) { if (!state.dispatch) await loadDispatch(); return editSchedule(null); }
  if ((b = at('[data-sedit]'))) { if (!state.dispatch) await loadDispatch(); return editSchedule(state.schedules.find((x) => x.id === Number(b.dataset.sedit))); }
  if ((b = at('[data-slast]'))) { e.preventDefault(); return jumpToMessage(b.dataset.sch, Number(b.dataset.slast)); }
  if ((b = at('[data-srun]'))) {
    const was = b.textContent; b.disabled = true; b.textContent = '…';
    try { const r = await api('POST', '/api/schedules/run', { id: Number(b.dataset.srun) }); b.textContent = r.watch ? (r.message ? '✓ 有变化' : r.watch.startsWith('读不到') ? '✗ 读不到' : '✓ 没变化') : '✓ 已发出'; }
    catch (err) { b.textContent = was; alert(err.message); }
    setTimeout(() => { b.disabled = false; b.textContent = was; }, 2500); return;
  }
  if ((b = at('[data-stoggle]'))) { const x = state.schedules.find((y) => y.id === Number(b.dataset.stoggle)); if (x) api('POST', '/api/schedules', { id: x.id, enabled: !x.enabled, by: me }).catch((err) => alert(err.message)); return; }
  // workers
  if (at('[data-wall]')) { try { state.dispatch = await api('POST', '/api/dispatch', { enabled: !state.dispatch.enabled }); renderSheet(); } catch (err) { alert(err.message); } return; }
  if ((b = at('[data-wtoggle]'))) { const w = workerOf(b.dataset.wtoggle); if (w) { try { state.dispatch = await api('POST', '/api/dispatch/worker', { name: w.name, enabled: !w.enabled }); renderSheet(); renderRoster(); } catch (err) { alert(err.message); } } return; }
  if ((b = at('[data-wedit]'))) return editWorker(workerOf(b.dataset.wedit));
  if (at('[data-wadd]')) return editWorker(null);
  if (at('[data-wadv]')) return editDispatchSettings();
  if (at('[data-wrefresh]')) { await Promise.all([loadDispatch(), loadMemory()]); return renderSheet(); }
  if ((b = at('[data-wstop]'))) return stopWork(b.dataset.wstop);
  if ((b = at('[data-memmenu]'))) {
    const r = b.getBoundingClientRect(), { memmenu: name, mch: ch } = b.dataset;
    return openCtx(r.left - 180, r.bottom + 4, `${name} 在 #${ch} 的记忆`, [
      { icon: '🧹', label: '整理后清除', hint: '先写交接笔记', run: () => clearMemory(name, ch, true) },
      { icon: '🗑', label: '直接清除', danger: true, run: () => clearMemory(name, ch, false) },
    ]);
  }
  if (at('[data-memall]')) {
    const n = (state.memory || []).length;
    if (!confirm(`清除所有派员工在所有对话的记忆（共 ${n} 份）？\n\n不会写交接笔记，无法复原。交接笔记和消息本身不受影响。`)) return;
    try { await api('POST', '/api/dispatch', { reset_memory: true }); await loadMemory(); renderSheet(); } catch (err) { alert(err.message); }
  }
});
$('#sheet').addEventListener('change', (e) => {
  if (!sheet) return;
  if (e.target.id === 'tproj') { sheet.proj = e.target.value; renderSheet(); }
  if (e.target.id === 'twho') { sheet.who = e.target.value; renderSheet(); }
  if (e.target.id === 'tdone') { sheet.done = e.target.checked; renderSheet(); }
});
$('#sheet').addEventListener('input', (e) => {
  if (e.target.id === 'nq') { sheet.q = e.target.value; const pos = e.target.selectionStart; renderSheet(); const q = $('#nq'); q.focus(); q.setSelectionRange(pos, pos); }
});
// dragging task cards between the board's columns
let dragTask = null;
$('#sheet').addEventListener('dragstart', (e) => { const c = e.target.closest?.('[data-task]'); if (!c) return; dragTask = Number(c.dataset.task); e.dataTransfer.setData('text/plain', '#' + dragTask); e.dataTransfer.effectAllowed = 'move'; setTimeout(() => c.classList.add('dragging'), 0); });
$('#sheet').addEventListener('dragend', () => { dragTask = null; $$('#sheet .dragging, #sheet .over').forEach((x) => x.classList.remove('dragging', 'over')); });
$('#sheet').addEventListener('dragover', (e) => {
  const col = dragTask != null && e.target.closest?.('[data-col]'); if (!col) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'move';
  $$('#sheet .col.over').forEach((x) => x !== col && x.classList.remove('over')); col.classList.add('over');
});
$('#sheet').addEventListener('drop', (e) => {
  const col = e.target.closest?.('[data-col]'); if (!col || dragTask == null) return;
  e.preventDefault(); const id = dragTask; dragTask = null; setTaskStatus(id, col.dataset.col);
});

// ---------- search & commands (Ctrl K) ----------
let palSel = 0, palItems = [], palTimer = 0, palTok = 0, palMsgs = { q: null, list: [] };
const isPalOpen = () => !$('#pal').hidden;
function openPal(q = '') {
  closePicker(); closeNotif();
  $('#pal').hidden = false; document.body.classList.add('pal-open');
  const i = $('#palq'); i.value = q; palSel = 0; palMsgs = { q: null, list: [] };
  renderPal(); i.focus(); i.setSelectionRange(q.length, q.length);
}
function closePal() { if (!isPalOpen()) return; $('#pal').hidden = true; document.body.classList.remove('pal-open'); }
function hlText(text, term) {
  const s = esc(text); if (!term) return s;
  const t = esc(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return s.replace(new RegExp(t, 'gi'), (x) => `<mark>${x}</mark>`);
}
function snippet(text, term, len = 90) {
  const s = plain(text), i = term ? s.toLowerCase().indexOf(term.toLowerCase()) : -1;
  const from = i > 25 ? i - 20 : 0;
  return (from ? '…' : '') + s.slice(from, from + len) + (s.length > from + len ? '…' : '');
}
// A visitor may look, not change: the palette offers only read-only screens and view controls.
const VISITOR_ACTIONS = () => [
  { ic: '📋', label: '任务看板', run: () => openSheet('tasks', { keep: true }) },
  { ic: '📁', label: '项目总览', run: () => openSheet('projects', { keep: true }) },
  { ic: '📚', label: '交接笔记', run: () => openSheet('notes', { keep: true }) },
  { ic: '⏰', label: '日程', run: () => openSheet('sched', { keep: true }) },
  { ic: '⌂', label: '看整个办公室', run: () => window.office?.fit() },
  { ic: '🌗', label: '切换白天／夜晚', run: toggleTheme },
  { ic: '✓', label: '全部对话标为已读', run: () => markRead(state.channels.map((c) => c.name)) },
];
const ACTIONS = () => (isVisitorUser() ? VISITOR_ACTIONS() : [
  { ic: '＋', label: '新增任务', run: () => addTask() },
  { ic: '＋', label: '新增项目', run: () => editProject(null) },
  { ic: '＋', label: '新增对话（频道）', run: () => editChannel(null) },
  { ic: '＋', label: '新增日程', run: async () => { if (!state.dispatch) await loadDispatch(); editSchedule(null); } },
  { ic: '📝', label: '写交接笔记', run: () => addNote() },
  { ic: '📋', label: '任务看板', run: () => openSheet('tasks', { keep: true }) },
  { ic: '📁', label: '项目总览', run: () => openSheet('projects', { keep: true }) },
  { ic: '📚', label: '交接笔记', run: () => openSheet('notes', { keep: true }) },
  { ic: '⏰', label: '日程', run: () => openSheet('sched', { keep: true }) },
  { ic: '🤖', label: '派员工', run: () => openSheet('workers', { keep: true }) },
  { ic: '⚙', label: '派员工进阶设置', run: editDispatchSettings },
  { ic: '🏷', label: '分组', run: editRoles },
  { ic: '⌂', label: '看整个办公室', run: () => window.office?.fit() },
  { ic: '🪑', label: '调整座位', run: () => toggleSeats(true) },
  { ic: '🌗', label: '切换白天／夜晚', run: toggleTheme },
  { ic: '✓', label: '全部对话标为已读', run: () => markRead(state.channels.map((c) => c.name)) },
  { ic: '✏️', label: '改我的名字', run: renameMe },
  { ic: '⚙', label: '设置', run: editSettings },
]);
function palResults(raw) {
  const s = raw.trim(), mode = s[0] === '#' ? 'ch' : s[0] === '@' ? 'mem' : '';
  const t = (mode ? s.slice(1) : s).trim(), tl = t.toLowerCase();
  const hit = (...xs) => !tl || xs.some((x) => String(x || '').toLowerCase().includes(tl));
  const out = [];
  const push = (g, list, max) => list.slice(0, max).forEach((it) => out.push({ g, ...it }));
  // "#channel words": search inside one conversation
  const inCh = mode === 'ch' && chan(s.slice(1).split(/\s+/)[0]) && /\s/.test(s) ? s.slice(1).split(/\s+/)[0] : null;
  if (inCh) return { out, msgQ: s.slice(1 + inCh.length).trim(), msgCh: inCh };
  if (!s) {
    push('最近的对话', state.recent.filter(liveCh).map((n) => ({ ic: chIcon(chan(n)), html: esc(n), small: agoShort(chan(n).last_at), run: () => loadChannel(n) })), 5);
    push('动作', ACTIONS(), 8);
    return { out };
  }
  if (mode !== 'mem') push('对话', state.channels.filter((c) => !shelved(c.project) && hit(c.name, c.topic, proj(c.project)?.title)).sort((a, b) => a.archived - b.archived || (b.last_id || 0) - (a.last_id || 0))
    .map((c) => ({ ic: chIcon(c), html: `${hlText(c.name, t)}${c.project ? ' ' + ptag(c.project, { short: true }) : ''}`, small: c.archived ? '已归档' : agoShort(c.last_at), run: () => loadChannel(c.name) })), mode ? 12 : 5);
  if (mode !== 'ch') push('成员', people().filter((a) => hit(a.name, a.label)).map((a) => ({ ic: avatarHtml(a.name, 'xs'), html: `${hlText(a.name, t)}${a.label && a.label !== a.name ? ` <span class="tag">${esc(a.label)}</span>` : ''}`, small: plain(activityHtml(a, stOf(a), asks()).replace(/<[^>]+>/g, '')), run: () => openMember(a.name, { locate: true }) })), mode ? 12 : 5);
  if (!mode) {
    push('项目', state.projects.filter((p) => !p.archived && hit(p.name, p.title, p.description)).map((p) => ({ ic: '📁', html: hlText(p.title || p.name, t), small: `#${p.name}`, run: () => (chan(p.name) ? loadChannel(p.name) : openSheet('projects', { keep: true })) })), 4);
    const idm = /^#?(\d+)$/.exec(t);
    push('任务', state.tasks.filter((x) => !shelved(x.project) && (idm ? x.id === Number(idm[1]) : hit(x.title, x.description))).map((x) => ({ ic: '📋', html: `#${x.id} ${hlText(x.title, idm ? '' : t)}`, small: `${STATUS[x.status]}${x.assignee ? ' · @' + x.assignee : ''}`, run: () => editTask(x.id) })), 5);
    push('动作', ACTIONS().filter((a) => hit(a.label)).map((a) => ({ ...a, html: hlText(a.label, t) })), 5);
  }
  // making a task out of what you typed comes last, so Enter never picks it before a real match
  const tail = mode ? [] : [{ g: '用这段文字', ic: '＋', html: `新增任务「${esc(t)}」`, run: () => addTask({ title: t }) }];
  return { out, tail, msgQ: !mode && t.length >= 2 ? t : null };
}
function renderPal() {
  const raw = $('#palq').value, { out, tail = [], msgQ, msgCh } = palResults(raw);
  const key = msgQ ? `${msgCh || ''}|${msgQ}` : null;
  if (key && palMsgs.q !== key) {
    palMsgs = { q: key, list: null };
    clearTimeout(palTimer);
    const my = ++palTok;
    palTimer = setTimeout(() => api('GET', `/api/search?q=${enc(msgQ)}&limit=12${msgCh ? '&channel=' + enc(msgCh) : ''}`).then((l) => { if (my === palTok) { palMsgs = { q: key, list: l.filter((m) => !shelved(chan(m.channel)?.project)) }; renderPal(); } }).catch(() => {}), 220);
  }
  if (msgQ) {
    if (palMsgs.list === null) out.push({ g: msgCh ? `#${msgCh} 里的消息` : '消息', ic: '…', html: '<span class="faint">搜索中…</span>', run: () => {} });
    else palMsgs.list.forEach((m) => out.push({ g: msgCh ? `#${msgCh} 里的消息` : '消息', ic: avatarHtml(m.author, 'xs'), html: `<b>${esc(m.author)}</b> · #${esc(m.channel)}　${hlText(snippet(m.content, msgQ), msgQ)}`, small: agoShort(m.created_at), run: () => jumpToMessage(m.channel, m.id) }));
  }
  out.push(...tail);
  palItems = out;
  palSel = Math.max(0, Math.min(palSel, out.length - 1));
  let g = null;
  $('#palres').innerHTML = out.map((it, i) => `${it.g !== g ? `<div class="g">${esc((g = it.g))}</div>` : ''}<div class="it${i === palSel ? ' sel' : ''}" data-pi="${i}"><span class="ic">${it.ic || ''}</span><span class="x">${it.html ?? esc(it.label)}</span>${it.small ? `<small>${esc(it.small)}</small>` : ''}</div>`).join('')
    || `<div class="none">${msgQ && palMsgs.list?.length === 0 ? '找不到符合的东西' : '找不到符合的东西'}</div>`;
  $('#palres .sel')?.scrollIntoView({ block: 'nearest' });
}
function runPal(i) { const it = palItems[i]; if (!it || it.ic === '…') return; closePal(); it.run(); }
$('#palq').oninput = () => { palSel = 0; renderPal(); };
$('#palq').onkeydown = (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); palSel = (palSel + (e.key === 'ArrowDown' ? 1 : -1) + palItems.length) % Math.max(1, palItems.length); renderPal(); }
  else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); runPal(palSel); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePal(); }
};
$('#palres').onclick = (e) => { const it = e.target.closest('[data-pi]'); if (it) runPal(Number(it.dataset.pi)); };
$('#palres').onmousemove = (e) => { const it = e.target.closest('[data-pi]'); if (it && Number(it.dataset.pi) !== palSel) { palSel = Number(it.dataset.pi); $$('#palres .it').forEach((x) => x.classList.toggle('sel', x === it)); } };

// ---------- notifications ----------
let ntab = 'me';
const isNotifOpen = () => !$('#notif').hidden;
function openNotif(tab) {
  closePal(); closePicker();
  if (tab) ntab = tab;
  $('#notif').hidden = false; $('#hbell').classList.add('on');
  if (ntab === 'all' && !state.feed) loadFeed();
  renderNotif();
}
function closeNotif() { if (!isNotifOpen()) return; $('#notif').hidden = true; $('#hbell').classList.remove('on'); }
const notShelved = (l) => l.filter((m) => !shelved(chan(m.channel)?.project));
function loadFeed() { api('GET', `/api/search?others=${enc(me)}&limit=40`).then((l) => { state.feed = notShelved(l); if (isNotifOpen()) renderNotif(); }).catch(() => {}); }
async function loadMentions() { if (!me) return; try { state.mentions = notShelved(await api('GET', `/api/search?mention=${enc(me)}&limit=50`)); } catch {} renderUnread(); }
function renderNotif() {
  if (!isNotifOpen()) return;
  const un = unreadMentions();
  $$('#notif [data-ntab]').forEach((b) => { b.classList.toggle('on', b.dataset.ntab === ntab); if (b.dataset.ntab === 'me') b.textContent = un.length ? `@我 ${un.length}` : '@我'; });
  $('#nread').hidden = ntab !== 'me' || !un.length;
  let html;
  if (ntab === 'me') {
    html = state.mentions.map((m) => {
      const isNew = m.id > (state.lastSeen[m.channel] || 0);
      const sys = m.kind === 'system' || m.author === 'system';
      return `<div class="nt${isNew ? ' new' : ''}" data-mjump="${m.id}" data-mch="${esc(m.channel)}"><span class="ni" style="background:${sys ? 'var(--accs)' : 'var(--calls)'}">${sys ? '📋' : '📣'}</span><div class="tx"><b>${esc(m.author)}</b> 在 #${esc(m.channel)} ${sys ? '通知你' : '提到你'}<div class="q">${esc(snippet(m.content, '', 80) || '[图片]')}</div><div class="tm">${ago(m.created_at)}</div></div></div>`;
    }).join('') || '<div class="nempty">还没有人 @ 你</div>';
  } else {
    const items = [...state.events.map((ev) => ({ at: ev.at, html: `<div class="nt" ${ev.ch ? `data-goch2="${esc(ev.ch)}"` : ''}><span class="ni">${ev.icon}</span><div class="tx">${ev.title}${ev.sub ? `<div class="q">${ev.sub}</div>` : ''}<div class="tm">${ago(ev.at)}</div></div></div>` })),
      ...(state.feed || []).map((m) => ({ at: m.created_at, html: `<div class="nt" data-mjump="${m.id}" data-mch="${esc(m.channel)}">${avatarHtml(m.author, '')}<div class="tx"><b>${esc(m.author)}</b> · #${esc(m.channel)}<div class="q">${esc(snippet(m.content, '', 80) || '[图片]')}</div><div class="tm">${ago(m.created_at)}</div></div></div>` }))]
      .sort((a, b) => b.at - a.at).slice(0, 60);
    html = state.feed === null && !items.length ? '<div class="nempty">读取中…</div>' : items.map((x) => x.html).join('') || '<div class="nempty">还没有动态</div>';
  }
  $('#nlist').innerHTML = html;
}
$('#notif').onclick = (e) => {
  const tb = e.target.closest('[data-ntab]'); if (tb) { ntab = tb.dataset.ntab; if (ntab === 'all') loadFeed(); return renderNotif(); }
  if (e.target.closest('#nread')) return markRead([...new Set(unreadMentions().map((m) => m.channel))]);
  const j = e.target.closest('[data-mjump]'); if (j) { closeNotif(); return jumpToMessage(j.dataset.mch, Number(j.dataset.mjump)); }
  const g = e.target.closest('[data-goch2]'); if (g) { closeNotif(); return loadChannel(g.dataset.goch2); }
};
function logEvent(ev) { state.events.unshift({ at: Date.now(), ...ev }); state.events.length = Math.min(state.events.length, 30); if (isNotifOpen()) renderNotif(); }

// ---------- toasts ----------
function toast({ icon, title, sub, run, ms = 7000 }) {
  if (store.get('hub.toasts', '1') !== '1') return;
  const el = document.createElement('div'); el.className = 'toast glass';
  el.innerHTML = `<span class="ti">${icon}</span><div class="tx">${title}${sub ? `<div>${sub}</div>` : ''}</div>${run ? '<button class="btn sm">看看</button>' : ''}<button class="ib" data-tx title="关闭">✕</button>`;
  let timer;
  const close = () => { clearTimeout(timer); el.classList.add('out'); setTimeout(() => el.remove(), 200); };
  el.onclick = (e) => { close(); if (!e.target.closest('[data-tx]')) run?.(); };
  el.onmouseenter = () => clearTimeout(timer);
  el.onmouseleave = () => { timer = setTimeout(close, 2500); };
  $('#toasts').prepend(el);
  while ($('#toasts').children.length > 3) $('#toasts').lastElementChild.remove();
  timer = setTimeout(close, ms);
}
const watching = (ch) => chatOpen() && state.channel === ch && document.visibilityState === 'visible' && document.hasFocus();
function diffAgents(prev, next) { // work that finished, quota that ran out: toasts and the activity list
  for (const a of next) {
    const p = prev.find((x) => x.name === a.name);
    if (!p) continue;
    const pw = p.working, nw = a.working;
    if (pw && (!nw || nw.channel !== pw.channel || nw.started !== pw.started)) {
      const ev = { icon: '✅', ch: pw.channel, title: `<b>${esc(a.name)}</b> 在 #${esc(pw.channel)} 做完了`, sub: `花了 ${dur(pw.started)}` };
      logEvent(ev);
      if (!watching(pw.channel) && !a.continues?.length) toast({ ...ev, run: () => loadChannel(pw.channel) });
    }
    if (!p.continues?.length && a.continues?.length) {
      const c = a.continues[0], ev = { icon: '💤', ch: c.channel, title: `<b>${esc(a.name)}</b> 额度用完了`, sub: `${whenAt(c.at)} 自动回 #${esc(c.channel)} 继续` };
      logEvent(ev); toast({ ...ev, run: () => openMember(a.name, { locate: true }) });
    }
  }
}

// ---------- dialogs ----------
const agentOptions = () => state.agents.filter((a) => a.name !== 'system' && !isSlot(a)).map((a) => ({ value: a.name, label: `${a.name}${a.kind === 'human' ? '（人类）' : ''}` }));
const roleOptions = () => state.roles.map((r) => ({ value: r.name, label: '@' + r.name, color: r.color }));
const projectOptions = () => [{ value: '', label: '（不属于项目）' }, ...state.projects.filter((p) => !p.archived).map((p) => ({ value: p.name, label: p.title || p.name }))];
function editProject(name) {
  const p = name ? proj(name) : null;
  openForm({
    title: p ? `项目设置：${p.title || p.name}` : '新增项目', deletable: !!p, deleteText: '删除项目',
    deleteConfirm: p ? `删除项目「${p.title || p.name}」？\n\n会一起删除：\n・对话 ${state.channels.filter((c) => c.project === p.name && c.name !== 'general').map((c) => '#' + c.name).join('、') || '（无）'} 和里面所有消息\n・这个项目的交接笔记和任务\n\n无法复原。只是暂时不用的话，可以改用「归档」。` : '',
    fields: [
      { key: 'name', label: '项目代号', hint: p ? '英数字，也是项目工作频道的名称' : '英数字。会建立两个对话：#代号（主要工作）和 #代号-成果（阶段完成时报告成果）', value: p?.name, readonly: !!p, placeholder: '例如 my-app' },
      { key: 'title', label: '显示名称', value: p?.title, placeholder: '例如 我的 App' },
      { key: 'folders', label: '允许修改的文件夹', hint: '一行一个；AI 会依工作文件夹自动加入项目', type: 'textarea', value: p?.folders.join('\n'), placeholder: 'D:\\Projects\\my-app' },
      { key: 'category', label: '🗂️ 大项目', hint: '同性质的项目填同一个名称，📁 项目里会把它们收在一起；留空 = 不归类', value: p?.category, list: categories(), placeholder: '例如 赏金比赛' },
      { key: 'description', label: '说明', type: 'textarea', rows: 2, value: p?.description },
      { key: 'rules', label: '项目规则', hint: '会告诉每个加入的 AI', type: 'textarea', rows: 4, value: p?.rules, placeholder: '例如：只用 TypeScript；改动前先开任务；不要改 .env' },
      { key: 'visibility', label: '项目可见性', type: 'select', value: p?.visibility || 'internal', hint: '公开：访客可以打开这个项目的对话并阅读；内部：只有管理员看得到（访客连频道路径都拿不到）', options: [{ value: 'internal', label: '🔒 内部（只有管理员）' }, { value: 'public', label: '🌐 公开（访客可看）' }] },
      { key: 'self_schedule', label: '⏰ 让派员工自己挂提醒', type: 'checkbox', value: p ? !!p.self_schedule : false, hint: '勾了之后，派员工需要等到某个时间再做事时（例如绘图额度恢复、比赛截止前去查结果），可以自己建立一次性日程，时间到在这个项目的频道叫自己继续。挂好的日程都在 ⏰ 日程里，可以停用或删除' },
      { key: 'roles', label: '可以看到这个项目的分组', hint: `会同步到 #${p?.name || '代号'} 和 #${p?.name || '代号'}-成果；之后在项目下新开的对话也会默认套用。都不勾 = 所有人；人类永远看得到`, type: 'checks', options: roleOptions(), value: p?.roles || [], empty: '还没有分组（右上角你的菜单 → 分组）' },
    ],
    onSubmit: async (v) => {
      if (v.__delete) { if (needsAdmin('/api/projects/delete')) return; await api('POST', '/api/projects/delete', { name: p.name }); return; }
      const saved = await api('POST', '/api/projects', { ...v, name: p?.name || v.name, folders: v.folders.split('\n'), author: me });
      if (!p) setTimeout(() => loadChannel(saved.name), 150);
    },
  });
}
function editChannel(name, projectDefault) {
  const c = name ? chan(name) : null;
  openForm({
    title: c ? `对话设置：#${c.name}` : '新增对话（频道）',
    deletable: !!c && !FIXED_CH.has(c.name), deleteText: '删除对话',
    deleteConfirm: c ? `删除 #${c.name}？\n\n里面所有消息和图片都会一起删除，无法复原。只是暂时不用的话，可以改用「归档」。` : '',
    fields: [
      { key: 'name', label: '名称', value: c?.name, readonly: !!c, placeholder: '例如 frontend' },
      { key: 'topic', label: '主题', value: c?.topic, hint: '显示在对话名称下面' },
      { key: 'project', label: '所属项目', type: 'select', options: projectOptions(), value: c ? (c.project || '') : (projectDefault || '') },
      { key: 'roles', label: '可以看到这个对话的分组', hint: '都不勾 = 所有人；人类永远看得到', type: 'checks', options: roleOptions(), value: c ? c.roles : (proj(projectDefault)?.roles || []), empty: '还没有分组（右上角你的菜单 → 分组）' },
    ],
    onSubmit: async (v) => {
      if (v.__delete) return api('POST', '/api/channels/delete', { name: c.name });
      if (!c && !norm(v.name)) throw new Error('请输入名称');
      const saved = await api('POST', '/api/channels', { ...v, name: c?.name || v.name, author: me });
      if (!c) setTimeout(() => loadChannel(saved.name), 150);
    },
  });
}
function editRoles() {
  openForm({
    title: '🏷 分组', okText: '关闭', cancelText: '',
    fields: [{ key: 'list', type: 'html', html: `<small class="faint">用 @分组 一次通知整组；对话和项目也可以只开放给某些分组看。</small><div class="wlist" style="margin-top:8px">${state.roles.map((r) => `<div class="wrow" data-role="${esc(r.name)}"><i style="width:12px;height:12px;border-radius:50%;background:${r.color}"></i><div class="wt">@${esc(r.name)}<small>${roleMembers(r.name).length} 人${(r.members || []).includes(ALL_AI_RULE) ? ' · allAI' : ''}</small></div><span>›</span></div>`).join('') || '<span class="faint" style="padding:6px">还没有分组，例如 frontend、backend、reviewer。</span>'}<button type="button" class="wadd" data-addrole>＋ 新增分组</button></div>` }],
    onSubmit: async () => {},
  });
  $('#dlgcancel').style.display = 'none';
  $('#dlgform .wlist').onclick = (e) => { const r = e.target.closest('[data-role]'); if (r) return editRole(r.dataset.role); if (e.target.closest('[data-addrole]')) editRole(null); };
}
function editRole(name, back = 'roles') {
  const r = name ? state.roles.find((x) => x.name === name) : null;
  const known = agentOptions().map((o) => o.value);
  const patterns = (r?.members || []).filter((m) => m !== ALL_AI_RULE && !known.includes(m));
  openForm({
    title: r ? `分组：@${r.name}` : '新增分组', deletable: !!r,
    fields: [
      { key: 'name', label: '名称', hint: '用 @名称 就能通知整组', value: r?.name, placeholder: '例如 frontend' },
      { key: 'color', label: '颜色', type: 'color', value: r?.color || PALETTE[state.roles.length % PALETTE.length] },
      { key: 'members', label: '成员', type: 'checks', options: agentOptions(), value: r?.members || [], empty: '还没有成员' },
      { key: 'all_ai', label: '所有 AI 成员（allAI）', type: 'checkbox', value: (r?.members || []).includes(ALL_AI_RULE), hint: '自动包含现在和以后所有非人类成员；不含人类' },
      { key: 'patterns', label: '自动加入规则', hint: '一行一个，按员工名称匹配（不看类型）；* 代表任意字符，例如 claude* = 名字以 claude 开头', type: 'textarea', rows: 2, value: patterns.join('\n'), placeholder: 'codex*' },
    ],
    onSubmit: async (v) => {
      if (v.__delete) await api('POST', '/api/roles/delete', { name: r.name });
      else {
        if (!norm(v.name)) throw new Error('请输入名称');
        const lines = v.patterns.split('\n').map((m) => m.trim()).filter(Boolean);
        const allAI = v.all_ai || lines.some((m) => /^@?allai$/i.test(m));
        const members = [...v.members, ...(allAI ? [ALL_AI_RULE] : []), ...lines.filter((m) => !/^@?allai$/i.test(m))];
        await api('POST', '/api/roles', { name: v.name, old_name: r?.name, color: v.color, members });
      }
      setTimeout(back === 'panel' ? () => openRolePanel(v.__delete ? '' : norm(v.name)) : editRoles, 60);
    },
  });
}
function addTask(prefill = {}) {
  const p = (sheet?.name === 'tasks' && sheet.proj && sheet.proj !== '-' ? sheet.proj : null) || chan(state.channel)?.project;
  openForm({
    title: '新增任务', okText: '建立',
    fields: [
      { key: 'title', label: '标题', value: prefill.title || '' },
      { key: 'description', label: '说明', type: 'textarea', rows: 3 },
      { key: 'assignee', label: '指派给', type: 'select', options: [{ value: '', label: '（未指派）' }, ...agentOptions()], value: '' },
      { key: 'project', label: '项目', type: 'select', options: projectOptions(), value: proj(p) && !proj(p).archived ? p : '' },
    ],
    onSubmit: async (v) => { if (!v.title) throw new Error('请输入标题'); if (needsAdmin('/api/tasks')) throw new Error(adminOnlyMsg); await api('POST', '/api/tasks', { ...v, created_by: me }); },
  });
}
function editSettings() {
  openForm({
    title: '设置',
    fields: [
      { key: 'theme', label: '外观', type: 'select', value: themePref(), options: [{ value: 'light', label: '☀️ 白天（浅色）' }, { value: 'dark', label: '🌙 夜晚（深色）' }, { value: 'auto', label: '🖥 跟电脑设置一样' }] },
      { key: 'toasts', label: '跳出小提示', type: 'checkbox', value: store.get('hub.toasts', '1') === '1', hint: '有人 @ 你、谁做完工作、谁额度用完时，左下角跳出提示（只在这个浏览器）' },
      { key: 'ahRoster', label: '自动隐藏团队列表', type: 'checkbox', value: autoHide('roster'), hint: '平常收起来，滑鼠移到画面左边缘才滑出来（像 Windows 的工作列）' },
      { key: 'ahDock', label: '自动隐藏下方工具列', type: 'checkbox', value: autoHide('dock'), hint: '平常收起来，滑鼠移到画面下缘才滑出来' },
      { key: 'ahSearch', label: '自动隐藏上方搜索列', type: 'checkbox', value: autoHide('search'), hint: '平常收起来，滑鼠移到画面上缘中间才滑出来；Ctrl K 照样能搜索' },
      { key: 'allow_rename', label: '允许 AI 自己改名', type: 'checkbox', value: state.settings.allow_rename !== false, hint: 'AI 会依职责改名，例如 claude-frontend' },
    ],
    onSubmit: async (v) => {
      setTheme(v.theme); store.set('hub.toasts', v.toasts ? '1' : '0');
      if (v.ahRoster !== autoHide('roster')) setAutoHide('roster', v.ahRoster);
      if (v.ahDock !== autoHide('dock')) setAutoHide('dock', v.ahDock);
      if (v.ahSearch !== autoHide('search')) setAutoHide('search', v.ahSearch);
      if (v.allow_rename !== (state.settings.allow_rename !== false)) state.settings = await api('POST', '/api/settings', { allow_rename: v.allow_rename });
    },
  });
}
async function editProfile(name) {
  const a = agentOf(name); if (!a) return;
  const prof = await api('GET', `/api/profiles?name=${enc(name)}`);
  const isAgent = a.kind !== 'human';
  const looks = window.office?.lookOptions?.() || [];
  openForm({
    title: `成员：${name}`,
    fields: [
      { key: 'avatar', label: '头像', type: 'avatar', name, value: a.avatar },
      { key: 'label', label: '标签', hint: `显示在名字旁边；留空 = ${isAgent ? a.base : '人类'}`, value: prof.member?.label || '', placeholder: prof.type?.label || (isAgent ? a.base : '人类') },
      isAgent && { key: 'scope', label: '头像和标签套用到', type: 'select', value: 'member', options: [{ value: 'member', label: `只有 ${name}` }, { value: 'type', label: `所有 ${a.base} 对话（${a.base}、${a.base}-2…的默认）` }] },
      looks.length > 1 && { key: 'look', label: '办公室小人形象', type: 'select', value: window.office.getLook(name) || '', options: [{ value: '', label: '自动（依成员类型）' }, ...looks] },
      a.status && { key: 'status', label: '目前状态（由 AI 自己回报）', value: a.status, readonly: true },
    ],
    onSubmit: async (v) => {
      if (v.look !== undefined) window.office?.setLook(name, v.look);
      const body = { name, scope: v.scope || 'member', label: v.label };
      if (v.avatar.remove) body.avatar = null;
      else if (v.avatar.file) body.avatar = await resizeImage(v.avatar.file);
      await api('POST', '/api/profiles', body);
    },
  });
  // the label box always shows the value of the scope being edited, so saving never wipes the other one
  if (isAgent) $('#f_scope').onchange = (e) => { $('#f_label').value = (e.target.value === 'type' ? prof.type?.label : prof.member?.label) || ''; };
}
function renameMe() {
  openForm({
    title: '改名', fields: [{ key: 'name', label: '新名字', value: me }],
    onSubmit: async (v) => {
      const n = norm(v.name); if (!n) throw new Error('请输入名字');
      if (n === me) return;
      if (state.agents.some((a) => a.name === me)) await api('POST', '/api/agents/rename', { name: me, new_name: n });
      me = n; store.set('hub.name', me); await heartbeat(); loadMentions(); renderPeople();
    },
  });
}
function deleteChannel(name) {
  if (confirm(`删除 #${name}？\n\n里面所有消息和图片都会一起删除，无法复原。`)) api('POST', '/api/channels/delete', { name }).catch((err) => alert(err.message));
}
function archiveChannel(name, on) {
  if (on && !confirm(`归档 #${name}？\n\n・消息和图片都保留，可以随时看（唯读，不能再发消息）\n・派员工在这个对话的记忆会清除（正在这里做的工作会停止）\n・在这个对话执行的日程会停用\n\n之后可以右键取消归档。`)) return;
  api('POST', '/api/channels/archive', { name, archived: on, by: me }).catch((err) => alert(err.message));
}
function archiveProject(name, on) {
  const p = proj(name);
  const chs = state.channels.filter((c) => c.project === name && !FIXED_CH.has(c.name)).map((c) => '#' + c.name).join('、') || '（无）';
  if (on && !confirm(`归档项目「${p?.title || name}」？\n\n・保留：对话 ${chs} 的消息、交接笔记、任务（唯读）\n・派员工在这些对话的记忆会清除（正在做的工作会停止）\n・这些对话的日程会停用\n\n之后可以在 📁 项目 取消归档。`)) return;
  api('POST', '/api/projects/archive', { name, archived: on, by: me }).catch((err) => alert(err.message));
}

// ---------- right-click menus ----------
const copy = (t) => navigator.clipboard?.writeText(t).catch(() => {});
const ctx = $('#ctx');
const closeCtx = () => ctx.classList.remove('on');
// items: { icon, label, hint, run, danger, disabled, chk } | '-' (separator) | falsy (skipped)
function openCtx(x, y, title, items) {
  const list = items.filter(Boolean).filter((it, i, a) => it !== '-' || (i > 0 && a[i - 1] !== '-' && i < a.length - 1));
  ctx.innerHTML = (title ? `<div class="hd">${esc(title)}</div>` : '') + list.map((it, i) => (it === '-' ? '<hr>'
    : `<button type="button" data-i="${i}" class="${it.danger ? 'danger' : ''}${it.chk ? ' chk' : ''}" ${it.disabled ? 'disabled' : ''}><span>${it.icon || ''}</span>${esc(it.label)}${it.hint ? `<small>${esc(it.hint)}</small>` : ''}</button>`)).join('');
  ctx.onclick = (e) => { const b = e.target.closest('button[data-i]'); if (!b || b.disabled) return; closeCtx(); list[+b.dataset.i].run(); };
  ctx.classList.add('on');
  const r = ctx.getBoundingClientRect();
  ctx.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 6)) + 'px';
  ctx.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 6)) + 'px';
}
addEventListener('blur', closeCtx); addEventListener('resize', closeCtx);
document.addEventListener('wheel', closeCtx, { passive: true });
function channelMenu(name) {
  const c = chan(name), p = c?.project && proj(c.project);
  return [
    { icon: '💬', label: `开启 #${name}`, run: () => loadChannel(name) },
    state.recent.includes(name) && liveCh(name) && { icon: '✕', label: '关闭对话', hint: '从分页拿掉，消息都还在', run: () => closeTab(name) },
    { icon: '✓', label: '标为已读', disabled: !state.unread[name], run: () => markRead([name]) },
    { icon: '✓', label: '全部对话标为已读', disabled: !Object.values(state.unread).some(Boolean), run: () => markRead(state.channels.map((x) => x.name)) },
    { icon: '#', label: '复制名称', hint: `#${name}`, run: () => copy('#' + name) },
    '-',
    c && { icon: '⚙', label: '对话设置', run: () => editChannel(name) },
    p && { icon: '📁', label: '项目设置', hint: p.title || p.name, run: () => editProject(p.name) },
    p && { icon: '＋', label: '在这个项目新增对话', run: () => editChannel(null, p.name) },
    '-',
    c && !FIXED_CH.has(name) && (c.archived
      ? { icon: '📤', label: '取消归档', hint: p?.archived ? '项目也已归档' : '', disabled: !!p?.archived, run: () => archiveChannel(name, false) }
      : { icon: '📦', label: '归档对话', hint: '保留消息，清除派员工记忆', run: () => archiveChannel(name, true) }),
    c && !FIXED_CH.has(name) && { icon: '🗑', label: '删除对话', danger: true, run: () => deleteChannel(name) },
  ];
}
function projectMenu(name) {
  const p = proj(name);
  if (!p) return [];
  if (p.archived) return [
    { icon: '💬', label: `开启 #${name}`, disabled: !chan(name), run: () => loadChannel(name) },
    { icon: '📚', label: '交接笔记', run: () => openSheet('notes', { project: name, keep: true }) },
    { icon: '⚙', label: '项目设置', run: () => editProject(name) },
    '-',
    { icon: '📤', label: '取消归档项目', hint: '对话一起恢复', run: () => archiveProject(name, false) },
  ];
  return [
    chan(name) && { icon: '💬', label: `开启 #${name}`, run: () => loadChannel(name) },
    chan(name + '-成果') && { icon: '🏁', label: `开启 #${name}-成果`, run: () => loadChannel(name + '-成果') },
    { icon: '📋', label: '这个项目的任务', run: () => openSheet('tasks', { proj: name, keep: true }) },
    { icon: '📚', label: '交接笔记', run: () => openSheet('notes', { project: name, keep: true }) },
    { icon: '📝', label: '写交接笔记', run: () => addNote(name) },
    { icon: '✓', label: '项目对话全部标为已读', run: () => markRead(state.channels.filter((c) => c.project === name).map((c) => c.name)) },
    '-',
    { icon: '⚙', label: '项目设置', run: () => editProject(name) },
    { icon: '＋', label: '新增对话', run: () => editChannel(null, name) },
    { icon: '🗂️', label: p.category ? '移到别的大项目…' : '放进大项目…', hint: p.category || '', run: () => moveToCategory(name) },
    '-',
    { icon: '📦', label: '归档项目', hint: '保留内容，清除派员工记忆', run: () => archiveProject(name, true) },
  ];
}
// 🗂️ 大项目 (category): projects of the same kind, listed together in 📁 项目 under a heading that folds
function categories() { return [...new Set(state.projects.filter((p) => !p.archived && p.category).map((p) => p.category))]; }
function catFolded(c) { try { return JSON.parse(store.get('hub.catFold', '[]')).includes(c); } catch { return false; } }
function setCatFolded(c, on) {
  let l = []; try { l = JSON.parse(store.get('hub.catFold', '[]')); } catch {}
  store.set('hub.catFold', JSON.stringify(on ? [...new Set([...l, c])] : l.filter((x) => x !== c)));
}
function moveToCategory(name) {
  const p = proj(name);
  openForm({
    title: `📁 ${p.title || p.name}：放进大项目`,
    fields: [{ key: 'category', label: '大项目名称', hint: '选现有的或打一个新名称；留空 = 不归类', value: p.category, list: categories(), placeholder: '例如 赏金比赛' }],
    onSubmit: (v) => api('POST', '/api/projects/category', { name, category: v.category }),
  });
}
function categoryMenu(cat) {
  const others = state.projects.filter((p) => !p.archived && p.category !== cat);
  return [
    { icon: '✎', label: '重新命名', run: () => openForm({
      title: `重新命名大项目「${cat}」`,
      fields: [{ key: 'to', label: '新名称', value: cat }],
      onSubmit: async (v) => {
        if (!v.to.trim()) throw new Error('名称不能空白；要把项目拿出来，请用「解散大项目」');
        await api('POST', '/api/projects/category', { from: cat, to: v.to });
        if (catFolded(cat)) { setCatFolded(cat, false); setCatFolded(v.to.trim(), true); }
      },
    }) },
    others.length && { icon: '＋', label: '把其他项目放进来…', run: () => openForm({
      title: `放进大项目「${cat}」`,
      fields: [{ key: 'names', label: '要放进来的项目', type: 'checks', options: others.map((p) => ({ value: p.name, label: `${p.title || p.name}${p.category ? `（现在在 ${p.category}）` : ''}` })), value: [] }],
      onSubmit: async (v) => { for (const n of v.names) await api('POST', '/api/projects/category', { name: n, category: cat }); },
    }) },
    '-',
    { icon: '📤', label: '解散大项目', hint: '项目和对话都还在', run: () => { if (confirm(`解散大项目「${cat}」？\n里面的项目会回到一般的位置，项目和对话都不会删除。`)) api('POST', '/api/projects/category', { from: cat, to: '' }).catch((err) => alert(err.message)); } },
  ];
}
function messageMenu(m, img) {
  const person = m.author !== 'system';
  const firstLines = m.content.split('\n').slice(0, 3).map((l) => '> ' + l).join('\n');
  return [
    { icon: '↩', label: '回复', run: () => setReply(m.id) },
    person && m.author !== me && { icon: '@', label: `提及 ${m.author}`, run: () => insertText(`@${m.author} `) },
    m.content && { icon: '❝', label: '引用', run: () => insertText(`${firstLines}\n`) },
    '-',
    m.content && { icon: '⧉', label: '复制文字', run: () => copy(m.content) },
    { icon: '#', label: '复制消息编号', hint: `#${m.id}`, run: () => copy('#' + m.id) },
    img && { icon: '🖼', label: '开启图片', run: () => showImage(img.src) },
    m.reply_to && { icon: '↪', label: `跳到它回复的 #${m.reply_to}`, run: () => jumpToMessage(m.channel, m.reply_to) },
    person && agentOf(m.author) && { icon: '👤', label: `${m.author} 的成员卡`, run: () => openMember(m.author, { locate: true }) },
    '-',
    { icon: '🗑', label: '删除消息', danger: true, run: () => { if (confirm(`删除消息 #${m.id}？（无法复原）`)) api('POST', '/api/messages/delete', { id: m.id, by: me }).catch((err) => alert('删除失败：' + err.message)); } },
  ];
}
function memberMenu(name) {
  const a = agentOf(name);
  if (!a) return [];
  const target = a.working?.channel || a.continues?.[0]?.channel;
  const w = workerOf(name);
  return [
    { icon: '👤', label: '打开成员卡', run: () => openMember(name) },
    name !== me && { icon: '@', label: `在对话里 @${name}`, run: () => insertText(`@${name} `) },
    target && { icon: '💬', label: `前往 #${target}`, hint: a.working ? '正在处理' : '等额度', run: () => loadChannel(target) },
    { icon: '📍', label: '在办公室找出来', run: () => window.office?.locate?.(name) },
    '-',
    { icon: '🖼', label: '头像、标签和小人形象', run: () => editProfile(name) },
    w && { icon: '🤖', label: '派员工设置', run: () => editWorker(w) },
    { icon: '🪑', label: '调整座位', run: () => toggleSeats(true) },
    a.working && a.worker && '-',
    a.working && a.worker && { icon: '⏹', label: '停止目前的工作', danger: true, run: () => stopWork(name) },
    name !== me && '-',
    name !== me && { icon: '🚪', label: a.kind === 'human' ? '从成员列表移除' : '移出工作群', danger: true, run: () => kickMember(name) },
  ];
}
function taskMenu(id) {
  const t = state.tasks.find((x) => x.id === id); if (!t) return [];
  return [
    { icon: '✏️', label: '编辑任务', run: () => editTask(id) },
    '-',
    ...Object.entries(STATUS).map(([k, l]) => ({ icon: '', label: `改成「${l}」`, chk: t.status === k, disabled: t.status === k, run: () => setTaskStatus(id, k) })),
  ];
}
document.addEventListener('contextmenu', (e) => {
  const t = e.target;
  if (t.closest('input, textarea, #ctx, #dlg')) return; // keep the normal menu for typing
  let title = '', items = null, el;
  if ((el = t.closest('.msg[id^="m"]'))) { const m = state.messages.get(Number(el.id.slice(1))); if (m) { title = `${m.author} · #${m.id}`; items = messageMenu(m, t.closest('[data-img]')); } }
  else if ((el = t.closest('[data-task]'))) { title = `任务 #${el.dataset.task}`; items = taskMenu(Number(el.dataset.task)); }
  else if ((el = t.closest('[data-ch]'))) { title = '#' + el.dataset.ch; items = channelMenu(el.dataset.ch); }
  else if ((el = t.closest('[data-cat]'))) { title = '🗂️ ' + el.dataset.cat; items = categoryMenu(el.dataset.cat); }
  else if ((el = t.closest('[data-proj]'))) { const p = proj(el.dataset.proj); title = `📁 ${p?.title || el.dataset.proj}${p?.archived ? '（已归档）' : ''}`; items = projectMenu(el.dataset.proj); }
  else if ((el = t.closest('[data-member]') || t.closest('#office [data-char]'))) { const n = el.dataset.member || el.dataset.char; if (!n.startsWith('npc:')) { title = n; items = memberMenu(n); } }
  else if ((el = t.closest('#office [data-rid]'))) {
    const rid = el.dataset.rid;
    if (rid === 'lobby') { title = '大厅屏幕 · #general'; items = channelMenu('general'); }
    else if (rid === 'sched') { title = '日程板'; items = [{ icon: '⏰', label: '日程', run: () => openSheet('sched', { keep: true }) }, '-', ...(chan(SCHED_CH) ? channelMenu(SCHED_CH) : [])]; }
    else if (rid === 'arc') { title = '书柜'; items = [{ icon: '📚', label: '交接笔记', run: () => openSheet('notes', { keep: true }) }]; }
    else if (rid === 'dorm') { title = '休息舱'; items = [{ icon: '😴', label: '谁在休息', run: () => window.office?.openRoom(rid) }]; }
    else if (rid === 'boss' || rid.startsWith('desk:')) {
      const n = window.office?.ownerOf(rid);
      if (n) { title = n; items = memberMenu(n); }
      else { title = '空的工位'; items = [{ icon: '🪑', label: '调整座位', run: () => toggleSeats(true) }]; }
    }
  } else if (t.closest('#hc')) {
    title = '搜索';
    items = [ahItems()[2]];
  } else if (t.closest('#dock')) {
    title = '工具列';
    items = ahItems();
  } else if (t.closest('#office')) {
    title = '办公室';
    items = [
      { icon: '⌂', label: '看整个办公室', run: () => window.office?.fit() },
      { icon: '🪑', label: window.office?.editing ? '完成座位调整' : '调整座位', run: () => toggleSeats() },
      { icon: '🌗', label: '切换白天／夜晚', run: toggleTheme },
      { icon: '🚶', label: '显示常驻访客', chk: window.office?.getShowNpcs?.() !== false,
        hint: '小闲和小逛这两个四处走动的小人',
        run: () => window.office?.setShowNpcs?.(!window.office?.getShowNpcs?.()) },
      ...(window.office?.hasPaint ? [{ icon: '🎨', label: '手绘布景', chk: window.office.painted, hint: '关掉改回程序画的方块', run: () => window.office.setPainted(!window.office.painted) }] : []),
    ];
  }
  if (!items?.filter((x) => x && x !== '-').length) return;
  e.preventDefault();
  openCtx(e.clientX, e.clientY, title, items);
});

// ---------- global keys & clicks outside ----------
addEventListener('mousedown', (e) => {
  if (!e.target.closest('#ctx')) closeCtx();
  if (isPickerOpen() && !e.target.closest('#picker, #chsw, #tabplus')) closePicker();
  if (isNotifOpen() && !e.target.closest('#notif, #hbell, #hstats, #ctx')) closeNotif();
}, true);
const typing = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); return isPalOpen() ? closePal() : openPal(); }
  if (e.key === '/' && !typing(e.target) && !$('#dlg').open) { e.preventDefault(); return openPal(); }
  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { // Alt+↑↓: the previous / next tab
    const tabs = state.recent.filter(liveCh), i = tabs.indexOf(state.channel);
    if (tabs.length > 1) { e.preventDefault(); loadChannel(tabs[(i + (e.key === 'ArrowDown' ? 1 : -1) + tabs.length) % tabs.length]); }
    return;
  }
  if (e.key !== 'Escape' || $('#dlg').open) return;
  if (ctx.classList.contains('on')) return closeCtx();
  if (isPalOpen()) return closePal();
  if (isNotifOpen()) return closeNotif();
  if (isPickerOpen()) return closePicker();
  if ($('#viewer').classList.contains('on')) return $('#viewer').classList.remove('on');
  if (window.office?.editing) return toggleSeats(false);
  if (sheet) return closeSheet();
  if (cardName) return closeMember();
  if (document.body.classList.contains('show-roster')) return setShowRoster(false);
});

// ---------- sign-in (web accounts) ----------
// Without a session nothing but the sign-in card is clickable. The card follows the DOM contract from
// _handoff/ui-office-roles.md: .auth > .auth-card, .field > label + input, .err[role=alert], .loading.
let signInMode = 'login'; // 'login' | 'register'
let signInBusy = false;
let bootStarted = false;
const signedInName = () => (session.user ? session.user.member || session.user.account : '');
function openAuth(msg) { // every entry back into the card (session expired, an action needs a session)
  if (!session.loaded) { startApp(); return; }
  if (!session.user) { session.error = false; authNotice = msg || ''; renderAuth(); }
}
function hideAuth() { if (authNotice) { authNotice = ''; } const el = $('#auth'); el.hidden = true; el.innerHTML = ''; document.body.classList.remove('auth-open'); }
function renderAuthBar() { // the visitor's bar above the messages (a visitor can't speak, so it stays visible there)
  const el = $('#visitorbar');
  if (!isVisitorUser()) { el.hidden = true; return; }
  el.hidden = false;
  $('#visitorwho').textContent = session.user.account;
  $('#mename').textContent = me;
}
function authCard() {
  const reg = signInMode === 'register';
  const el = $('#auth');
  el.hidden = false;
  document.body.classList.add('auth-open');
  el.innerHTML = `<div class="auth-card glass">
    <h2>${session.error ? '暂时连不上服务器' : reg ? '建立管理员账号' : '登录 Agent Hub'}</h2>
    <p class="sub">${session.error ? '请确认 Agent Hub 有在运行，然后再试一次。' : reg ? '这是第一次打开：这个账号会成为管理员。之后注册的账号都是访客。' : '访客只有查看权限；管理员坐老板位，可以正常工作。'}</p>
    <form id="authform" novalidate autocomplete="on">
      <div class="field"><label for="auth-acc">账号</label><input id="auth-acc" name="username" autocomplete="username" required spellcheck="false" placeholder="用户名或手机号"></div>
      <div class="field"><label for="auth-pwd">密码</label><input id="auth-pwd" name="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required minlength="8" placeholder="${reg ? '至少 8 位' : '密码'}"></div>
      <div class="err" role="alert"></div>
      <div class="loading" hidden>正在${reg ? '建立' : '登录'}…</div>
      <button type="submit" class="btn pri" id="authsubmit" ${session.error ? 'disabled' : ''}>${reg ? '建立并进入' : '登录'}</button>
      ${session.error ? '<button type="button" class="btn" id="authretry">重新连接</button>' : `<div class="authswitch">${reg ? '已经有账号？' : '第一次使用？'} <button type="button" id="authmode">${reg ? '去登录' : '注册管理员'}</button></div>`}
    </form>
  </div>`;
  if (authNotice) setAuthError(authNotice);
}
// The sign-in card's entry point: several call sites say renderAuth(), the drawing lives in authCard().
function renderAuth() { authCard(); }
function setAuthError(msg) {
  const err = $('#auth .err');
  if (!err) return;
  err.textContent = msg || '';
  for (const i of $$('#auth input')) i.toggleAttribute('data-invalid', !!msg);
}
function setAuthBusy(on) {
  signInBusy = on;
  const b = $('#authsubmit'), l = $('#auth .loading');
  if (b) b.disabled = on;
  if (l) l.hidden = !on;
}
$('#auth').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (signInBusy || session.error) return;
  const acc = $('#auth-acc')?.value.trim(), pwd = $('#auth-pwd')?.value || '';
  setAuthError('');
  if (!acc) return setAuthError('请输入账号');
  if (!pwd) return setAuthError('请输入密码');
  if (signInMode === 'register' && pwd.length < 8) return setAuthError('密码至少 8 位');
  setAuthBusy(true);
  try {
    const user = await api('POST', signInMode === 'register' ? '/api/auth/register' : '/api/auth/login', { account: acc, password: pwd });
    session.user = user;
    session.loaded = true;
    authNotice = '';
    hideAuth();
    if (!bootStarted) return startApp();
    await ensureName();
    renderAuthBar();
    await loadAll();
    if (store.get('hub.chat', '1') === '1') setChat(true);
    await window.office?.init();
    renderPeople();
  } catch (err) {
    const wrong = err.status === 401;
    if (signInMode === 'register' && err.status === 409) return setAuthError('这个账号已经有了，请直接登录。');
    if (err.status === 400) return setAuthError(signInMode === 'register' ? '账号 2～64 位，只能用英数字和 _ . @ + -；密码至少 8 位。' : '请输入账号和密码。');
    setAuthError(wrong ? '账号或密码不对。' : (`无法完成登录：${err.message}`));
  } finally {
    setAuthBusy(false);
  }
});
$('#auth').addEventListener('click', (e) => {
  if (e.target.closest('#authmode')) { signInMode = signInMode === 'login' ? 'register' : 'login'; renderAuth(); }
  else if (e.target.closest('#authretry')) { session.error = false; startApp(); }
});
$('#auth').addEventListener('input', () => { if (!signInBusy) setAuthError(''); });

// the top-right bar: role + sign out (also on a visitor's phone, where it wraps under the top bar)
document.addEventListener('click', (e) => { if (e.target.closest('[data-signout]')) signOut(); });
async function signOut() {
  try { await api('POST', '/api/auth/logout', {}); } catch {}
  session.user = null;
  state.messages.clear(); state.recent = []; state.lastSeen = {};
  try { store.set('hub.name', ''); } catch {}
  hideAuth();
  location.reload(); // a fresh page: nothing of the previous account stays in memory
}

async function loadSession() {
  try {
    const d = await api('GET', '/api/session');
    session.user = d?.user || null;
    session.error = false;
  } catch {
    session.user = null;
    session.error = true;
  }
  session.loaded = true;
  $('#visitorempty').hidden = !session.error; // the page behind the card says why nothing loads
  if (isVisitorUser()) me = signedInName(); // a visitor stays a visitor: no member is created by the page
}
function signedOut(msg) {
  if (!session.user) return;
  session.user = null;
  authNotice = msg || '登录已过期，请重新登录。';
  renderAuth();
}
async function startApp() {
  await loadSession();
  if (session.user) me = session.user.member || session.user.account; // the account decides the name, never a leftover from another login
  bootStarted = true;
  if (!session.user) { renderAuth(); return; }
  hideAuth();
  await ensureName();
  renderAuthBar();
  await loadAll().catch((err) => { console.error(err); }); connect();
  if (store.get('hub.chat', '1') === '1') setChat(true);
  await window.office?.init();
  renderPeople();
}
$('#chat').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && isVisitorUser() && !e.ctrlKey && !e.isComposing) { e.preventDefault(); alert('访客本期不能发言。'); } }, true);

// ---------- data ----------
function renderPeople() { renderHud(); renderRoster(); if (cardName) renderCard(); renderWorking(); renderTabs(); renderDock(); renderPicker(); applyHighlight(); }
function renderAll() { renderPeople(); renderChatBits(); renderMessages(); renderSheet(); }
async function countUnread() { // how many new messages each conversation has since this browser last looked
  const todo = [];
  for (const c of state.channels) {
    if (!c.last_id || shelved(c.project)) continue;
    if (state.lastSeen[c.name] == null) state.lastSeen[c.name] = c.last_id; // never opened here: start as read
    else if (c.last_id > state.lastSeen[c.name]) todo.push(c);
  }
  saveSeen();
  await Promise.all(todo.map(async (c) => {
    try { const l = await api('GET', `/api/messages?channel=${enc(c.name)}&after=${state.lastSeen[c.name]}&limit=100`); state.unread[c.name] = l.filter((m) => m.author !== me).length; } catch {}
  }));
}
async function loadAll() {
  const [channels, agents, tasks, roles, projects, settings] = await Promise.all(
    ['/api/channels', '/api/agents', '/api/tasks', '/api/roles', '/api/projects', '/api/settings'].map((p) => api('GET', p).catch((err) => { console.warn(p, err.message); return defaultFor(p); })));
  Object.assign(state, { channels: channels || [], agents: agents || [], tasks: tasks || [], roles: roles || [], projects: projects || [], settings: settings || {} });
  await countUnread();
  loadDispatch().then(() => renderPeople());
  loadMentions();
  state.recent = state.recent.filter((n) => chan(n) && !(isVisitorUser() && shelved(chan(n).project)));
  const saved = store.get('hub.channel', 'general');
  if (isVisitorUser() && saved !== 'general' && !chan(saved)) state.lastSeen = Object.fromEntries(Object.entries(state.lastSeen || {}).filter(([n]) => chan(n)));
  renderAll();
  await loadChannel(chan(saved) ? saved : 'general', { quiet: true }).catch((err) => {
    if (err.status !== 404) throw err; // only a channel that is gone falls back to #general
    store.set('hub.channel', 'general');
    return loadChannel('general', { quiet: true }).catch((e2) => { console.warn('general', e2.message); });
  });
}

// The roster is admin-only (it carries every member live status), so a visitor gets no names to click on.
// A 404 on a remembered channel costs only that conversation, not the whole page.
function rosterForVisitor() {
  $('#rlist').innerHTML = '<div class="nempty">访客模式：办公区能看到大家都在忙，成员名单和点开个人卡片只对管理员开放。</div>';
  $('#rcount').textContent = '只读';
}
// A list the page can live without (a visitor is refused the roster, for instance) still renders the rest.
function defaultFor(path) {
  if (/(projects|agents|tasks)$/.test(path)) return [];
  if (/settings$/.test(path)) return {};
  return null;
}

function onMessage(m) {
  if (isVisitorUser() && !liveCh(m.channel)) return; // an internal project's traffic never appears for a visitor
  state.messages.set(m.id, m);
  const c = chan(m.channel);
  if (c) Object.assign(c, { last_id: m.id, last_author: m.author, last_text: m.content.slice(0, 160) || (m.images?.length ? '[图片]' : ''), last_at: m.created_at });
  const here = m.channel === state.channel;
  if (here) renderMessages();
  if (here && chatOpen() && document.visibilityState === 'visible') markSeen(m.channel);
  else if (m.author !== me) state.unread[m.channel] = (state.unread[m.channel] || 0) + 1;
  if (reachesMe(m) && !isVisitorUser()) {
    state.mentions.unshift(m);
    if (!watching(m.channel)) toast({ icon: m.kind === 'system' ? '📋' : '📣', title: `<b>${esc(m.author)}</b> 在 #${esc(m.channel)} ${m.kind === 'system' ? '通知你' : '提到你'}`, sub: esc(snippet(m.content, '', 70) || '[图片]'), run: () => jumpToMessage(m.channel, m.id) });
    if (document.hidden) document.title = '🔔 Agent Hub';
  }
  if (state.feed && m.author !== me && !isVisitorUser()) state.feed.unshift(m);
  if (cardName === m.author && cardRecent) { cardRecent.unshift(m); cardRecent.length = Math.min(cardRecent.length, 3); renderCardRecent(); }
  renderUnread();
}
function connect() {
  const es = new EventSource('/api/events');
  const conn = (ok) => { $('#brand .dot').classList.toggle('bad', !ok); $('#brand').title = ok ? '已连接（点一下看整个办公室）' : '连接中断，重新连接中…'; };
  es.onopen = () => conn(true);
  es.onerror = () => conn(false);
  const on = (ev, fn) => es.addEventListener(ev, (e) => { const d = JSON.parse(e.data); try { fn(d); } finally { window.office?.onEvent(ev, d); } });
  on('message', onMessage);
  on('message_deleted', ({ id }) => {
    const m = state.messages.get(id); state.messages.delete(id);
    state.mentions = state.mentions.filter((x) => x.id !== id);
    if (state.feed) state.feed = state.feed.filter((x) => x.id !== id);
    if (m?.channel === state.channel) renderMessages();
    renderUnread();
  });
  on('channels', (d) => {
    state.channels = d;
    if (!chan(state.channel)) return loadChannel('general', { quiet: !chatOpen() }); // the conversation we were in was deleted
    const visitorRoleGain = isVisitorUser() && state.agents.some((a) => a.name === me && a.roles?.some((r) => !myRoles().includes(r)));
    if (visitorRoleGain) loadSession().then(() => startApp());
    renderChatBits(); renderDock(); renderPicker(); if (['projects', 'sched'].includes(sheet?.name)) renderSheet();
  });
  on('agents', (d) => {
    const sig = (list) => list.map((a) => `${a.name}|${a.avatar}|${a.label}|${a.roles}`).join();
    const changed = sig(d) !== sig(state.agents); // avatars/labels/roles also appear in messages
    diffAgents(state.agents, d);
    state.agents = d; renderPeople();
    if (changed) renderMessages();
    if (['workers', 'projects', 'tasks'].includes(sheet?.name)) renderSheet();
  });
  on('roles', (d) => { state.roles = d; renderPeople(); renderMessages(); });
  on('projects', (d) => {
    state.projects = d;
    state.tasks = state.tasks.filter((t) => !t.project || d.some((p) => p.name === t.project)); // deleted with the project
    renderChatBits(); renderSheet();
  });
  on('settings', (d) => { state.settings = d; });
  on('schedules', (d) => { state.schedules = d; if (sheet?.name === 'sched') renderSheet(); });
  on('dispatch', (d) => { state.dispatch = d; renderRoster(); if (sheet?.name === 'workers') { loadMemory().then(() => sheet?.name === 'workers' && renderSheet()); renderSheet(); } });
  on('base_layout', () => {}); // the office keeps its own copy (forwarded by on())
  on('notes_changed', ({ project }) => { delete state.lastNote[project]; if (sheet?.name === 'notes' && sheet.project === project) { sheet.key = null; renderSheet(); } });
  on('note', (n) => { state.lastNote[n.project] = n; if (sheet?.name === 'notes' && sheet.project === n.project) { sheet.key = null; renderSheet(); } else if (sheet?.name === 'projects') renderSheet(); });
  on('task', (t) => {
    const old = state.tasks.find((x) => x.id === t.id);
    if (me && t.assignee === me && old?.assignee !== me && t.created_by !== me) { const ev = { icon: '📋', title: `任务 #${t.id} 指派给你`, sub: esc(t.title) }; logEvent(ev); toast({ ...ev, run: () => editTask(t.id) }); }
    if (me && t.status === 'review' && old && old.status !== 'review' && t.created_by === me) { const ev = { icon: '📋', title: `任务 #${t.id} 等你审`, sub: esc(t.title) }; logEvent(ev); toast({ ...ev, run: () => openSheet('tasks', { keep: true }) }); }
    if (old) Object.assign(old, t); else state.tasks.unshift(t);
    renderDock(); if (['tasks', 'projects'].includes(sheet?.name)) renderSheet();
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  document.title = 'Agent Hub';
  if (chatOpen()) { markSeen(state.channel); renderUnread(); }
});

// ---------- identity ----------
// A visitor never sends a heartbeat: it is a write the server refuses, and it must not create a member.
function heartbeat() { return me && !isVisitorUser() && api('POST', '/api/agents/heartbeat', { name: me, kind: 'human' }).catch(() => {}); }
async function ensureName() {
  if (!me && session.user) me = signedInName(); // a web account is already a member: its name is the account's member name
  if (me) return heartbeat();
  await new Promise((resolve) => openForm({
    title: '欢迎！你在工作群的名字？', okText: '进入', required: true, fields: [{ key: 'name', label: '名字', placeholder: '例如 tata' }],
    onSubmit: async (v) => { if (!norm(v.name)) throw new Error('请输入名字'); me = norm(v.name); store.set('hub.name', me); await heartbeat(); resolve(); },
  }));
}
setInterval(heartbeat, 30_000);
setInterval(() => { renderPeople(); if (['workers', 'tasks'].includes(sheet?.name)) renderSheet(); }, 30_000); // minutes on the labels

(async () => {
  if (store.get('hub.rmini', '0') === '1') { $('#roster').classList.add('mini'); $('#rmini').textContent = '»'; }
  const hasAccount = (await api('GET', '/api/auth/status').then((s) => !!s.admin_exists).catch(() => true));
  signInMode = hasAccount ? 'login' : 'register';
  await startApp();
})();
