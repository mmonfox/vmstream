import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasGameText } from '../gametext.js';

const W = 1024, H = 768;
function frame(paint) {
  const rgb = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) rgb.set(paint(x, y), (y * W + x) * 3);
  return { w: W, h: H, rgb };
}
const GRASS = [60, 150, 60];

test('a text box: thin white strokes on a dark panel in the upper middle', () => {
  const f = frame((x, y) => {
    if (x < 282 || x > 738 || y < 112 || y > 341) return GRASS;
    const line = (y - 130) % 50;
    if (line >= 0 && line < 30 && x > 300 && x < 700 && (x % 9) < 3) return [255, 255, 255];
    return [20, 40, 20];
  });
  assert.equal(hasGameText(f), true);
});

test('no box: grass, a snowfield, a white wall with dark windows far apart', () => {
  assert.equal(hasGameText(frame(() => GRASS)), false);
  assert.equal(hasGameText(frame((x, y) => (y > 300 ? [245, 245, 250] : [120, 160, 220]))), false);
  assert.equal(hasGameText(frame((x) => ((x % 120) < 6 ? [30, 30, 30] : [240, 240, 240]))), false);
});
