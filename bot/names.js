import { createHash } from 'node:crypto';
import { foldLetters } from './textfold.js';

export function foldName(raw, maxLen = 20) {
  const s = foldLetters(raw).replace(/[^a-z0-9_]/g, '').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  return s.slice(0, maxLen).replace(/_+$/, '');
}

const TAG = { youtube: 'yt', twitch: 'tw', host: 'host' };

export function fallbackName(id) {
  const n = createHash('sha256').update(String(id)).digest().readUInt32BE(0) % 10000;
  return `viewer${String(n).padStart(4, '0')}`;
}

export class NameBook {
  constructor({ isBlocked = () => false, maxLen = () => 20, data = { byId: new Map(), byName: new Map() } } = {}) {
    this.isBlocked = isBlocked;
    this.maxLen = maxLen;
    this.d = data;
  }

  nameFor(id, rawName) {
    return this.claim(id, rawName).name;
  }

  claim(id, rawName, { trusted = false, owner = false, reserved = [], isTrusted = () => false } = {}) {
    const known = this.d.byId.get(id);
    const max = this.maxLen();
    let base = foldName(rawName, max);
    if (!/[a-z0-9]/.test(base) || this.isBlocked(base)) base = fallbackName(id);
    const tagged = (b, who = id) => {
      const tag = `_${TAG[String(who).split(':')[0]] ?? 'x'}`;
      return b.slice(0, max - tag.length) + tag;
    };
    const bare = (n) => n.replace(/_/g, '');
    const isReserved = reserved.some((r) => bare(foldName(r, max)) === bare(base));
    if (known) {
      const holder = this.d.byName.get(base);
      if (!trusted || known === base || !holder || holder === id || isTrusted(holder) || (isReserved && !owner)) return { name: known };
      const moved = this.#unique(tagged(base, holder), max);
      this.#set(holder, moved);
      this.d.byName.delete(known);
      this.#set(id, base);
      return { name: base, renamed: [holder, moved] };
    }
    if (isReserved && !owner) base = tagged(base);
    const holder = this.d.byName.get(base);
    let renamed;
    if (holder && trusted && !isTrusted(holder)) {
      renamed = [holder, this.#unique(tagged(base, holder), max)];
      this.#set(...renamed);
    } else if (holder && !trusted && isTrusted(holder)) base = tagged(base);
    const name = this.#unique(base, max);
    this.#set(id, name);
    return renamed ? { name, renamed } : { name };
  }

  #set(id, name) {
    const old = this.d.byId.get(id);
    if (old && this.d.byName.get(old) === id) this.d.byName.delete(old);
    this.d.byId.set(id, name);
    this.d.byName.set(name, id);
  }

  idOf(name) {
    return this.d.byName.get(name) ?? null;
  }

  #unique(base, max) {
    if (!this.d.byName.has(base)) return base;
    for (let n = 2; ; n++) {
      const suffix = String(n);
      const candidate = base.slice(0, max - suffix.length) + suffix;
      if (!this.d.byName.has(candidate)) return candidate;
    }
  }

  lookup(query, prefixMin = 4) {
    const max = this.maxLen();
    const q = foldName(String(query).replace(/^@/, ''), 1000);
    for (const candidate of new Set([q, q.slice(0, max)])) {
      const id = this.d.byName.get(candidate);
      if (candidate && id) return { id, name: candidate };
    }
    if (q.length < prefixMin) return { error: 'none', query: q };
    const hits = [...this.d.byName].filter(([name]) => name.startsWith(q));
    if (hits.length === 1) return { id: hits[0][1], name: hits[0][0] };
    return { error: hits.length ? 'ambiguous' : 'none', query: q };
  }
}
