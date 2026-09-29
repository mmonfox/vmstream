import { listSystems } from './systems.js';

const systemWords = () => Object.fromEntries(listSystems().flatMap((s) => [s.word, ...s.aliases].map((w) => [w, s.id])));

const numpad = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`numpad${i}`, `num${i}`]));

export default {
  verbs: {
    c: 'click', rc: 'rclick', dc: 'dclick', hv: 'hover', t: 'type', s: 'send', k: 'key', p: 'press', d: 'drag',
    bookmark: 'save', undo: 'unrevert',
    turn: 'look',
    restart: 'reboot',
  },

  keys: {
    ctrl: 'l_ctrl', lctrl: 'l_ctrl', ctrlleft: 'l_ctrl', control: 'l_ctrl', rctrl: 'r_ctrl', ctrlright: 'r_ctrl',
    alt: 'l_alt', lalt: 'l_alt', altleft: 'l_alt', ralt: 'r_alt', altright: 'r_alt',
    shift: 'l_shift', lshift: 'l_shift', shiftleft: 'l_shift', rshift: 'r_shift', shiftright: 'r_shift',
    backspace: 'bksp', bkspc: 'bksp', return: 'enter', escape: 'esc', delete: 'del', windows: 'win', super: 'win',
    capslock: 'caps', pageup: 'pgup', pagedown: 'pgdn', numpadenter: 'numenter',
    ins: 'insert', prtsc: 'printscreen', prtscr: 'printscreen', print: 'printscreen', scrlk: 'scrolllock', break: 'pause',
    slash: '/', period: '.', comma: ',',
    '+': 'num+', plus: 'num+',
    ...numpad,
  },

  os: {
    ...systemWords(),
  },
};
