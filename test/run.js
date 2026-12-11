// npm test: one throwaway hub for smoke + dispatch, stopped when both finish.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, stopHub } from './harness.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hub = await startHub();
// startHub() returns null when an outer HUB_URL was reused; a spawned hub carries HUB_PID.
const owned = !!hub;
const run = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(ROOT, 'test', file)], { env: process.env, stdio: 'inherit' });
  child.on('exit', (code, signal) => resolve(signal ? 1 : code ?? 1));
});
let code = 0;
try {
  for (const file of ['smoke.js', 'dispatch.js', 'all-ai-role.js']) {
    code = await run(file);
    if (code) break;
  }
} finally {
  if (owned) {
    stopHub();
    try { fs.rmSync(process.env.HUB_DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows may still hold hub.db; the owner can delete it */ }
  }
}
process.exitCode = code;
