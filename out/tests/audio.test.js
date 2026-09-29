import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { openSync, writeSync, closeSync, rmSync, constants as C } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AudioPump, fifoOf, mixPath } from '../audio.js';
import { audioInput } from '../encoder.js';

const RATE = 48000, FRAME = 4;
const tone = (frames, v = 1000) => { const b = Buffer.alloc(frames * FRAME); for (let i = 0; i < frames; i++) { b.writeInt16LE(v, i * 4); b.writeInt16LE(v / 2, i * 4 + 2); } return b; };
const peak = (b) => { let p = 0; for (let i = 0; i + 1 < b.length; i += 2) p = Math.max(p, Math.abs(b.readInt16LE(i))); return p; };

async function rig(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-pump-'));
  const fifo = join(dir, 'mix.pcm');
  const pump = new AudioPump({ socketPath: join(dir, 'audio.sock') });
  t.after(async () => { await pump.stop(); await rm(dir, { recursive: true, force: true }); });
  return { dir, fifo, pump };
}

async function listen(path) {
  const c = net.connect(path);
  const got = { bytes: 0, chunks: [] };
  c.on('data', (b) => { got.bytes += b.length; got.chunks.push(b); });
  await new Promise((ok, no) => { c.once('connect', ok); c.once('error', no); });
  got.all = () => Buffer.concat(got.chunks);
  got.close = () => c.destroy();
  return got;
}

test('sources: mix is core\'s FIFO under the runtime dir; fifo: names any', () => {
  assert.equal(mixPath({ XDG_RUNTIME_DIR: '/run/user/5' }), '/run/user/5/vmstream/audio/mix.pcm');
  assert.equal(fifoOf('mix', { XDG_RUNTIME_DIR: '/run/user/5' }), '/run/user/5/vmstream/audio/mix.pcm');
  assert.equal(fifoOf('fifo:/a/b.pcm'), '/a/b.pcm');
  assert.equal(fifoOf('silence'), null);
  assert.equal(fifoOf('pulse:x'), null);
});

test('with no FIFO at all (core not running), a steady stream of silence at the real rate', async (t) => {
  const { fifo, pump } = await rig(t);
  await pump.start(fifo);
  assert.equal(pump.connected, false);
  const got = await listen(pump.socketPath);
  await sleep(500);
  got.close();
  const want = RATE * FRAME * 0.5;
  assert.ok(got.bytes > want * 0.8 && got.bytes < want * 1.2, `about 500 ms of sound, got ${got.bytes} bytes`);
  assert.equal(got.bytes % FRAME, 0);
  assert.equal(peak(got.all()), 0);
});

test("core's sound comes through; core never blocks, and a FIFO made anew is found again", async (t) => {
  const { fifo, pump } = await rig(t);
  execFileSync('mkfifo', ['-m', '600', fifo]);
  await pump.start(fifo);
  assert.equal(pump.connected, true);
  let w = openSync(fifo, C.O_WRONLY | C.O_NONBLOCK);
  const got = await listen(pump.socketPath);
  for (let i = 0; i < 15; i++) { writeSync(w, tone(960)); await sleep(20); }
  await sleep(150);
  const heard = got.all();
  assert.ok(peak(heard) === 1000, `the tone arrived: peak ${peak(heard)}`);
  for (let i = 0; i + 3 < heard.length; i += 4) {
    const l = heard.readInt16LE(i), r = heard.readInt16LE(i + 2);
    assert.ok(l === 2 * r, `frame ${i / 4}: ${l} ${r}`);
  }

  closeSync(w);
  const before = got.bytes;
  await sleep(300);
  const quiet = got.all().subarray(before);
  assert.ok(quiet.length > RATE * FRAME * 0.2, 'still streaming');
  assert.equal(peak(quiet.subarray(RATE * FRAME * 0.1)), 0, 'silence once the last of the sound is out');

  await pump.stop();
  w = openSync(fifo, C.O_RDWR | C.O_NONBLOCK);
  let full = false;
  for (let i = 0; i < 100 && !full; i++) { try { writeSync(w, tone(960)); } catch (e) { full = e.code === 'EAGAIN'; } }
  assert.ok(full, 'a full pipe says EAGAIN instead of waiting');
  closeSync(w);

  const pump2 = new AudioPump({ socketPath: pump.socketPath });
  t.after(() => pump2.stop());
  await pump2.start(fifo);
  rmSync(fifo);
  execFileSync('mkfifo', ['-m', '600', fifo]);
  await sleep(1200);
  assert.equal(pump2.connected, true);
  const got2 = await listen(pump2.socketPath);
  const w2 = openSync(fifo, C.O_WRONLY | C.O_NONBLOCK);
  for (let i = 0; i < 10; i++) { writeSync(w2, tone(960, 2000)); await sleep(20); }
  await sleep(150);
  closeSync(w2);
  got2.close();
  assert.equal(peak(got2.all()), 2000, 'the new FIFO is heard');
});

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('ffmpeg reading it as the encoder does keeps real time with no core at all, and hears core when it writes', { skip: !hasFfmpeg && 'needs ffmpeg', timeout: 20_000 }, async (t) => {
  const { fifo, pump } = await rig(t);
  await pump.start(fifo);
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', ...audioInput({ source: 'mix', sampleRate: RATE, channels: 2 }, pump.socketPath),
    '-t', '3', '-f', 's16le', 'pipe:1'];
  const t0 = performance.now();
  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const out = [];
  let err = '';
  ff.stdout.on('data', (b) => out.push(b));
  ff.stderr.on('data', (b) => { err += b; });
  await sleep(1000);
  execFileSync('mkfifo', ['-m', '600', fifo]);
  await sleep(1200);
  const w = openSync(fifo, C.O_WRONLY | C.O_NONBLOCK);
  t.after(() => closeSync(w));
  for (let i = 0; i < 15; i++) { try { writeSync(w, tone(960, 3000)); } catch {} await sleep(20); }
  const code = await new Promise((ok) => ff.on('close', ok));
  const ms = performance.now() - t0;
  assert.equal(code, 0, err);
  const pcm = Buffer.concat(out);
  assert.equal(pcm.length, 3 * RATE * FRAME, '3 s of sound');
  assert.ok(ms > 2800 && ms < 5000, `in real time: ${Math.round(ms)} ms`);
  assert.equal(peak(pcm.subarray(0, RATE * FRAME)), 0, 'silence before core');
  assert.equal(peak(pcm.subarray(RATE * FRAME * 1.5)), 3000, 'then the tone core played');
});
