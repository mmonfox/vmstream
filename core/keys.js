const same = [...'abcdefghijklmnopqrstuvwxyz0123456789', ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
  'esc', 'tab', 'home', 'end', 'pgup', 'pgdn', 'up', 'down', 'left', 'right', 'menu', 'insert', 'pause'];

export const QCODE = {
  ...Object.fromEntries(same.map((k) => [k, k])),
  '`': 'grave_accent', '-': 'minus', '=': 'equal', '[': 'bracket_left', ']': 'bracket_right',
  '\\': 'backslash', ';': 'semicolon', "'": 'apostrophe', ',': 'comma', '.': 'dot', '/': 'slash',
  bksp: 'backspace', del: 'delete', enter: 'ret', space: 'spc', caps: 'caps_lock',
  l_shift: 'shift', r_shift: 'shift_r', l_ctrl: 'ctrl', r_ctrl: 'ctrl_r',
  l_alt: 'alt', r_alt: 'alt_r', win: 'meta_l', printscreen: 'print', scrolllock: 'scroll_lock',
  numlock: 'num_lock', 'num/': 'kp_divide', 'num*': 'kp_multiply', 'num-': 'kp_subtract',
  'num+': 'kp_add', numenter: 'kp_enter', 'num.': 'kp_decimal',
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`num${i}`, `kp_${i}`])),
};

export function qcode(name) {
  const q = QCODE[name];
  if (!q) throw new Error(`unknown key ${name}`);
  return q;
}

const SHIFTED = Object.fromEntries([...'~!@#$%^&*()_+{}|:"<>?'].map((c, i) => [c, "`1234567890-=[]\\;',./"[i]]));

export function charKeys(ch) {
  if (ch === ' ') return ['space'];
  if (ch === '\n') return ['enter'];
  if (/^[a-z]$/.test(ch)) return [ch];
  if (/^[A-Z]$/.test(ch)) return ['l_shift', ch.toLowerCase()];
  if (SHIFTED[ch]) return ['l_shift', SHIFTED[ch]];
  if (ch.length === 1 && QCODE[ch]) return [ch];
  return null;
}

const DOM = {
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';',
  Quote: "'", Comma: ',', Period: '.', Slash: '/', Backspace: 'bksp', Delete: 'del', Enter: 'enter', Space: 'space',
  CapsLock: 'caps', Tab: 'tab', Escape: 'esc', ShiftLeft: 'l_shift', ShiftRight: 'r_shift', ControlLeft: 'l_ctrl',
  ControlRight: 'r_ctrl', AltLeft: 'l_alt', AltRight: 'r_alt', MetaLeft: 'win', MetaRight: 'win', ContextMenu: 'menu',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Home: 'home', End: 'end', PageUp: 'pgup',
  PageDown: 'pgdn', Insert: 'insert', Pause: 'pause', PrintScreen: 'printscreen', ScrollLock: 'scrolllock',
  NumLock: 'numlock', NumpadDivide: 'num/', NumpadMultiply: 'num*', NumpadSubtract: 'num-', NumpadAdd: 'num+',
  NumpadEnter: 'numenter', NumpadDecimal: 'num.',
};

export function domKey(code) {
  const c = String(code ?? '');
  let m;
  if ((m = /^Key([A-Z])$/.exec(c))) return m[1].toLowerCase();
  if ((m = /^Digit([0-9])$/.exec(c))) return m[1];
  if ((m = /^Numpad([0-9])$/.exec(c))) return `num${m[1]}`;
  if ((m = /^F([1-9]|1[0-2])$/.exec(c))) return `f${m[1]}`;
  return DOM[c] ?? null;
}
