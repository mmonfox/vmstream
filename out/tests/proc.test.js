import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Supervised, backoffDelay, redact, progressParser, shq } from '../proc.js';

const SH = '/run/current-system/sw/bin/sh';
const env = { PATH: '/run/current-system/sw/bin' };
const fast = { firstMs: 20, maxMs: 200, factor: 2, resetAfterMs: 10000 };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('backoff doubles up to its cap', () => {
  const b = { firstMs: 1000, maxMs: 30000, factor: 2 };
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, b)), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
});

test('redact scrubs secrets and anything key-like in URLs', () => {
  assert.equal(redact('publish refused for abcd-1234-efgh', ['abcd-1234-efgh']), 'publish refused for [redacted]');
  assert.equal(redact('rtmp://a.rtmp.youtube.com/live2/abcd-1234'), 'rtmp://a.rtmp.youtube.com/live2/[redacted]');
  assert.equal(redact('rtsp://h/p?user=x&pass=hunter2'), 'rtsp://h/p?user=x&pass=[redacted]');
  assert.equal(redact('nothing here'), 'nothing here');
});

test('shq quotes anything for sh', () => {
  assert.equal(shq("it's"), `'it'\\''s'`);
});

test('progressParser groups ffmpeg -progress blocks', () => {
  const got = [];
  const p = progressParser((b) => got.push(b));
  for (const l of ['frame=10', 'fps=60.0', 'progress=continue', 'frame=20', 'progress=end']) p(l);
  assert.deepEqual(got, [{ frame: '10', fps: '60.0', progress: 'continue' }, { frame: '20', progress: 'end' }]);
});

test('a process that dies is restarted with backoff; stop() ends it for good', async () => {
  let starts = 0;
  const s = new Supervised('crashy', () => { starts++; return { argv: [SH, '-c', 'echo boom >&2; exit 3'], env }; }, { backoff: fast });
  s.start();
  while (starts < 3) await once(s, 'exit');
  assert.equal(s.restarts >= 2, true);
  assert.match(s.lastError, /exited 3: boom/);
  await s.stop();
  const n = starts;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(starts, n, 'no restart after stop');
  assert.equal(s.state, 'stopped');
});

test('secrets go in on stdin, not argv or env, and are scrubbed from the log', async () => {
  const secret = 'live_123456789_ABCDEFsecret';
  const s = new Supervised('stdin', () => ({
    argv: [SH, '-c', 'read k; echo "got $k" >&2; sleep 5'], env, stdin: `${secret}\n`, secrets: [secret],
  }), { backoff: fast });
  s.start();
  await once(s, 'stderr');
  assert.deepEqual(s.log, ['got [redacted]']);
  const pid = s.pid;
  const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  const environ = readFileSync(`/proc/${pid}/environ`, 'utf8');
  assert.ok(!cmdline.includes(secret) && !environ.includes(secret));
  assert.ok(!environ.includes('WAYLAND_DISPLAY'), 'no desktop session leaks into children');
  await s.stop();
  assert.equal(alive(pid), false);
});

test('stop() takes down the whole process group, grandchildren included', async () => {
  const s = new Supervised('group', () => ({ argv: [SH, '-c', 'sleep 30 & echo $! >&2; wait'], env }), { backoff: fast });
  s.start();
  const [line] = await once(s, 'stderr');
  const grandchild = Number(line);
  assert.ok(alive(grandchild));
  await s.stop();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(grandchild), false);
});

test('children die with us even when we are killed hard (setpriv --pdeathsig)', async () => {
  const procUrl = new URL('../proc.js', import.meta.url).href;
  const script = `import { Supervised } from '${procUrl}';
    const s = new Supervised('orphan', () => ({ argv: ['${SH}', '-c', 'sleep 30; true'], env: { PATH: '${env.PATH}' } }));
    s.on('spawn', (pid) => console.log(pid));
    s.start();`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [data] = await once(parent.stdout, 'data');
  const pid = Number(String(data).trim());
  assert.ok(alive(pid));
  parent.kill('SIGKILL');
  await once(parent, 'close');
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(pid), false);
});

test('kick() skips a pending backoff', async () => {
  let starts = 0;
  const s = new Supervised('kick', () => { starts++; return { argv: [SH, '-c', 'exit 1'], env }; }, { backoff: { ...fast, firstMs: 60000 } });
  s.start();
  await once(s, 'exit');
  assert.equal(s.state, 'backoff');
  s.kick();
  await once(s, 'exit');
  assert.equal(starts, 2);
  await s.stop();
});
