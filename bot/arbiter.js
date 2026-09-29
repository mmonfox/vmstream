import { State, waitingDetail } from './lines.js';
import { systemOf } from '../config/systems.js';
import { toPixels } from './grid.js';
import { turnIsUp } from './turns.js';
import { COUNTS_PER_DEGREE, MC_FOV_DEG, turnMs } from './parser.js';
import { hasGameText } from './gametext.js';

const REACH_M = 4.5;
const WALK_M_S = 4.317;
const STOP_M = 2;
const WALKING = new Set(['walk', 'back', 'left', 'right', 'sprint']);
const BESIDE = new Set(['jump', 'swim', 'look', 'hit', 'use', 'eat', 'slot', 'sneak']);

export const privileged = (it) => Boolean(it.privileged || it.host);

export const isStream = (it) => it.cmd?.via === 'stream';

export const queueData = () => ({ items: [], seq: 0, tick: 0, lastServed: new Map() });

export const arbiterData = () => ({ queue: queueData(), current: null, held: null, live: false, owner: null, running: null, wake: null, turn: null });

export class FairQueue {
  constructor(maxWaiting, data = queueData()) {
    this.maxWaiting = maxWaiting;
    this.d = data;
  }

  get size() {
    return this.d.items.length;
  }

  items() {
    return [...this.d.items];
  }

  push(item) {
    if (privileged(item) || isStream(item)) {
      item.seq = ++this.d.seq;
      this.d.items.push(item);
      return { ok: true };
    }
    const same = (a, b) => a.toLowerCase().replace(/\s+/g, ' ') === b.toLowerCase().replace(/\s+/g, ' ');
    const mine = this.d.items.filter((it) => it.who === item.who && !it.paused && !isStream(it));
    if (mine.some((it) => same(it.cmd.raw, item.cmd.raw))) return { ok: false };
    let replaced;
    if (mine.length >= this.maxWaiting()) {
      replaced = mine.find((it) => !(item.msg && it.msg === item.msg));
      if (replaced) this.d.items.splice(this.d.items.indexOf(replaced), 1);
    }
    item.seq = ++this.d.seq;
    this.d.items.push(item);
    return { ok: true, replaced };
  }

  order() {
    const served = new Map(this.d.lastServed);
    let tick = this.d.tick;
    const left = [...this.d.items].sort((a, b) => a.seq - b.seq);
    const out = [];
    while (left.length) {
      let best = 0;
      const rank = (it) => (privileged(it) ? -Infinity : served.get(it.who) ?? -1);
      for (let i = 1; i < left.length; i++) if (rank(left[i]) < rank(left[best])) best = i;
      const [it] = left.splice(best, 1);
      out.push(it);
      served.set(it.who, ++tick);
    }
    return out;
  }

  next(only = () => true) {
    const it = this.order().find(only);
    if (!it) return null;
    this.d.items.splice(this.d.items.indexOf(it), 1);
    this.d.lastServed.set(it.who, ++this.d.tick);
    return it;
  }

  take(it) {
    this.d.items.splice(this.d.items.indexOf(it), 1);
    this.d.lastServed.set(it.who, ++this.d.tick);
    return it;
  }

  requeue(item) {
    item.paused = true;
    item.seq = ++this.d.seq;
    this.d.items.push(item);
  }

  othersWaiting(who) {
    return this.d.items.some((it) => it.who !== who);
  }

  drop(match) {
    const gone = this.d.items.filter(match);
    this.d.items = this.d.items.filter((it) => !match(it));
    return gone;
  }
}

const EDGE = 'stopped at the edge';
const MINE_MARGIN_MS = 100;
const MINE_POLL_MS = 100;
const MINE_SLOW = 1.5;
const SLOT_SETTLE_MS = 150;
const PLAY_GRACE_MS = 700;
const IN_PLAY = 'the game has the mouse · !inv first, or !look C7';
const trait = (os, name) => Boolean(systemOf(os)?.game?.[name]);
const GRABS = { has: (os) => trait(os, 'grabs') };
const FLIP_X = { has: (os) => trait(os, 'flipX') };
const TEXT_BOXES = { has: (os) => trait(os, 'textBoxes') };
const TEXT_CLOSE_TRIES = 5;
const TEXT_PAGE_MS = 350;
const PILLAR_DEG = 15;
const PILLAR_WAIT_MS = 50;
const PILLAR_JUMP_MS = 300;
const PILLAR_HOLD_MS = 700;
const GRACE_MS = 800;
const STEP_MS = 1000 / 60;

function along(pts, n) {
  const legs = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i].x, p.y - pts[i].y));
  const total = legs.reduce((a, b) => a + b, 0);
  const end = pts.at(-1);
  if (!total) return [[end.x, end.y]];
  const out = [];
  for (let k = 1; k <= n; k++) {
    let d = (total * k) / n;
    let i = 0;
    while (i < legs.length - 1 && d > legs[i]) { d -= legs[i]; i += 1; }
    const f = legs[i] ? Math.min(1, d / legs[i]) : 1;
    out.push([Math.round(pts[i].x + (pts[i + 1].x - pts[i].x) * f), Math.round(pts[i].y + (pts[i + 1].y - pts[i].y) * f)]);
  }
  return out;
}

export class Arbiter {
  constructor({ vm, guest, clock, stage, limits, onError = () => {}, onPressed = () => {}, onRan = () => {}, data = arbiterData() }) {
    Object.assign(this, { vm, guest, clock, stage, limits, onError, onPressed, onRan });
    this.d = data;
    this.queue = new FairQueue(() => limits().queue.maxWaiting, data.queue);
  }

  get current() { return this.d.current; }
  set current(item) { this.d.current = item; }

  get held() { return this.d.held; }
  set held(reason) { this.d.held = reason; }

  #show(line) {
    this.stage.line({ ...line });
  }

  enqueue(item) {
    const r = this.queue.push(item);
    if (!r.ok) return false;
    if (r.replaced) {
      Object.assign(r.replaced.line, { state: State.FAILED, detail: 'replaced by a newer one' });
      this.#show(r.replaced.line);
    }
    this.refresh();
    this.d.wake?.();
    return true;
  }

  drop(who, detail) {
    this.#dropWhere((it) => it.who === who, detail);
  }

  dropMatching(match, detail) {
    this.#dropWhere(match, detail);
  }

  hold(reason) {
    this.held = reason;
    this.#dropWhere((it) => !privileged(it), reason);
  }

  release() {
    this.held = null;
    this.d.wake?.();
  }

  interrupt(detail, keep = () => false) {
    if (this.current && !keep(this.current)) this.#stopped = { item: this.current, detail };
    this.#dropWhere((it) => !keep(it), detail);
  }

  #stopped = null;
  #interrupted(item) { return this.#stopped?.item === item; }

  hostLive(on) {
    this.d.live = Boolean(on);
    if (!on) this.d.wake?.();
  }

  get live() { return Boolean(this.d.live); }

  #dropWhere(match, detail) {
    for (const it of this.queue.drop(match)) {
      Object.assign(it.line, { state: State.FAILED, detail });
      this.#show(it.line);
    }
    this.refresh();
  }

  refresh() {
    for (const [i, it] of this.queue.order().entries()) {
      const state = it.paused ? State.PAUSED : State.WAITING;
      const detail = waitingDetail(i + 1, it.paused);
      if (it.line.state !== state || it.line.detail !== detail) {
        Object.assign(it.line, { state, detail });
        this.#show(it.line);
      }
    }
  }

  hasTurn(who, now = this.clock.now()) {
    const t = this.d.turn;
    if (!t || t.who !== who) return false;
    return !turnIsUp(t.started, now, this.limits().turn.sliceS * 1000, this.queue.othersWaiting(who));
  }

  #next(now) {
    const only = this.held ? privileged : () => true;
    const t = this.d.turn;
    if (t && this.hasTurn(t.who, now)) {
      const mine = this.queue.items().filter((it) => it.who === t.who && isStream(it) && only(it)).sort((a, b) => a.seq - b.seq);
      if (mine.length) {
        t.stream = true;
        return this.queue.take(mine[0]);
      }
      if (t.stream && t.lastAt != null && now - t.lastAt < GRACE_MS && this.queue.order().some(only)) return 'wait';
    }
    const it = this.queue.next(this.held ? privileged : undefined);
    if (it) this.d.turn = { who: it.who, started: now, lastAt: null, stream: isStream(it) };
    return it;
  }

  async runOne() {
    if (this.live) return false;
    const item = this.#next(this.clock.now());
    if (item === 'wait') {
      await this.clock.sleep(50);
      return true;
    }
    if (!item) return false;
    this.current = item;
    const started = this.clock.now();
    Object.assign(item.line, { state: State.RUNNING, detail: '' });
    this.#show(item.line);
    this.refresh();
    try {
      if (TEXT_BOXES.has(this.#os()) && item.cmd?.game) await this.#closeText();
      while (item.units.length) {
        if (this.#heldFrom(item)) return true;
        if (this.#interrupted(item)) {
          Object.assign(item.line, { state: State.FAILED, detail: this.#stopped.detail });
          this.#show(item.line);
          return true;
        }
        const sliceMs = this.limits().turn.sliceS * 1000;
        if (turnIsUp(started, this.clock.now(), sliceMs, this.queue.othersWaiting(item.who))) {
          this.queue.requeue(item);
          this.refresh();
          return true;
        }
        const r = await this.#runUnit(item.units[0], item, started);
        if (r.error) {
          Object.assign(item.line, { state: State.FAILED, detail: r.error });
          this.#show(item.line);
          return true;
        }
        if (r.left > 0) {
          if (this.#heldFrom(item)) return true;
          if (this.#interrupted(item)) continue;
          item.units[0] = { ...item.units[0], steps: [{ ...item.units[0].steps[0], ms: r.left }], ms: r.left };
          this.queue.requeue(item);
          this.refresh();
          return true;
        }
        item.units.shift();
      }
      const notes = [...new Set(item.notes)];
      Object.assign(item.line, { state: notes.length ? State.ADJUSTED : State.OK, detail: [...notes, ...(item.info ?? [])].join(', ') });
      this.#show(item.line);
    } catch (error) {
      Object.assign(item.line, { state: State.FAILED, detail: 'something went wrong' });
      this.#show(item.line);
      this.onError(error);
    } finally {
      this.current = null;
      if (this.#stopped?.item === item) this.#stopped = null;
      if (this.d.turn?.who === item.who) this.d.turn.lastAt = this.clock.now();
      try { this.onRan(item); } catch (e) { this.onError(e); }
    }
    return true;
  }

  #heldFrom(item) {
    if (!this.held || privileged(item)) return false;
    Object.assign(item.line, { state: State.FAILED, detail: this.held });
    this.#show(item.line);
    return true;
  }

  async run(signal) {
    const d = this.d;
    const me = {};
    d.owner = me;
    d.wake?.();
    while (d.running) await d.running;
    while (!signal?.aborted && d.owner === me) {
      const turn = this.runOne();
      d.running = turn;
      const ran = await turn.finally(() => { if (d.running === turn) d.running = null; });
      if (ran || d.owner !== me) continue;
      let alarm = null;
      await new Promise((resolve) => {
        if (!this.live && this.queue.order().some((it) => !this.held || privileged(it))) return resolve();
        alarm = resolve;
        d.wake = resolve;
        signal?.addEventListener('abort', resolve, { once: true });
      });
      if (d.wake === alarm) d.wake = null;
    }
  }

  async #runUnit(unit, item, started) {
    if (unit.split) return { left: await this.#hold(unit.steps[0], item, started) };
    for (const step of unit.steps) {
      const r = step.do === 'mousehold' || (step.do === 'drag' && step.path) ? await this.#gesture(step, item) : await this.#step(step);
      if (r?.error) return r;
      if (r?.note) item.notes.push(r.note);
      if (r?.info) (item.info ??= []).push(r.info);
      if (step.do === 'press') {
        const at = this.#pressedAt(r, item);
        if (at) this.onPressed(item, at);
      }
    }
    return {};
  }

  #pressedAt(r, item) {
    const point = (x, y) => (Number.isFinite(x) && Number.isFinite(y) ? { kind: 'point', x: Math.round(x), y: Math.round(y) } : null);
    if (r?.at) return point(r.at.x, r.at.y);
    let p = null;
    try { p = this.stage.snapshot?.()?.state?.pointer?.[this.vm]; } catch { return null; }
    if (!p || (p.who ?? null) !== (item.host ? null : item.name)) return null;
    return point(p.x, p.y);
  }

  async #hold(step, item, started) {
    const keys = [...(step.with ?? []), step.key, ...(step.then ?? [])];
    const down = [];
    let left = step.ms;
    let beside = null;
    try {
      for (const k of keys) { await this.guest.keyDown(k); down.push(k); }
      while (left > 0) {
        if (!beside) {
          const b = this.#besideOf(item, keys);
          if (b) beside = this.#runBeside(b).finally(() => { beside = null; });
        }
        const chunk = Math.min(100, left);
        await this.clock.sleep(chunk);
        left -= chunk;
        const sliceMs = this.limits().turn.sliceS * 1000;
        if (left > 0 && (turnIsUp(started, this.clock.now(), sliceMs, this.queue.othersWaiting(item.who)) || (this.held && !privileged(item)) || this.#interrupted(item))) break;
      }
    } finally {
      for (const k of down.reverse()) { try { await this.guest.keyUp(k); } catch (e) { this.onError(e); } }
      const b = beside;
      if (b) await b;
    }
    return left;
  }

  #besideOf(item, keys) {
    if (!WALKING.has(item.cmd?.game)) return null;
    const only = this.held ? privileged : () => true;
    const it = this.queue.order().find((c) => only(c) && !isStream(c) && !c.paused && BESIDE.has(c.cmd?.game) && !(c.cmd.keys ?? []).some((k) => keys.includes(k)));
    return it ? this.queue.take(it) : null;
  }

  async #runBeside(item) {
    Object.assign(item.line, { state: State.RUNNING, detail: '' });
    this.#show(item.line);
    this.refresh();
    try {
      for (const u of item.units) {
        const r = u.split ? await this.#plainHold(u.steps[0]) : await this.#runUnit(u, item, this.clock.now());
        if (r?.error) {
          Object.assign(item.line, { state: State.FAILED, detail: r.error });
          this.#show(item.line);
          return;
        }
      }
      const notes = [...new Set(item.notes)];
      Object.assign(item.line, { state: notes.length ? State.ADJUSTED : State.OK, detail: [...notes, ...(item.info ?? [])].join(', ') });
      this.#show(item.line);
    } catch (error) {
      Object.assign(item.line, { state: State.FAILED, detail: 'something went wrong' });
      this.#show(item.line);
      this.onError(error);
    } finally {
      try { this.onRan(item); } catch (e) { this.onError(e); }
    }
  }

  async #plainHold(step) {
    const down = [];
    try {
      for (const k of [...(step.with ?? []), step.key, ...(step.then ?? [])]) { await this.guest.keyDown(k); down.push(k); }
      await this.clock.sleep(step.ms);
    } finally {
      for (const k of down.reverse()) { try { await this.guest.keyUp(k); } catch (e) { this.onError(e); } }
    }
    return {};
  }

  #stops(item) {
    return (this.held && !privileged(item)) || !this.hasTurn(item.who);
  }

  async #gesture(step, item) {
    const g = this.guest;
    const at = (t) => toPixels(t, g.screen());
    const pts = step.do === 'drag' ? step.path.map(([x, y]) => at({ kind: 'point', x, y })) : [at(step.target)];
    const button = step.button ?? 'left';
    const note = pts.some((p) => p.clamped) ? { note: EDGE } : undefined;
    if (this.#play() === true) return { error: IN_PLAY };
    if (this.#play() === false) await this.#toSlot(pts[0].x, pts[0].y);
    if ([g.down, g.moveTo, g.up].every((f) => typeof f === 'function')) {
      try {
        await g.down(pts[0].x, pts[0].y, button);
        if (step.do === 'drag') {
          const route = along(pts, Math.max(1, Math.round(step.ms / STEP_MS)));
          for (const [x, y] of route) {
            if (this.#stops(item)) break;
            await g.moveTo(x, y);
            await this.clock.sleep(step.ms / route.length);
          }
        } else {
          for (let left = step.ms; left > 0 && !this.#stops(item); left -= 50) await this.clock.sleep(Math.min(50, left));
        }
      } finally {
        try { await g.up(button); } catch (e) { this.onError(e); }
      }
      return note;
    }
    const t = this.d.turn;
    const left = t && this.queue.othersWaiting(item.who) ? this.limits().turn.sliceS * 1000 - (this.clock.now() - t.started) : Infinity;
    const ms = Math.max(200, Math.min(step.ms, left));
    if (step.do === 'drag') {
      if (typeof g.dragPath === 'function') await g.dragPath(pts.map((p) => [p.x, p.y]), ms);
      else await g.drag(pts[0].x, pts[0].y, pts.at(-1).x, pts.at(-1).y);
    } else if (typeof g.hold === 'function') await g.hold(pts[0].x, pts[0].y, button, ms);
    else await g.click(pts[0].x, pts[0].y, button, 1);
    return note;
  }

  async #slots() {
    const r = typeof this.guest.slots === 'function' ? await this.guest.slots() : false;
    if (r === false || r === undefined) return { error: "slot numbers are Minecraft's" };
    if (r === null) return { error: "the game's helper didn't answer · a !reset updates it" };
    const all = Array.isArray(r) ? r : r.slots ?? [];
    const list = all.filter((s) => s.n > 0);
    const zero = Array.isArray(r) ? r.find((s) => s.n === 0) : null;
    const held = Array.isArray(r) ? (zero?.count ? { count: zero.count, item: zero.item } : null) : r.held ?? null;
    if (!list.length) return { error: 'no slots on screen · !inv opens them' };
    return { list, held, kind: Array.isArray(r) ? null : r.kind ?? null };
  }

  async #slotAt(n) {
    const r = await this.#slots();
    if (r.error) return r;
    const s = r.list.find((x) => x.n === n && n > 0);
    return s ? { x: Math.round(s.x + s.size / 2), y: Math.round(s.y + s.size / 2) } : { error: `no slot ${n} on screen` };
  }

  async #closeText() {
    for (let i = 0; i < TEXT_CLOSE_TRIES; i++) {
      const frame = await (this.guest.grab?.() ?? Promise.resolve(null)).catch(() => null);
      if (!frame || !hasGameText(frame)) return;
      await this.guest.tap(['space']);
      await this.clock.sleep(TEXT_PAGE_MS);
    }
  }

  #os() {
    try { return this.stage.snapshot?.()?.state?.slots?.[this.vm] ?? null; } catch { return null; }
  }

  #play() {
    try { return this.stage.snapshot?.()?.state?.play?.[this.vm] ?? null; } catch { return null; }
  }

  async #inPlay() {
    if (GRABS.has(this.#os())) return true;
    for (let waited = 0; this.#play() === true; waited += 100) {
      if (waited >= PLAY_GRACE_MS) return true;
      await this.clock.sleep(100);
    }
    return false;
  }

  async #toSlot(x, y) {
    await this.guest.click(x, y, 'left', 0);
    await this.clock.sleep(SLOT_SETTLE_MS);
    await this.guest.move(0, 0);
  }

  async #slotClick(x, y, button, count = 1) {
    await this.#toSlot(x, y);
    await this.guest.click(x, y, button, count);
  }

  async #mv(step) {
    const g = this.guest;
    const r = await this.#slots();
    if (r.error) return r;
    const a = r.list.find((s) => s.n === step.from && s.n > 0);
    if (!a) return { error: `no slot ${step.from} on screen` };
    if (a.role === 'button') return { error: `${step.from} is a button · !c ${step.from} picks it` };
    if (!a.count) return { error: `slot ${step.from} is empty` };
    if (r.held?.count) return { error: 'the pointer carries something · !c a slot for it first' };
    const mid = (s) => [Math.round(s.x + s.size / 2), Math.round(s.y + s.size / 2)];
    if (step.to == null) {
      await this.#toSlot(...mid(a));
      await g.keyDown('l_shift');
      try { await g.click(...mid(a), 'left', 1); } finally { await g.keyUp('l_shift'); }
      return undefined;
    }
    const b = r.list.find((s) => s.n === step.to && s.n > 0);
    if (!b) return { error: `no slot ${step.to} on screen` };
    if (b.role === 'button') return { error: `${step.to} is a button, not a slot` };
    const some = step.count && step.count < a.count ? step.count : null;
    if (some && b.count && b.item !== a.item) return { error: `slot ${step.to} has something else` };
    await this.#slotClick(...mid(a), 'left');
    if (some) {
      await this.#toSlot(...mid(b));
      for (let i = 0; i < some; i++) await g.click(...mid(b), 'right', 1);
    } else await this.#slotClick(...mid(b), 'left');
    const after = await this.#slots();
    if (after.held?.count) await this.#slotClick(...mid(a), 'left');
    return some ? { info: `${some} of ${a.count}` } : undefined;
  }

  async #craft(step) {
    const g = this.guest;
    const r = typeof g.craft === 'function' ? await g.craft(step.what, step.count) : false;
    if (r === false || r === undefined) return { error: "crafting by name is Minecraft's" };
    if (!r) return { error: "the game's helper didn't craft it · a !reset updates it" };
    if (r.none) return { error: `no recipe for ${step.what}` };
    if (r.table) return { error: 'needs a crafting table · !look crafting table then !use' };
    if (r.need) return { error: `missing: ${r.need}` };
    return { info: `${r.made} ${String(r.item).toLowerCase()}` };
  }

  async #face(step) {
    const g = this.guest;
    let t = typeof g.turn === 'function' ? await g.turn(step.what) : false;
    if (t === false || t === undefined) return { error: "turning to things is Minecraft's" };
    if (!t) return { error: "the game's helper didn't answer · a !reset updates it" };
    if (t.none) return { error: `no ${step.what} in sight · turn with !look left 90, or !walk to find one` };
    for (let i = 0; i < 3 && (Math.abs(t.yaw) > 1 || Math.abs(t.pitch) > 1); i++) {
      const dx = Math.round(t.yaw * COUNTS_PER_DEGREE), dy = Math.round(t.pitch * COUNTS_PER_DEGREE);
      await g.move(dx, dy, turnMs(dx, dy));
      const again = await g.turn(step.what);
      if (!again || again.none) break;
      t = again;
    }
    const name = String(t.name || step.what).toLowerCase();
    if (step.reach && t.dist > REACH_M) return { error: `the nearest ${name} is ${Math.round(t.dist)} m away · walk closer` };
    const far = step.hint && t.dist > REACH_M ? ` · !walk ${step.what} goes there` : '';
    return { info: t.dist ? `${name} · ${Math.round(t.dist)} m${far}` : name, dist: t.dist ?? 0 };
  }

  async #lookingDown() {
    const g = this.guest;
    const t = typeof g.turn === 'function' ? await g.turn('down').catch(() => null) : null;
    return Boolean(t && !t.none && Math.abs(t.pitch) <= PILLAR_DEG);
  }

  async #pillar(ms) {
    const g = this.guest;
    const down = [];
    const up = async (k) => { down.splice(down.indexOf(k), 1); await g.keyUp(k); };
    try {
      await g.keyDown('space'); down.push('space');
      await this.clock.sleep(PILLAR_WAIT_MS);
      await g.keyDown('mouse_right'); down.push('mouse_right');
      if (ms) {
        await this.clock.sleep(Math.max(0, ms - PILLAR_WAIT_MS));
      } else {
        await this.clock.sleep(PILLAR_JUMP_MS - PILLAR_WAIT_MS);
        await up('space');
        await this.clock.sleep(PILLAR_HOLD_MS - PILLAR_JUMP_MS);
      }
    } finally {
      for (const k of down.reverse()) { try { await g.keyUp(k); } catch (e) { this.onError(e); } }
    }
    return { info: ms ? 'pillar' : 'with a jump' };
  }

  async #approach(step) {
    const g = this.guest;
    const f = await this.#face({ what: step.what });
    if (f.error) return f;
    if (step.far && f.dist <= REACH_M - 0.5) return undefined;
    const ms = Math.min(step.maxMs, Math.round(((f.dist - STOP_M) / WALK_M_S) * 1000));
    if (ms < 150) return step.far ? undefined : { info: f.info };
    const keys = ['w', ...(step.then ?? [])];
    const down = [];
    try {
      for (const k of keys) { await g.keyDown(k); down.push(k); }
      await this.clock.sleep(ms);
    } finally {
      for (const k of down.reverse()) { try { await g.keyUp(k); } catch (e) { this.onError(e); } }
    }
    return step.far ? undefined : { info: f.info };
  }

  async #step(step) {
    const g = this.guest;
    switch (step.do) {
      case 'tap': return void (await g.tap(step.keys));
      case 'char': return void (await g.typeChar(step.ch));
      case 'hold': {
        const keys = [...(step.with ?? []), step.key, ...(step.then ?? [])];
        const down = [];
        try {
          for (const k of keys) { await g.keyDown(k); down.push(k); }
          await this.clock.sleep(step.ms);
        } finally {
          for (const k of down.reverse()) { try { await g.keyUp(k); } catch (e) { this.onError(e); } }
        }
        return undefined;
      }
      case 'mine': {
        const t = typeof g.mineTime === 'function' ? await g.mineTime() : null;
        if (t?.none) return { error: 'nothing in reach · !mine log walks to one' };
        if (t?.never) return { error: "that block can't be broken" };
        if (t?.ms > step.maxMs) return { error: `that takes ${Math.round(t.ms / 1000)} s with this in hand` };
        if (t?.ms == null) {
          await g.keyDown('mouse_left');
          try { await this.clock.sleep(step.fallbackMs); } finally { await g.keyUp('mouse_left'); }
          return undefined;
        }
        const cap = Math.min(step.maxMs, Math.round(t.ms * MINE_SLOW) + MINE_MARGIN_MS);
        const start = this.clock.now();
        await g.keyDown('mouse_left');
        try {
          await this.clock.sleep(Math.min(cap, t.ms + MINE_MARGIN_MS));
          for (let left = cap - (this.clock.now() - start); left > 0; left = cap - (this.clock.now() - start)) {
            const now = await g.mineTime().catch(() => null);
            if (now?.ms !== t.ms) break;
            await this.clock.sleep(Math.min(MINE_POLL_MS, left));
          }
        } finally { await g.keyUp('mouse_left'); }
        return { info: `${(t.ms / 1000).toFixed(1)} s` };
      }
      case 'use': {
        if (step.ms) {
          if (await this.#lookingDown()) return this.#pillar(step.ms);
          await g.keyDown('mouse_right');
          try { await this.clock.sleep(step.ms); } finally { await g.keyUp('mouse_right'); }
          return undefined;
        }
        const ms = typeof g.useTime === 'function' ? await g.useTime().catch(() => null) : null;
        if (!(ms > 0) && (await this.#lookingDown())) return this.#pillar();
        if (!(ms > 0)) return void (await g.tap(['mouse_right']));
        await g.keyDown('mouse_right');
        try { await this.clock.sleep(Math.min(step.maxMs, ms)); } finally { await g.keyUp('mouse_right'); }
        return undefined;
      }
      case 'mv': return this.#mv(step);
      case 'craft': return this.#craft(step);
      case 'face': return this.#face(step);
      case 'approach': return this.#approach(step);
      case 'click': {
        if (step.target && (await this.#inPlay())) return { error: IN_PLAY };
        const p = !step.target ? {} : step.target.kind === 'slot' ? await this.#slotAt(step.target.n) : toPixels(step.target, g.screen());
        if (p.error) return p;
        const mods = step.mods ?? [];
        const down = [];
        try {
          if (step.target && (step.target.kind === 'slot' || this.#play() === false)) await this.#toSlot(p.x, p.y);
          for (const k of mods) { await g.keyDown(k); down.push(k); }
          if (!step.target) {
            for (let i = 0; i < (step.count ?? 1); i++) await g.tap([step.button === 'right' ? 'mouse_right' : 'mouse_left']);
            return undefined;
          }
          await g.click(p.x, p.y, step.button, step.count);
        } finally {
          for (const k of down.reverse()) { try { await g.keyUp(k); } catch (e) { this.onError(e); } }
        }
        return p.clamped ? { note: EDGE } : undefined;
      }
      case 'wait': return void (await this.clock.sleep(step.ms));
      case 'hover': {
        if (await this.#inPlay()) return { error: IN_PLAY };
        const p = step.target?.kind === 'slot' ? await this.#slotAt(step.target.n) : toPixels(step.target, g.screen());
        if (p.error) return p;
        await g.click(p.x, p.y, 'left', 0);
        return p.clamped ? { note: EDGE } : undefined;
      }
      case 'drag': {
        if (await this.#inPlay()) return { error: IN_PLAY };
        const at = (t) => (t?.kind === 'slot' ? this.#slotAt(t.n) : toPixels(t, g.screen()));
        const a = await at(step.from);
        if (a.error) return a;
        const b = await at(step.to);
        if (b.error) return b;
        if (step.from?.kind === 'slot' || this.#play() === false) await this.#toSlot(a.x, a.y);
        await g.drag(a.x, a.y, b.x, b.y);
        return a.clamped || b.clamped ? { note: EDGE } : undefined;
      }
      case 'move': {
        const dx = step.glide && FLIP_X.has(this.#os()) ? -step.dx : step.dx;
        return void (await g.move(dx, step.dy, step.glide ? turnMs(step.dx, step.dy) : 0));
      }
      case 'lookat': {
        const [w, h] = g.screen();
        const p = toPixels(step.target, [w, h]);
        const f = (h / 2) / Math.tan((MC_FOV_DEG / 2) * Math.PI / 180);
        const dx = p.x - w / 2;
        const yaw = Math.atan2(dx, f) * 180 / Math.PI;
        const pitch = Math.atan2(p.y - h / 2, Math.hypot(dx, f)) * 180 / Math.PI;
        const mx = Math.round(yaw * COUNTS_PER_DEGREE), my = Math.round(pitch * COUNTS_PER_DEGREE);
        await g.move(mx, my, turnMs(mx, my));
        return p.clamped ? { note: EDGE } : undefined;
      }
      case 'scroll': {
        const p = step.target ? toPixels(step.target, g.screen()) : null;
        if (p) await g.click(p.x, p.y, 'left', 0);
        await g.scroll(step.n);
        return p?.clamped ? { note: EDGE } : undefined;
      }
      case 'press': {
        const r = await g.press(step.label);
        if (r === true) return undefined;
        if (r && typeof r === 'object') return { at: r };
        if (typeof r === 'string') return { error: r };
        if (systemOf(this.#os())?.family !== 'android') return { error: `no '${step.label}' on screen · !dc on it` };
        if (/^notifications?$/i.test(step.label.trim())) return { error: 'swipe down from the top: !d M1 M12' };
        return { error: `no '${step.label}' on screen · !c on it` };
      }
      default: return { error: 'unknown step' };
    }
  }
}
