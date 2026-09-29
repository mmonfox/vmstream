import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostInput, watchInput } from '../../core/ports.js';

function rig({ held = false, refuse = null } = {}) {
  const got = [];
  const vmctl = {
    move: async (x, y) => void got.push(`move ${x},${y}`),
    button: async (b, down) => void got.push(`${b} ${down ? 'down' : 'up'}`),
    scroll: async (n) => void got.push(`scroll ${n}`),
    key: async (k, down) => void got.push(`${k} ${down ? 'down' : 'up'}`),
  };
  const h = { held, over: false, live: 0, ended: [] };
  const host = {
    held: () => h.held,
    start: () => { if (refuse) return refuse; h.live++; return null; },
    end: (vm, cut) => h.ended.push(cut ? 'cut' : 'end'),
    over: () => h.over,
  };
  const input = hostInput({ slot: () => ({ ready: true, vmctl }) }, host, { lingerMs: 30, checkMs: 10 });
  return { got, h, input };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const btn = (down, x = 5, y = 6) => ({ type: 'button', button: 'left', down, x, y });

test('not held: a press starts live use, moves follow it, and it ends a moment after everything is let go', async () => {
  const { got, h, input } = rig();
  assert.equal(await input(1, { type: 'move', x: 1, y: 1 }), undefined, 'a move with nothing pressed does nothing, quietly');
  assert.deepEqual(got, []);
  await input(1, btn(true));
  await input(1, { type: 'move', x: 9, y: 9 });
  await input(1, btn(false, 9, 9));
  await input(1, btn(true, 9, 9));
  await input(1, btn(false, 9, 9));
  assert.deepEqual(got, ['move 5,6', 'left down', 'move 9,9', 'move 9,9', 'left up', 'move 9,9', 'left down', 'move 9,9', 'left up']);
  assert.equal(h.live, 1);
  await wait(60);
  assert.deepEqual(h.ended, ['end']);
});

test("not held: with chat waiting, core lets go of what is down and ignores the rest of that press", async () => {
  const { got, h, input } = rig();
  await input(1, btn(true));
  await input(1, { type: 'key', code: 'KeyA', down: true });
  h.over = true;
  await wait(40);
  assert.deepEqual(h.ended, ['cut']);
  assert.deepEqual(got.slice(-2), ['left up', 'a up'], 'both let go');
  h.over = false;
  got.length = 0;
  assert.equal(await input(1, { type: 'move', x: 7, y: 7 }), 'chat has its turn');
  assert.equal(await input(1, btn(false)), 'chat has its turn');
  assert.equal(await input(1, { type: 'key', code: 'KeyA', down: false }), 'chat has its turn');
  assert.deepEqual(got, [], 'nothing of the cut press reaches the guest');
  await input(1, btn(true));
  assert.deepEqual(got, ['move 5,6', 'left down'], 'a new press starts again');
  assert.equal(h.live, 2);
});

test('not held: refused while chat has the VM; held: everything goes through', async () => {
  const r = rig({ refuse: 'a chat command is running' });
  assert.equal(await r.input(1, btn(true)), 'a chat command is running');
  assert.deepEqual(r.got, []);
  const held = rig({ held: true });
  await held.input(1, { type: 'move', x: 3, y: 4 });
  await held.input(1, { type: 'wheel', n: 2 });
  assert.deepEqual(held.got, ['move 3,4', 'scroll 2']);
  assert.equal(held.h.live, 0);
});

test("the stage's pointer watch passes a glide's time on: Minecraft's !look turns over a quarter second, not at once", async () => {
  const got = [];
  const ctl = { pos: [0, 0], move: async () => {}, key: async () => {}, nudge: async (dx, dy, ms) => { got.push([dx, dy, ms]); } };
  const seen = [];
  watchInput(ctl, 1, { pointer: (vm, p) => seen.push(p) }, () => 'someone');
  await ctl.nudge(-200, 0, 252);
  assert.deepEqual(got, [[-200, 0, 252]]);
  assert.equal(seen.length, 1, 'and the stage still hears where the pointer is');
});
