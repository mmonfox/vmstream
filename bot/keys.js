export const KEYS = Object.freeze([
  'esc', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
  '`', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '=', 'bksp', 'del',
  'tab', 'q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', '[', ']', '\\', 'home',
  'caps', 'a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', ';', "'", 'enter', 'pgup',
  'l_shift', 'z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.', '/', 'r_shift', 'up', 'pgdn',
  'l_ctrl', 'win', 'l_alt', 'space', 'r_alt', 'menu', 'r_ctrl', 'left', 'down', 'right',
  'numlock', 'num/', 'num*', 'num-', 'num7', 'num8', 'num9', 'num+', 'num4', 'num5', 'num6',
  'num1', 'num2', 'num3', 'numenter', 'num0', 'num.',
  'end', 'insert', 'pause', 'printscreen', 'scrolllock',
]);
export const KEY_SET = new Set(KEYS);

const SHIFT = new Set(['l_shift', 'r_shift']);
const SHORTCUT = new Set(['l_ctrl', 'r_ctrl', 'l_alt', 'r_alt', 'win']);
export const MODIFIERS = new Set([...SHIFT, ...SHORTCUT]);
const CHAR_OF = { space: ' ', enter: '\n', numenter: '\n', tab: '\t', bksp: '\b', 'num/': '/', 'num*': '*', 'num-': '-', 'num+': '+', 'num.': '.' };

export function levenshtein(a, b) {
  let before = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (before && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], before[j - 2] + 1);
    }
    before = prev;
    prev = cur;
  }
  return prev[b.length];
}

export function nearestWord(word, list, max = 2) {
  let best = null;
  let bestD = max + 1;
  for (const c of list) {
    const d = levenshtein(word, c);
    if (d < bestD) { best = c; bestD = d; }
  }
  return best;
}

export function resolveKey(name, aliases) {
  const l = String(name).toLowerCase();
  if (KEY_SET.has(l)) return l;
  return Object.hasOwn(aliases, l) ? aliases[l] : null;
}

export function nearestKey(name, aliases) {
  const l = String(name).toLowerCase();
  let best = null;
  let bestD = Infinity;
  for (const c of [...KEYS, ...Object.keys(aliases)]) {
    const d = levenshtein(l, c);
    if (d < bestD) { best = c; bestD = d; }
  }
  if (best === null) return null;
  return { key: Object.hasOwn(aliases, best) ? aliases[best] : best, distance: bestD };
}

export function keyChar(key) {
  if (key.length === 1) return key;
  if (/^num\d$/.test(key)) return key.slice(3);
  return CHAR_OF[key] ?? '';
}

export function chordChars(keys) {
  if (keys.some((k) => SHORTCUT.has(k))) return '';
  return keys.filter((k) => !SHIFT.has(k)).map(keyChar).join('');
}

export function typeable(ch) {
  return /^[\x20-\x7e\n]$/.test(ch);
}
