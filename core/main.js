import { join, dirname, resolve } from 'node:path';
import { mkdir, stat, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startIngest } from '../ingest/index.js';
import { StageState } from '../stage/state.js';
import { startStage } from '../stage/server.js';
import { watchScreenSize } from './screensize.js';
import { randomBytes } from 'node:crypto';
import { fetchStatus } from '../out/status.js';
import { loadProfiles } from './profiles.js';
import { systemsStamp, listSystems, systemOf, writeSystemsFile } from '../config/systems.js';
import { MinecraftAccount } from '../setup/minecraft.js';
import { KEYS_DIR } from '../setup/api.js';
import { readSettings } from '../config/settings.js';
import { Setup } from '../setup/session.js';
import { themeCss } from '../stage/themes.js';
import { audioTap } from './obsaudio.js';
import { startProxy } from './netproxy.js';
import { settingsFile } from '../config/settings.js';
import { setupApi } from '../setup/api.js';
import { realTools } from '../setup/tools.js';
import { Disk } from './disk.js';
import { Slots, machineKey, BASE, VMS } from './slots.js';
import { ensureLanHub, stopLanHub } from './lanhub.js';
import { Snapshots } from './snapshots.js';
import { BlackGuard, CHECK_MS as BLACK_CHECK_MS } from './blackguard.js';
import { HangGuard } from './hangguard.js';
import { parsePpm } from './base.js';
import { CoreActions } from './actions.js';
import { guestInput, realClock, watchInput, hostInput } from './ports.js';
import { hostLauncher } from './launch.js';
import { BotHost, BOT_DIR } from './botloader.js';
import { runtimeRoot, toolPath } from './sandbox.js';
import { VMCtl } from './vmctl.js';
import { fakeGuests } from './fake.js';
import { AudioMixThread } from './audio.js';
import { AUDIO_FORMAT } from './qemu.js';
import { StatesClient } from '../states/client.js';
import { statesPaths } from '../states/launch.js';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MIN = 60_000;
const perVm = (f) => Object.fromEntries(VMS.map((vm) => [vm, f(vm)]));
const FEED_FILE = 'stage-feed.json';
const FEED_FRESH_MS = 10 * MIN;
const FEATS_FILE = 'feats.json';
const TURN_DRAIN_MS = 8000;
const KEEP_WAIT_MS = 15_000;
const FOV_EVERY_MS = 5000;
const FPS_EVERY_MS = 5000;
const OUTAGE_AFTER_MS = 15_000;
const OUTAGE_TEXT = {
  greenheat: 'Twitch clicks on the video are down · use chat',
  twitch: 'Chat commands are down · nothing reaches the VMs',
};
export const FAKE_SYSTEMS = ['templeos', 'android'];

export async function startCore({
  root = ROOT,
  runRoot = runtimeRoot(),
  fake = null,
  dataRoot = fake ? join(runRoot, 'fake-data') : process.env.VMSTREAM_DATA ?? join(root, 'data'),
  stage: givenStage = null,
  audio = !givenStage,
  stagePort = Number(process.env.VMSTREAM_STAGE_PORT ?? 8080),
  launcher,
  disk,
  states: givenStates = undefined,
  makeVmctl,
  pathEnv,
  clock = realClock,
  chat = null,
  ingest: ingestOptions = {},
  timers = true,
  infoFile = join(runRoot, 'core.json'),
  botDir = BOT_DIR,
  log = (msg) => console.log(msg),
  status = (text) => log(`[host] ${text}`),
} = {}) {
  const realGuests = !fake && !launcher;
  if (fake) {
    await rm(dataRoot, { recursive: true, force: true });
    const f = fakeGuests({ dataRoot, runRoot, systems: fake.systems ?? FAKE_SYSTEMS });
    launcher ??= f.launcher;
    disk ??= f.disk;
    makeVmctl ??= f.makeVmctl;
    pathEnv ??= async () => '';
  }
  launcher ??= hostLauncher();
  disk ??= new Disk();
  await mkdir(dataRoot, { recursive: true });
  await disk.probeReflink(dataRoot);

  const guestsFile = join(root, 'config', 'guests.js');
  let profiles = await loadProfiles(guestsFile);

  const botState = {};
  const featsFile = fake ? null : join(dataRoot, FEATS_FILE);
  if (featsFile) {
    const kept = await readFile(featsFile, 'utf8').then(JSON.parse, () => null);
    if (kept && typeof kept.first === 'object' && typeof kept.people === 'object') botState.feats = { sys32: {}, ...kept };
  }
  let featsSaid = featsFile ? JSON.stringify(botState.feats ?? null) : null;
  async function keepFeats() {
    if (!featsFile || !botState.feats) return;
    const text = JSON.stringify(botState.feats);
    if (text === featsSaid) return;
    await writeFile(`${featsFile}.part`, text, { mode: 0o600 }).then(() => rename(`${featsFile}.part`, featsFile))
      .then(() => { featsSaid = text; }, (e) => log(`achievements not kept: ${e.message}`));
  }
  let bot = null;
  let snaps = null;
  let ingest = null;
  let slots = null;
  let infoReady = false;
  let infoChain = Promise.resolve();
  const hostName = chat?.twitch?.channel || null;
  const whoNow = (vm) => () => {
    const cur = bot?.gate.arbiters.get(vm)?.current;
    if (cur && !cur.host) return cur.name;
    return cur?.host || bot?.gate.hostHeld.has(vm) || bot?.gate.hostLiveOn?.(vm) ? hostName : null;
  };

  const stage = givenStage ?? new StageState();
  const hostTouched = perVm(() => 0);
  let server = null;
  const warned = new Set();
  const warnOnce = (why) => { if (why && !warned.has(why)) { warned.add(why); status(why); } };
  if (!givenStage) {
    stage.slots(perVm(() => null));
    const feedFile = join(runRoot, FEED_FILE);
    const fresh = await stat(feedFile).then((s) => Date.now() - s.mtimeMs < FEED_FRESH_MS, () => false);
    if (fresh) stage.restore(JSON.parse(await readFile(feedFile, 'utf8').catch(() => 'null')));
    await rm(feedFile, { force: true });
    const input = hostInput({ slot: (vm) => slots.slot(vm) }, {
      held: (vm) => Boolean(bot?.gate.hostHeld.has(vm)),
      start: (vm) => (bot?.gate.hostLiveStart ? bot.gate.hostLiveStart(vm, undefined, hostName) : `take VM${vm} first`),
      end: (vm, cut) => bot?.gate.hostLiveEnd?.(vm, undefined, { cut }),
      over: (vm) => Boolean(bot?.gate.hostLiveOver?.(vm)),
    });
    let obsAudio = null;
    server = await startStage({
      port: stagePort, state: stage, log, token: await hostToken(runRoot),
      socketPath: (vm) => join(runRoot, `vm${slots?.slot(vm).unit ?? vm}`, 'vnc.sock'),
      handlers: {
        take: (vm) => bot?.gate.hostTake(vm),
        release: (vm) => bot?.gate.hostRelease(vm),
        run: (vm, text) => bot?.gate.hostRun(vm, text),
        pauseChat: (on) => {
          bot?.gate.hostPauseChat(on);
          stage.console({ chatPaused: on });
        },
        timeOut: (name) => { if (bot && !bot.gate.hostTimeOut(name)) status(`no one called ${name}`); },
        gesture: (g) => bot?.gate.hostGesture?.({ ...g, name: hostName }),
        input: async (vm, ev) => {
          hostTouched[vm] = Date.now();
          warnOnce(await input(vm, ev));
        },
        api: (req, res, url) => setupHandler(req, res, url),
        setupVnc: () => setup.vncPath(),
        audio: (ws) => {
          if ((readSettings().output?.mode ?? 'obs') !== 'obs' || !audio) return ws.close?.();
          (obsAudio ??= audioTap(join(runRoot, 'audio', 'mix.pcm'), { log })).add(ws);
        },
      },
    });
    log(`stage on ${server.url}`);
  }

  const music = (await import('../config/music.js')).default;
  const musicOpts = music?.on ? { ...music, dir: resolve(dataRoot, music.dir) } : null;
  const mix = audio ? new AudioMixThread({ out: join(runRoot, 'audio', 'mix.pcm'), rate: AUDIO_FORMAT.rate, log, music: musicOpts }) : null;
  if (mix) {
    for (const vm of VMS) mix.attach(vm, join(runRoot, `vm${vm}`, 'audio.fifo'));
    mix.start();
  }

  const statesAt = statesPaths({ dataRoot, runRoot });
  const states = givenStates !== undefined ? givenStates : realGuests ? new StatesClient(statesAt.socket) : null;
  const makeCtl = makeVmctl ?? ((path, p, vm, at, dataDir) => new VMCtl(`vm${vm}`, path, p.size, p.pointer, { scale: p.mouseScale, bootCentred: p.bootCentred, warps: p.pointerWarps, at, dataDir, gl: Boolean(p.gpu) }));
  const screens = perVm(() => null);
  const stopScreens = timers ? VMS.map((unit) => watchScreenSize(join(runRoot, `vm${unit}`, 'vnc.sock'), (size) => {
    screens[unit] = size;
    if (!size) return;
    for (const vm of VMS) {
      const s = slots?.slot(vm);
      if (s?.unit === unit && s.vmctl) s.vmctl.size = size;
    }
  })) : [];
  slots = new Slots({
    dataRoot, runRoot, profiles: () => profiles, launcher, disk, pathEnv, log, stageRoot: states ? statesAt.stage : null, states,
    makeVmctl: (path, p, unit, at, dataDir, slot) => {
      const ctl = watchInput(makeCtl(path, p, unit, at, dataDir), () => slot?.vm ?? unit, stage, () => whoNow(slot?.vm ?? unit)());
      if (screens[slot?.unit ?? unit]) ctl.size = screens[slot?.unit ?? unit];
      return ctl;
    },
    parkMs: () => (bot?.config.current.limits.snapshots.parkMinutes ?? 0) * MIN,
    onLaunch: (vm) => mix?.expectHeader(vm),
    onGuest: (vm, what, os, e) => {
      const name = profiles[os]?.label ?? os;
      if (what === 'failed') {
        log(`VM${vm}: ${os} didn't start again: ${e?.message}`);
        stage.system?.(`VM${vm} · ${name} won't start`);
        return;
      }
      log(`VM${vm}: ${os} ${what === 'off' ? 'shut itself down' : 'stopped by itself'}; starting it again`);
      stage.system?.(`VM${vm} · ${name} restarting`);
    },
    onChange: (vm, os) => {
      stage.slots?.({ [vm]: os });
      snaps?.publish(vm);
      writeInfo();
    },
    onSwap: () => {
      stage.units?.(slots.units());
      for (const vm of VMS) {
        const pos = slots.slot(vm).vmctl?.pos;
        if (pos) stage.pointer?.(vm, { x: pos[0], y: pos[1] });
      }
      server?.moveVnc?.();
      bot?.gate.seed({ units: slots.units() });
    },
  });
  snaps = new Snapshots({
    slots, disk, stage, limits: () => bot.config.current.limits, now: clock.now, log, states,
    onForget: (os, at) => bot?.gate.snapshotForgotten(os, at),
    onSystemPoint: (os, at) => bot?.gate.systemPointKept(os, at),
    onForgetPoint: (os, at) => bot?.gate.systemPointForgotten(os, at),
  });
  const actions = new CoreActions({ slots, snaps, stage, bot: () => bot?.gate, log, timesFile: fake ? null : join(dataRoot, 'switch-times.json') });
  const moderation = {
    timeOut: (who, seconds) => ingest?.moderation.timeOut(who, seconds),
    tellMods: (report) => stage.report?.(report),
  };
  bot = await new BotHost({
    botDir, configDir: join(root, 'config'), state: botState, onStatus: status,
    ports: {
      stage, actions, moderation, clock,
      guests: perVm((vm) => guestInput(slots, vm)),
      onError: (e) => log(`bot: ${e.stack ?? e}`),
    },
    onConfig: {
      onChange: (c) => {
        log(`config ${c.version} loaded`);
        stage.vmsMax?.(c.limits?.vms?.max);
      },
      onError: (e) => status(`config refused, the old one stays: ${e.message}`),
    },
  }).start();

  const minecraft = new MinecraftAccount({
    dataRoot, keysDir: KEYS_DIR, log,
    clientId: () => process.env.VMSTREAM_MSA_CLIENT_ID || readSettings().minecraft?.clientId || '',
  });
  await minecraft.load();
  if (!fake) await Promise.race([minecraft.recheck(), sleep(15_000)]).catch(() => {});
  const mcDaily = setInterval(() => minecraft.recheck().then(() => refreshSystems()).catch(() => {}), 86_400_000);
  mcDaily.unref?.();

  const onStream = () => new Set(VMS.map((vm) => slots?.slot(vm).os).filter(Boolean));
  const setup = new Setup({ dataRoot, log, running: onStream, tools: realTools(dataRoot), ended: () => refreshSystems().catch(() => {}) });
  const blurOn = () => { const n = readSettings().network ?? {}; return (n.mode === 'allowlist' || n.mode === 'filtered') && n.blur !== false; };
  const sleeping = { now: false };
  const setupHandler = setupApi({ setup, minecraft, dataRoot, settingsFile: settingsFile() ?? join(dataRoot, 'settings.json'), running: onStream, pages: () => server?.streamPages?.() ?? 0, asleep: () => sleeping.now, changed: () => {
    refreshSystems?.().catch(() => {});
    stage.view?.({ blur: blurOn() });
    const css = themeCss();
    if (css !== lastTheme) { lastTheme = css; server?.swap?.(); }
  } });
  let lastTheme = themeCss();


  const imagesNow = async () => {
    const out = [];
    for (const os of Object.keys(profiles)) {
      if (systemOf(os)?.requires === 'minecraft-account' && !minecraft.allowed()) continue;
      if (setup.busy() && setup.job.id === os) continue;
      if (!await disk.exists(join(dataRoot, os, 'base.qcow2'))) continue;
      if (profiles[os].needsBaseState && !await disk.exists(join(dataRoot, os, BASE.state))) continue;
      out.push(os);
    }
    return out;
  };
  let systems = await imagesNow();
  const pressable = () => Object.keys(profiles).filter((os) => profiles[os].helper);
  const lanSystems = () => Object.keys(profiles).filter((os) => profiles[os].lan);
  stage.systems?.(systems);
  const sayNames = () => {
    stage.names?.(Object.fromEntries(listSystems().map((x) => [x.id, { short: x.short, long: x.label, name: x.name, cmd: x.word, icon: x.icon, kind: x.kind, family: x.family, version: x.version }])));
    try { writeSystemsFile(join(dataRoot, 'apps-local', 'systems.json')); } catch (e) { log(`Apps drive: systems list not written: ${e.message}`); }
  };
  sayNames();
  stage.view?.({ blur: blurOn() });
  stage.pressable?.(pressable());
  stage.lan?.(lanSystems());

  const lanHub = realGuests
    ? () => toolPath('qemu-system-x86_64').then((PATH) => ensureLanHub({ launcher, runRoot, pathEnv: PATH, log })).catch((e) => log(`LAN hub: ${e.message}`))
    : async () => {};
  await lanHub();

  const saved = await slots.saved();
  slots.placeUnits(saved.units);
  stage.units?.(slots.units());
  if (saved[2] && !saved.units) await slots.migrateVm2(saved[2]).catch((e) => log(`VM2: couldn't move ${saved[2]} into its own dir: ${e.message}`));
  const machines = Object.keys(profiles).flatMap((os) => VMS.map((unit) => machineKey(os, unit)));
  await snaps.scan(machines);
  await snaps.scanBases(Object.keys(profiles));
  for (const os of Object.keys(profiles)) {
    const pics = [];
    for (const m of VMS.map((unit) => machineKey(os, unit))) {
      pics.push(join(slots.dataDir(m), 'state', 'last.png'), join(slots.dataDir(m), BASE.png));
      for (const r of snaps.rolling(m)) pics.push(snaps.files(r).png);
    }
    const times = await Promise.all(pics.map((f) => stat(f).then((s) => s.mtimeMs, () => -1)));
    const i = times.indexOf(Math.max(...times));
    if (times[i] >= 0) stage.shot?.(os, await readFile(pics[i]).catch(() => null));
  }
  const maxVms = () => Math.min(VMS.length, Math.max(1, bot.config.current.limits.vms?.max ?? 1));
  stage.vmsMax?.(maxVms());
  for (const vm of VMS.filter((v) => v <= maxVms())) {
    const os = vm === 1 ? [saved[1], ...systems].find((o) => o && systems.includes(o)) ?? null : saved[vm] && systems.includes(saved[vm]) ? saved[vm] : null;
    if (!os) break;
    await slots.exclusive(vm, () => slots.boot(vm, os)).catch((e) => log(`VM${vm}: ${os} didn't start: ${e.message}`));
  }
  if (!systems.length) status(`no guest images yet (${join(dataRoot, '<os>', 'base.qcow2')}): the stage runs empty`);
  bot.gate.seed({
    systems,
    machinesPerVm: true,
    units: slots.units(),
    slots: perVm((vm) => slots.slot(vm).os),
    rolling: snaps.all().filter((r) => r.kind === 'rolling').map((r) => ({ os: r.os, at: r.at })),
    bookmarks: snaps.bookmarks().map((b) => ({ name: b.name, os: b.os, vm: 1, at: b.at })),
    undo: VMS.map((vm) => snaps.undo(vm)).map((r, i) => r && { vm: VMS[i], os: r.os, at: r.at }).filter(Boolean),
    systemPoints: snaps.all().filter((r) => r.kind === 'system' || r.kind === 'hib').map((r) => ({ os: r.os, at: r.at, kind: r.kind === 'hib' ? 'hib' : 'reset' })),
  });
  for (const vm of VMS) {
    stage.slots?.({ [vm]: slots.slot(vm).os });
    snaps.publish(vm);
  }

  function writeInfo() {
    infoChain = infoChain.then(writeInfoNow);
    return infoChain;
  }
  async function writeInfoNow() {
    if (!infoFile || !infoReady) return;
    const info = {
      pid: process.pid, at: Date.now(), fake: Boolean(fake), systems,
      vms: perVm((vm) => slots.slot(vm).os),
      stage: server?.url ?? null, host: server?.hostUrl ?? null,
    };
    try {
      await mkdir(dirname(infoFile), { recursive: true, mode: 0o700 });
      await writeFile(`${infoFile}.part`, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
      await rename(`${infoFile}.part`, infoFile);
    } catch (e) {
      log(`core.json: ${e.message}`);
    }
  }
  infoReady = true;
  await writeInfo();

  async function refreshSystems() {
    const now = await imagesNow();
    if (now.join() === systems.join()) return;
    systems = now;
    bot.gate.seed({ systems });
    stage.systems?.(systems);
    status(`guest images: ${systems.join(', ') || 'none'}`);
    if (!slots.slot(1).os && systems.length && !asleep) {
      const os = systems.find((o) => !onStream().has(o));
      if (os) await slots.exclusive(1, () => slots.boot(1, os)).catch((e) => log(`VM1: ${os} didn't start: ${e.message}`));
      bot.gate.seed({ slots: perVm((vm) => slots.slot(vm).os) });
    }
    await writeInfo();
  }

  const downTimers = new Map();
  const readerDown = ({ platform, state }) => {
    const text = OUTAGE_TEXT[platform];
    if (!text) return;
    if (state === 'live') {
      clearTimeout(downTimers.get(platform));
      downTimers.delete(platform);
      stage.outage?.(platform, null);
    } else if ((state === 'error' || state === 'reconnecting') && !downTimers.has(platform)) {
      downTimers.set(platform, setTimeout(() => stage.outage?.(platform, text), OUTAGE_AFTER_MS));
    }
  };

  const controller = new AbortController();
  const turns = bot.run(controller.signal);
  if (chat) {
    ingest = await startIngest({
      chat,
      onMessage: (m) => awake(() => bot.handle(m)),
      onGesture: (g) => bot.gate?.streamGesture?.(g),
      onStatus: (s) => {
        log(`chat ${s.platform}: ${s.state}${s.detail ? ` · ${s.detail}` : ''}`);
        readerDown(s);
      },
      signal: controller.signal,
      ...ingestOptions,
    });
  }

  const proxy = fake ? null : startProxy({
    paths: () => VMS.map((u) => join(runRoot, `vm${u}`, 'proxy.sock')),
    rules: () => ({ mode: 'off', dns: 'cloudflare-family', allow: [], ...readSettings().network }),
    log,
  });

  let lastActive = Date.now(), asleep = null, waking = null;
  const sleepMs = () => { const m = readSettings().idle?.sleepMinutes; return (Number.isFinite(m) ? m : 15) * 60_000; };
  async function awake(then) {
    lastActive = Date.now();
    if (asleep) {
      waking ??= (async () => {
        const was = asleep;
        log('waking up: chat is back');
        for (const vm of VMS) if (was[vm]) await slots.exclusive(vm, () => slots.boot(vm, was[vm])).catch((e) => log(`VM${vm}: ${e.message}`));
        asleep = null;
        sleeping.now = false;
        stage.view?.({ asleep: false });
      })().finally(() => { waking = null; });
      await waking;
    }
    return then();
  }
  const sleepTimer = timers ? setInterval(async () => {
    if (asleep || waking || !sleepMs() || Date.now() - lastActive < sleepMs() || setup.busy() || Date.now() - Math.max(0, ...Object.values(hostTouched)) < sleepMs()) return;
    const was = perVm((vm) => slots.slot(vm).os);
    if (!VMS.some((vm) => was[vm])) return;
    asleep = was;
    sleeping.now = true;
    log(`asleep: nobody for ${Math.round(sleepMs() / 60_000)} min; the VMs hibernate until the next chat message`);
    stage.view?.({ asleep: true });
    for (const vm of VMS) if (was[vm]) await slots.exclusive(vm, () => slots.hibernate(vm)).catch((e) => log(`VM${vm}: ${e.message}`));
  }, 30_000) : null;
  sleepTimer?.unref?.();

  const stopBotWatch = timers ? bot.watch() : () => {};
  const profilesStamp = async () => `${(await stat(guestsFile)).mtimeMs} ${systemsStamp()}`;
  let guestsMtime = await profilesStamp();
  const profilesTimer = setInterval(async () => {
    try {
      const m = await profilesStamp();
      if (m === guestsMtime) return;
      guestsMtime = m;
      profiles = await loadProfiles(guestsFile);
      stage.pressable?.(pressable());
      stage.lan?.(lanSystems());
      log('guest profiles loaded');
      sayNames();
      await refreshSystems();
    } catch (e) {
      status(`config/guests.js refused, the old one stays: ${e.message}`);
    }
  }, 2000);
  profilesTimer.unref?.();

  let stopped = false;
  const core = {
    bot, botState, slots, snaps, actions, stage, server,
    get config() { return bot.config; },
    get gate() { return bot.gate; },
    get ingest() { return ingest; },
    get systems() { return systems; },
    refreshSystems,

    tick() {
      bot.tick();
      stage.active?.(bot.gate.people.activeCount(clock.now()));
    },

    async snapshotRound() {
      for (const vm of VMS) {
        if (snaps.paused || !slots.slot(vm).os) continue;
        const touched = Math.max(bot.gate.lastInput?.(vm) ?? Infinity, hostTouched[vm]);
        if (touched < (snaps.rolling(slots.slot(vm).machine)[0]?.at ?? 0)) continue;
        await slots.exclusive(vm, async () => {
          const s = slots.slot(vm);
          if (!s.vmctl) return;
          const machine = s.machine;
          const rec = await snaps.capture(vm, 'rolling');
          await snaps.forgetRolling(machine, bot.gate.snapshotTaken(vm, rec.at, machine));
          await snaps.sweepUndo(vm);
          snaps.publish(vm);
        }).catch((e) => log(`VM${vm}: snapshot failed: ${e.message}`));
      }
      await snaps.sweepPoints().catch((e) => log(`undo points: ${e.message}`));
      await snaps.enforceBudget().catch((e) => log(`disk budget: ${e.message}`));
    },

    async stop({ vms = 'hibernate' } = {}) {
      infoReady = false;
      for (const t of intervals) clearInterval(t);
      for (const stopScreen of stopScreens) stopScreen();
      clearInterval(profilesTimer);
      clearInterval(sleepTimer);
      proxy?.close();
      stopBotWatch();
      bot.stop();
      controller.abort();
      await Promise.race([turns, sleep(TURN_DRAIN_MS, null, { ref: false })]);
      const bounded = (p, what) => (vms === 'keep' ? Promise.race([p, sleep(KEEP_WAIT_MS, null, { ref: false }).then(() => log(`${what}: still busy; not waiting for it`))]) : p);
      for (const vm of VMS) {
        const how = { hibernate: () => slots.hibernate(vm), quit: () => slots.quit(vm), keep: () => slots.detach(vm) }[vms];
        await bounded(slots.exclusive(vm, how).catch((e) => log(`VM${vm}: ${e.message}`)), `VM${vm}`);
      }
      if (vms !== 'keep') await slots.expireParked({ all: true }).catch((e) => log(`parked guests: ${e.message}`));
      if (vms !== 'keep' && realGuests) await stopLanHub(launcher).catch((e) => log(`LAN hub: ${e.message}`));
      await bounded(turns, 'the turn in flight');
      await ingest?.done.catch(() => {});
      if (stopped) return;
      stopped = true;
      await infoChain;
      if (infoFile) await rm(infoFile, { force: true });
      await mix?.close();
      await keepFeats();
      if (!givenStage) await writeFile(join(runRoot, FEED_FILE), JSON.stringify(stage.keep()), { mode: 0o600 }).catch((e) => log(`stage: chat log not kept: ${e.message}`));
      const closed = !server || await Promise.race([server.close().then(() => true), sleep(3000, false, { ref: false })]);
      if (closed === false) log('stage: a client was still connected; not waiting for it');
    },
  };

  const everyMs = (bot.config.current.limits.snapshots.tiers[0]?.everyMinutes ?? 1) * MIN;
  const outStatus = join(runRoot, 'out', 'status.sock');
  async function liveNow() {
    const s = await fetchStatus(outStatus).catch(() => null);
    const up = Object.values(s?.destinations ?? {}).filter((d) => d.up).map((d) => (d.ingest ?? '').replace(/:\d+$/, ''));
    stage.live?.({
      youtube: up.some((h) => /(^|\.)youtube\.com$/.test(h)),
      twitch: up.some((h) => /(^|\.)(twitch\.tv|live-video\.net)$/.test(h)),
    });
  }
  let asking = false;
  const fovAt = perVm(() => 0);
  const fps = perVm(() => ({ at: 0, seen: [] }));
  function noteFps(vm, n) {
    const f = fps[vm];
    f.seen.push(n);
    if (f.seen.length < 12) return;
    const s = [...f.seen].sort((a, b) => a - b);
    f.seen = [];
    if (s[6] >= 25 && s[0] >= 15) return;
    log(`VM${vm}'s game drew ${s[6]} fps over the last minute (the slowest second ${s[0]}, the fastest ${s[11]})`);
  }
  const hangGuard = new HangGuard({
    snapshots: (vm) => { const s = slots.slot(vm); return s.machine ? snaps.rolling(s.machine).map((r) => r.at) : []; },
    recover: (vm, at) => bot?.gate.recoverBlack?.(vm, at, undefined, 'it stopped answering'),
    log,
  });
  async function playNow() {
    if (asking) return;
    asking = true;
    try {
      for (const vm of VMS) {
        const sl = slots.slot(vm);
        mix?.ducks(sl.unit ?? vm, sl.profile?.ducksMusic !== false);
        const watched = Boolean(sl.profile?.playState && sl.ready && sl.helper);
        const m = watched ? await (sl.helper.mode?.() ?? Promise.resolve(null)).catch(() => null) : null;
        hangGuard.seen(vm, watched && sl.ready && sl.pending === 0 ? m != null : null);
        stage.play?.(vm, m ? m === 'play' : null);
        stage.items?.(vm, m === 'items');
        if (!watched) { fovAt[vm] = 0; stage.fov?.(vm, null); }
        else if (m === 'play' && Date.now() - fovAt[vm] >= FOV_EVERY_MS) {
          fovAt[vm] = Date.now();
          stage.fov?.(vm, await (sl.helper.fov?.() ?? Promise.resolve(null)).catch(() => null));
        }
        if (m === 'play' && Date.now() - fps[vm].at >= FPS_EVERY_MS) {
          fps[vm].at = Date.now();
          const n = await (sl.helper.fps?.() ?? Promise.resolve(null)).catch(() => null);
          if (n != null) noteFps(vm, n);
        }
        stage.slotmap?.(vm, m === 'items' ? await sl.helper.slots().catch(() => null) : null);
      }
    } finally {
      asking = false;
    }
  }
  const blackGuard = new BlackGuard({
    slot: (vm) => {
      const s = slots.slot(vm);
      return { machine: s.vmctl ? s.machine : null, guarded: !fake && s.profile?.blackGuard !== false, busy: !s.ready || s.pending > 0 };
    },
    grab: async (vm) => {
      const s = slots.slot(vm);
      await s.vmctl.cmd('screendump', { filename: '/vm/.black.ppm', format: 'ppm' });
      return parsePpm(await readFile(join(slots.dataDir(s.machine), '.black.ppm')));
    },
    wake: (vm) => slots.slot(vm).vmctl.combo(['l_shift']),
    snapshots: (machine) => snaps.rolling(machine).map((r) => r.at),
    recover: (vm, at) => bot?.gate.recoverBlack?.(vm, at),
    log,
  });
  const intervals = timers ? [
    setInterval(() => core.tick(), 1000),
    setInterval(() => blackGuard.round(), BLACK_CHECK_MS),
    setInterval(() => playNow(), 500),
    setInterval(() => liveNow(), 5000),
    setInterval(() => keepFeats(), 30_000),
    setInterval(() => slots.savePointers().catch((e) => log(`pointer positions: ${e.message}`)), 5000),
    setInterval(() => slots.syncClocks(), 10 * MIN),
    setInterval(() => slots.expireParked().catch((e) => log(`parked guests: ${e.message}`)), MIN),
    setInterval(() => lanHub(), MIN),
    setInterval(() => core.snapshotRound(), everyMs),
    setInterval(() => refreshSystems().catch((e) => log(`guest images: ${e.message}`))
      .then(() => snaps.scanBases(Object.keys(profiles))).catch((e) => log(`base states: ${e.message}`)), 10_000),
  ] : [];
  return core;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = process.argv.slice(2).find((a) => a.startsWith('--fake-guests'));
  const fake = arg ? { systems: arg.includes('=') ? arg.split('=')[1].split(',').filter(Boolean) : FAKE_SYSTEMS } : null;
  const chat = (await import('../config/chat.js')).default;
  const core = await startCore({ chat, fake });
  log0(`core running${fake ? ` with fake guests (${fake.systems.join(', ')})` : ''}; guest images: ${core.systems.join(', ') || 'none'}`);
  let stopping = false;
  const bye = (vms) => async () => {
    if (stopping) return;
    stopping = true;
    await core.stop({ vms });
    process.exit(0);
  };
  process.once('SIGINT', bye('hibernate'));
  process.once('SIGTERM', bye('hibernate'));
  process.once('SIGUSR2', bye('keep'));
  process.on('SIGHUP', () => core.bot.reload());
}

function log0(msg) {
  console.log(msg);
}

async function hostToken(runRoot) {
  const file = join(runRoot, 'host-token');
  const kept = (await readFile(file, 'utf8').catch(() => '')).trim();
  if (/^[\w-]{24,}$/.test(kept)) return kept;
  const token = randomBytes(18).toString('base64url');
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return token;
}
