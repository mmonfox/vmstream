import { connectWebSocket, sleep as realSleep, backoff } from './net.js';

const URL_BASE = 'wss://heat.prod.kr/';
const TYPES = new Set(['click', 'drag', 'release', 'hover']);
const BUTTONS = new Set(['left', 'middle', 'right']);
const MAX_TEXT = 4096;
export const DOUBLE_MS = 400;
const NEAR = 0.008;
const HOVER_MS = 200;
const PRESS_MAX_MS = 10_000;
export const HOLD_MS = 500;
const HOLD_MAX_MS = 10_000;
const PATH_MAX = 24;
const SCROLL_STEP = 0.03;

function toEvent(m) {
  if (!m || typeof m !== 'object' || !TYPES.has(m.type) || m.is_anonymous === true) return null;
  const id = typeof m.id === 'number' && Number.isSafeInteger(m.id) ? String(m.id) : m.id;
  if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) return null;
  const { x, y } = m;
  if (typeof x !== 'number' || typeof y !== 'number' || !(x >= 0 && x <= 1) || !(y >= 0 && y <= 1)) return null;
  const button = m.button ?? 'left';
  if (!BUTTONS.has(button)) return null;
  const lat = m.latency_ms;
  return {
    type: m.type, id, x, y, button,
    mods: { shift: m.shift === true, ctrl: m.ctrl === true, alt: m.alt === true },
    mobile: m.mobile === true,
    latencyMs: typeof lat === 'number' && lat >= 0 && lat < 600_000 ? Math.round(lat) : null,
    time: typeof m.time === 'number' && Number.isFinite(m.time) ? m.time : null,
  };
}

export function eventsOf(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return [];
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  return (Array.isArray(data) ? data : [data]).map(toEvent).filter(Boolean);
}

const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) > NEAR;

const took = (a, b) => (a.time != null && b.time != null && b.time >= a.time ? b.time - a.time : b.t - a.t);

function thin(points, n) {
  if (points.length <= n) return points;
  return Array.from({ length: n }, (_, i) => points[Math.round((i * (points.length - 1)) / (n - 1))]);
}

export class Gestures {
  constructor({ emit, now = Date.now, later = (fn, ms) => setTimeout(fn, ms).unref?.(), perSecond = 2 }) {
    Object.assign(this, { emit, now, later, perSecond });
    this.viewers = new Map();
  }

  #viewer(id) {
    let v = this.viewers.get(id);
    if (!v) {
      v = { press: null, moved: false, path: [], held: null, hoverAt: 0, recent: [] };
      if (this.viewers.size >= 5000) this.viewers.delete(this.viewers.keys().next().value);
      this.viewers.set(id, v);
    }
    return v;
  }

  #out(e, kind, extra = {}) {
    return { platform: 'twitch', channelId: e.id, kind, x: e.x, y: e.y, ...extra, mods: e.mods, mobile: e.mobile, latencyMs: e.latencyMs, ts: this.now() };
  }

  #send(v, g) {
    if (g.kind !== 'hover') {
      v.recent = v.recent.filter((at) => g.ts - at < 1000);
      if (v.recent.length >= this.perSecond) return;
      v.recent.push(g.ts);
    }
    this.emit(g);
  }

  add(e) {
    const v = this.#viewer(e.id);
    const t = this.now();
    if (v.press && t - v.press.t > PRESS_MAX_MS) v.press = null;
    switch (e.type) {
      case 'hover':
        if (v.press || t - v.hoverAt < HOVER_MS) return;
        v.hoverAt = t;
        this.#send(v, this.#out(e, 'hover'));
        return;
      case 'click':
        v.press = { ...e, t };
        v.moved = false;
        v.path = [[e.x, e.y]];
        return;
      case 'drag': {
        if (!v.press) return;
        if (far(v.press, e)) v.moved = true;
        const [lx, ly] = v.path.at(-1);
        if (v.path.length < 400 && far({ x: lx, y: ly }, e)) v.path.push([e.x, e.y]);
        return;
      }
      case 'release': {
        const p = v.press;
        v.press = null;
        if (!p) return;
        if (p.button === 'middle') {
          const n = Math.round((e.y - p.y) / SCROLL_STEP);
          if (n) this.#send(v, this.#out(p, 'scroll', { n }));
          return;
        }
        if (p.button === 'right') { this.#send(v, this.#out(p, 'rclick')); return; }
        const ms = took(p, { ...e, t });
        if (v.moved || far(p, e)) {
          const path = thin([...v.path, [e.x, e.y]], PATH_MAX);
          this.#send(v, this.#out(p, 'drag', { x2: e.x, y2: e.y, path, ms: Math.min(ms, HOLD_MAX_MS) }));
          return;
        }
        if (ms >= HOLD_MS) { this.#send(v, this.#out(p, 'hold', { ms: Math.min(ms, HOLD_MAX_MS) })); return; }
        this.#click(v, p, t);
      }
    }
  }

  #click(v, p, t) {
    if (v.held && t - v.held.t <= DOUBLE_MS && !far(v.held, p)) {
      const first = v.held;
      v.held = null;
      first.cancelled = true;
      this.#send(v, this.#out(first, 'dclick'));
      return;
    }
    const held = { ...p, t, cancelled: false };
    v.held = held;
    this.later(() => {
      if (held.cancelled) return;
      if (v.held === held) v.held = null;
      this.#send(v, this.#out(held, 'click'));
    }, DOUBLE_MS);
  }
}

export class GreenHeat {
  constructor({ channel, onGesture, onStatus = () => {}, connect = connectWebSocket, sleep = realSleep, now = Date.now, later }) {
    if (!/^[a-z0-9_]{1,25}$/i.test(channel ?? '')) throw new Error('GreenHeat needs a channel login');
    Object.assign(this, { channel: channel.toLowerCase(), onStatus, connect, sleep });
    this.gestures = new Gestures({ emit: onGesture, now, ...(later ? { later } : {}) });
  }

  #status(state, detail) {
    this.onStatus({ platform: 'greenheat', state, ...(detail ? { detail } : {}) });
  }

  async run(signal) {
    let failures = 0;
    while (!signal?.aborted) {
      const opened = await this.#session(signal);
      if (signal?.aborted) return;
      failures = opened ? 1 : failures + 1;
      this.#status('reconnecting');
      await this.sleep(backoff(failures), signal);
    }
  }

  #session(signal) {
    return new Promise((resolve) => {
      let opened = false;
      let finished = false;
      const ws = this.connect(`${URL_BASE}${this.channel}`);
      const finish = () => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', stop);
        resolve(opened);
      };
      const stop = () => { try { ws.close(); } catch { } finish(); };
      signal?.addEventListener('abort', stop, { once: true });

      ws.addEventListener('open', () => { opened = true; this.#status('live', this.channel); });
      ws.addEventListener('message', (ev) => { for (const e of eventsOf(ev.data)) this.gestures.add(e); });
      ws.addEventListener('error', () => this.#status('error', 'connection error'));
      ws.addEventListener('close', finish);
    });
  }
}
