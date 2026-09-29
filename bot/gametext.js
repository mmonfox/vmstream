const WHITE = 225;
const DARK = 90;
const MAX_STROKE = 8;
const MIN_STROKES = 120;

export function hasGameText({ w, h, rgb }) {
  const x0 = Math.floor(w * 0.15), x1 = Math.floor(w * 0.85);
  const y0 = Math.floor(h * 0.13), y1 = Math.floor(h * 0.8);
  const white = (i) => rgb[i] >= WHITE && rgb[i + 1] >= WHITE && rgb[i + 2] >= WHITE;
  const dark = (i) => rgb[i] <= DARK && rgb[i + 1] <= DARK && rgb[i + 2] <= DARK;
  let strokes = 0;
  for (let y = y0; y < y1; y += 2) {
    const row = y * w * 3;
    let x = x0;
    while (x < x1) {
      if (!white(row + x * 3)) { x++; continue; }
      let e = x;
      while (e < x1 && white(row + e * 3)) e++;
      const len = e - x;
      if (len <= MAX_STROKE && x - 2 >= 0 && e + 1 < w && dark(row + (x - 2) * 3) && dark(row + (e + 1) * 3)) strokes++;
      x = e;
    }
    if (strokes >= MIN_STROKES) return true;
  }
  return false;
}
