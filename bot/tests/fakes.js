import { ConfigStore, CONFIG_DIR } from '../config.js';
import { Gate } from '../gate.js';

export class FakeClock {
  t = 0;
  #hooks = [];

  now() {
    return this.t;
  }

  at(t, fn) {
    this.#hooks.push({ t, fn });
  }

  async sleep(ms) {
    this.t += ms;
    const due = this.#hooks.filter((h) => h.t <= this.t);
    this.#hooks = this.#hooks.filter((h) => h.t > this.t);
    for (const h of due) h.fn();
    await Promise.resolve();
  }
}

export class FakeGuest {
  calls = [];

  constructor(clock, { size = [1024, 768], elements = [], slots = false, turns = false } = {}) {
    this.clock = clock;
    this.size = size;
    this.elements = elements;
    this.slotList = slots;
    this.turnList = turns;
  }

  async #did(call, ms) {
    this.calls.push(call);
    await this.clock.sleep(ms);
  }

  tap(keys) { return this.#did(['tap', ...keys], 50); }
  keyDown(key) { return this.#did(['down', key], 0); }
  keyUp(key) { return this.#did(['up', key], 0); }
  typeChar(ch) { return this.#did(['char', ch], 40); }
  click(x, y, button, count) { return this.#did(['click', x, y, button, count], 500); }
  drag(x1, y1, x2, y2) { return this.#did(['drag', x1, y1, x2, y2], 1500); }
  hold(x, y, button, ms) { return this.#did(['hold', x, y, button, ms], ms); }
  dragPath(points, ms) { return this.#did(['dragPath', points.map((p) => p.join(',')).join(' '), ms], ms); }
  down(x, y, button) { return this.#did(['mdown', x, y, button], 0); }
  moveTo(x, y) { return this.#did(['mto', x, y], 0); }
  up(button) { return this.#did(['mup', button], 0); }
  glides = [];
  move(dx, dy, ms = 0) { if (ms) this.glides.push(ms); return this.#did(['move', dx, dy], 450); }
  scroll(n) { return this.#did(['scroll', n], 400); }
  async press(label) { await this.#did(['press', label], 1300); return this.elements.includes(label); }
  screen() { return this.size; }
  #slotAsks = 0;
  async slots() { const s = this.slotList; return typeof s === 'function' ? s(this.#slotAsks++) : s; }
  async turn(what) {
    this.calls.push(['turn', what]);
    const t = this.turnList;
    return Array.isArray(t) ? t[Math.min(this.calls.filter((c) => c[0] === 'turn').length - 1, t.length - 1)] : t;
  }

  taps(key) {
    return this.calls.filter((c) => c[0] === 'tap' && c[1] === key).length;
  }
}

export class FakeStage {
  lines = new Map();
  notices = [];
  votes = new Map();
  hints = [];
  cursors = [];
  grids = [];
  badges = [];

  line(l) { this.lines.set(l.id, l); }
  feats = [];
  system(text, o = {}) { this.notices.push(o.sub && o.kind !== 'feat' ? `${text} / ${o.sub}` : text); if (o.kind === 'feat') this.feats.push([o.sub, text]); }
  vote(v) { this.votes.set(v.id, v); }
  hint(key, text) { this.hints.push([key, text]); }
  cursor(who, vm, target) { this.cursors.push([who, vm, target]); }
  grid(vm) { this.grids.push(vm); }
  host(vm, held) { this.badges.push([vm, held]); }
  shown = { cinema: false, brb: false };
  views = [];
  view(v) { this.views.push(v); Object.assign(this.shown, v); }
  pointers = { 1: null, 2: null };
  pointer(vm, p) { this.pointers[vm] = { ...p }; }
  more = {};
  consoles = [];
  console(c) { this.consoles.push(c); }
  snapshot() { return { rev: 0, state: { ...this.more, view: { ...this.shown }, pointer: { ...this.pointers } } }; }
  lineOf(id) { return this.lines.get(id); }
}

export class FakeActions {
  changes = [];
  carryOut(change) { this.changes.push(change); }
}

export class FakeModeration {
  timeouts = [];
  who = [];
  reports = [];
  timeOut(who, seconds) { this.timeouts.push([who.channelId, seconds]); this.who.push(who); }
  tellMods(report) { this.reports.push(report); }
}

export async function loadConfig(dir = CONFIG_DIR) {
  const config = new ConfigStore(dir);
  await config.load();
  return config;
}

function withVms(store, max) {
  let seen = null;
  let out = null;
  return new Proxy(store, {
    get(t, k) {
      if (k !== 'current') { const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v; }
      if (t.current !== seen) {
        seen = t.current;
        out = seen && Object.freeze({ ...seen, limits: Object.freeze({ ...seen.limits, vms: Object.freeze({ max }) }) });
      }
      return out;
    },
  });
}

export async function makeBot({ dir, guest = {}, vms = 4 } = {}) {
  const loaded = await loadConfig(dir);
  const config = vms == null ? loaded : withVms(loaded, vms);
  const clock = new FakeClock();
  const stage = new FakeStage();
  const actions = new FakeActions();
  const moderation = new FakeModeration();
  const guests = { 1: new FakeGuest(clock, guest), 2: new FakeGuest(clock, guest), 3: new FakeGuest(clock, guest), 4: new FakeGuest(clock, guest) };
  const gate = new Gate({ config, stage, actions, moderation, clock, guests, onError: (e) => { throw e; } });
  const say = (channelId, text, rawName = channelId, extra = {}) =>
    gate.handle({ platform: 'youtube', channelId, rawName, text, ts: clock.now(), isMod: false, isOwner: false, ...extra });
  return { config, clock, stage, actions, moderation, guests, gate, say };
}
