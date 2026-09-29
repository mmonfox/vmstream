const SIDE = 224;
const EVERY_MS = 1500;
const ON = 0.6;
const OFF = 0.3;
const CLEAN_CHECKS = 3;

let worker = null;
let broken = false;
let seq = 0;
const waiting = new Map();
const judged = new Map();
const keyOf = (src) => (src.startsWith('data:') ? `${src.length}:${src.slice(-64)}` : src);

function start() {
  if (worker || broken) return;
  try {
    worker = new Worker(new URL('./nsfwworker.js', import.meta.url));
  } catch (e) {
    return fail(e);
  }
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) fail(data.error);
    w?.(data.error ? null : data.score);
  };
  worker.onerror = (e) => fail(e.message ?? e);
}

function fail(why) {
  if (!broken) console.warn('stage: the nudity check does not run here:', why);
  broken = true;
  for (const w of waiting.values()) w(null);
  waiting.clear();
}

function score(src) {
  if (broken || !worker) return Promise.resolve(null);
  const c = (score.c ??= Object.assign(document.createElement('canvas'), { width: SIDE, height: SIDE }));
  const g = c.getContext('2d', { willReadFrequently: true });
  try {
    g.drawImage(src, 0, 0, SIDE, SIDE);
  } catch {
    return Promise.resolve(null);
  }
  const px = g.getImageData(0, 0, SIDE, SIDE).data.buffer;
  const id = ++seq;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    worker.postMessage({ id, px }, [px]);
  });
}

export class Blur {
  constructor(tiles) {
    this.tiles = tiles;
    this.on = false;
    this.state = new Map();
    this.timer = null;
    this.seen = new MutationObserver((list) => {
      for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1) for (const img of n.matches('img') ? [n] : n.querySelectorAll('img')) this.#picture(img);
    });
  }

  set(on) {
    if (on === this.on) return;
    this.on = on;
    document.documentElement.classList.toggle('nsfw-guard', on);
    if (on) {
      start();
      for (const id of ['feed', 'decks']) {
        const el = document.getElementById(id);
        if (!el) continue;
        this.seen.observe(el, { childList: true, subtree: true });
        for (const img of el.querySelectorAll('img')) this.#picture(img);
      }
      this.#tick();
    } else {
      this.seen.disconnect();
      clearTimeout(this.timer);
      for (const t of this.tiles()) t.el.classList.remove('nsfw');
      this.state.clear();
      for (const img of document.querySelectorAll('img[data-nsfw]')) delete img.dataset.nsfw;
    }
  }

  async #tick() {
    if (!this.on) return;
    try {
      for (const t of this.tiles()) {
        const src = t.screen?.source;
        if (!t.onStage || !src?.width) continue;
        const s = await score(src);
        if (s == null || !this.on) continue;
        const st = this.state.get(t) ?? { flagged: false, clean: 0 };
        if (s >= ON) Object.assign(st, { flagged: true, clean: 0 });
        else if (st.flagged) st.clean = s < OFF ? st.clean + 1 : 0;
        if (st.clean >= CLEAN_CHECKS) Object.assign(st, { flagged: false, clean: 0 });
        this.state.set(t, st);
        t.el.classList.toggle('nsfw', st.flagged);
      }
    } finally {
      clearTimeout(this.timer);
      if (this.on) this.timer = setTimeout(() => this.#tick(), EVERY_MS);
    }
  }

  async #picture(img) {
    if (!this.on || img.dataset.nsfw || !img.src) return;
    const key = keyOf(img.src);
    const known = judged.get(key);
    if (known !== undefined) { img.dataset.nsfw = known ? 'yes' : 'no'; return; }
    img.dataset.nsfw = 'wait';
    try { await img.decode(); } catch { }
    const s = await score(img);
    const bad = s != null && s >= ON;
    if (s != null) {
      judged.set(key, bad);
      if (judged.size > 300) judged.delete(judged.keys().next().value);
    }
    img.dataset.nsfw = bad ? 'yes' : 'no';
  }
}
