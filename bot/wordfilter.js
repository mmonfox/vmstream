import { foldLetters } from './textfold.js';
import { keyChar, chordChars } from './keys.js';

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g', '@': 'a', $: 's', '!': 'i', '|': 'l', '+': 't', '€': 'e' };
const READINGS = [LEET, { ...LEET, 1: 'l', '!': 'l', '|': 'i' }];

const collapse = (w) => w.replace(/(.)\1+/g, '$1');
const plain = (w) => collapse(foldLetters(w).replace(/[^a-z]/g, ''));

export function wordsOf(text, leet = LEET) {
  const folded = [...foldLetters(text)].map((c) => leet[c] ?? c).join('');
  const parts = folded.split(/\s+/).map((p) => p.replace(/[^a-z]/g, '')).filter(Boolean);
  const out = [];
  let run = '';
  for (const p of parts) {
    if (p.length <= 2) { run += p; continue; }
    if (run) { out.push(run); run = ''; }
    out.push(p);
  }
  if (run) out.push(run);
  return out.map(collapse);
}

export function parseWordList(text) {
  const blocked = [];
  const allowed = [];
  for (const line of String(text).split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('+')) allowed.push(t.slice(1).trim());
    else blocked.push(t);
  }
  return { blocked, allowed };
}

export class WordFilter {
  constructor({ blocked = [], allowed = [] } = {}) {
    this.blocked = [...new Set(blocked.map(plain))].filter(Boolean);
    this.allowed = [...new Set(allowed.map(plain))].filter(Boolean).sort((a, b) => b.length - a.length);
  }

  find(text) {
    for (const leet of READINGS) {
      for (let w of wordsOf(text, leet)) {
        for (const a of this.allowed) w = w.split(a).join('|');
        const hit = this.blocked.find((b) => w.includes(b));
        if (hit) return hit;
      }
    }
    return null;
  }
}

export function typedText(cmd) {
  if (cmd.error) return '';
  switch (cmd.verb) {
    case 'type': return cmd.text;
    case 'send': return `${cmd.text}\n`;
    case 'key': case 'hold': return keyChar(cmd.keys[0]);
    case 'repeat': {
      const ch = keyChar(cmd.keys[0]);
      return ch.repeat(ch === '\b' ? cmd.count : Math.min(cmd.count, 3));
    }
    case 'combo': return cmd.steps ? cmd.steps.map(typedText).join('') : chordChars(cmd.keys);
    default: return '';
  }
}

export class GuestWords {
  constructor(data = { words: new Map() }) {
    this.d = data;
  }

  preview(vm, typed) {
    let s = this.d.words.get(vm) ?? '';
    for (const ch of typed) s = ch === '\b' ? s.slice(0, -1) : s + ch;
    return s;
  }

  commit(vm, typed, max = 24) {
    const s = this.preview(vm, typed);
    this.d.words.set(vm, [.../\S*$/.exec(s)[0]].slice(-max).join(''));
  }

  reset(vm) {
    this.d.words.delete(vm);
  }
}
