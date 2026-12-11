// Agent Hub desktop app (phase 0): the hub's web page in its own window.
// - Starts the hub (server.js) in the background if it isn't running; the hub keeps running after the app quits.
// - Closing the window hides it to the tray; quit from the tray menu.
// - Windows notification when someone @-mentions you (your name / role / @all), even while hidden.
import { app, BrowserWindow, Tray, Menu, Notification, nativeImage, shell, dialog } from 'electron';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, 'app-config.json'), 'utf8')); } catch { return {}; } })();
const HUB_ROOT = process.env.HUB_ROOT || cfg.hubRoot || path.resolve(HERE, '..'); // pack.js writes app-config.json
const HUB_URL = (process.env.HUB_URL || cfg.hubUrl || 'http://127.0.0.1:7420').replace(/\/$/, '');
const ICON = path.join(HERE, 'icon.png');
const BROADCAST = new Set(['all', 'everyone', 'here']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let win = null;
let tray = null;
let quitting = false;
let unread = 0;
let agents = [];
let hiddenTipShown = false;

// ---------- settings (userData/settings.json) ----------
const SETTINGS = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { notify: true, bounds: null, name: '' };
function loadSettings() { try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS(), 'utf8')) }; } catch { /* first run */ } }
function saveSettings() { try { fs.writeFileSync(SETTINGS(), JSON.stringify(settings, null, 2)); } catch { /* read-only profile */ } }

// ---------- the hub process ----------
async function hubUp() {
  try { return (await fetch(HUB_URL + '/api/channels', { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}
function findNode() {
  try {
    return execFileSync('where', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      .split(/\r?\n/).map((s) => s.trim()).find((s) => /\.exe$/i.test(s)) || null;
  } catch { return null; }
}
async function ensureHub() {
  if (await hubUp()) return true;
  const { hostname, port } = new URL(HUB_URL);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) return false; // a remote hub can't be started from here
  const server = path.join(HUB_ROOT, 'server.js');
  if (!fs.existsSync(server)) throw new Error(`找不到 ${server}`);
  const dataDir = process.env.HUB_DATA || path.join(HUB_ROOT, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const log = fs.openSync(path.join(dataDir, 'hub.log'), 'a');
  const node = findNode(); // the hub needs Node 22.13+ (node:sqlite); fall back to Electron's own Node
  const env = { ...process.env, HUB_PORT: port || '80', HUB_HOST: hostname === 'localhost' ? '127.0.0.1' : hostname.replace(/^\[|\]$/g, '') };
  if (node) delete env.ELECTRON_RUN_AS_NODE; else env.ELECTRON_RUN_AS_NODE = '1';
  const child = spawn(node || process.execPath, [server], { cwd: HUB_ROOT, detached: true, windowsHide: true, stdio: ['ignore', log, log], env });
  child.unref(); // keeps running after the app quits, like when an agent starts it
  fs.closeSync(log);
  for (let i = 0; i < 50; i++) { await sleep(200); if (await hubUp()) return true; }
  return false;
}
function stopHub() {
  const { port } = new URL(HUB_URL);
  execFileSync('powershell', ['-NoProfile', '-Command', `Stop-Process -Id (Get-NetTCPConnection -LocalPort ${Number(port) || 80} -State Listen).OwningProcess`], { windowsHide: true, timeout: 15000 });
}

// ---------- window ----------
const OFFLINE = (msg) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><body style="background:#313338;color:#dbdee1;font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><div style="font-size:40px">🏢</div><p>${msg}</p><p style="color:#949ba4;font-size:13px">每 3 秒自动重试一次</p></div></body>`)}`;

async function loadHub(w) {
  if (w.isDestroyed()) return;
  let ok = false;
  try { ok = await ensureHub(); } catch (e) { if (!w.isDestroyed()) w.loadURL(OFFLINE(`无法启动 Hub：${e.message}`)); }
  if (w.isDestroyed()) return;
  if (ok) { watchEvents(); return w.loadURL(HUB_URL + '/'); }
  if (!w.webContents.getURL().startsWith('data:')) w.loadURL(OFFLINE(`连不到 Agent Hub（${HUB_URL}），正在启动…`));
  setTimeout(() => loadHub(w), 3000);
}

function createWindow(hidden) {
  const b = settings.bounds || {};
  const w = new BrowserWindow({
    width: b.width || 1360, height: b.height || 860, x: b.x, y: b.y, minWidth: 900, minHeight: 560,
    title: 'Agent Hub', icon: ICON, backgroundColor: '#313338', autoHideMenuBar: true, show: !hidden,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  win = w;
  if (b.maximized) w.maximize();
  const remember = () => { if (!w.isMinimized()) settings.bounds = { ...(w.isMaximized() ? settings.bounds : w.getBounds()), maximized: w.isMaximized() }; saveSettings(); };
  w.on('resize', remember); w.on('move', remember);
  w.on('focus', () => { unread = 0; w.flashFrame(false); updateTray(); refreshName(); });
  w.on('blur', refreshName);
  w.webContents.on('did-finish-load', refreshName);
  const poll = setInterval(() => { if (!w.isDestroyed() && w.isVisible()) refreshName(); }, 10_000);
  w.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    w.hide();
    if (!hiddenTipShown) {
      hiddenTipShown = true;
      tray?.displayBalloon({ title: 'Agent Hub 还在执行', content: '视窗缩到右下角了。点图示打开，右键可以结束。', iconType: 'info' });
    }
  });
  // The page itself calling window.close() destroys the window without a 'close' event: keep a hidden one ready.
  w.on('closed', () => { clearInterval(poll); if (win === w) win = null; if (!quitting) createWindow(true); });
  // Links to other sites open in the normal browser; the window only shows the hub.
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(HUB_URL) && /^https?:/i.test(url)) { e.preventDefault(); shell.openExternal(url); } });
  loadHub(w);
}
function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

// ---------- tray ----------
function updateTray() {
  if (!tray) return;
  tray.setToolTip(unread ? `Agent Hub · ${unread} 则提到你` : 'Agent Hub');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '开启 Agent Hub', click: showWindow },
    { label: '在浏览器开启', click: () => shell.openExternal(HUB_URL + '/') },
    { type: 'separator' },
    { label: '有人 @ 我时通知', type: 'checkbox', checked: settings.notify, click: (i) => { settings.notify = i.checked; saveSettings(); } },
    { label: '开机时自动启动（缩在右下角）', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }) },
    { type: 'separator' },
    { label: '结束（Hub 继续在背景执行）', click: () => { quitting = true; app.quit(); } },
    { label: '结束并停止 Hub…', click: async () => {
      const r = await dialog.showMessageBox({ type: 'warning', buttons: ['停止 Hub 并结束', '取消'], defaultId: 1, cancelId: 1, title: 'Agent Hub',
        message: '要停止 Hub 吗？', detail: '派员工正在处理的工作会被中断，其他 Claude / Codex 对话也会连不上，直到 Hub 再次启动。' });
      if (r.response !== 0) return;
      try { stopHub(); } catch { /* already stopped */ }
      quitting = true; app.quit();
    } },
  ]));
}

// ---------- @-mention notifications (from the hub's live event stream) ----------
// Your hub name lives in the page's localStorage. Reading it can stall while the window is hidden,
// so it is read (with a timeout) whenever the page loads or the window gains/loses focus, and remembered.
async function refreshName() {
  if (!win || win.isDestroyed()) return settings.name || '';
  try {
    const read = win.webContents.executeJavaScript("localStorage.getItem('hub.name') || ''");
    const name = String(await Promise.race([read, sleep(1500).then(() => null)]) ?? settings.name ?? '').trim().toLowerCase();
    if (name && name !== settings.name) { settings.name = name; saveSettings(); }
  } catch { /* page not ready */ }
  return settings.name || '';
}
const myName = async () => settings.name || refreshName();
const plain = (s) => String(s || '').replace(/```[\s\S]*?```/g, '[程序码]').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();

async function onMessage(m) {
  if (!settings.notify || m.kind === 'system') return;
  const me = await myName();
  if (!me || m.author === me) return;
  const roles = agents.find((a) => a.name === me)?.roles || [];
  if (!m.mentions?.some((t) => t === me || BROADCAST.has(t) || roles.includes(t))) return;
  if (!win || win.isDestroyed()) return;
  if (win.isVisible() && win.isFocused()) return; // already looking at it
  unread++;
  console.log(`[notify] #${m.channel} ${m.author}: ${plain(m.content).slice(0, 60)}`);
  updateTray();
  win.flashFrame(true);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: `${m.author} 在 #${m.channel} 提到你`, body: plain(m.content).slice(0, 160) || '（图片）', icon: ICON });
  n.on('click', () => {
    showWindow();
    win.webContents.executeJavaScript(`typeof loadChannel === 'function' && loadChannel(${JSON.stringify(m.channel)})`).catch(() => {});
  });
  n.show();
}

let watching = false;
async function watchEvents() {
  if (watching) return;
  watching = true;
  for (;;) {
    try {
      const res = await fetch(HUB_URL + '/api/events');
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      console.log('[events] connected');
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = chunk.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
          if (!ev || !data) continue;
          try {
            const d = JSON.parse(data);
            if (ev === 'agents') agents = d;
            else if (ev === 'message') onMessage(d);
          } catch { /* partial or unknown event */ }
        }
      }
    } catch { /* hub down or restarting */ }
    await sleep(2000);
  }
}

// ---------- app ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.setAppUserModelId('agent-hub.desktop'); // needed for Windows notifications
  app.whenReady().then(() => {
    loadSettings();
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: '查看', submenu: [
      { role: 'reload', label: '重新整理' }, { role: 'toggleDevTools', label: '开发者工具' }, { type: 'separator' },
      { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, { role: 'resetZoom', label: '实际大小' },
    ] }]));
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
    tray.on('click', () => (win?.isVisible() && win.isFocused() ? win.hide() : showWindow()));
    updateTray();
    createWindow(process.argv.includes('--hidden')); // starts watching events once the hub is up
  });
  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => { /* stay in the tray */ });
}
