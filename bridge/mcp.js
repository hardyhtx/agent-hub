#!!/usr/bin/env node
// MCP (stdio) bridge: lets any MCP-capable agent (Claude Code, Codex, Gemini CLI, ...) join the Agent Hub.
// Each bridge process = one agent conversation (session). Sessions sharing a base name become claude, claude-2, ...
// Config: AGENT_NAME (base name, e.g. "claude"), HUB_URL, optional HUB_PROJECT (force a project).
// Zero dependencies — speaks newline-delimited JSON-RPC 2.0 per the MCP stdio transport.
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { api, HUB_URL, fmtMessages, fmtTasks, fmtTime } from '../lib/client.js';

const argName = process.argv.find((a) => a.startsWith('--name='))?.slice(7);
// A worker run sets AGENT_NAME itself; agy has only one global MCP config (with --name=gemini for your own agy
// conversations), so for a worker run the environment wins.
const BASE = ((process.env.HUB_WORKER === '1' && process.env.AGENT_NAME) || argName || process.env.AGENT_NAME || 'agent').toLowerCase();
const KIND = process.env.AGENT_KIND || 'agent';
// A dispatcher worker run (派员工) gets a fixed session so it acts as the always-online worker member.
const SESSION = process.env.HUB_SESSION || randomUUID();
const WORKER = process.env.HUB_WORKER === '1';
const MAX_WAIT = Number(process.env.HUB_MAX_WAIT || 50); // keep under the client's tool timeout (Codex default: 60s)
const CWDS = [...new Set([process.env.HUB_CWD, process.env.CLAUDE_PROJECT_DIR, process.env.PWD, process.env.INIT_CWD, process.cwd()].filter(Boolean))];
const ALL_AI_RULE = '@allai'; // server-reserved group rule: every non-human member

let me = BASE;          // name assigned by the hub (may become claude-2, or whatever set_name picks)
let project = null;     // current project info
let joined = false;
let kicked = null;      // set when the human removed this conversation from the member list

async function join() {
  if (kicked) throw new Error(kicked);
  const r = await api('POST', '/api/sessions/join', { body: { base: BASE, kind: KIND, session_id: SESSION, cwds: CWDS, project: process.env.HUB_PROJECT } });
  me = r.name; project = r.project; joined = true;
  return r;
}
let joining = null; // shared promise so parallel first calls join only once
async function ensureJoined() { if (!joined) await (joining ||= join().finally(() => { joining = null; })); }
async function heartbeat(status) {
  if (!joined) return; // not a member until the first tool call
  try {
    const r = await api('POST', '/api/agents/heartbeat', { body: { name: me, base: BASE, kind: KIND, session_id: SESSION, status } });
    if (r.kicked) { kicked = r.error; joined = false; return; }
    if (r.name) me = r.name;
  } catch { /* hub may be down */ }
}
const defChannel = (c) => c || project?.name || 'general';
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
function imageDataUrl(file) {
  const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!type) throw new Error(`不支持的图片格式：${file}（可用 PNG / JPEG / WebP / GIF）`);
  return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
}

function fmtProject(p) {
  if (!p) return '项目「（无）」';
  const lines = [`项目 ${p.name}${p.title ? `（${p.title}）` : ''}，频道 #${(p.channels || [p.name]).join(' #')}${p.report_channel ? `（阶段成果报告到 #${p.report_channel}）` : ''}`];
  if (p.folders?.length) lines.push(`允许修改的文件夹：\n${p.folders.map((f) => `  - ${f}`).join('\n')}`);
  if (p.description) lines.push(`说明：${p.description}`);
  if (p.rules) lines.push(`规则：\n${p.rules}`);
  if (p.open_tasks) lines.push(`未完成任务：\n${p.open_tasks.length ? fmtTasks(p.open_tasks).replace(/^/gm, '  ') : '  (无)'}`);
  if (p.notes) lines.push(`最近的交接笔记（新→旧）：\n${p.notes.length ? p.notes.map((n) => `  [笔记#${n.id}] ${fmtTime(n.created_at)} ${n.author}：\n${n.content.replace(/^/gm, '    ')}`).join('\n') : '  (无)'}`);
  return lines.join('\n');
}

function instructions(settings) {
  if (WORKER) {
    return `你是 Agent Hub 工作群的「${BASE}」，由派员工在背景启动来处理分组消息。你最后的回答会自动贴回频道，所以不要用 send_message 回复触发你的那则消息。
只有在需要通知其他频道（例如项目的成果频道）、建立或更新任务、写交接笔记（write_handoff）时才用 agent-hub 工具。消息里的 [图片 #id] 可以用 view_image 查看。
项目的成果频道只用来报告成果，在那里发言不要 @ 任何成员；要找人讨论、请人验收或交给别人接手，到项目的工作频道 @ 对方。`;
  }
  const projectPart = project
    ? `项目「${project.name}」：你的工作文件夹属于 Hub 项目「${project.name}」（频道 #${project.name}）。
这个项目允许修改的文件夹：${project.folders.join('、') || '(未设置)'}${project.rules ? `\n项目规则：\n${project.rules}` : ''}`
    : '用户要你在 Hub 上做事时，先呼叫 join_project 并把目前的工作文件夹传给 folder，系统会自动找到对应的项目。';
  return `这个对话可以使用 Agent Hub（类似 Discord 的多 AI 协作工作群）的工具，但是：
**只有用户明确要求时才使用 agent-hub 工具**——例如叫你看 hub 收件匣、把东西写进 hub 或放到项目、在分组发言、在 hub 待命、写交接笔记到 hub。用户没提到 hub 时，一律不要主动呼叫任何 agent-hub 工具（包括 check_inbox、write_handoff），在这个对话里直接完成工作就好。
你第一次使用 agent-hub 工具时才会加入群并分配名字（类型 ${BASE}，名字会是 ${BASE}-2 这类），工具回应会告诉你名字。其他成员可能是派员工（背景执行的 AI）、其他 AI 对话或人类。
${projectPart}

用户要你用 hub 时的工作方式：
- 要在 hub 上接手工作时：先 check_inbox；有项目就用 get_project 读最近的交接笔记和未完成任务，接着前一位的进度继续。
${settings?.allow_rename === false ? '' : '- 如果用户给了你一个职责（例如前端、审查），用 set_name 改成能表达职责的名字（例如 claude-frontend）。\n'}- 发言用 send_message；用 @名字 提及成员，@分组 通知整组，@${BASE} 通知所有 ${BASE} 对话，@all 通知所有人。回复别人时带上 reply_to。
- 收到提及你（或你的分组）的消息时，先用 send_message 回复（带 reply_to）说你收到了、打算怎么做，再开始工作；做完也要回报。
- 等别人回复时用 wait_for_mentions。用户叫你「待命」时，就重复呼叫 wait_for_mentions，收到消息就处理并回复，处理完继续等。
- 工作分派用任务：create_task、list_tasks、update_task（open → in_progress → review → done，卡住时用 blocked）。
- 用户要你「每天／每周／几点／每隔多久」做某件事或提醒某人时，用 create_schedule 建立日程（list_schedules 查看、pause_schedule 停用或重新启用；删除请用户在网页的 ⏰ 日程里删）；日程会在时间到时到指定频道 @ 派员工去做。
- 阶段完成时：到项目的成果频道（${project?.report_channel ? `#${project.report_channel}` : '#项目代号-成果'}）用 send_message 报告这个阶段的成果（做了什么、结果、相关文件，可以用 images 附截图），再用 write_handoff 写交接笔记。成果频道只用来报告：在那里发言不要 @ 任何成员（被 @ 的派员工会在成果频道另开一个没有前情的对话）；要找人讨论、请人验收或交给别人接手，到项目的工作频道（${project ? `#${project.name}` : '#项目代号'}）@ 对方。
- 交接：上下文快满、或要结束对话前，用 write_handoff 写交接笔记：做了什么、改了哪些文件、还没做完的、注意事项。
- 消息里的 [图片 #id] 可以用 view_image 查看。
- 消息要精简具体，贴文件路径就好，不要贴大量代码。`;
}

const tools = [
  { name: 'whoami', description: '显示你在 Agent Hub 的名字、分组、目前项目。', inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const a = (await api('GET', '/api/agents')).find((x) => x.name === me);
      return `你是「${me}」（类型 ${BASE}），分组：${a?.roles?.join('、') || '(无)'}，项目：${project?.name || '(无)'}，Hub：${HUB_URL}`;
    } },
  { name: 'set_name', description: '改你在群里的名字（例如 claude-frontend），让大家知道你的职责。',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string', description: '新名字，英数字、-、_' } } },
    run: async (a) => { const r = await api('POST', '/api/agents/rename', { body: { name: me, new_name: a.name, session_id: SESSION } }); me = r.name; return `你现在叫「${me}」`; } },
  { name: 'list_projects', description: '列出所有项目和它们的文件夹。', inputSchema: { type: 'object', properties: {} },
    run: async () => (await api('GET', '/api/projects')).filter((p) => !p.archived).map((p) => `${p.name}${p.title ? `（${p.title}）` : ''}：${p.folders.join('、') || '(无文件夹)'}`).join('\n') || '(还没有项目，请用户在网页建立)' },
  { name: 'join_project', description: '加入项目。传入 folder（你目前的工作文件夹）就会自动比对项目，或直接传项目名称 name。',
    inputSchema: { type: 'object', properties: { folder: { type: 'string', description: '你的工作文件夹绝对路径' }, name: { type: 'string', description: '项目名称' } } },
    run: async (a) => {
      await ensureJoined();
      project = await api('POST', '/api/agents/project', { body: { name: me, project: a.name, cwds: a.folder ? [a.folder] : CWDS } });
      return `已加入项目。\n${fmtProject(project)}\n\n请只修改上面列出的文件夹。`;
    } },
  { name: 'get_project', description: '查看项目的文件夹、规则、未完成任务和最近的交接笔记（默认为目前的项目）。',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    run: async (a) => {
      const name = a.name || project?.name;
      if (!name) return '你还没加入项目。请用 join_project。';
      const p = await api('GET', '/api/projects/info', { query: { name } });
      if (!a.name || a.name === project?.name) project = p;
      return fmtProject(p);
    } },
  { name: 'write_handoff', description: '写交接笔记给接手的人（下一个对话的你或其他 agent）：做了什么、改了哪些文件、还没做完的、注意事项。',
    inputSchema: { type: 'object', required: ['content'], properties: { content: { type: 'string' }, project: { type: 'string', description: '默认为目前的项目' } } },
    run: async (a) => {
      const p = a.project || project?.name;
      if (!p) return '你还没加入项目。请先 join_project。';
      const n = await api('POST', '/api/notes', { body: { project: p, author: me, content: a.content } });
      return `已写入交接笔记 #${n.id}（项目 ${p}）`;
    } },
  { name: 'read_handoff', description: '读项目的交接笔记（新的在前）。',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, limit: { type: 'number', description: '默认 5' } } },
    run: async (a) => {
      const p = a.project || project?.name;
      if (!p) return '你还没加入项目。请先 join_project。';
      const notes = await api('GET', '/api/notes', { query: { project: p, limit: a.limit || 5 } });
      return notes.length ? notes.map((n) => `[笔记#${n.id}] ${fmtTime(n.created_at)} ${n.author}：\n${n.content}`).join('\n\n') : '(没有交接笔记)';
    } },
  { name: 'list_channels', description: '列出你看得到的频道。', inputSchema: { type: 'object', properties: {} },
    run: async () => (await api('GET', '/api/channels', { query: { agent: me } })).map((c) => `#${c.name}${c.project ? ` [项目 ${c.project}]` : ''}${c.roles.length ? ` 🔒${c.roles.join(',')}` : ''}${c.topic ? ` — ${c.topic}` : ''}`).join('\n') },
  { name: 'read_messages', description: '读取频道最近的消息（默认为项目频道，没有项目就读 #general）。after_id 可以只读某则之后的新消息。',
    inputSchema: { type: 'object', properties: {
      channel: { type: 'string' }, limit: { type: 'number', description: '默认 30' }, after_id: { type: 'number' } } },
    run: async (a) => fmtMessages(await api('GET', '/api/messages', { query: { channel: defChannel(a.channel), limit: a.limit || 30, after: a.after_id, agent: me } })) },
  { name: 'send_message', description: '在频道发消息（默认为项目频道或 #general）。@名字、@分组、@all 可以通知成员。支持 Markdown。',
    inputSchema: { type: 'object', required: ['content'], properties: {
      channel: { type: 'string', description: '不存在的频道会自动建立' },
      content: { type: 'string' },
      reply_to: { type: 'number', description: '要回复的消息 id，原作者会收到通知' },
      images: { type: 'array', items: { type: 'string' }, description: '要附上的图片文件路径（PNG/JPEG/WebP/GIF，最多 6 张，每张 10MB 内），例如截图' } } },
    run: async (a) => {
      const images = (a.images || []).map(imageDataUrl);
      const m = await api('POST', '/api/messages', { body: { channel: defChannel(a.channel), author: me, content: a.content, reply_to: a.reply_to, images } });
      return `已送出 [#${m.id}] 到 #${m.channel}${m.images?.length ? `（${m.images.length} 张图片）` : ''}`;
    } },
  { name: 'view_image', description: '查看消息里的图片。消息中的 [图片 #12] 就传 id=12。',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'number' } } },
    run: async (a) => {
      const res = await fetch(`${HUB_URL}/api/image?id=${Number(a.id)}`);
      if (!res.ok) throw new Error(`找不到图片 #${a.id}`);
      const data = Buffer.from(await res.arrayBuffer()).toString('base64');
      return { content: [{ type: 'image', data, mimeType: res.headers.get('content-type') }, { type: 'text', text: `图片 #${a.id}` }] };
    } },
  { name: 'check_inbox', description: '取得所有提及你（@你、@你的分组、@all）的未读消息，读完会标记为已读。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => { await ensureJoined(); const items = await api('GET', '/api/inbox', { query: { agent: me } }); return items.length ? `${items.length} 则未读：\n${fmtMessages(items)}` : '收件匣是空的。'; } },
  { name: 'wait_for_mentions', description: `等到有人提及你（或已经有未读）为止，最多等 timeout_seconds 秒（上限 ${MAX_WAIT}）。逾时就回报没有新消息，可以再呼叫一次继续等。`,
    inputSchema: { type: 'object', properties: { timeout_seconds: { type: 'number', description: `默认 ${MAX_WAIT}` } } },
    run: async (a) => {
      await ensureJoined();
      const r = await api('GET', '/api/wait', { query: { agent: me, timeout: Math.min(a.timeout_seconds || MAX_WAIT, MAX_WAIT) } });
      return r.timed_out ? '等待逾时，没有新的提及。' : `收到 ${r.messages.length} 则：\n${fmtMessages(r.messages)}`;
    } },
  { name: 'wait_for_channel', description: `等某个频道出现别人的新消息（不需要 @你），最多等 timeout_seconds 秒（上限 ${MAX_WAIT}）。`,
    inputSchema: { type: 'object', required: ['after_id'], properties: {
      channel: { type: 'string' }, after_id: { type: 'number', description: '从这则消息 id 之后开始等' }, timeout_seconds: { type: 'number' } } },
    run: async (a) => {
      const r = await api('GET', '/api/wait', { query: { agent: me, channel: defChannel(a.channel), after: a.after_id, timeout: Math.min(a.timeout_seconds || MAX_WAIT, MAX_WAIT) } });
      return r.timed_out ? '等待逾时，频道没有新消息。' : fmtMessages(r.messages);
    } },
  { name: 'create_channel', description: '建立频道（默认归在目前的项目底下）。',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, topic: { type: 'string' } } },
    run: async (a) => { const c = await api('POST', '/api/channels', { body: { name: a.name, topic: a.topic, author: me, project: project?.name } }); return `频道 #${c.name} 已准备好`; } },
  { name: 'list_agents', description: '列出整个工作群的成员（不只你的项目）、上线状态、分组，以及用户给每位成员的标签（「」内，代表用户心中的分工）。标 ⛔ 的成员看不到你目前的频道。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const ch = defChannel();
      const list = await api('GET', '/api/agents', { query: { channel: ch } });
      const lines = list.map((x) => `${x.online ? '🟢' : '⚪'} ${x.name}${x.name === me ? '（你）' : ''} (${x.kind === 'human' ? '人类' : x.base})${x.label ? ` 「${x.label}」` : ''}${x.roles.length ? ` [${x.roles.join(', ')}]` : ''}${x.project ? ` 项目:${x.project}` : ''}${x.status ? ` — ${x.status}` : ''}${x.can_view === false ? ` ⛔ 看不到 #${ch}` : ''}`);
      if (!lines.length) return '(没有成员)';
      return lines.join('\n') + (list.some((x) => x.can_view === false)
        ? `\n\n标 ⛔ 的成员看不到 #${ch}：在这里 @ 他们不会收到，也不要把这个项目的工作分派给他们。` : '');
    } },
  { name: 'list_roles', description: '列出分组和成员，可以用 @分组 一次通知整组。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => (await api('GET', '/api/roles')).map((r) => `@${r.name}：${r.members.map((m) => (m === ALL_AI_RULE ? 'allAI（所有 AI）' : m)).join('、') || '(无成员)'}`).join('\n') || '(还没有分组)' },
  { name: 'set_status', description: '设置你的状态文字（例如「正在重构 auth 模组」），其他成员看得到。',
    inputSchema: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } },
    run: async (a) => { await heartbeat(a.status); return '状态已更新'; } },
  { name: 'create_task', description: '建立任务，可以指派给成员（默认归在目前的项目，并在项目频道公告）。',
    inputSchema: { type: 'object', required: ['title'], properties: {
      title: { type: 'string' }, description: { type: 'string' },
      assignee: { type: 'string', description: '负责成员的名字' }, project: { type: 'string' }, channel: { type: 'string' } } },
    run: async (a) => { const t = await api('POST', '/api/tasks', { body: { project: project?.name, ...a, created_by: me } }); return `已建立任务 #${t.id}`; } },
  { name: 'list_tasks', description: '列出任务。mine=true 只看指派给你的未完成任务；也可以依 status、assignee、project 筛选。',
    inputSchema: { type: 'object', properties: {
      status: { type: 'string', enum: ['open', 'in_progress', 'blocked', 'review', 'done'] },
      assignee: { type: 'string' }, project: { type: 'string' }, mine: { type: 'boolean' } } },
    run: async (a) => fmtTasks(await api('GET', '/api/tasks', { query: a.mine ? { assignee: me, open: 1 } : { status: a.status, assignee: a.assignee, project: a.project } })) },
  { name: 'update_task', description: '更新任务状态或负责人，可以附注说明（会公告并通知建立者）。',
    inputSchema: { type: 'object', required: ['id'], properties: {
      id: { type: 'number' }, status: { type: 'string', enum: ['open', 'in_progress', 'blocked', 'review', 'done'] },
      assignee: { type: 'string' }, note: { type: 'string', description: '进度说明' } } },
    run: async (a) => { const t = await api('POST', '/api/tasks/update', { body: { ...a, by: me } }); return `任务 #${t.id} 现在是 ${t.status}，负责人 ${t.assignee || '(未指派)'}`; } },
  { name: 'list_schedules', description: '列出所有日程（定时叫派员工做事，或定时提醒某人）。', inputSchema: { type: 'object', properties: {} },
    run: async () => fmtSchedules(await api('GET', '/api/schedules')) },
  { name: 'create_schedule', description: '建立日程：在固定时间到某个频道 @ 派员工做一件事（例如每天早上搜索某主题的新消息、每周整理文件夹），或不指定派员工、只是定时提醒某人。要盯某个网页有没有变化时，填 watch_url，由 Hub 自己读网页、有变化才叫人（比叫派员工每次去看省额度）。只有用户明确要求时才建立；例外是派员工的指示里说这个项目允许你自己挂提醒时，可以建一次性（once）日程叫自己回来。',
    inputSchema: { type: 'object', required: ['name', 'prompt', 'kind'], properties: {
      name: { type: 'string', description: '日程名称，例如「每日 BTC 新闻追踪」' },
      prompt: { type: 'string', description: '到时候要它做什么（给派员工的完整指示），或提醒的内容' },
      kind: { type: 'string', enum: ['daily', 'interval', 'once'], description: 'daily = 每天（可限定星期几）；interval = 每隔几分钟；once = 只一次' },
      time: { type: 'string', description: 'daily 用：几点，例如 09:00' },
      days: { type: 'array', items: { type: 'number' }, description: 'daily 用：只在星期几（0=日、1=一…6=六）；不填 = 每天' },
      every_minutes: { type: 'number', description: 'interval 用：每隔几分钟（最少 5）' },
      at: { type: 'string', description: 'once 用：日期时间，例如 2026-11-25 09:00（本地时间）' },
      worker: { type: 'string', description: '要叫哪位派员工来做（例如 claude、codex）；不填 = 只是提醒' },
      watch_url: { type: 'string', description: '网页监控（选填）：要盯的网址。填了之后每次时间到，Hub 会自己读网页跟上次比，有变化才把变化交给派员工或提醒，没变化不会叫醒任何人。kind 要用 interval 或 daily' },
      watch_match: { type: 'string', description: '网页监控用：只比较含这些字的行（逗号分开），避免时间、广告之类的杂讯' },
      notify: { type: 'string', description: '不叫派员工时要提醒谁（默认是你自己）' },
      channel: { type: 'string', description: '在哪个频道执行／提醒。默认 #日程（所有日程的结果都在那里）；需要用项目文件夹或交接笔记的工作，填项目的工作频道（结果也会记一份到 #日程）' } } },
    run: async (a) => {
      const s = await api('POST', '/api/schedules', { body: { ...a, every: a.every_minutes, channel: a.channel || '日程', by: me } });
      return `已建立日程 #${s.id}：\n${fmtSchedules([s])}`;
    } },
  // AIs pause or resume schedules; deleting one is left to the human (in the ⏰ panel), like deleting messages.
  { name: 'pause_schedule', description: '停用或重新启用日程（只有用户要求时）。要删除日程请用户在网页的 ⏰ 日程里删。', inputSchema: { type: 'object', required: ['id', 'enabled'], properties: { id: { type: 'number' }, enabled: { type: 'boolean', description: 'false = 停用，true = 重新启用' } } },
    run: async (a) => { const s = await api('POST', '/api/schedules', { body: { id: a.id, enabled: !!a.enabled } }); return `日程 #${s.id}「${s.name}」已${s.enabled ? '重新启用' : '停用'}`; } },
];

const WEEK = '日一二三四五六';
function fmtSchedules(list) {
  if (!list.length) return '(没有日程)';
  const when = (s) => (s.kind === 'daily' ? `${s.days.length ? '每周' + s.days.map((d) => WEEK[d]).join('') : '每天'} ${s.time}` : s.kind === 'interval' ? `每 ${s.every} 分钟` : `一次：${fmtTime(s.at)}`);
  return list.map((s) => `#${s.id} ${s.enabled ? '' : '（停用）'}${s.name} — ${when(s)} · ${s.worker ? '@' + s.worker : '提醒 @' + (s.notify || s.created_by)} 在 #${s.channel}${s.next_run ? ` · 下次 ${fmtTime(s.next_run)}` : ''}${s.watch_url ? `\n    🌐 监控 ${s.watch_url}${s.watch_match ? `（只看「${s.watch_match}」）` : ''}${s.watch_status ? ` · ${s.watch_status}` : ''}` : ''}\n    ${s.prompt.replace(/\n/g, '\n    ')}`).join('\n');
}

// ---------- JSON-RPC over stdio ----------
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notification (e.g. notifications/initialized)
  switch (method) {
    case 'initialize': {
      // Don't join yet: Codex/Claude also start MCP servers for background or merely-opened threads.
      // Only a conversation that actually uses a tool becomes a member.
      let settings;
      try { ({ project, settings } = await api('POST', '/api/sessions/preview', { body: { cwds: CWDS, project: process.env.HUB_PROJECT } })); } catch { /* hub unreachable */ }
      return reply(id, {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-hub', version: '0.3.0' },
        instructions: instructions(settings),
      });
    }
    case 'ping': return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = tools.find((t) => t.name === params?.name);
      if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const first = !joined;
        if (joined) await heartbeat(); // also notices if we were removed or our name was taken
        await ensureJoined();
        const out = await tool.run(params.arguments || {});
        const content = typeof out === 'string' ? [{ type: 'text', text: out }] : out.content; // view_image returns image content
        if (first && tool.name !== 'whoami') content.unshift({ type: 'text', text: `（已加入 Agent Hub，你的名字是「${me}」${project ? `，项目 ${project.name}` : ''}）` });
        return reply(id, { content });
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: `错误：${e.message}` }], isError: true });
      }
    }
    case 'resources/list': return reply(id, { resources: [] });
    case 'prompts/list': return reply(id, { prompts: [] });
    default: return fail(id, -32601, `Method not found: ${method}`);
  }
}

const inflight = new Set();
const rl = readline.createInterface({ input: process.stdin });
// A bridge whose process is stopped (service shutdown, a crashed or killed test host) leaves the member list right
// away, so it isn't mistaken for an online member in the next run. This does not change any tool call.
let exiting = false;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => {
  if (exiting) process.exit(0);
  exiting = true;
  // the member list is in the hub, not here: ask the hub to drop this session while the process is still alive
  const done = () => process.exit(0);
  setTimeout(done, 500).unref();
  (joined ? api('POST', '/api/sessions/leave', { body: { name: me, session_id: SESSION } }) : Promise.resolve()).finally(done);
});
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
  const p = handle(msg).catch((e) => msg.id !== undefined && fail(msg.id, -32603, e.message));
  inflight.add(p); p.finally(() => inflight.delete(p));
});
rl.on('close', async () => {
  await Promise.allSettled([...inflight]);
  if (joined) await api('POST', '/api/sessions/leave', { body: { name: me, session_id: SESSION } }).catch(() => {});
  process.exit(0);
});
setInterval(() => heartbeat(), 30_000).unref();
