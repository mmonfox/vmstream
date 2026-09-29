import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { amfEncode, amfDecode, FlvParser, classifyTag, chunkMessage, ChunkReader, parseIngest, RtmpPublisher, VideoGate } from '../rtmp.js';
import { Relay } from '../relay.js';
import { tool } from '../tools.js';

test('AMF0 round trip', () => {
  const v = ['connect', 1, { app: 'live2', tcUrl: 'rtmp://h/live2', n: 2.5, ok: true, nothing: null }, [1, 'two']];
  assert.deepEqual(amfDecode(amfEncode(...v)), v);
  assert.deepEqual(amfDecode(amfEncode(undefined)), [undefined]);
});

test('chunking and reassembly agree, across chunk sizes and extended timestamps', () => {
  for (const [size, ts] of [[128, 0], [4096, 1234], [4096, 0x1000000 + 5]]) {
    const payload = Buffer.alloc(10000, 7);
    payload[9999] = 1;
    const got = [];
    const r = new ChunkReader((m) => got.push(m));
    r.chunkSize = size;
    const bytes = chunkMessage({ csid: 6, timestamp: ts, type: 9, streamId: 1, payload }, size);
    for (let o = 0; o < bytes.length; o += 333) r.push(bytes.subarray(o, o + 333));
    assert.equal(got.length, 1);
    assert.deepEqual([got[0].type, got[0].streamId, got[0].timestamp], [9, 1, ts]);
    assert.ok(got[0].payload.equals(payload));
  }
});

test('FLV parser splits tags across arbitrary chunk boundaries', () => {
  const tag = (type, ts, data) => {
    const h = Buffer.alloc(11);
    h[0] = type; h.writeUIntBE(data.length, 1, 3); h.writeUIntBE(ts & 0xffffff, 4, 3); h[7] = ts >>> 24;
    const prev = Buffer.alloc(4); prev.writeUInt32BE(11 + data.length);
    return Buffer.concat([h, data, prev]);
  };
  const flv = Buffer.concat([
    Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0]),
    tag(9, 0, Buffer.from([0x17, 0, 0, 0, 0, 1, 2])),
    tag(9, 33, Buffer.from([0x17, 1, 0, 0, 0, 9])),
    tag(8, 40, Buffer.from([0xaf, 1, 5])),
    tag(9, 0x1000001, Buffer.from([0x27, 1, 0, 0, 0])),
  ]);
  const tags = [];
  const p = new FlvParser((t) => tags.push(t));
  for (let o = 0; o < flv.length; o += 5) p.push(flv.subarray(o, o + 5));
  assert.deepEqual(tags.map((t) => [t.type, t.timestamp]), [[9, 0], [9, 33], [8, 40], [9, 0x1000001]]);
  assert.deepEqual(tags.map(classifyTag), [
    { video: true, track: 0, key: true, config: true }, { video: true, track: 0, key: true, config: false },
    { audio: true, track: 0, config: false }, { video: true, track: 0, key: false, config: false },
  ]);
});

test('multitrack tags (Twitch Dual Format) keep their track, and each track restarts on its own keyframe after a drop', () => {
  const mt = (frame, pt, track) => ({ type: 9, timestamp: 0, data: Buffer.from([0x80 | (frame << 4) | 6, pt, ...Buffer.from('avc1'), track, 0, 0, 0, 1]) });
  assert.deepEqual(classifyTag(mt(1, 0, 2)), { video: true, track: 2, key: true, config: true });
  assert.deepEqual(classifyTag(mt(1, 1, 1)), { video: true, track: 1, key: true, config: false });
  assert.deepEqual(classifyTag(mt(2, 1, 3)), { video: true, track: 3, key: false, config: false });

  const g = new VideoGate();
  const f = (track, key) => ({ video: true, track, key, config: false });
  assert.equal(g.pass(f(1, false), 0, 100), false);
  assert.equal(g.pass(f(1, true), 0, 100), true);
  assert.equal(g.pass(f(0, false), 0, 100), true);
  assert.equal(g.pass(f(0, false), 150, 100), false);
  assert.equal(g.pass(f(1, true), 150, 100), false);
  assert.equal(g.pass(f(0, true), 80, 100), false);
  assert.equal(g.pass(f(1, true), 40, 100), false);
  assert.equal(g.pass(f(0, true), 40, 100), true);
  assert.equal(g.pass(f(1, false), 40, 100), false);
  assert.equal(g.pass(f(1, true), 40, 100), true);
  assert.equal(g.pass(f(1, false), 40, 100), true);
});

test('ingest URLs carry no key', () => {
  assert.deepEqual(parseIngest('rtmps://a.rtmps.youtube.com:443/live2'),
    { secure: true, host: 'a.rtmps.youtube.com', port: 443, app: 'live2', tcUrl: 'rtmps://a.rtmps.youtube.com:443/live2' });
  assert.equal(parseIngest('rtmp://live.twitch.tv/app').port, 1935);
});

let ffmpeg, mediamtx;
try { ffmpeg = tool('ffmpeg'); mediamtx = tool('mediamtx'); } catch {}

test('publishes to a real RTMP server (local mediamtx), key only on the wire', { skip: !(ffmpeg && mediamtx) && 'needs ffmpeg and mediamtx (nix-shell)' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-rtmp-'));
  const base = 30000 + (process.pid % 1000) * 10;
  const ports = { rtsp: base, rtmp: base + 1, hls: base + 2, webrtc: base + 3, webrtcUdp: base + 4, api: base + 5 };
  const fake = new Relay({ dir, ports, mediamtx, rtmp: true, extraPublish: ['~^live2/'], name: 'fake-platform' });
  fake.start();
  t.after(async () => { await fake.stop(); await rm(dir, { recursive: true, force: true }); });
  assert.ok(await fake.ready(), 'mediamtx up');

  const key = `test-${process.pid}-k3y`;
  const src = spawn(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30',
    '-re', '-f', 'lavfi', '-i', 'sine=r=48000', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-bf', '0',
    '-c:a', 'aac', '-f', 'flv', 'pipe:1'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const pub = new RtmpPublisher({ url: `rtmp://127.0.0.1:${ports.rtmp}/live2`, key });
  const statuses = [];
  pub.on('status', (s) => statuses.push(s.code));
  const tags = [];
  const parser = new FlvParser((tag) => { if (pub.state === 'publishing') pub.send(tag); else tags.push(tag); });
  src.stdout.on('data', (d) => parser.push(d));
  await pub.connect();
  for (const tag of tags) pub.send(tag);
  assert.ok(statuses.includes('NetStream.Publish.Start'));

  let path = null;
  for (let i = 0; i < 40 && !path?.online; i++) {
    await new Promise((r) => setTimeout(r, 100));
    path = (await fake.api('/v3/paths/list'))?.items.find((p) => p.name === `live2/${key}`);
  }
  assert.ok(path?.online, 'the platform stand-in sees the stream under live2/<key>');
  const [v, a] = path.tracks2;
  assert.deepEqual([v.codec, v.codecProps.width, v.codecProps.height], ['H264', 320, 180]);
  assert.equal(a.codec, 'MPEG-4 Audio');
  assert.ok(pub.stats().frames > 10);
  assert.equal(pub.stats().dropped, 0);
  await once(src, 'close');
  await pub.close();
});

test('push.js keeps its platform session while the relay input restarts, and carries on after', { skip: !(ffmpeg && mediamtx) && 'needs ffmpeg and mediamtx (nix-shell)', timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-hold-'));
  const base = 31000 + (process.pid % 1000) * 10;
  const ports = { rtsp: base, rtmp: base + 1, hls: base + 2, webrtc: base + 3, webrtcUdp: base + 4, api: base + 5 };
  const relay = new Relay({ dir, ports, mediamtx, rtmp: true, extraPublish: ['~^live2/', '~^src$'], name: 'fake-both' });
  relay.start();
  const kids = [];
  t.after(async () => { for (const k of kids) k.kill('SIGKILL'); await relay.stop(); await rm(dir, { recursive: true, force: true }); });
  assert.ok(await relay.ready(), 'mediamtx up');
  const source = (secs) => {
    const p = spawn(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30',
      '-re', '-f', 'lavfi', '-i', 'sine=r=48000', '-t', String(secs), '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-bf', '0',
      '-c:a', 'aac', '-f', 'rtsp', '-rtsp_transport', 'tcp', `rtsp://127.0.0.1:${ports.rtsp}/src`], { stdio: 'ignore' });
    kids.push(p);
    return p;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pathOf = async (name) => (await relay.api('/v3/paths/list'))?.items.find((p) => p.name === name);

  const first = source(5);
  for (let i = 0; i < 40 && !(await pathOf('src'))?.online; i++) await sleep(100);
  const key = `hold-${process.pid}`;
  const push = spawn(process.execPath, [new URL('../push.js', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'pipe'] });
  kids.push(push);
  push.stdin.end(JSON.stringify({ name: 't', input: `rtsp://127.0.0.1:${ports.rtsp}/src`, url: `rtmp://127.0.0.1:${ports.rtmp}/live2`, key, ffmpeg, holdS: 7 }));
  let last = null, said = '', exited = null;
  push.stdout.setEncoding('utf8').on('data', (d) => { for (const l of d.trim().split('\n')) try { last = JSON.parse(l); } catch {} });
  push.stderr.setEncoding('utf8').on('data', (d) => { said += d; });
  push.on('close', (code) => { exited = code; });

  await once(first, 'close');
  const before = last?.frames ?? 0;
  assert.equal(last?.state, 'live', 'live on the first source');
  await sleep(1000);
  assert.equal(exited, null, 'still running with its input gone');
  assert.equal(last.holding, true);
  const second = source(4);
  await once(second, 'close');
  await sleep(500);
  assert.equal(exited, null, 'never reconnected');
  assert.equal(last.inputGaps, 1);
  assert.equal(last.holding, false);
  assert.ok(last.frames > before + 60, `frames went on after the gap (${before} -> ${last.frames})`);
  assert.match(said, /holding the session/);
  assert.match(said, /input is back after/);
  assert.ok(!said.includes(key), 'no key in what it says');
  for (let i = 0; i < 200 && exited === null; i++) await sleep(100);
  assert.equal(exited, 1);
  assert.match(said, /stayed gone for 7 s/);
});
