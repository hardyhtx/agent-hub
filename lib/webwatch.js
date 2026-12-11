// Web watch (网页监控) for schedules: the hub itself fetches a page, turns it into lines of text and compares
// them with what it saw last time, so a worker is only woken (and quota only spent) when the page changed.
const MAX_BYTES = 3_000_000;   // read at most this much of a page
const MAX_TEXT = 300_000;      // keep at most this much text as "last time"
const TIMEOUT_MS = 20_000;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–', middot: '·', laquo: '«', raquo: '»', yen: '¥', euro: '€', times: '×' };
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); try { return String.fromCodePoint(n); } catch { return m; } }
  return ENT[e.toLowerCase()] ?? m;
});

// The readable text of an HTML page, one line per block (paragraph, list item, table row, heading…).
export function pageText(html) {
  const t = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/?(p|div|li|ul|ol|tr|table|thead|tbody|h[1-6]|section|article|header|footer|nav|main|aside|blockquote|pre|dd|dt|dl|form|title|option|figure|figcaption|details|summary)\b[^>]*>/gi, '\n')
    .replace(/<\/?(td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '');
  return toLines(decodeEntities(t));
}
const toLines = (t) => t.split(/\r?\n/).map((l) => l.replace(/[\s 　]+/g, ' ').trim()).filter(Boolean);

// Only the lines that contain one of the keywords (comma / 、 / | separated, case-insensitive).
export function keep(lines, match) {
  const words = String(match || '').split(/[,，、|]/).map((w) => w.trim().toLowerCase()).filter(Boolean);
  return words.length ? lines.filter((l) => words.some((w) => l.toLowerCase().includes(w))) : lines;
}

function charsetOf(type, head) {
  const m = /charset=["']?([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head);
  return (m?.[1] || 'utf-8').toLowerCase();
}

// Fetch a page and return its lines of text (filtered by `match`). Throws a short, readable error.
export async function fetchLines(url, match) {
  let res;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS), headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AgentHub-WebWatch/1.0',
      Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' } });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? `等了 ${TIMEOUT_MS / 1000} 秒没有回应` : `连不上（${e.cause?.code || e.message}）`);
  }
  if (!res.ok) throw new Error(`网站回应 HTTP ${res.status}${res.status === 403 || res.status === 429 ? '（可能挡掉了自动读取）' : res.status === 401 ? '（要登录）' : ''}`);
  const chunks = []; let size = 0;
  for await (const c of res.body) { chunks.push(c); size += c.length; if (size >= MAX_BYTES) break; }
  const buf = Buffer.concat(chunks);
  const type = res.headers.get('content-type') || '';
  let text;
  try { text = new TextDecoder(charsetOf(type, buf.subarray(0, 4096).toString('latin1'))).decode(buf); } catch { text = buf.toString('utf8'); }
  const html = /html|xml/i.test(type) || /^\s*</.test(text);
  if (!html && !/^text\/|json|javascript/i.test(type) && type) throw new Error(`这不是网页（${type.split(';')[0]}）`);
  const all = html ? pageText(text) : toLines(text);
  if (!all.length) throw new Error('网页上读不到文字（可能要执行 JavaScript 才会显示内容，或要登录）');
  return keep(all, match);
}

export const joinLines = (lines) => { let t = lines.join('\n'); if (t.length > MAX_TEXT) t = t.slice(0, MAX_TEXT); return t; };

// Lines that appeared / disappeared since last time (each line counted, so a repeated line is handled right).
export function diffLines(oldText, newText) {
  const left = new Map();
  for (const l of oldText ? oldText.split('\n') : []) left.set(l, (left.get(l) || 0) + 1);
  const added = [];
  for (const l of newText ? newText.split('\n') : []) { const n = left.get(l); if (n) left.set(l, n - 1); else added.push(l); }
  const removed = [];
  for (const l of oldText ? oldText.split('\n') : []) { const n = left.get(l); if (n) { removed.push(l); left.set(l, n - 1); } }
  return { added, removed };
}

// The change as message text: at most `max` lines each way, long lines cut.
export function fmtDiff({ added, removed }, max = 20) {
  const cut = (l) => (l.length > 200 ? l.slice(0, 200) + '…' : l);
  const part = (sign, list) => list.slice(0, max).map((l) => `${sign} ${cut(l)}`).join('\n') + (list.length > max ? `\n（还有 ${list.length - max} 行）` : '');
  return [added.length && `新增 ${added.length} 行：\n${part('＋', added)}`, removed.length && `消失 ${removed.length} 行：\n${part('－', removed)}`].filter(Boolean).join('\n');
}
