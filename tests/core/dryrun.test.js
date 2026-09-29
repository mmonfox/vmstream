import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const BIN = join(ROOT, 'bin', 'vmstream');
const RUN = join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`, 'vmstream');
const why = !process.env.VMSTREAM_E2E ? 'set VMSTREAM_E2E=1 to run (GPU, about half a minute)' : !existsSync('/dev/dri/renderD128') ? 'no GPU render node' : false;

const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 90_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

function frame() {
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', 'rtsp://127.0.0.1:8654/dryrun/watch',
    '-frames:v', '1', '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 20, timeout: 20_000 });
  return r.status === 0 && r.stdout.length === 64 * 36 * 3 ? r.stdout : null;
}
const px = (f, x, y) => [...f.subarray((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)];

async function hostRun(texts) {
  const info = JSON.parse(readFileSync(join(RUN, 'core.json'), 'utf8'));
  const ws = new WebSocket(info.host.replace('http', 'ws').replace('/host?', '/ws?'));
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  for (const text of texts) {
    ws.send(JSON.stringify({ t: 'run', vm: 1, text }));
    await sleep(1500);
  }
  ws.close();
}

test('dry run: stage -> renderer -> NVENC -> relay -> local stand-in, driven from the host console', { skip: why, timeout: 240_000 }, async (t) => {
  assert.equal(run('status').stdout.includes('active since'), false, 'nothing running before');
  t.after(() => run('stop'));
  const started = run('dry-run', '--fake-guests');
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /host console +http:\/\/127\.0\.0\.1:8080\/host\?t=/);
  assert.match(started.stdout, /guests +templeos, android \(fake\)/);

  await until('the stand-in receives the stream', () => /dryrun +UP/.test(run('status').stdout));
  const status = run('status').stdout;
  assert.match(status, /renderer +ready, page ok/);
  assert.match(status, /profile main +live/);

  const before = await until('a frame', () => frame(), 30_000);
  assert.ok(px(before, 52, 8)[2] < 80, 'one VM: the right of the stage is the dark rail');
  await hostRun(['!join 2', '!os android', '!drag 50 50 600 400']);
  const after = await until('VM2 on the stream', () => { const f = frame(); return f && px(f, 52, 8)[2] > 110 && f; }, 30_000);
  const [r, g, b] = px(after, 52, 8);
  assert.ok(b > r + 50 && b > g + 50, `VM2's blue desktop is on the stream: ${[r, g, b]}`);

  const t0 = Date.now();
  const stopped = run('stop');
  assert.equal(stopped.status, 0);
  assert.ok(Date.now() - t0 < 30_000, `stop took ${Math.round((Date.now() - t0) / 1000)} s`);
  assert.ok(!existsSync(join(RUN, 'core.json')), 'core cleans up');
  assert.match(run('status').stdout, /vmstream-core +inactive/);
});
