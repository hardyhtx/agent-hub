// Stand-in for `claude -p` / `codex exec` in dispatcher tests: answers instantly, no usage spent.
// A prompt containing SIMULATE_LIMIT fails like a usage-limit error, after the session has started.
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', async () => {
  const who = /「([^」]+)」/.exec(input)?.[1] || '?';
  const args = process.argv.slice(2);
  const after = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const codex = args[0] === 'exec';
  const agy = args.includes('-p=') && args.includes('stream-json');
  if (agy) { try { input = JSON.parse(input.trim().split(/\r?\n/)[0]).message.content; } catch { /* keep raw */ } }
  const resumed = codex ? args[1] === 'resume' : args.includes('--resume') || args.includes('--conversation');
  const ch = /(?:频道|频道)：#(\S+)/.exec(input)?.[1] || 'x'; // one fake session per worker + channel, like the real CLIs
  const session = agy ? (after('--conversation') || `fake-${who}-${ch}`) : codex ? (resumed ? args[2] : `fake-${who}-${ch}`) : (after('--resume') || after('--session-id') || `fake-${who}-${ch}`);
  if (input.includes('SIMULATE_SLOW')) await new Promise((r) => setTimeout(r, 4000)); // a job that takes a while
  if (input.includes('SIMULATE_LINGER')) { // answers, then keeps running with a child holding the output open (a dev server it started)
    const { spawn } = await import('node:child_process');
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    setTimeout(() => {}, 120000);
  }
  // SIMULATE_LIMIT_ONCE: only the first run hits the limit (a later run still sees the word in the channel history)
  let limit = input.includes('SIMULATE_LIMIT');
  if (input.includes('SIMULATE_LIMIT_ONCE') && process.env.FAKE_HOME) {
    const fs = await import('node:fs'); const path = await import('node:path');
    // One mark per FAKE_HOME (i.e. per test run), not per channel: the resumed prompt does not always carry the
    // channel line, so a channel-keyed mark was re-created on every auto-continue and never stopped limiting.
    const mark = path.join(process.env.FAKE_HOME, 'limit-once');
    if (fs.existsSync(mark)) limit = false; else { fs.mkdirSync(process.env.FAKE_HOME, { recursive: true }); fs.writeFileSync(mark, '1'); }
  }
  const noSession = input.includes('SIMULATE_NO_SESSION'); // fails before a conversation exists
  if (input.includes('SIMULATE_BAD_MODEL')) { console.log(JSON.stringify({ type: 'result', is_error: true, result: "There's an issue with the selected model (opus-5.5). It may not exist or you may not have access to it.", session_id: after('--session-id') })); return; }
  const soon = input.includes('SIMULATE_LIMIT_SOON'); // limit that resets right away
  const notes = [...input.matchAll(/(?:笔记|笔记)#(\d+)/g)].map((m) => m[1]);
  const pong = input.includes('PING-PONG') ? ` @${who === 'claude' ? 'codex' : 'claude'} 换你 PING-PONG` : ''; // workers that keep @-ing each other
  const silent = input.includes('SIMULATE_SILENT') ? (input.includes('SIMULATE_SILENT_EMPTY') ? '' : '[不回复]') : null; // nothing to say
  // The hub's prompt copy was simplified on 2026-12-11; accept both spellings so the fake CLI keeps working
  // whichever variant buildPrompt emits.
  const has = (...alts) => alts.some((s) => input.includes(s));
  // SHOW_REPORT_RULE → answer which report-channel rules the prompt carried
  const rules = input.includes('SHOW_REPORT_RULE') ? `RULES:${has('只用来报告成果', '只用来报告成果') ? 'report' : '-'}:${has('你现在是在成果频道被叫来的', '你现在是在成果频道被叫来的') ? 'here' : '-'}` : null;
  // SHOW_SELF_SCHEDULE → may it set its own reminders, and in which channel?
  const selfSched = input.includes('SHOW_SELF_SCHEDULE') ? `SELF:${/(?:这个项目允许你自己挂提醒|这个项目允许你自己挂提醒)[\s\S]*?channel 填「([^」]+)」/.exec(input)?.[1] || '-'}` : null;
  const persona = input.includes('SHOW_PERSONA') ? `PERSONA:${input.includes('PERSONA_MARK_42') ? 'yes' : 'no'}` : null; // was the worker's persona in the prompt?
  const allowed = input.includes('SHOW_ALLOWED') ? `ALLOWED:${after('--allowedTools') || '-'}:${has('可以直接用 WebFetch 读这些网站', '可以直接用 WebFetch 读这些网站') ? 'told' : '-'}` : null; // which sites may it read?
  // SHOW_COMPACT → where the hub told the CLI to compact
  const compactArg = args.map((a, i) => (args[i - 1] === '-c' && a.startsWith('model_auto_compact_token_limit=') ? a.split('=')[1] : null)).find(Boolean);
  const compact = input.includes('SHOW_COMPACT') ? `COMPACT_AT:${(agy ? process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE : codex ? compactArg : process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) || '-'}` : null;
  const text = compact ?? allowed ?? selfSched ?? persona ?? rules ?? silent ?? `fake reply from ${who}${resumed ? ` (resumed ${session})` : ''}${notes.length ? ` NOTES:${[...new Set(notes)].join(',')}` : ''}${pong}`;
  // USE<n> → write a transcript (same format as the real CLIs) saying n% of a 1000-token window is used;
  // COMPACT → also record an auto-compaction. Goes under FAKE_HOME, which the test hub reads instead of ~.
  const use = [...input.matchAll(/USE(\d+)/g)].at(-1)?.[1];
  if (use && process.env.FAKE_HOME) {
    const fs = await import('node:fs'); const path = await import('node:path');
    const dir = codex ? path.join(process.env.FAKE_HOME, '.codex', 'sessions', '2026', '11', '13') : path.join(process.env.FAKE_HOME, '.claude', 'projects', 'fake');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, codex ? `rollout-fake-${session}.jsonl` : `${session}.jsonl`);
    const lines = [];
    if (input.includes('COMPACT') && !input.includes('SHOW_COMPACT')) lines.push(codex ? { type: 'compacted', payload: {} } : { type: 'system', subtype: 'compact_boundary' });
    lines.push(codex
      ? { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: Number(use) * 10 }, model_context_window: 1000 } } }
      : { type: 'assistant', message: { usage: { input_tokens: Number(use) * 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  if (agy) {
    const shown = input.includes('SHOW_AGY') ? `AGY:${after('--mode') || 'skip'}:${/mcp\(agent-hub/.test(after('--settings') || '') ? 'hubtools' : '-'}:${process.env.AGENT_NAME}:${process.env.HUB_WORKER}` : null;
    if (!(limit && noSession)) console.log(JSON.stringify({ event: 'init', conversation_id: session, init: { tools: [] } }));
    if (input.includes('COMPACT') && !input.includes('SHOW_COMPACT')) console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: session, step_type: 'checkpoint', state: 'DONE', usage: { input_tokens: 9999, output_tokens: 999 } } }));
    if (use) console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: session, step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 5, cache_read_tokens: Number(use) * 10 - 10, output_tokens: 5 } } }));
    console.log(JSON.stringify({ event: 'result', result: limit
      ? { conversation_id: noSession ? undefined : session, status: 'ERROR', response: '', error: soon ? 'RESOURCE_EXHAUSTED: quota exceeded. Try again in 0 minutes.' : 'RESOURCE_EXHAUSTED: quota exceeded. Try again at 3:00 AM.' }
      : { conversation_id: session, status: 'SUCCESS', response: shown ?? text } }));
    process.exitCode = limit ? 1 : 0;
    return;
  }
  if (codex) {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
    if (input.includes('SIMULATE_LIMIT_MIDWAY')) { // a progress message first, then the limit (how Codex really does it)
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'MIDWAY_PROGRESS 我先做一半' } }));
      const msg = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 27th, 2099 2:38 AM.';
      console.log(JSON.stringify({ type: 'error', message: msg }));
      console.log(JSON.stringify({ type: 'turn.failed', error: { message: msg } }));
      process.exitCode = 1; return;
    }
    if (input.includes('SIMULATE_RETRY_OK')) console.log(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' })); // a hiccup in a turn that still finishes
    if (limit) console.log(JSON.stringify({ type: 'error', message: soon ? "You've hit your usage limit. Try again in 0 minutes." : "You've hit your usage limit. Try again at 3:00 AM." }));
    else { console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })); console.log(JSON.stringify({ type: 'turn.completed', usage: {} })); }
    process.exitCode = limit ? 1 : 0;
  } else {
    // on --resume, a notification left from the last run (a background command) comes out first as an empty result
    if (input.includes('SIMULATE_LINGER')) console.log(JSON.stringify({ type: 'result', is_error: false, result: '', num_turns: 0, session_id: session }));
    console.log(JSON.stringify(limit
      ? { type: 'result', is_error: true, result: input.includes('SIMULATE_LIMIT_5H') ? "You've hit your 5-hour limit · resets 3am (Asia/Taipei)" : soon ? 'Claude AI usage limit reached · try again in 0 minutes' : 'Claude AI usage limit reached · resets 3am', session_id: session }
      : { type: 'result', is_error: false, result: text, session_id: session, modelUsage: { fake: { contextWindow: 1000 } } }));
    // Claude Code runs another turn by itself when a background command ends; that turn's result is not the answer
    if (input.includes('SIMULATE_LINGER')) console.log(JSON.stringify({ type: 'result', is_error: false, result: '[不回复]', session_id: session }));
  }
});
