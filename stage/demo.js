import { deflateSync, crc32 } from 'node:zlib';
import { tmpdir } from 'node:os';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeVnc } from './fakevnc.js';
import { colourOf, hashOf } from './page/js/words.js';
import { listSystems } from '../config/systems.js';

const platformOf = (name) => (hashOf(name) % 3 === 0 ? 'twitch' : 'youtube');

const BG = { vista: [14, 78, 70], win10: [10, 56, 140], templeos: [236, 236, 236], android: [40, 60, 150] };
const VMS = [1, 2, 3, 4];
const DEMO_SYSTEMS = ['vista', 'win10', 'templeos', 'android'];
const LABEL = { vista: 'Vista', win10: 'Windows 10', templeos: 'TempleOS', android: 'Android' };

function thumb(fake, w = 200) {
  const h = Math.round((w * fake.h) / fake.w);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.floor((y * fake.h) / h);
    for (let x = 0; x < w; x++) {
      const i = (sy * fake.w + Math.floor((x * fake.w) / w)) * 3;
      raw.set(fake.px.subarray(i, i + 3), y * (w * 3 + 1) + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    td.copy(out, 4);
    out.writeUInt32BE(crc32(td), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function paintDesktop(fake, os) {
  const bg = BG[os] ?? BG.vista;
  for (let y = 0; y < fake.h; y++) {
    const k = 0.75 + (0.35 * y) / fake.h;
    for (let x = 0; x < fake.w; x++) {
      const i = (y * fake.w + x) * 3;
      for (let c = 0; c < 3; c++) fake.px[i + c] = Math.min(255, bg[c] * k);
    }
  }
  fake.fill(0, fake.h - Math.round(fake.h / 24), fake.w, Math.round(fake.h / 24), [12, 14, 18]);
  fake.fill(fake.w * 0.2, fake.h * 0.12, fake.w * 0.55, fake.h * 0.6, [236, 239, 243]);
  fake.fill(fake.w * 0.2, fake.h * 0.12, fake.w * 0.55, fake.h * 0.045, [70, 96, 130]);
}

const CHAR_KEY = { ' ': 'space', '\n': 'enter' };

class DemoGuest {
  constructor(vm, state, fake, whoNow) {
    Object.assign(this, { vm, state, fake, whoNow });
    this.pos = [fake.w / 2, fake.h / 2];
  }

  #point(x, y, down) {
    this.pos = [x, y];
    this.state.pointer(this.vm, { x, y, down, who: this.whoNow() });
  }

  #paint(x, y, r) {
    const who = this.whoNow();
    const [cr, cg, cb] = (who ? colourOf(who) : '#ffffff').match(/\w\w/g).map((v) => parseInt(v, 16));
    this.fake.fill(x - r, y - r, r * 2, r * 2, [cr, cg, cb]);
  }

  async click(x, y, button, count) {
    this.#point(x, y, false);
    await sleep(30);
    for (let i = 0; i < count; i++) {
      this.#point(x, y, true);
      this.#paint(x, y, 6);
      await sleep(60);
      this.#point(x, y, false);
      await sleep(70);
    }
  }

  async drag(x1, y1, x2, y2) {
    this.#point(x1, y1, false);
    await sleep(30);
    this.#point(x1, y1, true);
    for (let i = 1; i <= 36; i++) {
      const x = x1 + ((x2 - x1) * i) / 36;
      const y = y1 + ((y2 - y1) * i) / 36;
      this.#point(Math.round(x), Math.round(y), true);
      this.#paint(x, y, 3);
      await sleep(16);
    }
    this.#point(x2, y2, false);
  }

  async move(dx, dy) {
    this.#point(Math.max(0, Math.min(this.fake.w - 1, this.pos[0] + dx)), Math.max(0, Math.min(this.fake.h - 1, this.pos[1] + dy)), false);
    await sleep(100);
  }

  keyDown(key) {
    this.state.key(this.vm, key, true, this.whoNow());
    const lock = { caps: 'caps', numlock: 'num' }[key];
    if (lock) this.fake.setLeds({ [lock]: !this.fake.leds[lock] });
    return sleep(10);
  }

  keyUp(key) {
    this.state.key(this.vm, key, false);
    return sleep(10);
  }

  async tap(keys) {
    for (const k of keys) { await this.keyDown(k); await sleep(20); }
    await sleep(80);
    for (const k of [...keys].reverse()) await this.keyUp(k);
  }

  async typeChar(ch) {
    const k = CHAR_KEY[ch] ?? ch.toLowerCase();
    const shift = ch !== ch.toLowerCase();
    if (shift) await this.keyDown('l_shift');
    await this.keyDown(k);
    await sleep(25);
    await this.keyUp(k);
    if (shift) await this.keyUp('l_shift');
  }

  scroll() { return sleep(150); }
  async press() { await sleep(300); return false; }
  screen() { return [this.fake.w, this.fake.h]; }
}

export async function setupDemo(state) {
  const { createBot } = await import('../bot/index.js');
  const dir = join(tmpdir(), `vmstream-demo-${process.pid}`);
  if (!process.env.VMSTREAM_SETTINGS) {
    const file = join(tmpdir(), `vmstream-demo-${process.pid}.json`);
    writeFileSync(file, JSON.stringify({ limits: { vms: { max: 4 } } }));
    process.env.VMSTREAM_SETTINGS = file;
  }
  process.env.VMSTREAM_SYSTEMS ??= join(import.meta.dirname, '..', 'tests', 'fixtures', 'systems');
  const SIZES = { 1: [1024, 768], 2: [640, 480], 3: [1024, 768], 4: [800, 600] };
  const fakes = Object.fromEntries(VMS.map((vm) => [vm, new FakeVnc({ w: SIZES[vm][0], h: SIZES[vm][1], name: `VM${vm}` })]));
  const socketPath = (vm) => join(dir, `vm${vm}.sock`);
  await Promise.all(VMS.map((vm) => fakes[vm].listen(socketPath(vm))));

  const clock = { now: () => Date.now(), sleep: (ms) => sleep(ms) };
  let gate = null;
  const whoOn = (vm) => () => {
    const cur = gate?.arbiters.get(vm)?.current;
    return cur && !cur.host ? cur.name : null;
  };
  const guests = Object.fromEntries(VMS.map((vm) => [vm, new DemoGuest(vm, state, fakes[vm], whoOn(vm))]));

  const snaps = new Map();
  const bases = new Map();
  const showSnaps = (vm) => {
    const os = gate.machines.osOf(vm);
    if (!os) return state.snapshots(vm, []);
    if (!bases.has(os)) bases.set(os, thumb(fakes[vm]));
    state.snapshots(vm, [...(snaps.get(os) ?? []), { base: true, image: bases.get(os) }]);
  };
  const takeSnap = (vm, at = Date.now()) => {
    const os = gate.machines.osOf(vm);
    if (!os) return;
    const gone = new Set(gate.snapshotTaken(vm, at));
    const list = [{ at, image: thumb(fakes[vm]) }, ...(snaps.get(os) ?? [])].filter((s) => !gone.has(s.at));
    snaps.set(os, list);
    showSnaps(vm);
  };
  const setOs = (vm, os) => {
    if (os) paintDesktop(fakes[vm], os);
    state.slots({ [vm]: os });
    showSnaps(vm);
  };
  const showBookmarks = (pics = {}) => {
    const byOs = {};
    for (const b of gate.bookmarks.list()) (byOs[b.os] ??= []).push({ name: b.name, at: b.at, thumb: pics[`${b.os}:${b.name}`] });
    state.bookmarks(byOs);
  };
  const seedBookmarks = (now) => {
    const earlier = [['treehouse', 'vista', 1, 5, [240, 180, 60]], ['speedrun1998', 'vista', 1, 3, [220, 80, 90]], ['pinball', 'win10', 2, 2, [90, 200, 120]]];
    const pics = {};
    for (const [name, os, vm, hoursAgo, mark] of earlier) {
      const pic = new FakeVnc({ w: 320, h: 240 });
      paintDesktop(pic, os);
      pic.fill(90, 60, 70, 50, mark);
      pics[`${os}:${name}`] = thumb(pic);
    }
    gate.seed({ bookmarks: earlier.map(([name, os, vm, hoursAgo]) => ({ name, os, vm, at: now - hoursAgo * 3_600_000 })) });
    showBookmarks(pics);
  };
  const busy = async (vm, label, ms = 2400) => {
    state.busy(vm, label, ms);
    await sleep(ms);
    state.busy(vm, null);
  };

  const actions = {
    async carryOut(change) {
      const { vm } = change;
      switch (change.kind) {
        case 'revert':
          state.undo(vm, { at: Date.now(), os: gate.machines.osOf(vm), image: thumb(fakes[vm]) });
          await busy(vm, `Loading ${change.back} min back`);
          paintDesktop(fakes[vm], gate.machines.osOf(vm));
          break;
        case 'unrevert':
          await busy(vm, 'Undoing');
          state.undo(vm, null);
          break;
        case 'reset': case 'reboot':
          await busy(vm, change.kind === 'reset' ? 'Loading the base' : 'Restarting', 2000);
          paintDesktop(fakes[vm], gate.machines.osOf(vm));
          break;
        case 'os': case 'load':
          if (change.kind === 'load') state.undo(vm, { at: Date.now(), os: gate.machines.osOf(vm), image: thumb(fakes[vm]) });
          await busy(vm, change.kind === 'load' ? `Loading ${change.name}` : `Switching to ${LABEL[change.os] ?? change.os}`);
          setOs(vm, change.os);
          break;
        case 'spawn':
          setOs(vm, change.os);
          break;
        case 'close': {
          const last = Math.max(...VMS.filter((v) => state.snapshot().state.slots[v]));
          if (vm < last) {
            state.moving(last, vm);
            setOs(vm, change.os);
            setTimeout(() => state.moving(null), 1200);
          }
          setOs(last, null);
          break;
        }
        case 'save':
          showBookmarks({ [`${change.os}:${change.name}`]: thumb(fakes[vm]) });
          break;
        default:
      }
    },
  };
  const moderation = { timeOut() {}, tellMods() {} };
  const stage = new Proxy(state, {
    get: (t, k) => (k === 'line' ? (l) => t.line({ platform: platformOf(l.who), ...l }) : typeof t[k] === 'function' ? t[k].bind(t) : t[k]),
  });
  ({ gate } = await createBot({ stage, actions, moderation, clock, guests }));

  const handlers = {
    take: (vm) => gate.hostTake(vm),
    release: (vm) => gate.hostRelease(vm),
    run: (vm, text) => gate.hostRun(vm, text),
    pauseChat: (on) => { gate.hostPauseChat(on); state.console({ chatPaused: on }); },
    timeOut: (name) => gate.hostTimeOut(name),
    input: (vm, ev) => console.log(`demo: host input on VM${vm}`, JSON.stringify(ev)),
  };

  async function start() {
    const abort = new AbortController();
    gate.run(abort.signal);
    setInterval(() => { gate.tick(); state.active(gate.people.activeCount(Date.now())); }, 1000).unref();
    const now = Date.now();
    gate.seed({ systems: DEMO_SYSTEMS });
    state.systems(DEMO_SYSTEMS);
    state.names(Object.fromEntries(listSystems(join(import.meta.dirname, '..', 'tests', 'fixtures', 'systems')).map((x) => [x.id, { short: x.short, long: x.label, name: x.name, cmd: x.word, icon: x.icon, kind: x.kind, family: x.family, version: x.version }])));
    state.pressable(['vista', 'win10']);
    state.lan(DEMO_SYSTEMS.filter((os) => os !== 'templeos'));
    state.live({ youtube: true, twitch: false });
    state.vmsMax(4);
    setOs(1, 'vista');
    for (let m = 5; m >= 0; m--) takeSnap(1, now - m * 60_000);
    seedBookmarks(now);
    setInterval(() => { for (const vm of VMS) takeSnap(vm); }, 60_000).unref();

    const say = (name, text) => gate.handle({ platform: platformOf(name), channelId: `demo-${name}`, rawName: name, text, ts: Date.now() });
    for (const n of CAST) gate.people.see({ platform: platformOf(n), channelId: `demo-${n}`, rawName: n }, now - 11 * 60_000);
    const lastVote = () => Math.max(0, ...Object.values(state.snapshot().state.votes).filter((v) => v.state === 'open').map((v) => v.id));

    for (;;) {
      for (const [ms, who, text] of SCRIPT) {
        await sleep(ms);
        try {
          if (who === 'HOST') handlers[text[0]](...text.slice(1));
          else if (who === 'CLOSE') gate.hostRun(1, `!close ${text}`);
          else say(who, text.replace('#', String(lastVote())));
        } catch (e) {
          console.error('demo:', e.message);
        }
      }
    }
  }

  const close = async () => {
    await Promise.all(VMS.map((vm) => fakes[vm].close()));
    rmSync(dir, { recursive: true, force: true });
  };
  return { handlers, socketPath, start, close };
}

const CAST = ['fernlight', 'pixelgoose', 'kiwi_bytes', 'noodle', 'lumen', 'tofu_ch', 'orbital', 'bytebeard', 'hopscotch', 'marbles', 'mochi', 'ember'];
const SCRIPT = [
  [1200, 'tofu_ch', '!aim 700 300'],
  [700, 'orbital', '!aim F14'],
  [700, 'pixelgoose', '!combo c E14.2, d 460 420 620 300'],
  [600, 'kiwi_bytes', '!drag 620 300 780 420'],
  [900, 'noodle', '!combo altleft shiftleft numlok'],
  [800, 'lumen', '!combo c V10, s hi chat'],
  [600, 'tofu_ch', '!k printscreen'],
  [700, 'bytebeard', '!clik 10 10'],
  [300, 'bytebeard', '!clik 20 20'],
  [300, 'bytebeard', '!clik 30 30'],
  [700, 'fernlight', '!t Hello world'],
  [800, 'noodle', '!k caps'],
  [900, 'lumen', '!save house'],
  [800, 'orbital', '!yes #'],
  [900, 'noodle', '!bookmark house'],
  [1200, 'bytebeard', '!repeat bksp 30'],
  [700, 'orbital', '!c C7'],
  [900, 'kiwi_bytes', '!revert'],
  [900, 'pixelgoose', '!revert'],
  [800, 'lumen', '!yes #'],
  [3000, 'hopscotch', '!spawn 10'],
  [2000, 'hopscotch', '!join 2'],
  [800, 'hopscotch', '!c J9'],
  [700, 'marbles', '!join 2'],
  [600, 'marbles', '!t hi'],
  [900, 'mochi', '!join 2'],
  [700, 'mochi', '!os android'],
  [800, 'marbles', '!yes #'],
  [700, 'hopscotch', '!os android'],
  [800, 'ember', '!aim 300 200'],
  [3000, 'HOST', ['take', 1]],
  [1500, 'tofu_ch', '!k enter'],
  [2000, 'HOST', ['release', 1]],
  [1500, 'fernlight', '!grid'],
  [3000, 'marbles', '!join 3'],
  [1500, 'marbles', '!c F9'],
  [900, 'mochi', '!join 4'],
  [1500, 'mochi', '!d 300 200 500 300'],
  [1500, 'lumen', '!c M12'],
  [6000, 'CLOSE', '2'],
  [6000, 'CLOSE', '3'],
  [6000, 'CLOSE', '2'],
  [2500, 'orbital', '!aim 900 500'],
  [2500, 'noodle', '!k caps'],
  [30000, 'tofu_ch', '!aim 200 600'],
];
