import { setTimeout as sleep } from 'node:timers/promises';
import { charKeys, domKey } from './keys.js';
import { clickPoint } from './helper.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parsePpm } from './base.js';

const DOUBLE_CLICK = new Set(['34', '36', 'list item', 'outline item']);

const MOUSE_KEYS = { mouse_left: 'left', mouse_right: 'right', mouse_middle: 'middle' };

export const realClock = { now: () => Date.now(), sleep: (ms) => sleep(ms) };

export function guestInput(slots, vm, { timeoutMs = 60_000 } = {}) {
  const ctl = async () => (await slots.whenReady(vm, timeoutMs)).vmctl;
  const press = async (c, key, down) => (MOUSE_KEYS[key] ? c.button(MOUSE_KEYS[key], down) : c.key(key, down));
  return {
    async tap(keys) {
      const c = await ctl();
      if (keys.length === 1 && MOUSE_KEYS[keys[0]]) {
        await press(c, keys[0], true);
        await sleep(50);
        return press(c, keys[0], false);
      }
      await c.combo(keys, 30);
    },
    async keyDown(key) { await press(await ctl(), key, true); },
    async keyUp(key) { await press(await ctl(), key, false); },
    async typeChar(ch) {
      const keys = charKeys(ch);
      if (keys) await (await ctl()).combo(keys, 20);
    },
    async click(x, y, button, count) { await (await ctl()).click(x, y, button, count); },
    async drag(x1, y1, x2, y2) { await (await ctl()).drag(x1, y1, x2, y2); },
    async hold(x, y, button, ms) { await (await ctl()).hold(x, y, button, ms); },
    async dragPath(points, ms) { await (await ctl()).dragPath(points, ms); },
    async down(x, y, button) { const c = await ctl(); await c.move(x, y); await c.button(button, true); },
    async moveTo(x, y) { await (await ctl()).move(x, y); },
    async up(button) { await (await ctl()).button(button, false); },
    async move(dx, dy, ms = 0) {
      const c = await ctl();
      if (c.nudge) await c.nudge(dx, dy, ms);
      else await c.move(c.pos[0] + dx, c.pos[1] + dy);
    },
    async scroll(n) { await (await ctl()).scroll(n); },
    async press(label) {
      const s = await slots.whenReady(vm, timeoutMs);
      if (!s.profile?.helper || !s.helper) return `can't press by name on ${s.profile?.label ?? s.os}`;
      const box = await s.helper.find(label);
      if (!box) return false;
      if (box.slot) {
        await s.vmctl.combo([String(box.slot)]);
        return true;
      }
      const [x, y] = clickPoint(box, s.vmctl.size ?? s.profile.size);
      await s.vmctl.click(x, y, 'left', DOUBLE_CLICK.has(String(box.role).toLowerCase()) ? 2 : 1);
      return true;
    },
    async slots() {
      const s = slots.slot(vm);
      if (!s.profile?.playState) return false;
      return s.helper ? s.helper.slots() : null;
    },
    async craft(what, count) {
      const s = slots.slot(vm);
      if (!s.profile?.playState) return false;
      return typeof s.helper?.craft === 'function' ? s.helper.craft(what, count) : null;
    },
    async turn(what) {
      const s = slots.slot(vm);
      if (!s.profile?.playState) return false;
      return s.helper ? s.helper.turn(what) : null;
    },
    async mineTime() {
      const s = slots.slot(vm);
      return s.profile?.helper && s.helper ? s.helper.mine() : null;
    },
    async useTime() {
      const s = slots.slot(vm);
      return s.profile?.helper && typeof s.helper?.useMs === 'function' ? s.helper.useMs() : null;
    },
    async feed(q, args) {
      const s = slots.slot(vm);
      return s.feed ? s.feed.ask(q, args) : false;
    },
    async grab() {
      const s = slots.slot(vm);
      if (!s.vmctl || !s.machine) return null;
      try {
        await s.vmctl.cmd('screendump', { filename: '/vm/.cmd.ppm', format: 'ppm' });
        return parsePpm(await readFile(join(slots.dataDir(s.machine), '.cmd.ppm')));
      } catch { return null; }
    },
    screen() {
      const s = slots.slot(vm);
      return s.vmctl?.size ?? s.profile?.size ?? [1024, 768];
    },
  };
}

export function watchInput(ctl, vm, stage, whoNow) {
  const at = typeof vm === 'function' ? vm : () => vm;
  let down = false;
  const move = ctl.move.bind(ctl);
  const key = ctl.key.bind(ctl);
  const button = ctl.button?.bind(ctl);
  const point = () => stage.pointer?.(at(), { x: ctl.pos[0], y: ctl.pos[1], down, who: whoNow() });
  ctl.move = async (x, y) => { await move(x, y); point(); };
  if (ctl.nudge) {
    const nudge = ctl.nudge.bind(ctl);
    ctl.nudge = async (dx, dy, ms) => { await nudge(dx, dy, ms); point(); };
  }
  ctl.key = async (name, isDown) => { await key(name, isDown); stage.key?.(at(), name, isDown, isDown ? whoNow() : null); };
  if (button) {
    ctl.button = async (name, isDown) => {
      await button(name, isDown);
      if (name === 'left' || name === 'right' || name === 'middle') {
        down = isDown;
        point();
      }
    };
  }
  return ctl;
}

const LIVE_LINGER_MS = 400;

export function hostInput(slots, host, { lingerMs = LIVE_LINGER_MS, checkMs = 200 } = {}) {
  const live = new Map();
  const ids = (ev) => (ev.type === 'key' ? `k:${ev.code}` : `b:${ev.button}`);
  const ctlOf = (vm) => {
    const s = slots.slot(vm);
    return s.ready ? s.vmctl : null;
  };
  async function up(c, ev) {
    if (ev.type === 'key') {
      const name = domKey(ev.code);
      if (name) await c.key(name, false);
    } else await c.button(ev.button, false);
  }
  function finish(vm, cut) {
    const l = live.get(vm);
    if (!l) return;
    clearTimeout(l.linger);
    clearInterval(l.timer);
    live.delete(vm);
    if (cut) live.set(vm, { down: new Map(), cut: new Set(l.down.keys()), linger: null, timer: null });
    host.end?.(vm, cut);
  }
  async function cutNow(vm) {
    const l = live.get(vm);
    if (!l?.timer) return;
    const c = ctlOf(vm);
    const pressed = [...l.down.values()];
    finish(vm, true);
    if (c) for (const ev of pressed) await up(c, ev).catch(() => {});
  }
  const settled = (vm) => {
    const l = live.get(vm);
    if (!l || l.down.size) return;
    clearTimeout(l.linger);
    l.linger = setTimeout(() => finish(vm, false), lingerMs);
  };
  function admit(vm, ev) {
    let l = live.get(vm);
    const press = (ev.type === 'button' || ev.type === 'key') && ev.down;
    if (l && !l.timer) {
      if (press) l.cut.add(ids(ev));
      else if (ev.type !== 'move') l.cut.delete(ids(ev));
      if (!l.cut.size) live.delete(vm);
      return 'chat has its turn';
    }
    if (!l) {
      if (!press && ev.type !== 'wheel') return ev.type === 'move' ? '' : 'nothing pressed';
      const why = host.start ? host.start(vm) : `take VM${vm} first`;
      if (why) return why;
      l = { down: new Map(), cut: new Set(), linger: null, timer: setInterval(() => { if (host.over?.(vm)) cutNow(vm); }, checkMs) };
      l.timer.unref?.();
      live.set(vm, l);
    }
    clearTimeout(l.linger);
    if (ev.type === 'button' || ev.type === 'key') {
      if (ev.down) l.down.set(ids(ev), ev);
      else if (!l.down.delete(ids(ev))) return 'not pressed';
    }
    return null;
  }
  return async (vm, ev) => {
    if (!ev) return 'bad event';
    if (host.held(vm)) {
      if (live.has(vm)) finish(vm, false);
    } else {
      const why = admit(vm, ev);
      if (why != null) return why || undefined;
    }
    try {
      const c = ctlOf(vm);
      if (!c) return `VM${vm} isn't running`;
      switch (ev.type) {
        case 'move': return void (await c.move(ev.x, ev.y));
        case 'button':
          await c.move(ev.x, ev.y);
          return void (await c.button(ev.button, ev.down));
        case 'wheel': return void (await c.scroll(ev.n));
        case 'key': {
          const name = domKey(ev.code);
          return name ? void (await c.key(name, ev.down)) : `no key for ${ev.code}`;
        }
        default: return 'bad event';
      }
    } finally {
      if (!host.held(vm)) settled(vm);
    }
  };
}
