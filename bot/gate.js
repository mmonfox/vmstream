import { parse, BIG, INPUT } from './parser.js';
import { systemOf } from '../config/systems.js';
import { WordFilter, GuestWords, typedText } from './wordfilter.js';
import { NameBook } from './names.js';
import { People } from './people.js';
import { Machines, OS_LABEL, osOfMachine, unitOfMachine, closedHint, VMS } from './machines.js';
import { Votes, needFor } from './votes.js';
import { Rolling, Bookmarks } from './snapshots.js';
import { plan } from './turns.js';
import { Arbiter } from './arbiter.js';
import { Lines, State } from './lines.js';
import { upgradeState } from './state.js';
import { tilePlace, streamToGuest, layoutFor } from './grid.js';
import { padFor, padHit } from '../stage/page/js/pad.js';
import { Abuse, harmOf } from './abuse.js';
import { Feats } from './feats.js';

const CLICKS = new Set(['click', 'rclick', 'dclick']);
const STREAM_ACTS = { click: ['click', '!c'], dclick: ['dclick', '!dc'], rclick: ['rclick', '!rc'], drag: ['drag', '!d'], hold: ['mousehold', 'held'], scroll: ['scroll', '!scroll'] };
const STREAM_TURN_MAX = 20;
const PATH_MAX = 24;
const DRAG_MS = [200, 3000];
const HOVER_QUIET_MS = 20_000;
const BLACK_UNDO_MS = 10 * 60_000;
const HOVER_STEP_MS = 1000 / 60;
const HOVER_STEP_PX = 40;
const HOVER_STEPS_MAX = 6;
const HOST_LIVE_MAX_MS = 3000;
const COMMANDS_ONLY = { has: (os) => Boolean(systemOf(os)?.game?.commandsOnly) };
const clampTo = (n, [lo, hi], d) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? Math.round(n) : d));
const MIN = 60_000;
const SLIP_WORDS = new Set(['mine', 'jump', 'walk', 'use', 'eat', 'hit', 'inv', 'sprint', 'sneak', 'swim', 'craft', 'place']);
const SLIP_RECENT_MS = 2 * MIN;
const WORK_KEEP_MS = 5 * MIN;
const SCORED_BIG = new Set(['os', 'revert', 'reset', 'close', 'load', 'reboot', 'unrevert']);
const REPEAT_MS = 30_000;

export function voteView(v) {
  return {
    id: v.id, vm: v.vm, question: v.question, asker: v.asker, need: v.need, slim: v.slim,
    yes: [...v.yes.values()], no: [...v.no.values()], state: v.state, closesAt: v.closesAt,
  };
}

function withCursor(cmd, cursor) {
  if (cmd.steps) {
    const steps = cmd.steps.map((s) => withCursor(s, cursor));
    return steps.includes(null) ? null : { ...cmd, steps };
  }
  if (!CLICKS.has(cmd.verb) || cmd.target) return cmd;
  return cursor ? { ...cmd, target: cursor } : null;
}

export class Gate {
  #msg = null;
  #filters = new WeakMap();
  #clickView = null;
  #hover = new Map();
  #loaded = new Map();
  #consoleKey = null;
  #top = { key: null, who: null, at: -Infinity };

  constructor({ config, stage, actions, moderation, clock, guests = {}, onError = () => {}, state = {} }) {
    Object.assign(this, { config, stage, actions, moderation, clock, onError, guests });
    const st = upgradeState(state);
    this.state = st;
    const limits = () => config.current.limits;
    this.names = new NameBook({ isBlocked: (n) => this.filter().find(n) !== null, maxLen: () => limits().names.maxLen, data: st.names });
    this.people = new People(this.names, limits, st.people);
    this.machines = new Machines('vista', st.machines);
    this.votes = new Votes(() => limits().votes, st.votes);
    this.rolling = new Rolling(() => limits().snapshots.tiers, st.rolling);
    this.bookmarks = new Bookmarks(() => limits().bookmarks.perSystem, st.bookmarks);
    this.words = new GuestWords(st.words);
    this.lines = new Lines(st.lines);
    this.cursors = st.cursors;
    this.undo = st.undo;
    this.systemUndo = st.systemUndo;
    this.hostHeld = st.host.held;
    this.hostLive = (st.host.live ??= new Map());
    this.host = st.hostPerson;
    this.activity = st.activity;
    this.work = st.work;
    this.abuse = new Abuse(() => limits().abuse, st.abuse);
    this.feats = new Feats(st.feats, (p, title) => this.stage.system(title, { kind: 'feat', sub: p.name }));
    this.lastBig = st.lastBig;
    const now0 = clock.now();
    this.usage = (st.usage ??= {});
    for (const vm of VMS) this.usage[vm] ??= { last: now0, minutes: [] };
    const onPressed = (vm) => (it, target) => this.#pressed(vm, it, target);
    const onRan = (vm) => (it) => this.#ran(vm, it);
    this.arbiters = new Map(VMS.map((vm) => [vm, new Arbiter({ vm, guest: guests[vm], clock, stage, limits, onError, onPressed: onPressed(vm), onRan: onRan(vm), data: st.arbiters[vm] })]));
  }

  #ran(vm, it) {
    this.#acted(vm, it.who, this.clock.now());
    const m = this.#hover.get(vm);
    if (m) m.at = null;
    const p = this.people.get(it.who);
    if (p && it.line) this.feats.event('ran', p, { cmd: it.cmd, state: it.line.state, detail: it.line.detail, vm }, this.clock.now());
  }

  #featCmd(p, cmd, line, now) {
    const state = line?.state ?? (cmd.error ? 'failed' : 'ok');
    this.feats.event('cmd', p, { cmd, state, vm: line?.vm ?? p.vm, minutes: this.people.activeMinutes(p, now), active: this.people.activeCount(now, p) }, now);
  }

  #acted(vm, who, now, work = true) {
    if (work) this.#used(vm, now);
    for (const [seen, keepMs] of [[this.activity[vm], HOVER_QUIET_MS], [work ? this.work[vm] : null, WORK_KEEP_MS]]) {
      if (!seen) continue;
      for (const [id, at] of Object.entries(seen)) if (now - at >= keepMs) delete seen[id];
      seen[who] = now;
    }
  }

  #used(vm, now) {
    const u = this.usage[vm];
    if (!u) return;
    u.last = Math.max(u.last, now);
    const m = Math.floor(now / MIN);
    if (u.minutes.at(-1) !== m) u.minutes.push(m);
    while (u.minutes.length && u.minutes[0] < m - 60) u.minutes.shift();
  }

  #autoClose(now) {
    const { idleMinutes, favour } = this.cfg.limits.autoClose ?? {};
    const open = this.machines.open();
    if (!idleMinutes || open.length < 2) return;
    if (this.hostHeld.size || this.hostLive.size || this.votes.openCount()) return;
    const { live } = this.#streamView(now);
    if (!open.every((vm) => live[vm])) return;
    const f = (vm) => favour?.[this.machines.osOf(vm)] ?? 1;
    const idle = (vm) => (now - this.usage[vm].last) / f(vm);
    const limit = idleMinutes * MIN;
    if (open.every((vm) => idle(vm) < limit)) return;
    const hour = Math.floor(now / MIN) - 60;
    const use = (vm) => this.usage[vm].minutes.filter((m) => m >= hour).length * f(vm);
    const quiet = open.filter((vm) => idle(vm) >= limit / 2);
    const vm = quiet.reduce((a, b) => (use(a) !== use(b) ? (use(a) < use(b) ? a : b) : idle(a) >= idle(b) ? a : b));
    const why = `unused ${Math.round((now - this.usage[vm].last) / MIN)} min`;
    const last = open.at(-1);
    if (vm < last) this.#carryOut({ kind: 'close', vm, os: this.machines.osOf(last) }, `VM${vm} closed · VM${last} moved over`, now, null, why);
    else this.#carryOut({ kind: 'close', vm }, `VM${vm} closed`, now, null, why);
  }

  #maxVms(cfg = this.cfg) {
    return Math.min(VMS.length, Math.max(1, Math.trunc(cfg.limits.vms?.max ?? 1)));
  }

  lastInput(vm) {
    return Math.max(0, ...Object.values(this.work[vm] ?? {}));
  }

  #othersWorked(vm, who, now) {
    const ms = this.cfg.limits.abuse.workSeconds * 1000;
    return Object.entries(this.work[vm] ?? {}).some(([id, at]) => id !== who && now - at < ms);
  }

  #othersAround(p, now) {
    return this.people.activeCount(now, p) > 1;
  }

  #pressed(vm, it, target) {
    this.cursors.set(`${vm}:${it.who}`, target);
    if (!it.host) this.stage.cursor(it.name, vm, target);
  }

  get chatPaused() { return this.state.host.chatPaused; }
  set chatPaused(paused) { this.state.host.chatPaused = paused; }

  get cfg() {
    return this.config.current;
  }

  filter() {
    const c = this.cfg;
    let f = this.#filters.get(c);
    if (!f) {
      f = new WordFilter(c.words);
      this.#filters.set(c, f);
    }
    return f;
  }

  handle(msg, now = this.clock.now()) {
    const cfg = this.cfg;
    const p = this.people.see(msg, now);
    if (this.chatPaused && !p.isOwner) return [];
    const out = [];
    this.#msg = {};
    try {
      const cmds = parse(msg.text, cfg, { systems: this.machines.available() });
      if (!cmds.length) cmds.push(...this.#slip(p, msg.text, now));
      for (const cmd of cmds) {
        if (this.people.isTimedOut(p, now)) break;
        const line = this.#one(p, cmd, now, cfg, p.isOwner);
        if (line) out.push(line);
        this.#featCmd(p, cmd, line, now);
      }
    } finally {
      this.#msg = null;
    }
    return out;
  }

  #slip(p, text, now) {
    const m = /^\s*([a-z]+)(\s+\d{1,2}(\.\d)?)?\s*$/i.exec(text ?? '');
    const w = m?.[1].toLowerCase();
    if (!w || !SLIP_WORDS.has(w) || !(now - p.lastAccepted < SLIP_RECENT_MS) || now - (p.slipAt ?? -Infinity) < MIN) return [];
    p.slipAt = now;
    const raw = text.trim();
    return [Object.freeze({ verb: w, raw, notes: [], error: `commands start with ! · !${raw}` })];
  }

  tick(now = this.clock.now()) {
    for (const v of this.votes.tick(now)) {
      this.stage.vote(voteView(v));
      this.#scoreVote(v, now);
    }
    this.#showScores(now);
    this.#showTop(now);
    this.#autoClose(now);
  }

  #showTop(now) {
    const skip = (p) => p.isOwner || this.people.isTimedOut(p, now) || this.abuse.isGated(p, now);
    const top = this.people.top(now, { skip });
    const key = JSON.stringify(top);
    const who = JSON.stringify(top.map((t) => t.name));
    const t = this.#top;
    if (key === t.key || (who === t.who && now - t.at < MIN)) return;
    this.#top = { key, who, at: now };
    this.stage.top?.(top);
  }

  #showScores(now) {
    const people = this.abuse.list(now);
    const key = JSON.stringify(people);
    if (key === this.#consoleKey) return;
    this.#consoleKey = key;
    this.stage.console?.({ people });
  }

  #scoreVote(v, now) {
    const p = v.scored && v.askerId ? this.people.get(v.askerId) : null;
    if (!p || v.state === 'passed') return;
    const kind = v.state === 'vetoed' ? 'vetoed' : v.no.size > v.yes.size ? 'votedDown' : 'voteFailed';
    if (v.kind !== 'timeout' || kind !== 'voteFailed') this.abuse.add(p, kind, now);
  }

  #noteMachine(key) {
    if (unitOfMachine(key) > 1) this.machines.setPerVm();
  }

  snapshotTaken(vm, at, machine = this.machines.key(vm)) {
    this.#noteMachine(machine);
    this.rolling.taken(machine, at);
    return this.rolling.prune(machine, at);
  }

  snapshotForgotten(machine, at) {
    this.#noteMachine(machine);
    this.rolling.forget(machine, at);
  }

  #points(machine) {
    if (!this.systemUndo.has(machine)) this.systemUndo.set(machine, { reset: null, hib: null });
    return this.systemUndo.get(machine);
  }

  systemPointKept(machine, at) {
    this.#noteMachine(machine);
    this.#points(machine).hib = at;
  }

  systemPointForgotten(machine, at) {
    this.#noteMachine(machine);
    const p = this.#points(machine);
    if (p.reset === at) p.reset = null;
    if (p.hib === at) p.hib = null;
  }

  seed({ slots, rolling, bookmarks, undo, systemPoints, systems, machinesPerVm, units } = {}) {
    if (machinesPerVm) this.machines.setPerVm();
    if (units) this.machines.setUnits(units);
    for (const list of [rolling, bookmarks, undo, systemPoints]) for (const r of list ?? []) this.#noteMachine(r.os);
    if (systems) this.machines.setAvailable(systems);
    if (undo) for (const u of undo) this.undo.set(u.vm, { at: u.at, os: u.os, point: 'vm' });
    if (systemPoints) {
      this.systemUndo.clear();
      for (const p of systemPoints) this.#points(p.os)[p.kind === 'hib' ? 'hib' : 'reset'] = p.at;
    }
    if (slots) for (const vm of VMS) this.machines.set(vm, slots[vm] ?? null);
    if (rolling) {
      const byOs = new Map();
      for (const { os, at } of rolling) byOs.set(os, [...(byOs.get(os) ?? []), at]);
      this.rolling.replaceAll(byOs);
    }
    if (bookmarks) this.bookmarks.replaceAll(bookmarks);
    for (const vm of VMS) if (!this.machines.isOpen(vm)) for (const p of this.people.all()) if (p.vm === vm) p.vm = 1;
  }

  run(signal) {
    return Promise.all([...this.arbiters.values()].map((a) => a.run(signal)));
  }

  hostTake(vm) {
    if (this.hostHeld.has(vm)) return;
    this.hostHeld.add(vm);
    this.arbiters.get(vm).hold(`host has VM${vm}`);
    this.stage.host(vm, true);
    this.stage.system(`Host has VM${vm}`);
  }

  hostRelease(vm) {
    if (!this.hostHeld.delete(vm)) return;
    this.arbiters.get(vm).release();
    this.stage.host(vm, false);
    this.stage.system(`VM${vm} back to chat`);
  }

  hostLiveStart(vm, now = this.clock.now(), name = null) {
    if (name) this.#ownerName = name;
    const a = this.arbiters.get(vm);
    const live = this.hostLive.get(vm);
    if (this.hostHeld.has(vm) || live?.since != null) return null;
    if (!this.machines.isOpen(vm) || !this.#streamView(now).live[vm]) return `VM${vm} isn't running`;
    if (a.current) return 'a chat command is running';
    if (live?.cutAt != null && now - live.cutAt < HOST_LIVE_MAX_MS && a.queue.size) return 'chat has its turn';
    this.hostLive.set(vm, { since: now, waitSince: a.queue.size ? now : null, cutAt: null });
    a.hostLive(true);
    this.#acted(vm, this.#owner(now).id, now);
    return null;
  }

  hostLiveEnd(vm, now = this.clock.now(), { cut = false } = {}) {
    const live = this.hostLive.get(vm);
    if (live?.since == null) return;
    this.hostLive.set(vm, { since: null, waitSince: null, cutAt: cut ? now : null });
    this.#acted(vm, this.#owner(now).id, now);
    this.arbiters.get(vm).hostLive(false);
  }

  hostLiveOver(vm, now = this.clock.now()) {
    const live = this.hostLive.get(vm);
    if (live?.since == null) return false;
    if (!this.arbiters.get(vm).queue.size) {
      live.waitSince = null;
      return false;
    }
    live.waitSince ??= now;
    return now - Math.max(live.since, live.waitSince) >= HOST_LIVE_MAX_MS;
  }

  hostLiveOn(vm) {
    return this.hostLive.get(vm)?.since != null;
  }

  #owner(now, name = null) {
    const owners = [...this.people.all()].filter((x) => x.isOwner && x.platform !== 'host');
    return owners.sort((a, b) => b.lastAccepted - a.lastAccepted)[0]
      ?? this.people.see({ platform: 'host', channelId: 'owner', rawName: name || this.#ownerName || 'host', isOwner: true }, now);
  }

  #ownerName = null;

  hostPauseChat(paused) {
    if (this.chatPaused === paused) return;
    this.chatPaused = paused;
    this.stage.system(paused ? 'Chat paused' : 'Chat back');
  }

  hostTimeOut(name, now = this.clock.now()) {
    const hit = this.names.lookup(name, 1);
    const p = hit.id && this.people.get(hit.id);
    if (!p) return false;
    this.#timeOut(p, now, this.cfg.limits.timeouts.reportMinutes);
    return true;
  }

  hostRun(vm, text, now = this.clock.now()) {
    this.host.vm = vm;
    this.#msg = {};
    try {
      return parse(text, this.cfg, { systems: this.machines.available() }).map((cmd) => this.#one(this.host, cmd, now, this.cfg, true)).filter(Boolean);
    } finally {
      this.#msg = null;
    }
  }

  streamGesture(g, now = this.clock.now(), { fromConsole = false } = {}) {
    const act = Object.hasOwn(STREAM_ACTS, g?.kind) ? STREAM_ACTS[g.kind] : null;
    if ((!act && g?.kind !== 'hover') || this.chatPaused) return null;
    const p = this.people.get(`${g.platform}:${g.channelId}`);
    if (!p || this.people.isTimedOut(p, now)) return null;
    const hit = this.#underStream(g.x, g.y, now, fromConsole);
    if (!act) {
      const on = hit && !this.hostHeld.has(hit.vm) ? hit.vm : null;
      for (const vm of VMS) if (vm !== on) this.stage.cursor(p.name, vm, null);
      if (on) {
        this.stage.cursor(p.name, on, { kind: 'point', x: hit.x, y: hit.y, hover: true });
        if (!this.#commandsOnly(on) && this.#mayFollow(on, p.id, now)) this.#follow(on, hit.x, hit.y, p.id);
        this.#acted(on, p.id, now, false);
      }
      return null;
    }
    if (!hit || this.hostHeld.has(hit.vm)) return null;
    const pad = g.kind === 'click' ? this.#padButton(hit) : null;
    if (pad) return this.#padPress(p, hit.vm, pad, now);
    if (this.#commandsOnly(hit.vm)) return null;
    p.vm = hit.vm;
    this.#acted(hit.vm, p.id, now);
    const target = { kind: 'point', x: hit.x, y: hit.y };
    const [verb, short] = act;
    let raw = `${short} ${hit.x} ${hit.y}`;
    const more = {};
    if (verb === 'drag') {
      const end = this.#underStream(g.x2, g.y2, now, fromConsole);
      if (end?.vm !== hit.vm) return null;
      more.target2 = { kind: 'point', x: end.x, y: end.y };
      raw += ` ${end.x} ${end.y}`;
      const path = this.#streamPath(g.path, hit, end, now);
      if (path) Object.assign(more, { path, ms: clampTo(g.ms, DRAG_MS, 600) });
    } else if (verb === 'mousehold') {
      const { holdMinMs, holdMs } = this.cfg.limits.ceilings;
      more.ms = clampTo(g.ms, [holdMinMs, holdMs], 500);
    } else if (verb === 'scroll') {
      const max = this.cfg.limits.ceilings.scrollNotches;
      more.count = Math.max(-max, Math.min(max, Math.trunc(Number(g.n) || 0)));
      if (!more.count) return null;
      raw += ` ${more.count}`;
    }
    const cmd = Object.freeze({ verb, raw, notes: [], target, ...more, via: 'stream' });
    const line = this.#input(p, cmd, hit.vm, now, this.cfg, '', false);
    this.feats.event('gesture', p, { kind: g.kind, vm: hit.vm }, now);
    return line;
  }

  hostGesture(g, now = this.clock.now()) {
    if (g?.name) this.#ownerName = g.name;
    const p = this.#owner(now);
    return this.streamGesture({ ...g, platform: p.platform, channelId: p.channelId }, now, { fromConsole: true });
  }

  #padButton(hit) {
    let play = null;
    try { play = this.stage.snapshot?.()?.state?.play?.[hit.vm] ?? null; } catch { }
    const pad = padFor(this.machines.osOf(hit.vm), play);
    if (!pad) return null;
    const [w, h] = this.arbiters.get(hit.vm).guest?.screen?.() ?? [1024, 768];
    return padHit(pad, (hit.x + 0.5) / w, (hit.y + 0.5) / h);
  }

  #padPress(p, vm, button, now) {
    p.vm = vm;
    this.#msg = {};
    try {
      let first = null;
      for (const cmd of parse(button.cmd, this.cfg, { systems: this.machines.available() })) {
        const line = this.#one(p, cmd, now, this.cfg, false);
        this.#featCmd(p, cmd, line, now);
        first ??= line;
      }
      return first;
    } finally {
      this.#msg = null;
    }
  }

  #commandsOnly(vm) {
    if (!COMMANDS_ONLY.has(this.machines.osOf(vm))) return false;
    let play = null;
    try { play = this.stage.snapshot?.()?.state?.play?.[vm] ?? null; } catch { }
    return play !== false;
  }

  #streamPath(path, start, end, now) {
    if (!Array.isArray(path) || path.length < 2) return null;
    const v = this.#streamView(now);
    const place = tilePlace(start.vm, v.layout, v.cinema);
    const size = this.arbiters.get(start.vm).guest?.screen?.() ?? [1024, 768];
    const mids = path.slice(1, -1).filter((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1]));
    const keep = mids.length > PATH_MAX - 2 ? Array.from({ length: PATH_MAX - 2 }, (_, i) => mids[Math.floor((i * mids.length) / (PATH_MAX - 2))]) : mids;
    const inner = keep.map(([x, y]) => streamToGuest(x, y, place, size, true)).filter(Boolean).map((q) => [q.x, q.y]);
    return [[start.x, start.y], ...inner, [end.x, end.y]];
  }

  #underStream(fx, fy, now, fromConsole = false) {
    const v = this.#streamView(now);
    if (v.brb && !fromConsole) return null;
    for (const vm of VMS) {
      if (!v.live[vm]) continue;
      const at = streamToGuest(fx, fy, tilePlace(vm, v.layout, v.cinema), this.arbiters.get(vm).guest?.screen?.() ?? [1024, 768]);
      if (at) return { vm, ...at };
    }
    return null;
  }

  #streamView(now) {
    if (this.#clickView && now - this.#clickView.at < 500) return this.#clickView;
    let S = null;
    try { S = this.stage.snapshot?.()?.state ?? null; } catch { }
    const slots = S?.slots;
    const switching = (vm) => Boolean(slots) && !slots[vm] && /^(Switching to|Loading) /.test(S.busy?.[vm]?.label ?? '');
    const live = (vm) => this.machines.isOpen(vm) && (!slots || Boolean(slots[vm])) && !S?.busy?.[vm];
    const shown = VMS.filter((vm) => slots?.[vm] || switching(vm)).length;
    this.#clickView = {
      at: now,
      layout: VMS.some(switching) && S.layoutMode === 'auto' ? layoutFor(shown) : S?.layout ?? layoutFor(this.machines.count()),
      cinema: Boolean(S?.view?.cinema),
      brb: Boolean(S?.view?.brb),
      live: Object.fromEntries(VMS.map((vm) => [vm, live(vm)])),
    };
    return this.#clickView;
  }

  #mayFollow(vm, who, now) {
    const a = this.arbiters.get(vm);
    if (typeof a.guest?.moveTo !== 'function') return false;
    if (this.chatPaused || this.hostHeld.has(vm) || this.hostLiveOn(vm) || a.held || a.current || a.queue.size) return false;
    const v = this.#streamView(now);
    if (v.brb || !v.live[vm]) return false;
    return !Object.entries(this.activity[vm] ?? {}).some(([id, at]) => id !== who && now - at < HOVER_QUIET_MS);
  }

  #follow(vm, x, y, who) {
    let m = this.#hover.get(vm);
    if (!m) this.#hover.set(vm, (m = { target: null, at: null, run: null }));
    m.target = { x, y, who };
    m.run ??= this.#following(vm, m).finally(() => { m.run = null; });
  }

  async #following(vm, m) {
    const g = this.arbiters.get(vm).guest;
    let first = true;
    try {
      while (m.target) {
        const { x, y, who } = m.target;
        m.target = null;
        const [fx, fy] = m.at ?? this.#pointerOf(vm) ?? [x, y];
        const n = Math.min(HOVER_STEPS_MAX, Math.max(1, Math.ceil(Math.hypot(x - fx, y - fy) / HOVER_STEP_PX)));
        for (let i = 1; i <= n && !m.target; i++) {
          if (!first) await this.clock.sleep(HOVER_STEP_MS);
          first = false;
          if (m.target) break;
          if (!this.#mayFollow(vm, who, this.clock.now())) {
            Object.assign(m, { target: null, at: null });
            return;
          }
          const at = [Math.round(fx + ((x - fx) * i) / n), Math.round(fy + ((y - fy) * i) / n)];
          await g.moveTo(...at);
          m.at = at;
        }
      }
    } catch (e) {
      Object.assign(m, { target: null, at: null });
      this.onError(e);
    }
  }

  #pointerOf(vm) {
    try {
      const at = this.stage.snapshot?.()?.state?.pointer?.[vm];
      return Number.isFinite(at?.x) && Number.isFinite(at?.y) ? [at.x, at.y] : null;
    } catch {
      return null;
    }
  }

  hoverSettled(vm) {
    return this.#hover.get(vm)?.run ?? Promise.resolve();
  }

  #one(p, cmd, now, cfg, host) {
    if (!cmd.error && (cmd.verb === 'yes' || cmd.verb === 'no')) {
      if (p !== this.host) this.#cast(p, cmd.number, cmd.verb === 'yes', now);
      return null;
    }
    const vm = cmd.verb === 'close' && !cmd.error ? cmd.number : p.vm;
    if (cmd.error) return this.#fail(p, cmd, vm, cmd.error, cmd.hintKey);
    if (INPUT.has(cmd.verb) || BIG.has(cmd.verb) || cmd.verb === 'aim') this.#acted(vm, p.id, now, INPUT.has(cmd.verb));
    if (cmd.verb === 'pass' || cmd.verb === 'veto') return this.#modDecide(p, cmd, vm, now, host);
    if (cmd.verb === 'brb' || cmd.verb === 'cinema') return this.#view(p, cmd, vm, now, cfg, host);
    if (!host) {
      const running = this.votes.running(this.#voteKey(cmd, vm, cfg));
      if (running) {
        if (running.kind === 'timeout' && cmd.verb === 'report') this.#reportedBy(running.change.id, p, now);
        this.#cast(p, running.id, true, now);
        return null;
      }
      if (this.hostHeld.has(vm) && (INPUT.has(cmd.verb) || BIG.has(cmd.verb) || cmd.verb === 'aim')) {
        return this.#fail(p, cmd, vm, `host has VM${vm}`);
      }
      const last = this.machines.open().at(-1) ?? 1;
      if (cmd.verb === 'close' && vm < last && this.hostHeld.has(last)) return this.#fail(p, cmd, vm, `host has VM${last}`);
    }
    const typed = typedText(cmd);
    if (!host && typed && this.filter().find(this.words.preview(vm, typed))) return this.#blocked(p, cmd, vm, now, cfg);

    switch (cmd.verb) {
      case 'aim': {
        const limited = !host && this.#rateLimited(p, cmd, vm, now, cfg);
        if (limited) return limited.line;
        this.cursors.set(`${vm}:${p.id}`, cmd.target);
        this.stage.cursor(p.name, vm, cmd.target);
        return this.#ok(p, cmd, vm, now);
      }
      case 'keys':
        this.stage.hint(null, 'key names are on the keyboard');
        return this.#ok(p, cmd, vm, now);
      case 'grid':
        return this.#ok(p, cmd, vm, now);
      case 'join': {
        const n = cmd.number;
        if (!this.machines.isOpen(n)) {
          const max = this.#maxVms(cfg);
          const next = this.machines.next();
          if (n === 1) return this.#fail(p, cmd, vm, closedHint(1));
          if (n > max) return this.#fail(p, cmd, vm, max === 1 ? 'one VM on this stream' : `${max} VMs at most on this stream`);
          if (n !== next) return this.#fail(p, cmd, vm, `VM${next} opens first · !join ${next}`);
          const os = this.#spawnSystem(n, max);
          const err = os ? this.machines.checkSpawn(os, max) : `no system to open VM${n} with`;
          if (err) return this.#fail(p, cmd, vm, err);
          this.machines.set(n, os);
          this.usage[n] = { last: now, minutes: [] };
          this.actions.carryOut({ kind: 'spawn', vm: n, os });
          this.stage.system(`VM${n} → ${OS_LABEL[os]}`);
        }
        p.vm = cmd.number;
        return this.#ok(p, cmd, cmd.number, now, `now on VM${cmd.number}`);
      }
      case 'report': return this.#report(p, cmd, vm, now, cfg, host);
      default:
        if (BIG.has(cmd.verb)) return this.#big(p, cmd, vm, now, cfg, host);
        return this.#input(p, cmd, vm, now, cfg, typed, host);
    }
  }

  #show(line) {
    this.stage.line({ ...line });
    return line;
  }

  #ok(p, cmd, vm, now, detail = '') {
    this.people.accept(p, now);
    return this.#show(this.lines.make(p, cmd, vm, State.OK, detail));
  }

  #fail(p, cmd, vm, detail, hintKey = null) {
    if (hintKey) this.stage.hint(hintKey, `try ${hintKey}`);
    return this.#show(this.lines.make(p, cmd, vm, State.FAILED, detail));
  }

  #rateLimited(p, cmd, vm, now, cfg) {
    if (!this.people.rateWait(p, now)) return null;
    const { commands, windowS } = cfg.limits.rate;
    if (now - p.slowNoticeAt < windowS * 1000) return { line: null };
    p.slowNoticeAt = now;
    this.feats.event('slow', p, { vm }, now);
    if (this.#othersAround(p, now)) this.abuse.add(p, 'rateLimited', now);
    return { line: this.#fail(p, cmd, vm, `slow down · ${commands} per ${windowS} s`) };
  }

  #blocked(p, cmd, vm, now, cfg) {
    const { strikes, strikeMinutes } = cfg.limits.timeouts;
    const n = this.people.strike(p, now);
    this.abuse.add(p, 'filterHit', now);
    const shown = { verb: cmd.verb, raw: `${cmd.raw.split(/\s/)[0]} ····`, notes: [] };
    const detail = n < strikes ? `blocked word, not typed (${n} of ${strikes})` : `blocked word · timed out ${strikeMinutes} min`;
    const line = this.#show(this.lines.make(p, shown, vm, State.FAILED, detail));
    if (n >= strikes) this.#timeOut(p, now, strikeMinutes);
    return line;
  }

  #timeOut(p, now, minutes) {
    this.people.timeOut(p, now, minutes * MIN);
    this.abuse.add(p, 'timedOut', now);
    this.moderation.timeOut({ platform: p.platform, channelId: p.channelId, name: p.name }, minutes * 60);
    for (const a of this.arbiters.values()) a.drop(p.id, 'timed out');
    for (const vm of VMS) this.stage.cursor(p.name, vm, null);
    this.stage.system(`${p.name} timed out · ${minutes} min`);
  }

  #input(p, cmd, vm, now, cfg, typed, host) {
    const inTurn = cmd.via === 'stream' && this.arbiters.get(vm).hasTurn(p.id, now);
    const limited = !host && !inTurn && this.#rateLimited(p, cmd, vm, now, cfg);
    if (limited) return limited.line;
    if (cmd.via === 'stream') {
      const mine = (it) => it.who === p.id && it.cmd.via === 'stream';
      if (inTurn) {
        const a = this.arbiters.get(vm);
        if (a.queue.items().filter(mine).length >= STREAM_TURN_MAX) {
          if (a.queue.othersWaiting(p.id)) this.abuse.add(p, 'gestureFlood', now);
          return null;
        }
      } else {
        for (const b of this.arbiters.values()) b.dropMatching(mine, 'replaced by a newer one');
      }
    }
    const c = withCursor(cmd, this.cursors.get(`${vm}:${p.id}`));
    if (!c) return this.#fail(p, cmd, vm, 'point first with !aim');
    const { units, notes } = plan(c, cfg.limits);
    const cursor = c === cmd ? null : this.cursors.get(`${vm}:${p.id}`) ?? null;
    const line = this.#show(this.lines.make(p, cursor ? { ...cmd, cursor } : cmd, vm, State.WAITING));
    const item = { who: p.id, name: p.name, host: p === this.host, privileged: host, cmd: c, units, notes: [...cmd.notes, ...notes], line, msg: this.#msg };
    if (!this.arbiters.get(vm).enqueue(item)) {
      Object.assign(line, { state: State.FAILED, detail: 'already waiting' });
      return this.#show(line);
    }
    if (typed) this.words.commit(vm, typed, cfg.limits.words.currentWordMax);
    this.#scoreInput(p, cmd, vm, now);
    if (cmd.hintKey) this.stage.hint(cmd.hintKey, cmd.notes.find((n) => n.startsWith('read ')) ?? '');
    this.people.accept(p, now);
    return line;
  }

  #scoreInput(p, cmd, vm, now) {
    const harm = harmOf(cmd);
    const near = harm.size > 0 && this.#othersWorked(vm, p.id, now);
    if (harm.has('keys') && near) this.abuse.add(p, 'destructiveKeys', now);
    if (harm.has('text')) {
      this.abuse.add(p, 'destructiveText', now);
      if (near) this.abuse.add(p, 'destructiveTextNearOthers', now);
    }
    if (cmd.verb === 'type' || cmd.verb === 'send') {
      const again = p.lastText === cmd.text && now - (p.lastTextAt ?? -Infinity) < REPEAT_MS;
      Object.assign(p, { lastText: cmd.text, lastTextAt: now, textRepeats: again ? (p.textRepeats ?? 1) + 1 : 1 });
      if (p.textRepeats >= 3 && this.#othersAround(p, now)) this.abuse.add(p, 'repeats', now);
    }
  }

  #reportedBy(targetId, p, now) {
    const target = this.people.get(targetId);
    if (target && !this.people.isNew(p, now)) this.abuse.reported(target, p.id, now);
  }

  #voteKey(cmd, vm, cfg) {
    switch (cmd.verb) {
      case 'revert': return `revert:${vm}:${cmd.back}`;
      case 'unrevert': case 'reset': case 'reboot': case 'close': return `${cmd.verb}:${vm}`;
      case 'os': return `os:${vm}:${cmd.os}`;
      case 'save': case 'load': return `${cmd.verb}:${vm}:${cmd.name}`;
      case 'report': {
        const hit = this.names.lookup(cmd.query, cfg.limits.names.reportPrefixMin);
        return hit.id ? `timeout:${hit.id}` : null;
      }
      default: return null;
    }
  }

  #big(p, cmd, vm, now, cfg, host) {
    if (!this.machines.isOpen(vm)) return this.#fail(p, cmd, vm, cmd.verb === 'close' ? `VM${vm} isn't open` : closedHint(vm, this.machines.next()));
    const change = this.#bigPlan(cmd, vm, now, cfg);
    if (change.error) return this.#fail(p, cmd, vm, change.error);
    if (host) {
      const line = this.#ok(p, cmd, vm, now);
      this.#carryOut(change.change, change.passText, now, p.id);
      return line;
    }
    if (change.kind === 'save' && !p.isMod) {
      const wait = this.#saveWait(p, now, cfg);
      if (wait) return this.#fail(p, cmd, vm, wait);
      if (change.change.replaces) change.minNeed = 2;
    }
    const sizes = cfg.limits.votes.size;
    if (this.abuse.isGated(p, now) && needFor(change.kind, this.people.activeCount(now, p), sizes) === 0) {
      change.minNeed = Math.max(change.minNeed ?? 0, sizes[change.kind]?.min ?? 2);
    }
    const line = this.#decide(p, cmd, vm, now, cfg, change);
    if (change.kind === 'save' && line.state !== State.FAILED) p.lastSaveAt = now;
    if (line.state !== State.FAILED) this.#scoreBig(p, change, vm, now, cfg);
    return line;
  }

  #scoreBig(p, change, vm, now, cfg) {
    if (!SCORED_BIG.has(change.kind)) return;
    const again = now - (p.lastBigAt ?? -Infinity) < cfg.limits.abuse.quickMinutes * MIN;
    p.lastBigAt = now;
    if (this.#othersAround(p, now)) {
      this.abuse.add(p, 'bigChange', now);
      if (again) this.abuse.add(p, 'quickBigChange', now);
    }
    const vms = change.kind === 'close' ? [vm, this.machines.open().at(-1) ?? vm] : [vm];
    if (vms.some((n) => this.#othersWorked(n, p.id, now))) this.abuse.add(p, 'afterOthersWork', now);
  }

  #saveWait(p, now, cfg) {
    const every = cfg.limits.bookmarks.saveEveryMinutes;
    const left = (p.lastSaveAt ?? -Infinity) + every * MIN - now;
    return left > 0 ? `one save per ${every} min · try in ${Math.ceil(left / MIN)} min` : null;
  }

  #spawnSystem(vm, max) {
    const can = (os) => Boolean(os) && !this.machines.checkSpawn(os, max);
    const unit = this.machines.unitOf(vm);
    const snapped = this.rolling.newest().filter((m) => this.machines.perVm && unitOfMachine(m.os) === unit).sort((a, b) => b.at - a.at)[0];
    const last = this.machines.lastOf(vm) ?? osOfMachine(snapped?.os);
    if (can(last)) return last;
    const running = new Set(this.machines.open().map((v) => this.machines.osOf(v)));
    const list = this.machines.available() ?? Object.keys(OS_LABEL);
    return list.find((os) => !running.has(os) && can(os)) ?? list.find(can) ?? last ?? list[0] ?? null;
  }

  #bigPlan(cmd, vm, now, cfg) {
    const label = (os) => OS_LABEL[os];
    const taken = (os) => (this.machines.perVm ? null : this.machines.runningOn(os, vm));
    switch (cmd.verb) {
      case 'revert': {
        const os = this.machines.osOf(vm);
        const at = this.rolling.pick(this.machines.key(vm), now, cmd.back);
        if (at === null) return { error: 'no snapshot that old' };
        const back = `${cmd.back} min`;
        return { kind: 'revert', question: `VM${vm} back ${back}?`, passText: `VM${vm} back ${back}`, change: { kind: 'revert', vm, os, back: cmd.back, at } };
      }
      case 'unrevert': {
        const u = this.#undoTarget(vm, now, cfg);
        if (!u) return { error: 'nothing to undo' };
        const os = osOfMachine(u.os);
        if (os !== this.machines.osOf(vm) && taken(os)) return { error: `${label(os)} is on VM${taken(os)}` };
        return { kind: 'unrevert', question: `Undo VM${vm}?`, passText: `VM${vm} undone`, change: { kind: 'unrevert', vm, os, at: u.at, point: u.point } };
      }
      case 'reset':
        return { kind: 'reset', question: `Reset VM${vm}?`, passText: `VM${vm} reset`, change: { kind: 'reset', vm, os: this.machines.osOf(vm) } };
      case 'reboot':
        return { kind: 'reboot', question: `Restart VM${vm}?`, passText: `VM${vm} restarting`, change: { kind: 'reboot', vm } };
      case 'close': {
        const last = this.machines.open().at(-1) ?? 1;
        if (last === 1) return { error: 'VM1 closes only while VM2 is open' };
        if (vm < last) {
          return { kind: 'close', question: `Close VM${vm}? VM${last} moves over`, passText: `VM${vm} closed · VM${last} moved over`, change: { kind: 'close', vm, os: this.machines.osOf(last) } };
        }
        return { kind: 'close', question: `Close VM${vm}?`, passText: `VM${vm} closed`, change: { kind: 'close', vm } };
      }
      case 'os': {
        const err = this.machines.checkSwitch(vm, cmd.os);
        if (err) return { error: err };
        return { kind: 'os', question: `VM${vm} → ${label(cmd.os)}?`, passText: `VM${vm} → ${label(cmd.os)}`, change: { kind: 'os', vm, os: cmd.os } };
      }
      case 'save': {
        if (this.filter().find(cmd.name)) return { error: 'blocked word' };
        const os = this.machines.osOf(vm);
        const gone = this.bookmarks.replacedBy(cmd.name, this.machines.key(vm));
        const also = gone && gone.name !== cmd.name ? ` · replaces ${gone.name}` : '';
        return {
          kind: 'save', question: `Bookmark VM${vm} as ${cmd.name}${also}?`, passText: `VM${vm} bookmarked · ${cmd.name}${also}`,
          change: { kind: 'save', vm, os, name: cmd.name, replaces: gone?.name ?? null },
        };
      }
      case 'load': {
        const b = this.bookmarks.find(cmd.name, this.machines.key(vm), (key) => this.machines.owns(vm, key));
        if (!b) return { error: `no bookmark ${cmd.name}` };
        const os = osOfMachine(b.os);
        if (!this.machines.isAvailable(os)) return { error: `${label(os)} isn't here yet` };
        if (taken(os)) return { error: `${label(os)} is on VM${taken(os)}` };
        return { kind: 'load', question: `VM${vm} → ${cmd.name}?`, passText: `VM${vm} → ${cmd.name}`, change: { kind: 'load', vm, name: cmd.name, os, machine: b.os } };
      }
      default: return { error: 'unknown change' };
    }
  }

  #undoTarget(vm, now, cfg) {
    const undoMs = cfg.limits.snapshots.undoMinutes * MIN;
    const u = this.undo.get(vm);
    if (u) {
      const sys = u.point === 'system' ? this.systemUndo.get(u.os) : null;
      const alive = sys ? sys.reset === u.at && (sys.black !== u.at || now - u.at <= undoMs) : now - u.at <= undoMs;
      if (alive) return u;
    }
    const machine = this.machines.key(vm);
    const p = machine && this.systemUndo.get(machine);
    if (!p) return null;
    const reset = p.black === p.reset && now - p.reset > undoMs ? null : p.reset;
    const ats = [reset, p.hib !== null && now - p.hib <= undoMs ? p.hib : null].filter((at) => at !== null && at !== undefined);
    return ats.length ? { at: Math.max(...ats), os: machine, point: 'system' } : null;
  }

  #report(p, cmd, vm, now, cfg, host) {
    const hit = this.names.lookup(cmd.query, cfg.limits.names.reportPrefixMin);
    if (hit.error === 'ambiguous') return this.#fail(p, cmd, vm, `${hit.query} matches several people`);
    if (hit.error) return this.#fail(p, cmd, vm, `no one called ${hit.query || cmd.query}`);
    if (hit.id === p.id) return this.#fail(p, cmd, vm, "can't report yourself");
    const target = this.people.get(hit.id);
    if (target.isOwner) return this.#fail(p, cmd, vm, "can't report the host");
    if (target.isMod) return this.#fail(p, cmd, vm, "can't report a mod");
    const minutes = cfg.limits.timeouts.reportMinutes;
    if (!host) this.#reportedBy(hit.id, p, now);
    if (host) {
      this.#timeOut(target, now, minutes);
      return this.#ok(p, cmd, vm, now);
    }
    return this.#decide(p, cmd, vm, now, cfg, {
      kind: 'timeout',
      family: `timeout:${hit.id}`,
      question: `Time out ${hit.name} · ${minutes} min?`,
      passText: `${hit.name} timed out · ${minutes} min`,
      change: { kind: 'timeout', id: hit.id, minutes },
      solo: () => {
        this.moderation.tellMods({ reporter: p.name, target: hit.name });
        return this.#ok(p, cmd, vm, now, 'mods told');
      },
    });
  }

  #decide(p, cmd, vm, now, cfg, change) {
    const active = this.people.activeCount(now, p);
    const base = needFor(change.kind, active, cfg.limits.votes.size);
    const need = Math.max(base, change.minNeed ?? 0);
    if (need === 0) {
      if (change.solo) return change.solo();
      const line = this.#ok(p, cmd, vm, now, 'no vote needed');
      this.#carryOut(change.change, change.passText, now, p.id);
      return line;
    }
    const wait = this.people.newFor(p, now);
    if (wait > 0) return this.#fail(p, cmd, vm, `new here · you can start votes in ${Math.ceil(wait / MIN)} min`);
    const family = change.family ?? `${cmd.verb}:${vm}`;
    const refusal = this.votes.refuse(family, now);
    if (refusal) return this.#fail(p, cmd, vm, refusal);
    const vote = this.votes.open({
      key: this.#voteKey(cmd, vm, cfg) ?? family, family, kind: change.kind, vm, need, asker: p.name,
      question: change.question, passText: change.passText, change: change.change,
      askerId: p.id, scored: base > 0,
    }, now);
    this.people.accept(p, now);
    const line = this.#show(this.lines.make(p, cmd, vm, State.VOTE, `vote #${vote.id} · needs ${need}`));
    this.#cast(p, vote.id, true, now);
    return line;
  }

  recoverBlack(vm, at, now = this.clock.now(), why = 'it went black') {
    const os = this.machines.osOf(vm);
    if (!os) return;
    const [lastId] = Object.entries(this.work[vm] ?? {}).sort((a, b) => b[1] - a[1])[0] ?? [];
    const last = lastId ? this.people.get(lastId) : null;
    if (last) this.feats.event('crash', last, { why, vm }, now);
    const l = this.#loaded.get(vm);
    const u = l && !l.used && now - l.at <= BLACK_UNDO_MS ? this.#undoTarget(vm, now, this.cfg) : null;
    const uos = u ? osOfMachine(u.os) : null;
    const taken = uos && !this.machines.perVm && uos !== os && this.machines.runningOn(uos, vm) != null;
    if (u && u.at === l.at && !taken) {
      this.#carryOut({ kind: 'unrevert', vm, os: uos, at: u.at, point: u.point }, `VM${vm} undone · ${why}`, now);
      this.#loaded.set(vm, { at: now, used: true });
      return;
    }
    if (at == null) {
      this.#carryOut({ kind: 'reset', vm, os }, `VM${vm} reset · ${why}`, now);
      this.#points(this.machines.key(vm)).black = now;
    } else {
      const back = Math.max(1, Math.round((now - at) / MIN));
      this.#carryOut({ kind: 'revert', vm, os, back, at }, `VM${vm} back ${back} min · ${why}`, now);
    }
    this.#loaded.set(vm, { at: now, used: true });
  }

  #modDecide(p, cmd, vm, now, host) {
    if (!host && !p.isMod) return this.#fail(p, cmd, vm, 'mods only');
    const vote = this.votes.decide(cmd.number, cmd.verb === 'pass', now);
    if (!vote) return this.#fail(p, cmd, vm, `no vote #${cmd.number}`);
    this.stage.vote(voteView(vote));
    if (vote.state === 'passed') this.#carryOut(vote.change, vote.passText, now, vote.askerId);
    else this.#scoreVote(vote, now);
    return this.#ok(p, cmd, vm, now);
  }

  #view(p, cmd, vm, now, cfg, host) {
    if (!host && !p.isMod) {
      const limited = this.#rateLimited(p, cmd, vm, now, cfg);
      return limited ? limited.line : this.#fail(p, cmd, vm, 'mods only');
    }
    if (typeof this.stage.view !== 'function') return this.#fail(p, cmd, vm, 'the stage has no such view');
    let shown = false;
    try { shown = Boolean(this.stage.snapshot?.()?.state?.view?.[cmd.verb]); } catch { }
    this.stage.view({ [cmd.verb]: cmd.on ?? !shown });
    return null;
  }

  #cast(p, id, yes, now) {
    const r = this.votes.cast(id, p, yes, now, this.people.isNew(p, now));
    if (!r.vote) return;
    if (r.counted) this.people.accept(p, now);
    this.stage.vote(voteView(r.vote));
    if (r.passed) this.#carryOut(r.vote.change, r.vote.passText, now, r.vote.askerId);
  }

  #carryOut(change, text, now, by = null, sub = '') {
    if (change.kind === 'timeout') {
      const target = this.people.get(change.id);
      if (target) this.#timeOut(target, now, change.minutes);
      return;
    }
    const { vm } = change;
    this.#undoing(change, now, by);
    if (change.kind === 'reset') {
      const machine = this.machines.key(vm);
      this.undo.set(vm, { at: now, os: machine, point: 'system' });
      this.#points(machine).reset = now;
    } else if (['revert', 'load', 'unrevert'].includes(change.kind)) {
      this.undo.set(vm, { at: now, os: this.machines.key(vm), point: 'vm' });
    }
    if (['revert', 'load', 'unrevert', 'reset'].includes(change.kind)) this.#loaded.set(vm, { at: now, used: false });
    if (['os', 'load', 'unrevert'].includes(change.kind)) this.machines.set(vm, change.os);
    const last = this.machines.open().at(-1) ?? vm;
    if (change.kind === 'close') this.#close(vm, last);
    if (change.kind === 'close') {
      if (vm < last) this.usage[vm] = this.usage[last];
      this.usage[last] = { last: now, minutes: [] };
    } else if (this.usage[vm]) this.usage[vm].last = Math.max(this.usage[vm].last, now);
    if (change.kind === 'save') this.bookmarks.save({ name: change.name, os: this.machines.key(vm, change.os), vm, at: now });
    if (['os', 'load', 'unrevert', 'revert', 'reset', 'close'].includes(change.kind)) this.words.reset(vm);
    const changed = { os: 'the system changed', load: 'a save was loaded', unrevert: 'the VM went back', revert: 'the VM went back', reset: 'the VM was reset', reboot: 'the VM restarted' }[change.kind];
    const msg = this.#msg;
    if (changed) this.arbiters.get(vm)?.interrupt(changed, (it) => msg != null && it.msg === msg);
    if (change.kind === 'close' && vm < last) this.words.reset(last);
    this.actions.carryOut(change);
    this.stage.system(text, sub ? { sub } : undefined);
    const asker = by ? this.people.get(by) : null;
    if (asker) this.feats.event('change', asker, { change, vm }, now);
    if (['reset', 'revert', 'reboot', 'load', 'os'].includes(change.kind)) this.feats.undone(vm, now);
  }

  #undoing(change, now, by) {
    const { vm } = change;
    const last = this.lastBig[vm];
    if (['revert', 'unrevert', 'load'].includes(change.kind) && last?.by && last.by !== by
      && now - last.at <= this.cfg.limits.snapshots.undoMinutes * MIN) {
      const maker = this.people.get(last.by);
      if (maker && !maker.isOwner) this.abuse.add(maker, 'undoneByOthers', now);
    }
    if (SCORED_BIG.has(change.kind)) this.lastBig[vm] = { by, kind: change.kind, at: now };
  }

  #close(vm, last) {
    for (const v of VMS) this.hostLiveEnd(v);
    const moved = `VM${last} moved over to VM${vm}`;
    for (const p of this.people.all()) if (p.vm === last) this.stage.cursor(p.name, last, null);
    if (vm < last) {
      this.machines.swap(vm, last);
      const [ua, ub] = [this.undo.get(vm), this.undo.get(last)];
      this.undo.delete(vm);
      this.undo.delete(last);
      if (ub) this.undo.set(vm, ub);
      if (ua) this.undo.set(last, ua);
      [this.lastBig[vm], this.lastBig[last]] = [this.lastBig[last] ?? null, null];
      this.arbiters.get(vm).dropMatching(() => true, moved);
      for (const p of [...this.people.all(), this.host]) if (p.vm === last) p.vm = vm;
    }
    this.machines.set(last, null);
    this.arbiters.get(last).dropMatching(() => true, vm < last ? moved : `VM${last} closed`);
    for (const p of [...this.people.all(), this.host]) if (p.vm === last) p.vm = 1;
  }
}
