import { ID, systemOf } from '../config/systems.js';
import { layoutFor } from '../bot/grid.js';

const FEED_KEEP = 60;
const FEED_HARD = 200;
const VOTE_LINGER_MS = 3000;
const HINT_MS = 6500;
const CURSOR_FORGET_MS = 75_000;
const KEY_STUCK_MS = 15_000;
const FINAL = new Set(['ok', 'adjusted', 'failed', 'vote', 'system']);
let named = new Set();
const OS_IDS = { has: (os) => typeof os === 'string' && ID.test(os) && (named.has(os) || Boolean(systemOf(os))) };

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const VMS = [1, 2, 3, 4];
const vmOk = (vm) => VMS.includes(vm);
const each = (v) => Object.fromEntries(VMS.map((vm) => [vm, clone(v)]));
const str = (v, max = 400) => String(v ?? '').slice(0, max);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

function emptyTree() {
  return {
    v: 1,
    layout: 1,
    layoutMode: 'auto',
    vmsMax: 1,
    slots: { ...each(null), 1: 'vista' },
    play: each(null),
    items: each(false),
    fov: each(null),
    slotmap: each(null),
    itemScreen: each(null),
    units: Object.fromEntries(VMS.map((vm) => [vm, vm])),
    systems: null,
    names: {},
    pressable: null,
    lan: null,
    live: { youtube: false, twitch: false },
    active: 0,
    top: [],
    view: { cinema: false, brb: false },
    feed: {},
    votes: {},
    hint: null,
    cursors: {},
    pointer: each(null),
    keys: each({}),
    host: each(false),
    leds: each(null),
    busy: each(null),
    moving: null,
    snapshots: each([]),
    undo: each(null),
    bookmarks: {},
    bookmarksBy: 'machine',
    shots: {},
    colours: {},
    outages: {},
    console: { chatPaused: false, reports: [] },
  };
}

const PLATFORMS = new Set(['youtube', 'twitch', 'kick']);

const pic = (x) => x.image ?? x.png ?? x.thumb ?? null;

function pickOf(vote) {
  if (vote.pick && typeof vote.pick === 'object') {
    const p = vote.pick;
    if (typeof p.bookmark === 'string') return { bookmark: str(p.bookmark, 40), os: p.os ? str(p.os, 20) : null };
    if (vmOk(p.vm)) return { vm: p.vm, at: p.at === null ? null : num(p.at) };
  }
  const c = vote.change;
  if (c && typeof c === 'object') {
    if (c.kind === 'revert' && vmOk(c.vm)) return { vm: c.vm, at: c.at == null ? null : num(c.at) };
    if (c.kind === 'reset' && vmOk(c.vm)) return { vm: c.vm, at: null };
    if (c.kind === 'load' && c.name) return { bookmark: str(c.name, 40), os: c.os ? str(c.os, 20) : null };
    if (c.kind === 'save' && c.replaces) return { bookmark: str(c.replaces, 40), os: c.os ? str(c.os, 20) : null };
  }
  return null;
}

export class StageState {
  #tree = emptyTree();
  #rev = 0;
  #ops = [];
  #subs = new Set();
  #flushQueued = false;
  #seq = 0;
  #sys = 0;
  #kept = 0;
  #pointerN = 0;
  #images = new Map();
  #imgV = 0;

  constructor({ now = Date.now, autoFlush = true } = {}) {
    this.now = now;
    this.autoFlush = autoFlush;
  }

  get rev() {
    return this.#rev;
  }

  subscribe(fn) {
    this.#subs.add(fn);
    return () => this.#subs.delete(fn);
  }

  snapshot({ host = false } = {}) {
    this.flush();
    const state = clone(this.#tree);
    if (!host) delete state.console;
    return { rev: this.#rev, state };
  }

  flush() {
    this.#flushQueued = false;
    if (!this.#ops.length) return;
    const ops = this.#ops;
    this.#ops = [];
    this.#rev += 1;
    const msg = { rev: this.#rev, ops };
    for (const fn of this.#subs) {
      try { fn(msg); } catch (e) { console.error('stage: subscriber failed', e); }
    }
  }

  #set(path, value) {
    let node = this.#tree;
    for (const k of path.slice(0, -1)) {
      if (node[k] === null || typeof node[k] !== 'object') node[k] = {};
      node = node[k];
    }
    const last = path[path.length - 1];
    if (value === undefined) {
      if (!(last in node)) return;
      delete node[last];
      this.#ops.push([path]);
    } else {
      node[last] = value;
      this.#ops.push([path, clone(value)]);
    }
    if (this.autoFlush && !this.#flushQueued) {
      this.#flushQueued = true;
      queueMicrotask(() => this.flush());
    }
  }

  line(line) {
    if (!line || line.id == null) return;
    const key = `l${line.id}`;
    const old = this.#tree.feed[key];
    const now = this.now();
    const item = {
      key,
      kind: 'line',
      seq: old?.seq ?? ++this.#seq,
      at: old?.at ?? now,
      born: old?.born ?? str(line.state, 20),
      stateAt: old && old.state === line.state ? old.stateAt : now,
      ran: (old?.ran ?? 0) + (old && old.state === 'running' && line.state !== 'running' ? now - old.stateAt : 0),
      id: line.id,
      who: str(line.who, 40),
      platform: PLATFORMS.has(line.platform) ? line.platform : old?.platform ?? null,
      vm: vmOk(line.vm) ? line.vm : 1,
      os: old ? old.os ?? null : this.#tree.slots[String(vmOk(line.vm) ? line.vm : 1)] ?? null,
      raw: str(line.raw, 400),
      state: str(line.state, 20),
      detail: str(line.detail, 200),
      command: clone(line.command ?? null),
    };
    if (Number.isFinite(line.ms)) item.ms = line.ms;
    this.#set(['feed', key], item);
    if (!old) this.#pruneFeed();
  }

  system(text, { kind = null, sub = '' } = {}) {
    const out = /^(\S+) timed out/.exec(String(text));
    if (out && this.#tree.console.reports.some((r) => r.name === out[1])) {
      this.#set(['console', 'reports'], this.#tree.console.reports.map((r) => (r.name === out[1] ? { ...r, timedOut: true } : r)));
    }
    const key = `s${++this.#sys}`;
    const now = this.now();
    const vm = /^(?:Host has )?VM(\d)/.exec(String(text))?.[1] ?? '1';
    this.#set(['feed', key], { key, kind: 'system', seq: ++this.#seq, at: now, stateAt: now, born: 'system', state: 'system', text: str(text, 200), icon: kind ? str(kind, 20) : null, sub: str(sub, 200), os: this.#tree.slots[vm] ?? null });
    this.#pruneFeed();
  }

  #pruneFeed() {
    const items = Object.values(this.#tree.feed).sort((a, b) => a.seq - b.seq);
    let n = items.length;
    for (const it of items) {
      if (n <= FEED_KEEP) break;
      if (FINAL.has(it.state) || n > FEED_HARD) {
        this.#set(['feed', it.key]);
        n -= 1;
      }
    }
  }

  vote(vote) {
    if (!vote || vote.id == null) return;
    const key = String(vote.id);
    const old = this.#tree.votes[key];
    const fresh = !old || (old.state !== 'open' && vote.state === 'open');
    const now = this.now();
    const v = {
      id: vote.id,
      vm: vmOk(vote.vm) ? vote.vm : 1,
      question: str(vote.question, 200),
      asker: str(vote.asker, 40),
      need: Math.max(1, Math.min(20, num(vote.need, 1))),
      slim: !!vote.slim,
      yes: (vote.yes ?? []).map((n) => str(n, 40)).slice(0, 50),
      no: (vote.no ?? []).map((n) => str(n, 40)).slice(0, 50),
      state: str(vote.state ?? 'open', 20),
      closesAt: num(vote.closesAt, now + 30_000),
      at: fresh ? now : old.at,
      pick: pickOf(vote),
    };
    if (vote.cmd) v.cmd = str(vote.cmd, 60);
    if (v.state !== 'open') v.closedAt = fresh || !old.closedAt ? now : old.closedAt;
    this.#set(['votes', key], v);
  }

  hint(key, text) {
    this.#set(['hint'], { key: key == null ? null : str(key, 20), text: str(text, 80), at: this.now() });
  }

  cursor(who, vm, target) {
    if (!vmOk(vm)) return;
    const key = `${vm}:${str(who, 40)}`;
    if (!target) return this.#set(['cursors', key]);
    this.#set(['cursors', key], { who: str(who, 40), vm, target: clone(target), at: this.now() });
  }

  host(vm, held) {
    if (vmOk(vm)) this.#set(['host', String(vm)], !!held);
  }

  systems(list) {
    const known = [...new Set((list ?? []).filter((os) => OS_IDS.has(os)))];
    this.#set(['systems'], known);
  }

  names(obj) {
    const out = {};
    for (const [id, v] of Object.entries(obj ?? {})) {
      if (!OS_IDS.has(id) || !v || typeof v !== 'object') continue;
      out[id] = Object.fromEntries(['short', 'long', 'name', 'cmd', 'icon', 'kind', 'family', 'version'].map((k) => [k, str(v[k], 60)]));
    }
    named = new Set(Object.keys(out));
    this.#set(['names'], out);
  }

  pressable(list) {
    this.#set(['pressable'], [...new Set((list ?? []).filter((os) => OS_IDS.has(os)))]);
  }

  lan(list) {
    this.#set(['lan'], [...new Set((list ?? []).filter((os) => OS_IDS.has(os)))]);
  }

  live({ youtube = false, twitch = false } = {}) {
    const t = this.#tree.live;
    if (t.youtube !== !!youtube) this.#set(['live', 'youtube'], !!youtube);
    if (t.twitch !== !!twitch) this.#set(['live', 'twitch'], !!twitch);
  }

  slots(map) {
    for (const vm of VMS) {
      if (!(vm in map) && !(String(vm) in map)) continue;
      const os = map[vm] ?? map[String(vm)] ?? null;
      this.#set(['slots', String(vm)], os && OS_IDS.has(os) ? os : null);
    }
    this.#layout();
  }

  units(map) {
    const want = VMS.map((vm) => Number(map?.[vm] ?? vm));
    const ok = new Set(want).size === VMS.length && want.every((u) => VMS.includes(u));
    const u = Object.fromEntries(VMS.map((vm, i) => [vm, ok ? want[i] : vm]));
    if (JSON.stringify(this.#tree.units) !== JSON.stringify(u)) this.#set(['units'], u);
  }

  play(vm, on) {
    if (!vmOk(vm)) return;
    const v = on === true || on === false ? on : null;
    if ((this.#tree.play ?? {})[vm] !== v) this.#set(['play', String(vm)], v);
  }

  fov(vm, deg) {
    if (!vmOk(vm)) return;
    const v = Number.isFinite(deg) && deg >= 10 && deg <= 170 ? deg : null;
    if (((this.#tree.fov ?? {})[vm] ?? null) !== v) this.#set(['fov', String(vm)], v);
  }

  items(vm, on) {
    if (!vmOk(vm)) return;
    if (!!(this.#tree.items ?? {})[vm] !== !!on) this.#set(['items', String(vm)], !!on);
  }

  slotmap(vm, got) {
    if (!vmOk(vm)) return;
    const list = Array.isArray(got) ? got : got?.slots;
    const shown = Array.isArray(list) ? list.filter((s) => s.n > 0) : [];
    const int = (x) => Math.round(Number(x) || 0);
    const role = (r) => (typeof r === 'string' && /^[a-z_]{1,16}$/.test(r) ? r : null);
    const v = shown.length ? shown.slice(0, 120).map((s) => [int(s.n), int(s.x), int(s.y), int(s.size), role(s.role), int(s.count), String(s.item ?? '').slice(0, 40)]) : null;
    const kind = v && !Array.isArray(got) && typeof got?.kind === 'string' && /^[a-z_]{1,20}$/.test(got.kind) ? got.kind : null;
    if (JSON.stringify((this.#tree.slotmap ?? {})[vm] ?? null) !== JSON.stringify(v)) this.#set(['slotmap', String(vm)], v);
    if (((this.#tree.itemScreen ?? {})[vm] ?? null) !== kind) this.#set(['itemScreen', String(vm)], kind);
  }

  vmsMax(n) {
    const v = Math.min(VMS.length, Math.max(1, Math.trunc(num(n, 1))));
    if (this.#tree.vmsMax !== v) this.#set(['vmsMax'], v);
  }

  layout(mode) {
    this.#set(['layoutMode'], mode === 1 || mode === 2 || mode === 4 ? mode : 'auto');
    this.#layout();
  }

  #layout() {
    const t = this.#tree;
    const n = t.layoutMode === 'auto' ? layoutFor(VMS.filter((vm) => t.slots[vm]).length) : t.layoutMode;
    if (t.layout !== n) this.#set(['layout'], n);
  }

  active(n) {
    this.#set(['active'], Math.max(0, Math.floor(num(n))));
  }

  top(list) {
    const top = (Array.isArray(list) ? list : []).slice(0, 3)
      .map((t) => ({ name: str(t?.name, 40), minutes: Math.max(0, Math.min(60, Math.floor(num(t?.minutes)))) }))
      .filter((t) => t.name && t.minutes > 0);
    this.#set(['top'], top);
  }

  view(v) {
    if ('brb' in v && v.brb && !this.#tree.view?.brb) this.#set(['view', 'brbAt'], this.now());
    for (const k of ['cinema', 'brb', 'asleep', 'blur']) if (k in v) this.#set(['view', k], !!v[k]);
  }

  pointer(vm, { x, y, down = false, who = null } = {}) {
    if (!vmOk(vm)) return;
    const now = this.now();
    const p = { x: Math.round(num(x)), y: Math.round(num(y)), down: !!down, who: who ? str(who, 40) : null, at: now, n: ++this.#pointerN };
    const before = this.#tree.pointer?.[vm]?.who;
    const theirs = before && before !== p.who ? this.#tree.cursors?.[`${vm}:${before}`] : null;
    if (theirs?.follow) this.#set(['cursors', `${vm}:${before}`]);
    this.#set(['pointer', String(vm)], p);
    if (p.who) this.#set(['cursors', `${vm}:${p.who}`], { who: p.who, vm, target: { kind: 'point', x: p.x, y: p.y }, follow: true, at: now });
  }

  key(vm, key, down, who = null) {
    if (!vmOk(vm) || !key) return;
    const path = ['keys', String(vm), str(key, 20)];
    if (down) this.#set(path, { who: who ? str(who, 40) : '', at: this.now() });
    else this.#set(path);
  }

  leds(vm, l) {
    if (!vmOk(vm)) return;
    this.#set(['leds', String(vm)], l ? { caps: !!l.caps, num: !!l.num, scroll: !!l.scroll } : null);
  }

  busy(vm, label, ms = null) {
    if (!vmOk(vm)) return;
    this.#set(['busy', String(vm)], label ? { label: str(label, 60), at: this.now(), ms: Number.isFinite(ms) && ms > 0 ? ms : null } : null);
  }

  moving(from, to) {
    this.#set(['moving'], vmOk(from) && vmOk(to) && from !== to ? { from, to, at: this.now() } : null);
  }

  snapshots(vm, list) {
    if (!vmOk(vm)) return;
    const os = this.#tree.slots[vm] ?? 'vm';
    const items = (list ?? []).map((s) => {
      const base = !!s.base;
      const at = base ? 0 : num(s.at);
      const img = this.#image(base ? `b${vm}-${os}` : `s${vm}-${at}`, pic(s));
      return base ? { base: true, img } : { at, img };
    });
    items.sort((a, b) => (a.base ? 1 : b.base ? -1 : b.at - a.at));
    this.#set(['snapshots', String(vm)], items);
    const newest = items.find((x) => x.img)?.img ?? null;
    if (OS_IDS.has(os) && newest && this.#tree.shots[os] !== newest) this.#set(['shots', os], newest);
    this.#gcImages();
  }

  shot(os, png) {
    if (!OS_IDS.has(os) || png == null) return;
    const img = this.#image(`x-${os}`, png);
    if (img && this.#tree.shots[os] !== img) this.#set(['shots', os], img);
    this.#gcImages();
  }

  undo(vm, u) {
    if (!vmOk(vm)) return;
    if (!u) this.#set(['undo', String(vm)], null);
    else this.#set(['undo', String(vm)], { at: num(u.at), os: str(u.os, 20), img: this.#image(`u${vm}-${num(u.at)}`, pic(u)) });
    this.#gcImages();
  }

  bookmarks(input) {
    const flat = Array.isArray(input)
      ? input
      : Object.entries(input ?? {}).flatMap(([machine, list]) => (list ?? []).map((b) => ({ ...b, machine })));
    const by = {};
    for (const b of flat) {
      const [os, on] = str(b.machine ?? b.os, 30).split('@');
      if (!OS_IDS.has(os) || (on && !/^vm[2-4]$/.test(on))) continue;
      const machine = on ? `${os}@${on}` : os;
      const name = str(b.name, 40);
      const at = num(b.at);
      (by[machine] ??= []).push({ name, os, at, img: this.#image(`k${machine.replace('@', '_')}-${name.replace(/[^a-z0-9_]/gi, '')}-${at}`, pic(b)) });
    }
    for (const os of Object.keys(by)) by[os] = by[os].sort((a, b) => b.at - a.at).slice(0, 10);
    this.#set(['bookmarks'], by);
    this.#gcImages();
  }

  report({ reporter, target } = {}) {
    const name = str(target, 40);
    if (!name) return;
    const list = this.#tree.console.reports.filter((r) => r.name !== name);
    const old = this.#tree.console.reports.find((r) => r.name === name);
    const by = [...new Set([...(old?.by ?? []), str(reporter, 40)])];
    list.unshift({ name, reports: by.length, strikes: old?.strikes ?? 0, timedOut: old?.timedOut ?? false, by });
    this.#set(['console', 'reports'], list.slice(0, 20));
  }

  colour(name, hex) {
    const key = str(name, 40);
    if (!hex) return this.#set(['colours', key]);
    if (/^#[0-9a-f]{6}$/i.test(hex)) this.#set(['colours', key], hex.toLowerCase());
  }

  console(c) {
    if ('chatPaused' in c) this.#set(['console', 'chatPaused'], !!c.chatPaused);
    if (Array.isArray(c.reports)) {
      this.#set(['console', 'reports'], c.reports.slice(0, 20).map((r) => ({
        name: str(r.name, 40), reports: num(r.reports), strikes: num(r.strikes), timedOut: !!r.timedOut,
      })));
    }
  }

  outage(key, text) {
    const k = str(key, 24);
    if (text) {
      if (this.#tree.outages[k]?.text !== str(text, 120)) this.#set(['outages', k], { text: str(text, 120), since: this.now() });
    } else {
      this.#set(['outages', k]);
    }
  }

  sweep(now = this.now()) {
    const t = this.#tree;
    for (const [k, v] of Object.entries(t.votes)) if (v.closedAt && now - v.closedAt >= VOTE_LINGER_MS) this.#set(['votes', k]);
    if (t.hint && now - t.hint.at >= HINT_MS) this.#set(['hint'], null);
    for (const [k, c] of Object.entries(t.cursors)) if (now - c.at >= CURSOR_FORGET_MS) this.#set(['cursors', k]);
    for (const vm of VMS) {
      for (const [k, d] of Object.entries(t.keys[vm] ?? {})) if (now - d.at >= KEY_STUCK_MS) this.#set(['keys', String(vm), k]);
    }
  }

  keep() {
    const feed = Object.values(this.#tree.feed).filter((it) => FINAL.has(it.state)).sort((a, b) => a.seq - b.seq);
    return { v: 1, feed: clone(feed) };
  }

  restore(kept) {
    const feed = Array.isArray(kept?.feed) ? kept.feed.slice(-FEED_KEEP) : [];
    for (const it of feed) {
      if (!it || typeof it !== 'object' || !FINAL.has(it.state)) continue;
      const key = `k${++this.#kept}`;
      this.#set(['feed', key], { ...it, key, seq: ++this.#seq });
    }
  }

  #image(id, image) {
    const known = this.#images.get(id);
    if (image == null) return known ? `/img/${id}?v=${known.v}` : null;
    const entry = typeof image === 'string'
      ? { path: image, type: typeOf(image) }
      : { data: Buffer.from(image), type: sniff(image) };
    if (known && ((entry.path && entry.path === known.path) || (entry.data && known.data?.equals(entry.data)))) return `/img/${id}?v=${known.v}`;
    entry.v = ++this.#imgV;
    this.#images.set(id, entry);
    return `/img/${id}?v=${entry.v}`;
  }

  #gcImages() {
    const used = new Set();
    const t = this.#tree;
    const note = (img) => { if (img) used.add(img.slice(5, img.indexOf('?'))); };
    for (const vm of VMS) {
      for (const s of t.snapshots[vm] ?? []) note(s.img);
      note(t.undo[vm]?.img);
    }
    for (const list of Object.values(t.bookmarks)) for (const b of list) note(b.img);
    for (const img of Object.values(t.shots)) note(img);
    for (const id of this.#images.keys()) if (!used.has(id)) this.#images.delete(id);
  }

  image(id) {
    return this.#images.get(id) ?? null;
  }
}

function typeOf(path) {
  return /\.jpe?g$/i.test(path) ? 'image/jpeg' : /\.webp$/i.test(path) ? 'image/webp' : 'image/png';
}

function sniff(buf) {
  const b = Buffer.from(buf);
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF') return 'image/webp';
  return 'image/png';
}

export function applyOps(tree, ops) {
  for (const [path, value] of ops) {
    let node = tree;
    for (const k of path.slice(0, -1)) {
      if (node[k] === null || typeof node[k] !== 'object') node[k] = {};
      node = node[k];
    }
    const last = path[path.length - 1];
    if (value === undefined) delete node[last];
    else node[last] = value;
  }
  return tree;
}
