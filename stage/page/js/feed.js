import { h, clock, Tween, Easing, server } from './util.js';
import { icon } from './icons.js';
import { esc, clamp, describe, pvBox, previewOf, systemPv, foldsInto, foldedKeys, foldMap, osOfLine, platformMark, viaMark, statusOf, joinsRow, groupRows, colourOf, estimateMs, systemKind, SYS_ICON, FINAL } from './words.js';

const ROWS = 18;
const OLD_MS = 14_000;

export class Feed {
  constructor(list, ctx) {
    this.list = list;
    this.ctx = ctx;
    this.rows = [];
    this.byKey = new Map();
    this.folded = new Set();
    this.foldOf = new Map();
    this.slide = new Tween(0);
    this.lastY = null;
  }

  reset(feed) {
    this.list.textContent = '';
    this.rows = [];
    this.byKey.clear();
    const items = Object.values(feed ?? {}).filter((it) => it.icon !== 'feat').sort((a, b) => a.seq - b.seq);
    this.folded = foldedKeys(items);
    this.foldOf = foldMap(items);
    for (const r of groupRows(items).slice(-ROWS)) {
      const row = this.#make(r.head);
      row.items = r.items;
      for (const it of r.items) this.byKey.set(it.key, row);
      this.#paint(row);
      this.rows.push(row);
      this.list.appendChild(row.el);
      fitLine(row);
    }
    this.slide.set(0);
    this.#fit();
    this.#apply();
  }

  put(key, it) {
    if (this.folded.has(key) || it?.icon === 'feat') return;
    const known = this.byKey.get(key);
    if (known) {
      const i = known.items.findIndex((x) => x.key === key);
      known.items[i] = it;
      if (known.head.key === key) known.head = it;
      this.#paint(known);
      return;
    }
    const last = this.rows[this.rows.length - 1];
    if (it.kind === 'system' && last && !last.sys && foldsInto(it, last.head)) {
      this.folded.add(key);
      this.foldOf.set(last.head.key, it);
      return;
    }
    if (it.kind === 'line' && last?.sys && foldsInto(last.head, it)) {
      this.folded.add(last.head.key);
      this.foldOf.set(key, last.head);
      this.byKey.delete(last.head.key);
      const row = this.#make(it, true);
      last.el.replaceWith(row.el);
      this.rows[this.rows.length - 1] = row;
      this.byKey.set(key, row);
      this.#paint(row);
      fitLine(row);
      return;
    }
    if (joinsRow(last, it)) {
      last.items.push(it);
      this.byKey.set(key, last);
      this.#paint(last);
      return;
    }
    const row = this.#make(it, true);
    this.rows.push(row);
    this.byKey.set(key, row);
    this.list.appendChild(row.el);
    this.#paint(row);
    fitLine(row);
    while (this.rows.length > ROWS) this.#remove(this.rows[0]);
    if (this.rows.length === 1) this.#fit();
    this.slide.from = this.slide.at() + this.ctx.step();
    this.slide.to = 0;
    this.slide.t0 = clock.t;
    this.slide.dur = 380;
    this.slide.ease = Easing.OutQuint;
    this.#apply();
  }

  drop(key) {
    const row = this.byKey.get(key);
    this.foldOf.delete(key);
    if (!row) { this.folded.delete(key); return; }
    this.byKey.delete(key);
    this.folded.delete(key);
    if (row.head.key === key) this.#remove(row);
  }

  #remove(row) {
    row.el.remove();
    row.bar?.cancel();
    for (const it of row.items) if (this.byKey.get(it.key) === row) this.byKey.delete(it.key);
    this.rows = this.rows.filter((r) => r !== row);
  }

  #make(it, fresh = false) {
    if (it.kind === 'system') {
      const kind = it.icon && SYS_ICON[it.icon] ? it.icon : systemKind(it.text);
      const vm = Number(/^(?:Host has )?VM(\d)/.exec(String(it.text))?.[1] ?? 1);
      const live = fresh && (kind === 'host' || kind === 'back') ? this.ctx.capture?.(vm) ?? null : null;
      const el = h('div', `msg sys sys-${kind}`, `<div class="mb"><div class="mt"><span class="act">${esc(it.text)}</span></div><div class="ml"><span class="ms"${it.sub ? '' : ' hidden'}><span>${esc(it.sub ?? '')}</span></span></div></div><span></span><span class="mk">${icon(SYS_ICON[kind])}</span>`);
      const row = { head: it, items: [it], el, sys: true, kind, vm, fresh, colour: '#f1f3f7', live, pics: this.ctx.pics?.(vm, it.at, fresh, it.os) };
      this.#preview(row);
      return row;
    }
    const colour = colourOf(it.who, this.ctx.colours());
    const cur = it.command && !it.command.target && !it.command.cursor && ['click', 'rclick', 'dclick'].includes(it.command.verb) ? this.ctx.pointerOf(it.vm, it.who) : null;
    const pics = this.ctx.pics?.(it.vm, it.at, fresh, it.os);
    const live = fresh ? () => this.ctx.capture?.(it.vm) ?? null : null;
    const opened = it.command?.verb === 'join' ? osOfLine(this.foldOf.get(it.key)?.text) : null;
    const gridWasOn = it.command?.verb === 'grid' && (this.ctx.gridUntil?.(it.vm, it.at) ?? -Infinity) > it.at;
    const d = describe(it.command, { vm: it.vm, size: this.ctx.sizeOf(it.vm), pointer: cur, pics, live, ran: it.state === 'ok', opened, slots: this.ctx.slotmap?.(it.vm), gridWasOn });
    const vm = it.command?.verb === 'spawn' ? 2 : it.vm;
    const el = h('div', 'msg', `<div class="mb"><div class="mt">${platformMark(it.platform)}<b class="nm">${esc(it.who)}</b><span class="vmb">VM${vm}</span>${viaMark(it.command?.via)}<span class="act">${d.html}</span></div>
      <div class="ml"><code class="raw"></code><span class="ms" hidden><span></span></span></div></div><span></span><span class="mk"></span><i class="mbar"></i>`);
    el.style.setProperty('--c', colour);
    const press = it.command?.verb === 'press' && !it.command.error;
    const row = { head: it, items: [it], el, ms: el.querySelector('.ms'), mk: el.querySelector('.mk'), raw: el.querySelector('.raw'), mt: el.querySelector('.mt'), mbar: el.querySelector('.mbar'), shown: '', colour, press, pv: d.pv };
    this.#preview(row);
    return row;
  }

  #preview(row) {
    const it = row.head;
    let layers;
    if (row.sys) layers = systemPv(it, row.kind, row.pics, () => row.live);
    else {
      if (row.press && (it.state === 'ok' || it.state === 'adjusted')) {
        row.press = false;
        const at = this.ctx.pointerBetween?.(it.vm, it.who, it.at, it.stateAt);
        if (at) row.pv = [{ map: [at] }];
      }
      layers = previewOf(it, row.pv);
    }
    const key = JSON.stringify(layers);
    if (key === row.pvKey) return;
    row.pvKey = key;
    row.waits = layers.some((l) => 'img' in l && !l.img);
    row.el.children[1].outerHTML = pvBox(row.colour, layers) || '<span></span>';
    const img = row.el.children[1].querySelector('img');
    img?.addEventListener('error', () => img.remove(), { once: true });
  }

  #paint(row) {
    if (row.sys) return;
    const it = row.head;
    this.#preview(row);
    const last = row.items[row.items.length - 1];
    const s = statusOf(it);
    const text = row.items.length > 1 ? last.detail || s.text : s.text;
    const raw = row.items.map((x) => x.raw).join('  ');
    const refit = row.raw.textContent !== raw || row.ms.textContent !== text;
    row.raw.textContent = raw;
    if (row.items.length > 1) {
      let more = row.mt.querySelector('.more');
      if (!more) { more = h('span', 'more'); row.mt.appendChild(more); }
      if (more.textContent !== `+${row.items.length - 1}`) {
        more.textContent = `+${row.items.length - 1}`;
        fitLine(row);
      }
    }
    const was = row.shown;
    row.shown = `${s.cls}|${s.icon}`;
    row.ms.className = `ms ${s.cls}`;
    row.ms.firstChild.textContent = text;
    row.ms.hidden = !text;
    if (refit) fitStatus(row);
    if (was !== row.shown) {
      row.mk.className = `mk ${s.cls}`;
      row.mk.innerHTML = icon(s.icon);
    }
    const running = it.state === 'running';
    row.el.classList.toggle('run', running);
    if (running && !row.bar) {
      const est = Math.max(200, it.ms ?? estimateMs(it.command));
      const done = (it.ran ?? 0) + Math.max(0, server.now() - it.stateAt);
      const p0 = clamp(done / est, 0, 0.97);
      row.bar = row.mbar.animate([{ transform: `scaleX(${p0})` }, { transform: 'scaleX(1)' }], { duration: Math.max(200, est - done), easing: 'linear', fill: 'forwards' });
    } else if (!running && row.bar) {
      row.bar.cancel();
      row.bar = null;
    }
    this.#age(row);
  }

  #age(row) {
    const last = row.items[row.items.length - 1];
    const done = row.sys || FINAL.has(row.head.state);
    const old = done && server.now() - Math.max(last.stateAt ?? last.at, last.at) > OLD_MS;
    if (old !== row.old) { row.old = old; row.el.classList.toggle('old', old); }
  }

  fitAll() {
    for (const row of this.rows) fitLine(row);
    this.#fit();
  }

  #fit() {
    const box = this.list.parentElement;
    const row = this.rows.at(-1)?.el;
    if (!box || !row) return;
    const step = row.offsetHeight;
    if (!step) return;
    let bottom = '';
    if (!box.querySelector('.r-meta')) {
      const pad = parseFloat(getComputedStyle(this.list).paddingBottom) || 0;
      const room = box.clientHeight - pad;
      bottom = `${Math.max(0, Math.floor(room - Math.floor(room / step) * step))}px`;
    }
    if (this.list.style.bottom !== bottom) this.list.style.bottom = bottom;
  }

  tickSlow() {
    for (const row of this.rows) {
      this.#age(row);
      if (row.sys && row.waits && (row.kind === 'save' || row.kind === 'load')) {
        row.pics = this.ctx.pics?.(row.vm, row.head.at, row.fresh, row.head.os);
        this.#preview(row);
      }
    }
  }

  tick() {
    this.#apply();
  }

  #apply() {
    const y = this.slide.at().toFixed(1);
    if (y === this.lastY) return;
    this.lastY = y;
    this.list.style.transform = Number(y) ? `translateY(${y}px)` : '';
  }
}

function fitLine(row) {
  const mt = row.mt ?? row.el.querySelector('.mt');
  if (!mt) return;
  const el = row.el;
  el.classList.remove('tight', 'tighter');
  el.classList.add('measure');
  const over = () => mt.scrollWidth > mt.clientWidth + 1;
  if (over()) {
    el.classList.add('tight');
    if (over()) el.classList.add('tighter');
  }
  el.classList.remove('measure');
  fitStatus(row);
}

function fitStatus(row) {
  const ml = row.el.querySelector('.ml');
  if (!ml) return;
  const el = row.el;
  row.roll?.cancel();
  row.roll = null;
  el.classList.remove('mlt', 'mlx');
  el.classList.add('measure');
  const over = () => ml.scrollWidth > ml.clientWidth + 1;
  if (over()) {
    el.classList.add('mlt');
    if (over()) el.classList.add('mlx');
  }
  el.classList.remove('measure');
  if (el.classList.contains('mlx')) roll(row);
}

const ROLL_WAIT = 1500;
const ROLL_PX_S = 70;
function roll(row) {
  const box = row.ms;
  const text = box.firstChild;
  const d = text.scrollWidth - box.clientWidth;
  if (d <= 1 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const move = Math.max(700, (d / ROLL_PX_S) * 1000);
  const total = ROLL_WAIT + move + ROLL_WAIT + move;
  const ease = 'cubic-bezier(.45,0,.55,1)';
  const end = `translateX(${-d}px)`;
  row.roll = text.animate([
    { transform: 'none', offset: 0 },
    { transform: 'none', offset: ROLL_WAIT / total, easing: ease },
    { transform: end, offset: (ROLL_WAIT + move) / total },
    { transform: end, offset: (2 * ROLL_WAIT + move) / total, easing: ease },
    { transform: 'none', offset: 1 },
  ], { duration: total, iterations: 2 });
}
