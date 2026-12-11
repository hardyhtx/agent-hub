// Acceptance test for the reserved allAI group rule: all non-human members join, humans and system never do,
// and AI members created after the rule still match.   node test/all-ai-role.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startHub, stopHub } from './harness.js';

const hub = await startHub();
const base = process.env.HUB_URL;
async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-Hub-Client': 'qa-all-ai' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${data?.error || ''}`);
  return data;
}
const heartbeat = (name, kind, session_id) => api('POST', '/api/agents/heartbeat', { name, kind, session_id });
const rolesOf = async (name) => (await api('GET', '/api/agents')).find((a) => a.name === name)?.roles || [];

try {
  await heartbeat('qa-human', 'human');
  await heartbeat('qa-claude', 'agent', 'qa-all-ai-claude');
  const role = await api('POST', '/api/roles', { name: 'qa-all-ai', color: '#5865f2', members: ['@allai'] });
  assert.deepEqual(role.members, ['@allai'], 'the reserved rule is stored as a membership rule');

  assert.ok((await rolesOf('qa-claude')).includes('qa-all-ai'), 'an existing AI member joins');
  assert.ok(!(await rolesOf('qa-human')).includes('qa-all-ai'), 'a human member stays out');

  await heartbeat('qa-later', 'agent', 'qa-all-ai-later');
  assert.ok((await rolesOf('qa-later')).includes('qa-all-ai'), 'a new AI member joins automatically');
  assert.ok(!(await rolesOf('system')).includes('qa-all-ai'), 'system stays out');

  const agents = await api('GET', '/api/agents');
  assert.equal(agents.find((a) => a.name === 'qa-human').kind, 'human');
  console.log('✓ allAI: all non-human members join, humans/system excluded, future AI covered');
} finally {
  if (hub) {
    stopHub();
    try { fs.rmSync(process.env.HUB_DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows may keep hub.db briefly */ }
  }
}
