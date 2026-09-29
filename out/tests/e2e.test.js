import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import { Out } from '../index.js';
import { Relay } from '../relay.js';
import { tool } from '../tools.js';
import { recordAndRead } from '../framecheck.js';

const PAGE = new URL('../test-page/index.html', import.meta.url).href;
let why = null;
if (!process.env.VMSTREAM_E2E) why = 'set VMSTREAM_E2E=1 to run (GPU, about two minutes)';
else {
  try { for (const t of ['ffmpeg', 'mediamtx', 'sway', 'chromium', 'wf-recorder']) tool(t); } catch (e) { why = e.message; }
  if (!existsSync('/dev/dri/renderD128')) why = 'no GPU render node';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeoutMs = 60000, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function allCmdlines() {
  const out = [];
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try { out.push(await readFile(`/proc/${pid}/cmdline`, 'utf8')); } catch {}
  }
  return out.join('\n');
}

function outputsJs({ relay, fakeRtmp, stagePort, youtube, twitch, twitchKey = 'fake-twitch' }) {
  return `export default {
  stage: { url: 'http://127.0.0.1:${stagePort}/', width: 2560, height: 1440, fps: 60 },
  audio: { source: 'tone' },
  relay: ${JSON.stringify(relay)},
  profiles: {
    main: { codec: 'h264', width: 2560, height: 1440, fps: 60, bitrate: '20M', bufsize: '40M', keyframeS: 2, preset: 'p5', bframes: 0, audioBitrate: '160k' },
    twitch1080: { from: 'main', codec: 'h264', width: 1920, height: 1080, fps: 60, bitrate: '6M', bufsize: '12M', keyframeS: 2, preset: 'p5', bframes: 0, audioBitrate: '160k' },
  },
  destinations: {
    youtube: { enabled: ${youtube}, profile: 'main', url: 'rtmp://127.0.0.1:${fakeRtmp}/live2', key: 'fake-youtube' },
    ${twitch === null ? '' : `twitch: { enabled: ${twitch}, profile: 'twitch1080', url: 'rtmp://127.0.0.1:${fakeRtmp}/app', key: '${twitchKey}' },`}
  },
};
`;
}

test('stage page -> NVENC -> relay -> RTMP stand-in for YouTube, with hot-reloaded outputs', { skip: why ?? false, timeout: 300000 }, async (t) => {
  const base = 40000 + (process.pid % 500) * 20;
  const relayPorts = { rtsp: base, rtmp: base + 1, hls: base + 2, webrtc: base + 3, webrtcUdp: base + 4, api: base + 5 };
  const fakePorts = { rtsp: base + 10, rtmp: base + 11, hls: base + 12, webrtc: base + 13, webrtcUdp: base + 14, api: base + 15 };
  const root = await mkdtemp(join(process.env.XDG_RUNTIME_DIR ?? '/tmp', 'vmstream-e2e-'));
  const keysDir = join(root, 'keys');
  await mkdir(keysDir, { mode: 0o700 });
  const keys = { 'fake-youtube': `yt-${process.pid}-aaaa-bbbb-cccc`, 'fake-twitch': `live_${process.pid}_twitchfakekey` };
  for (const [n, k] of Object.entries(keys)) { await writeFile(join(keysDir, n), `${k}\n`); await chmod(join(keysDir, n), 0o600); }
  const configFile = join(root, 'outputs.js');
  const stagePort = base + 19;
  const write = (o) => writeFile(configFile, outputsJs({ relay: relayPorts, fakeRtmp: fakePorts.rtmp, stagePort, ...o }));
  await write({ youtube: true, twitch: false });

  const fake = new Relay({ dir: join(root, 'fake'), ports: fakePorts, mediamtx: tool('mediamtx'), rtmp: true, extraPublish: ['~^(live2|app)/'], name: 'fake-platform' });
  fake.start();
  const logs = [];
  const out = new Out({ configFile, runtimeDir: join(root, 'run'), keysDir, log: (m) => logs.push(m) });
  const page = await readFile(new URL(PAGE));
  const stage = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
  t.after(async () => {
    await out.stop().catch(() => {});
    stage.close();
    await fake.stop();
    await rm(root, { recursive: true, force: true });
  });
  assert.ok(await fake.ready(), 'stand-in platform up');
  await out.start();

  await until('renderer up on the holding card', async () => { const r = (await out.status()).renderer; return r.ready && !r.pageOk; }, 60000);
  await new Promise((r) => stage.listen(stagePort, '127.0.0.1', r));
  await until('stage page loaded', async () => (await out.status()).renderer.pageOk, 20000);

  const status = () => out.status();
  const fakePath = async (name) => (await fake.api('/v3/paths/list'))?.items.find((p) => p.name === name && p.online);
  const ytPath = `live2/${keys['fake-youtube']}`, twPath = `app/${keys['fake-twitch']}`;

  const yt = await until('youtube live', async () => (await status()).destinations.youtube.state === 'live', 90000);
  assert.ok(yt);
  const p = await until('stand-in sees the stream', () => fakePath(ytPath), 20000);
  const [v, a] = p.tracks2;
  assert.deepEqual([v.codec, v.codecProps.width, v.codecProps.height], ['H264', 2560, 1440]);
  assert.equal(a.codec, 'MPEG-4 Audio');
  const s1 = await status();
  assert.equal(s1.renderer.ready, true);
  assert.match(s1.renderer.gpu.renderer, /NVIDIA/, 'Chromium renders on the GPU');
  assert.equal(s1.profiles.main.state, 'live');
  assert.equal(s1.profiles.twitch1080.state, 'off', 'no destination uses it, so it is not encoded');
  assert.equal(s1.destinations.twitch.state, 'off');
  assert.equal(s1.destinations.youtube.up, true);
  assert.equal(s1.destinations.youtube.restarts, 0, 'it waited for the profile instead of failing');
  assert.equal(s1.profiles.main.restarts, 0);

  const pv = s1.profiles.main.preview;
  const hls = await until('HLS playlist', async () => { const r = await fetch(pv.hls).catch(() => null); return r?.ok && (await r.text()); }, 30000, 1000);
  assert.match(hls, /#EXTM3U/);
  const player = await fetch(pv.webrtc);
  assert.equal(player.status, 200);
  assert.match(await player.text(), /whep|WHEP|webrtc/i);

  await sleep(3000);
  const [{ summary }, atRelay] = await Promise.all([
    recordAndRead(`rtsp://127.0.0.1:${fakePorts.rtsp}/${ytPath}`, { ffmpeg: tool('ffmpeg'), seconds: 12, file: join(root, 'yt.mkv') }),
    recordAndRead(`rtsp://127.0.0.1:${relayPorts.rtsp}/main`, { ffmpeg: tool('ffmpeg'), seconds: 12, file: join(root, 'relay.mkv') }),
  ]);
  t.diagnostic(`youtube stand-in: ${JSON.stringify(summary)}`);
  t.diagnostic(`relay (main): ${JSON.stringify(atRelay.summary)}`);
  assert.ok(summary.fps > 58 && summary.fps < 62, `fps ${summary.fps}`);
  assert.ok(summary.steady >= 90, `steady ${summary.steady}%`);
  const st = (await status()).destinations.youtube;
  t.diagnostic(`youtube destination status: ${JSON.stringify(st)}`);
  assert.ok(st.kbps > 5000 && st.kbps < 40000, `kbps ${st.kbps}`);
  assert.equal(st.dropped, 0);

  const cmdlines = await allCmdlines();
  for (const k of Object.values(keys)) assert.ok(!cmdlines.includes(k), 'key not in any argv');
  assert.ok(!JSON.stringify(await status()).includes(keys['fake-youtube']), 'key not in status');

  const ytPid = (await status()).destinations.youtube.pid;
  const watch = [];
  const watcher = setInterval(async () => { const s = await status(); watch.push([s.destinations.youtube.state, s.destinations.youtube.pid]); }, 300);
  await write({ youtube: true, twitch: true });
  await until('twitch live', async () => (await status()).destinations.twitch.state === 'live', 60000);
  const tp = await until('stand-in sees the twitch stream', () => fakePath(twPath), 20000);
  assert.deepEqual([tp.tracks2[0].codecProps.width, tp.tracks2[0].codecProps.height], [1920, 1080]);
  const s2 = await status();
  assert.equal(s2.profiles.twitch1080.state, 'live');
  assert.equal(s2.destinations.youtube.pid, ytPid);

  await write({ youtube: true, twitch: null });
  await until('twitch gone', async () => { const s = await status(); return s.destinations.twitch === undefined && !s.profiles.twitch1080.running; }, 20000);
  await until('stand-in drops the twitch path', async () => !(await fakePath(twPath)), 20000);
  clearInterval(watcher);
  assert.ok(watch.length > 5);
  assert.ok(watch.every(([state, pid]) => state === 'live' && pid === ytPid), `youtube never blinked: ${JSON.stringify(watch.filter(([s, p]) => s !== 'live' || p !== ytPid))}`);

  await writeFile(configFile, 'export default { stage: 42 };\n');
  await until('config refused', async () => (await status()).configError, 5000);
  assert.equal((await status()).destinations.youtube.pid, ytPid);
  await write({ youtube: true, twitch: false });
  await until('config accepted again', async () => (await status()).configError === null, 5000);

  const restartsBefore = (await status()).destinations.youtube.restarts;
  process.kill(ytPid, 'SIGKILL');
  await until('youtube back', async () => { const d = (await status()).destinations.youtube; return d.state === 'live' && d.pid !== ytPid && d; }, 30000);
  assert.equal((await status()).destinations.youtube.restarts, restartsBefore + 1);

  await write({ youtube: false, twitch: false });
  await until('youtube off', async () => (await status()).destinations.youtube.state === 'off', 10000);
  await until('stand-in drops the youtube path', async () => !(await fakePath(ytPath)), 20000);
  assert.equal((await status()).profiles.main.state, 'live');
  t.diagnostic(logs.join('\n'));
});
