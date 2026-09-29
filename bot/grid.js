export const COLUMNS = 'ABCDEFGHIJKLMNOPQRSTUVWX';
export const ROWS = 18;
const SQUARE = /^([a-x])(1[0-8]|[1-9])(?:\.([1-9]))?$/i;
const ROW_FIRST = /^(1[0-8]|[1-9])([a-x])(?:\.([1-9]))?$/i;

export function parseSquare(token) {
  let m = SQUARE.exec(token);
  if (m) return { kind: 'square', col: COLUMNS.indexOf(m[1].toUpperCase()), row: Number(m[2]) - 1, sub: m[3] ? Number(m[3]) : 0 };
  m = ROW_FIRST.exec(token);
  if (m) return { kind: 'square', col: COLUMNS.indexOf(m[2].toUpperCase()), row: Number(m[1]) - 1, sub: m[3] ? Number(m[3]) : 0 };
  return null;
}

export function squareName(sq) {
  return `${COLUMNS[sq.col]}${sq.row + 1}${sq.sub ? `.${sq.sub}` : ''}`;
}

export function squareHint(token) {
  let m = /^([a-x])([1-9])([1-9])$/i.exec(token);
  if (m && Number(m[2] + m[3]) > ROWS) return `rows stop at 18. For a sub-square write ${m[1].toUpperCase()}${m[2]}.${m[3]}`;
  if (/^[y-z]\d/i.test(token)) return 'columns go from A to X';
  m = /^[a-x](\d+)(\.\d+)?$/i.exec(token);
  if (m && (Number(m[1]) < 1 || Number(m[1]) > ROWS)) return 'rows go from 1 to 18';
  if (/^[a-x]\d+\.\d*$/i.test(token)) return 'sub-squares go from 1 to 9';
  if (/^\d+[y-z]/i.test(token)) return 'columns go from A to X';
  m = /^(\d+)[a-x](\.\d*)?$/i.exec(token);
  if (m && (Number(m[1]) < 1 || Number(m[1]) > ROWS)) return 'rows go from 1 to 18';
  if (/^\d+[a-x]\.\d*$/i.test(token)) return 'sub-squares go from 1 to 9';
  return null;
}

const STAGE_W = 2560;
const STAGE_H = 1440;
const TILE_W = 1440;
const TILE_H = 1080;

export const layoutFor = (n) => (n <= 1 ? 1 : n === 2 ? 2 : 4);

export function tilePlace(vm, layout, cinema) {
  if (layout === 1) {
    if (vm !== 1) return null;
    return cinema ? [320, 0, 4 / 3] : [0, 0, 4 / 3];
  }
  if (layout === 2) {
    if (vm > 2) return null;
    return [vm === 1 ? 0 : 1280, cinema ? 240 : 0, 8 / 9];
  }
  if (vm < 1 || vm > 4) return null;
  return [(cinema ? 320 : 0) + ((vm - 1) % 2) * 960, Math.floor((vm - 1) / 2) * 720, 2 / 3];
}

export function streamToGuest(fx, fy, place, [width, height], clamp = false) {
  if (!place) return null;
  const [px, py, k] = place;
  const tx = (fx * STAGE_W - px) / k;
  const ty = (fy * STAGE_H - py) / k;
  const a = width / height;
  const [pw, ph] = a >= TILE_W / TILE_H ? [TILE_W, TILE_W / a] : [TILE_H * a, TILE_H];
  let u = (tx - (TILE_W - pw) / 2) / pw;
  let v = (ty - (TILE_H - ph) / 2) / ph;
  if (clamp && Number.isFinite(u) && Number.isFinite(v)) [u, v] = [u, v].map((f) => Math.min(1 - 1e-9, Math.max(0, f)));
  if (!(u >= 0 && u < 1 && v >= 0 && v < 1)) return null;
  const pixel = (f, n) => Math.min(n - 1, Math.floor(f * n + 1e-6));
  return { x: pixel(u, width), y: pixel(v, height) };
}

export function toPixels(target, [width, height]) {
  if (target.kind === 'square') {
    const third = (n) => (n + 0.5) / 3;
    const fx = (target.col + (target.sub ? third((target.sub - 1) % 3) : 0.5)) / COLUMNS.length;
    const fy = (target.row + (target.sub ? third(Math.floor((target.sub - 1) / 3)) : 0.5)) / ROWS;
    return { x: Math.floor(fx * width), y: Math.floor(fy * height), clamped: false };
  }
  const x = Math.min(width - 1, Math.max(0, target.x));
  const y = Math.min(height - 1, Math.max(0, target.y));
  return { x, y, clamped: x !== target.x || y !== target.y };
}
