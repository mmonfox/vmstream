const W = 0.044;
const H = W * (4 / 3);
const G = 0.006;
const EDGE = 0.03;
const FOOT = 0.04;

function cross(side, cx, cy, [up, left, right, down], mark) {
  const dx = W + G;
  const dy = H + G * (4 / 3);
  const b = (spec, x, y) => ({ id: `${side}-${spec[0]}`, icon: spec[1], cmd: spec[2], x: x - W / 2, y: y - H / 2, w: W, h: H });
  return {
    buttons: [b(up, cx, cy - dy), b(left, cx - dx, cy), b(right, cx + dx, cy), b(down, cx, cy + dy)],
    mark: { icon: mark, x: cx - W / 2, y: cy - H / 2, w: W, h: H },
  };
}

function keys(side, x0, y, list) {
  const span = 3 * W + 2 * G;
  const w = (span - (list.length - 1) * G) / list.length;
  return list.map(([label, cmd], i) => ({ id: `${side}-${label.toLowerCase()}`, label, cmd, x: x0 + i * (w + G), y, w, h: H * 0.72 }));
}

const LEFT_X = EDGE + 1.5 * W + G;
const RIGHT_X = 1 - LEFT_X;
const PAD_Y = 1 - FOOT - 1.5 * H - G * (4 / 3);
const ROW1 = PAD_Y - 1.5 * H - G * (4 / 3) - G * 2 - H * 0.72;
const ROW2 = ROW1 - G * 2 - H * 0.72;

function layout({ walk, look, lookMark, leftKeys, rightKeys }) {
  const l = cross('walk', LEFT_X, PAD_Y, walk, 'footprints');
  const r = cross('look', RIGHT_X, PAD_Y, look, lookMark);
  const x0 = (cx) => cx - 1.5 * W - G;
  const rows = (side, cx, list) => list.flatMap((row, i) => keys(side, x0(cx), i ? ROW2 : ROW1, row));
  return {
    buttons: [...l.buttons, ...r.buttons, ...rows('left', LEFT_X, leftKeys), ...rows('right', RIGHT_X, rightKeys)],
    marks: [l.mark, r.mark],
  };
}

const WALK = [['up', 'arrow-up', '!walk 1'], ['left', 'arrow-left', '!walk left 1'], ['right', 'arrow-right', '!walk right 1'], ['down', 'arrow-down', '!back 1']];
const LOOK = [['up', 'arrow-up', '!look up 30'], ['left', 'arrow-left', '!left 45'], ['right', 'arrow-right', '!right 45'], ['down', 'arrow-down', '!look down 30']];

const PADS = {
  minecraft: layout({
    walk: WALK, look: LOOK, lookMark: 'crosshair',
    leftKeys: [[['Esc', '!k esc'], ['Inv', '!inv']]],
    rightKeys: [[['Jump', '!jump'], ['Sneak', '!sneak']]],
  }),
  sm64: layout({
    walk: WALK, look: LOOK, lookMark: 'rotate-cw',
    leftKeys: [[['Pause', '!k enter']]],
    rightKeys: [[['Jump', '!jump'], ['Punch', '!punch']]],
  }),
};

export function padFor(os, play) {
  if (os === 'minecraft') return play === false ? null : PADS.minecraft;
  return PADS[os] ?? null;
}

export function padHit(pad, u, v) {
  return pad?.buttons.find((b) => u >= b.x && u < b.x + b.w && v >= b.y && v < b.y + b.h) ?? null;
}

export const PAD_HOVER_MS = 8000;
