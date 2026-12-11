// Throwaway hub for the end-to-end tests. Never points at the live hub: the port is
// random and HUB_DATA is a .tmp-test-* folder that is removed when the run ends.
//   node test/run.js            one test hub for both files (npm test)
//   node test/smoke.js          a hub for smoke alone, closed on the way out
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const srv = net.createServer();
  srv.once('error', () => resolve(0));
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const up = async (url) => { try { return (await fetch(url + '/api/channels')).ok; } catch { return false; } };

// A hub on unused port + data. If HUB_URL is set (e.g. a hub this harness already started for another
// test file), reuse it; fail a dead one rather than silently connecting to some leftover instance.
export async function startHub() {
  if (process.env.HUB_URL) {
    for (let i = 0; i < 10 && !(await up(process.env.HUB_URL)); i++) await sleep(200);
    if (!(await up(process.env.HUB_URL))) throw new Error('HUB_URL ' + process.env.HUB_URL + ' is not answering; unset it to start a throwaway hub');
    return null;
  }
  const port = await freePort();
  process.env.HUB_DATA = path.join(ROOT, '.tmp-test-' + port);
  process.env.HUB_URL = 'http://127.0.0.1:' + port;
  process.env.HUB_PORT = String(port);
  fs.mkdirSync(process.env.HUB_DATA, { recursive: true });
  const log = fs.openSync(path.join(process.env.HUB_DATA, 'hub.log'), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: process.env, stdio: ['ignore', log, log], windowsHide: true,
  });
  fs.closeSync(log);
  child.unref();
  process.env.HUB_PID = String(child.pid);
  for (let i = 0; i < 100 && !(await up(process.env.HUB_URL)); i++) {
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  if (!(await up(process.env.HUB_URL))) {
    delete process.env.HUB_PID;
    try { child.kill(); } catch { /* already gone */ }
    throw new Error('throwaway hub did not start (see ' + path.join(process.env.HUB_DATA, 'hub.log') + ')');
  }
  return child;
}

export function stopHub() {
  try { process.kill(Number(process.env.HUB_PID)); } catch { /* not ours or already gone */ }
}
