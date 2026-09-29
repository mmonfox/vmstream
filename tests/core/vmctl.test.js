import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VMCtl } from '../../core/vmctl.js';

function fake(pointer, size, opts) {
  const c = new VMCtl('t', '/nonexistent', size, pointer, opts);
  c.sent = [];
  c.cmds = [];
  c.events = async (ev) => { c.sent.push(ev); };
  c.cmd = async (name) => { c.cmds.push(name); };
  return c;
}
function rel(c) {
  let x = 0, y = 0, most = 0;
  for (const ev of c.sent) for (const e of ev) {
    if (e.type !== 'rel') continue;
    if (e.data.axis === 'x') x += e.data.value; else y += e.data.value;
    most = Math.max(most, Math.abs(e.data.value));
  }
  return { x, y, most };
}

test('a tablet gets absolute positions and never pins', async () => {
  const c = fake('tablet', [1024, 768]);
  await c.move(1023, 0);
  assert.deepEqual(c.sent, [[{ type: 'abs', data: { axis: 'x', value: 0x7fff } }, { type: 'abs', data: { axis: 'y', value: 0 } }]]);
  assert.deepEqual(c.pointerState(), { pos: [1023, 0] });
});

test('a known relative pointer gets the difference in its own counts, one packet at a time', async () => {
  const c = fake('ps2', [640, 480], { scale: 0.5, at: [320, 240] });
  await c.move(20, 460);
  const r = rel(c);
  assert.deepEqual([r.x, r.y], [-600, 440]);
  assert.ok(r.most <= 127, `pieces of at most one packet, got ${r.most}`);
  assert.deepEqual(c.pointerState(), { pos: [20, 460] });
  assert.deepEqual(c.sent.at(-1), [{ type: 'rel', data: { axis: 'x', value: 0 } }, { type: 'rel', data: { axis: 'y', value: 0 } }]);
});

test('small moves are one event with no flushing, so glides stay smooth', async () => {
  const c = fake('ps2', [640, 480], { scale: 0.5, at: [100, 100] });
  c.primed = true;
  await c.move(110, 95);
  assert.equal(c.sent.length, 1);
  assert.deepEqual([rel(c).x, rel(c).y], [20, -10]);
});

test('edges clamp the target, so the pointer never runs into one while tracked', async () => {
  const c = fake('ps2', [640, 480], { at: [5, 5] });
  await c.move(-50, 900);
  assert.deepEqual(c.pos, [0, 479]);
  assert.deepEqual([rel(c).x, rel(c).y], [-5, 474]);
});

test('an unknown pointer is pinned bottom-right once, then tracked', async () => {
  const c = fake('ps2', [640, 480], { scale: 0.5 });
  assert.deepEqual(c.pointerState(), { pos: null });
  await c.move(100, 100);
  const r = rel(c);
  assert.deepEqual([r.x, r.y], [1600 + (100 - 639) * 2, 1200 + (100 - 479) * 2]);
  assert.deepEqual(c.pointerState(), { pos: [100, 100] });
  c.sent = [];
  await c.move(101, 101);
  assert.deepEqual([rel(c).x, rel(c).y], [2, 2]);
});

test('reset: a guest that centres its pointer on boot is known at the centre, others pin again', async () => {
  const t = fake('ps2', [640, 480], { scale: 0.5, bootCentred: true, at: [3, 4] });
  await t.reset();
  assert.deepEqual(t.cmds, ['system_reset']);
  assert.deepEqual(t.pointerState(), { pos: [320, 240] });

  const w = fake('ps2', [1024, 768], { at: [3, 4] });
  await w.reset();
  assert.deepEqual(w.pointerState(), { pos: null });
});

test('placePointer puts back a saved position, or forgets it', () => {
  const c = fake('ps2', [640, 480]);
  c.placePointer([12, 34]);
  assert.deepEqual(c.pointerState(), { pos: [12, 34] });
  c.placePointer(null);
  assert.deepEqual(c.pointerState(), { pos: null });
  const t = fake('tablet', [640, 480]);
  t.placePointer(null);
  assert.deepEqual(t.pointerState(), { pos: [320, 240] }, 'a tablet is always known');
});

test('input sent while a snapshot has the guest paused waits for it to run, then goes through', async () => {
  const c = new VMCtl('t', '/nonexistent', [640, 480]);
  let paused = 3, sent = 0;
  c.cmd = async () => {
    if (paused-- > 0) throw new Error('input-send-event: VM not running');
    sent++;
  };
  await c.button('left', true);
  assert.equal(sent, 1);
  c.cmd = async () => { throw new Error('input-send-event: VM not running'); };
  await assert.rejects(c.events([], 30), /VM not running/);
  c.cmd = async () => { throw new Error('QMP not connected'); };
  await assert.rejects(c.button('left', false), /not connected/);
});

test("a PS/2 guest gets cancelling counts before its first move, so an X that drops a session's first packets lands right", async () => {
  const c = fake('ps2', [640, 480], { at: [100, 100] });
  await c.move(110, 100);
  const first = c.sent.slice(0, -1);
  assert.ok(first.length >= 6, 'a few packets first');
  assert.deepEqual([rel({ sent: first }).x, rel({ sent: first }).y], [0, 0], 'they cancel out');
  assert.deepEqual(c.sent.at(-1)[0], { type: 'rel', data: { axis: 'x', value: 10 } });
  c.sent = [];
  await c.move(120, 100);
  assert.equal(c.sent.length, 1, 'only once');
  const t = fake('tablet', [640, 480]);
  await t.move(5, 5);
  assert.equal(t.sent.length, 1, 'a tablet needs none');
});

test('a guest that moves its pointer itself is found again after a pause, but not mid-drag or mid-glide', async () => {
  const c = fake('ps2', [640, 480], { at: [100, 100], warps: true });
  c.primed = true;
  await c.move(200, 200);
  assert.deepEqual([rel(c).x, rel(c).y], [800 + (200 - 639), 600 + (200 - 479)]);
  c.sent = [];
  await c.move(210, 200);
  assert.deepEqual([rel(c).x, rel(c).y], [10, 0], 'straight after: tracked');
  c.movedAt = 0;
  await c.button('left', true);
  c.sent = [];
  await c.move(220, 200);
  assert.deepEqual([rel(c).x, rel(c).y], [10, 0], 'a button held: never');
  await c.button('left', false);
  c.movedAt = 0;
  c.sent = [];
  await c.move(230, 200);
  assert.ok(rel(c).most === 127, 'after a pause: found again');
});

test('a live snapshot that never catches up gets a longer pause, then the guest pauses for the rest', async () => {
  const c = fake('tablet', [1024, 768]);
  const ev = (status) => setImmediate(() => c.qmp.emit('event', { event: 'MIGRATION', data: { status } }));
  let busy = true;
  c.cmd = async (name, args) => {
    c.cmds.push([name, args]);
    if (name === 'query-block') return [{ inserted: { 'node-name': 'run' } }];
    if (name === 'stop') { busy = false; ev('pre-switchover'); }
    if (name === 'migrate-set-parameters' && !busy) ev('pre-switchover');
    if (name === 'migrate-continue') ev('completed');
    return {};
  };
  const steps = [{ afterMs: 5, downtimeMs: 100 }, { afterMs: 5, downtimeMs: 500 }, { afterMs: 5, stop: true }];
  assert.equal(await c.snapshot('/vm/s.mig', '/vm/ov.qcow2', 'ov', 10, steps), 'run');
  const names = c.cmds.map(([n]) => n);
  const limits = c.cmds.filter(([n, a]) => n === 'migrate-set-parameters' && a['downtime-limit']).map(([, a]) => a['downtime-limit']);
  assert.deepEqual(limits, [10, 100, 500], 'a frame first, then longer');
  assert.ok(names.indexOf('stop') > names.indexOf('migrate'), 'then the guest paused for the rest');
  assert.ok(names.indexOf('blockdev-snapshot') > names.indexOf('stop') && names.at(-1) === 'cont', 'and ran on after the swap');
  c.cmds = [];
  c.cmd = async (name, args) => {
    c.cmds.push([name, args]);
    if (name === 'query-block') return [{ inserted: { 'node-name': 'run' } }];
    if (name === 'migrate') ev('pre-switchover');
    if (name === 'migrate-continue') ev('completed');
    return {};
  };
  await c.snapshot('/vm/s.mig', '/vm/ov.qcow2', 'ov', 10, steps);
  assert.ok(!c.cmds.some(([n]) => n === 'stop') && c.cmds.filter(([n]) => n === 'migrate-set-parameters').length === 1);
});

test("a nudge is exactly its motion, never a pin first: Minecraft's !look turns by it and no more", async () => {
  const c = fake('ps2', [1024, 768], { at: [512, 384], warps: true });
  c.primed = true;
  c.movedAt = 0;
  await c.nudge(400, 0);
  assert.deepEqual([rel(c).x, rel(c).y], [400, 0]);
  assert.deepEqual(c.pos, [912, 384]);
  c.sent = [];
  await c.nudge(-100, -50);
  assert.deepEqual([rel(c).x, rel(c).y], [-100, -50]);
  const t = fake('tablet', [1024, 768], { at: [100, 100] });
  await t.nudge(10, 5);
  assert.deepEqual(t.pos, [110, 105], 'a tablet moves from where it is');
});

test('a glided nudge eases in and out over its time and still adds up to exactly its motion', async () => {
  const c = fake('ps2', [1024, 768], { at: [512, 384] });
  c.primed = true;
  const t0 = Date.now();
  await c.nudge(-200, 30, 250);
  const took = Date.now() - t0;
  assert.deepEqual([rel(c).x, rel(c).y], [-200, 30]);
  const xs = c.sent.flat().filter((e) => e.data.axis === 'x' && e.data.value).map((e) => e.data.value);
  assert.ok(xs.length >= 10, `in many small pieces (${xs.length})`);
  const mid = xs[Math.floor(xs.length / 2)];
  assert.ok(Math.abs(xs[0]) < Math.abs(mid) && Math.abs(xs.at(-1)) < Math.abs(mid), 'slow at the ends, fastest in the middle');
  assert.ok(took >= 230 && took < 450, `over about its time (${took} ms)`);
});

test('on a guest that moves its pointer itself, a press right after a long move waits for all of it to land', async () => {
  const c = fake('ps2', [1024, 768], { at: [512, 384], warps: true });
  c.primed = true;
  c.movedAt = Date.now();
  await c.move(900, 700);
  const t0 = Date.now();
  c.sent = [];
  await c.button('left', true);
  assert.ok(Date.now() - t0 >= 120, `waited ${Date.now() - t0} ms`);
  assert.deepEqual(c.sent.map((ev) => ev[0].type), ['rel', 'btn'], 'an empty move pushes out any rest, then the button');
  await c.button('left', false);
  c.sent = [];
  const t1 = Date.now();
  await c.move(905, 700);
  await c.button('left', true);
  assert.ok(Date.now() - t1 < 100);
  assert.deepEqual(c.sent.map((ev) => ev[0].type), ['rel', 'btn']);
  const tab = fake('tablet', [1024, 768]);
  await tab.move(900, 700);
  const t2 = Date.now();
  await tab.button('left', true);
  assert.ok(Date.now() - t2 < 50, 'a tablet never waits');
});
