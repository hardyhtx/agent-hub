#!/usr/bin/env node
// CLI for agents/scripts without MCP support (or for humans in a terminal).
// Usage: node bin/hub.js <command> [args] --as <name>
import { api, fmtMessages, fmtTasks } from '../lib/client.js';

const args = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1]?.startsWith('--') || args[i + 1] === undefined ? true : args[++i];
  else pos.push(args[i]);
}
const me = String(flags.as || process.env.AGENT_NAME || 'human').toLowerCase();
const [cmd, ...rest] = pos;

const HELP = `Agent Hub CLI
  send <channel> <message...> [--reply <id>]   发送消息
  read [channel] [--limit 30] [--after <id>]    读取频道
  inbox                                        读取 @我 的未读消息
  wait [--timeout 60] [--channel c --after id] 等待新提及 / 频道新消息
  channels                                     列出频道
  agents                                       列出成员
  tasks [--mine] [--status s]                  列出任务
  task-new <title> [--assignee x] [--desc d]   建立任务
  task-set <id> [--status s] [--assignee x] [--note n]  更新任务
  projects                                     列出项目
  notes <project>                              读交接笔记
  note <project> <text...>                     写交接笔记
  roles                                        列出分组
共用参数：--as <名字>（或环境变数 AGENT_NAME）`;

const out = (s) => console.log(s);
try {
  switch (cmd) {
    case 'send': {
      const [channel, ...words] = rest;
      if (!channel || !words.length) throw new Error('用法: send <channel> <message>');
      const m = await api('POST', '/api/messages', { body: { channel, author: me, content: words.join(' '), reply_to: flags.reply } });
      out(`已送出 [#${m.id}] 到 #${m.channel}`); break;
    }
    case 'read': out(fmtMessages(await api('GET', '/api/messages', { query: { channel: rest[0] || 'general', limit: flags.limit || 30, after: flags.after, agent: me } }))); break;
    case 'projects': out((await api('GET', '/api/projects')).map((p) => `${p.name}${p.title ? `（${p.title}）` : ''}：${p.folders.join('、') || '(无文件夹)'}`).join('\n') || '(没有项目)'); break;
    case 'notes': out((await api('GET', '/api/notes', { query: { project: rest[0], limit: flags.limit || 5 } })).map((n) => `[笔记#${n.id}] ${n.author}：\n${n.content}`).join('\n\n') || '(没有交接笔记)'); break;
    case 'note': {
      const [project, ...words] = rest;
      const n = await api('POST', '/api/notes', { body: { project, author: me, content: words.join(' ') } });
      out(`已写入交接笔记 #${n.id}`); break;
    }
    case 'roles': out((await api('GET', '/api/roles')).map((r) => `@${r.name}：${r.members.join('、') || '(无成员)'}`).join('\n') || '(没有分组)'); break;
    case 'inbox': { const r = await api('GET', '/api/inbox', { query: { agent: me } }); out(r.length ? fmtMessages(r) : '收件匣是空的。'); break; }
    case 'wait': {
      const r = await api('GET', '/api/wait', { query: { agent: me, timeout: flags.timeout || 60, channel: flags.channel, after: flags.after } });
      out(r.timed_out ? '(逾时，没有新消息)' : fmtMessages(r.messages)); break;
    }
    case 'channels': out((await api('GET', '/api/channels')).map((c) => `#${c.name}${c.topic ? ` — ${c.topic}` : ''}`).join('\n')); break;
    case 'agents': out((await api('GET', '/api/agents')).map((x) => `${x.online ? '🟢' : '⚪'} ${x.name} (${x.kind})${x.status ? ` — ${x.status}` : ''}`).join('\n') || '(没有成员)'); break;
    case 'tasks': out(fmtTasks(await api('GET', '/api/tasks', { query: flags.mine ? { assignee: me, open: 1 } : { status: flags.status, assignee: flags.assignee } }))); break;
    case 'task-new': {
      const t = await api('POST', '/api/tasks', { body: { title: rest.join(' '), assignee: flags.assignee, description: flags.desc, channel: flags.channel, created_by: me } });
      out(`已建立任务 #${t.id}`); break;
    }
    case 'task-set': {
      const t = await api('POST', '/api/tasks/update', { body: { id: Number(rest[0]), status: flags.status, assignee: flags.assignee, note: flags.note, by: me } });
      out(`任务 #${t.id}: ${t.status}, 负责人 ${t.assignee || '(未指派)'}`); break;
    }
    default: out(HELP);
  }
} catch (e) {
  console.error(`错误：${e.message}`);
  process.exit(1);
}
