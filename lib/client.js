// Tiny HTTP client for the Agent Hub API (shared by the MCP bridge and the CLI).
// If the hub isn't running on this machine, the first call starts it in the background (HUB_AUTOSTART=0 to disable).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HUB_URL = (process.env.HUB_URL || 'http://127.0.0.1:7420').replace(/\/$/, '');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let starting = null;
const AUTOMATION = { 'X-Hub-Client': 'agent-hub' }; // bridges and CLI: the hub keeps their unsigned access (product #100)

function startHub() {
  const { hostname, port } = new URL(HUB_URL);
  const dataDir = process.env.HUB_DATA || path.join(ROOT, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const log = fs.openSync(path.join(dataDir, 'hub.log'), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    detached: true, windowsHide: true, stdio: ['ignore', log, log],
    env: { ...process.env, HUB_PORT: port || '80', HUB_HOST: hostname === 'localhost' ? '127.0.0.1' : hostname.replace(/^\[|\]$/g, '') },
  });
  child.unref(); // keep running after this agent/CLI exits
  fs.closeSync(log);
}

async function ensureHub() {
  if (process.env.HUB_AUTOSTART === '0' || !LOCAL_HOSTS.has(new URL(HUB_URL).hostname)) return false;
  starting ??= (async () => {
    startHub();
    for (let i = 0; i < 40; i++) { // up to ~8s
      await sleep(200);
      try { await fetch(HUB_URL + '/api/channels'); return true; } catch { /* not up yet */ }
    }
    return false;
  })().finally(() => { starting = null; });
  return starting;
}

async function doFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e.cause?.code === 'ECONNREFUSED' && await ensureHub()) return fetch(url, init);
    throw new Error(`无法连线到 Agent Hub (${HUB_URL})，请手动启动：node server.js（记录档：data/hub.log）。(${e.cause?.code || e.message})`);
  }
}

export async function api(method, path, { query, body, signal } = {}) {
  const url = new URL(HUB_URL + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  const res = await doFetch(url, {
    method,
    headers: { ...AUTOMATION, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtMessages(msgs) {
  if (!msgs.length) return '(没有消息)';
  return msgs.map((m) => {
    const reply = m.reply_to ? ` ↪#${m.reply_to}` : '';
    const imgs = m.images?.length ? ` ${m.images.map((id) => `[图片 #${id}]`).join(' ')}（用 view_image 查看）` : '';
    return `[#${m.id}] ${fmtTime(m.created_at)} #${m.channel} ${m.author}${reply}: ${m.content}${imgs}`;
  }).join('\n');
}

export function fmtTasks(tasks) {
  if (!tasks.length) return '(没有任务)';
  return tasks.map((t) => `#${t.id} [${t.status}] ${t.title} — 负责: ${t.assignee || '(未指派)'}，建立者: ${t.created_by}，频道: #${t.channel}${t.description ? `\n    ${t.description.replace(/\n/g, '\n    ')}` : ''}`).join('\n');
}
