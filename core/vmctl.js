import { setTimeout as sleep } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { QMP } from './qmp.js';
import { qcode } from './keys.js';
import { grabFrame, pngOf } from './vncshot.js';

const TABLET_MAX = 0x7fff;
const REL_STEP = 127;
const REL_GAP_MS = 8;
const REL_FLUSHES = 2, REL_FLUSH_MS = 40;
const GLIDE_STEP_MS = 16;
const PIN_FLUSHES = 8;
const PRIME_PACKETS = 8;
const REPIN_AFTER_MS = 250;
const SETTLE_MS = 150;
const MIGRATE_BPS = 8 * 1024 ** 3;
const CONVERGE = [{ afterMs: 3000, downtimeMs: 100 }, { afterMs: 3000, downtimeMs: 500 }, { afterMs: 4000, stop: true }];
const PAUSE_WAIT_MS = 3000;

export class VMCtl {
  constructor(name, qmpPath, size, pointer = 'tablet', { scale = 1, bootCentred = false, at = null, warps = false, dataDir = null, gl = false } = {}) {
    Object.assign(this, { name, qmpPath, size, pointer, scale, bootCentred, warps, dataDir, gl });
    this.held = new Set();
    this.movedAt = 0;
    this.longMoveAt = 0;
    this.qmp = new QMP();
    this.pos = at ? [...at] : this.#centre();
    this.known = pointer === 'tablet' || Boolean(at);
    this.primed = pointer === 'tablet';
  }

  #centre() { return [Math.floor(this.size[0] / 2), Math.floor(this.size[1] / 2)]; }

  pointerState() { return { pos: this.known ? [...this.pos] : null }; }

  placePointer(pos) {
    if (this.pointer === 'tablet') return;
    this.known = Boolean(pos);
    if (pos) this.pos = [...pos];
  }

  connect(timeoutMs) { return this.qmp.connect(this.qmpPath, timeoutMs); }
  close() { this.qmp.close(); }
  cmd(name, args) { return this.qmp.execute(name, args); }

  async events(events, waitMs = PAUSE_WAIT_MS) {
    const end = Date.now() + waitMs;
    for (;;) {
      try {
        return await this.cmd('input-send-event', { events });
      } catch (e) {
        if (!/VM not running/.test(e.message) || Date.now() > end) throw e;
        await sleep(10);
      }
    }
  }

  key(name, down) { return this.events([{ type: 'key', data: { down, key: { type: 'qcode', data: qcode(name) } } }]); }

  async combo(names, holdMs = 80) {
    for (const n of names) { await this.key(n, true); await sleep(20); }
    await sleep(holdMs);
    for (const n of [...names].reverse()) await this.key(n, false);
  }

  async move(x, y) {
    const [w, h] = this.size;
    x = Math.max(0, Math.min(w - 1, Math.round(x)));
    y = Math.max(0, Math.min(h - 1, Math.round(y)));
    if (this.pointer === 'tablet') {
      await this.events([
        { type: 'abs', data: { axis: 'x', value: Math.round((x * TABLET_MAX) / (w - 1)) } },
        { type: 'abs', data: { axis: 'y', value: Math.round((y * TABLET_MAX) / (h - 1)) } },
      ]);
    } else {
      if (!this.primed) await this.#prime();
      if (this.warps && !this.held.size && Date.now() - this.movedAt > REPIN_AFTER_MS) await this.#pin(REL_FLUSHES);
      else if (!this.known) await this.#pin();
      await this.#rel(x - this.pos[0], y - this.pos[1]);
      this.movedAt = Date.now();
    }
    this.pos = [x, y];
  }

  async nudge(dx, dy, ms = 0) {
    if (this.pointer === 'tablet') return this.move(this.pos[0] + dx, this.pos[1] + dy);
    if (!this.primed) await this.#prime();
    if (ms > 0) await this.#glide(dx, dy, ms);
    else await this.#rel(dx, dy);
    const [w, h] = this.size;
    this.pos = [Math.max(0, Math.min(w - 1, this.pos[0] + Math.round(dx))), Math.max(0, Math.min(h - 1, this.pos[1] + Math.round(dy)))];
    this.movedAt = Date.now();
  }

  async #rel(dx, dy, flushes = REL_FLUSHES) {
    let cx = Math.round(dx / this.scale), cy = Math.round(dy / this.scale), n = 0;
    const send = (x, y) => this.events([{ type: 'rel', data: { axis: 'x', value: x } }, { type: 'rel', data: { axis: 'y', value: y } }]);
    do {
      if (n++) await sleep(REL_GAP_MS);
      const sx = Math.max(-REL_STEP, Math.min(REL_STEP, cx)), sy = Math.max(-REL_STEP, Math.min(REL_STEP, cy));
      await send(sx, sy);
      cx -= sx; cy -= sy;
    } while (cx || cy);
    if (n > 1) for (let i = 0; i < flushes; i++) { await sleep(REL_FLUSH_MS); await send(0, 0); }
    if (n > 1) this.longMoveAt = Date.now();
  }

  async #glide(dx, dy, ms) {
    const cx = Math.round(dx / this.scale), cy = Math.round(dy / this.scale);
    const n = Math.max(1, Math.round(ms / GLIDE_STEP_MS));
    const t0 = Date.now();
    let sx = 0, sy = 0;
    for (let i = 1; i <= n; i++) {
      const e = (1 - Math.cos((Math.PI * i) / n)) / 2;
      const tx = Math.round(cx * e), ty = Math.round(cy * e);
      if (tx !== sx || ty !== sy) await this.#rel((tx - sx) * this.scale, (ty - sy) * this.scale, 0);
      sx = tx; sy = ty;
      const wait = t0 + i * GLIDE_STEP_MS - Date.now();
      if (i < n && wait > 0) await sleep(wait);
    }
    for (let i = 0; i < REL_FLUSHES; i++) { await sleep(REL_FLUSH_MS); await this.events([{ type: 'rel', data: { axis: 'x', value: 0 } }, { type: 'rel', data: { axis: 'y', value: 0 } }]); }
  }

  async #prime() {
    this.primed = true;
    for (let i = 0; i < PRIME_PACKETS; i++) {
      if (i) await sleep(REL_GAP_MS);
      await this.events([{ type: 'rel', data: { axis: 'x', value: i % 2 ? -1 : 1 } }, { type: 'rel', data: { axis: 'y', value: 0 } }]);
    }
  }

  async #pin(flushes = PIN_FLUSHES) {
    const [w, h] = this.size;
    await this.#rel(w * 1.25, h * 1.25, flushes);
    this.pos = [w - 1, h - 1];
    this.known = true;
  }

  async button(name, down) {
    const since = Date.now() - this.longMoveAt;
    if (down && this.warps && this.pointer !== 'tablet' && !name.startsWith('wheel') && since < SETTLE_MS) {
      await sleep(SETTLE_MS - since);
      await this.events([{ type: 'rel', data: { axis: 'x', value: 0 } }, { type: 'rel', data: { axis: 'y', value: 0 } }]);
      this.longMoveAt = 0;
    }
    await this.events([{ type: 'btn', data: { down, button: name } }]);
    if (name.startsWith('wheel')) return;
    if (down) this.held.add(name); else this.held.delete(name);
  }

  async click(x, y, button = 'left', count = 1) {
    await this.move(x, y);
    for (let i = 0; i < count; i++) {
      await this.button(button, true); await sleep(50); await this.button(button, false);
      if (i + 1 < count) await sleep(70);
    }
  }

  async glide(x, y, ms, hz = 60) {
    const [x0, y0] = this.pos, n = Math.max(1, Math.round((ms / 1000) * hz));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      await this.move(x0 + (x - x0) * t, y0 + (y - y0) * t);
      await sleep(ms / n);
    }
  }

  async drag(x1, y1, x2, y2, ms = 600) {
    await this.move(x1, y1);
    await this.button('left', true);
    try { await this.glide(x2, y2, ms); } finally { await this.button('left', false); }
  }

  async hold(x, y, button = 'left', ms = 800) {
    await this.move(x, y);
    await this.button(button, true);
    try { await sleep(ms); } finally { await this.button(button, false); }
  }

  async dragPath(points, ms = 600) {
    if (points.length < 2) return;
    const legs = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
    const total = legs.reduce((a, b) => a + b, 0);
    await this.move(points[0][0], points[0][1]);
    await this.button('left', true);
    try {
      for (let i = 1; i < points.length; i++) {
        await this.glide(points[i][0], points[i][1], total ? (ms * legs[i - 1]) / total : ms / legs.length);
      }
    } finally { await this.button('left', false); }
  }

  async scroll(n) {
    const button = n < 0 ? 'wheel-up' : 'wheel-down';
    for (let i = 0; i < Math.abs(n); i++) {
      await this.button(button, true); await this.button(button, false);
      await sleep(30);
    }
  }

  async status() { return (await this.cmd('query-status')).status; }
  async screendump(path) {
    const vnc = async () => writeFile(join(this.dataDir, path.slice('/vm/'.length)), pngOf(await grabFrame(join(dirname(this.qmpPath), 'vnc.sock'))));
    if (this.gl && this.dataDir && path.startsWith('/vm/')) return vnc();
    try {
      return await this.cmd('screendump', { filename: path, format: 'png' });
    } catch (e) {
      if (!/no surface/i.test(e.message) || !this.dataDir || !path.startsWith('/vm/')) throw e;
      await vnc();
    }
  }
  stop() { return this.cmd('stop'); }
  cont() { return this.cmd('cont'); }

  async #contAfterMigration(timeoutMs = 30_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await this.cont();
      } catch (e) {
        if (!/not finalized/i.test(e.message) || Date.now() > end) throw e;
        await sleep(10);
      }
    }
  }
  quit() { return this.cmd('quit'); }
  async reset() {
    await this.cmd('system_reset');
    this.placePointer(this.bootCentred ? this.#centre() : null);
  }

  async #waitMigration() {
    for (;;) {
      const m = await this.cmd('query-migrate');
      if (['completed', 'failed', 'cancelled'].includes(m.status)) return m;
      await sleep(50);
    }
  }

  async snapshot(statePath, overlayPath, nodeName, downtimeMs = 10, converge = CONVERGE) {
    const cur = (await this.cmd('query-block')).find((b) => b.inserted)?.inserted['node-name'];
    await this.cmd('blockdev-add', { driver: 'qcow2', 'node-name': nodeName, file: { driver: 'file', filename: overlayPath }, backing: null });
    await this.cmd('migrate-set-parameters', { 'downtime-limit': downtimeMs, 'max-bandwidth': MIGRATE_BPS });
    await this.cmd('migrate-set-capabilities', { capabilities: [
      { capability: 'mapped-ram', state: true }, { capability: 'pause-before-switchover', state: true }, { capability: 'events', state: true }] });
    const reached = (states) => new Promise((resolve) => {
      const h = (e) => { if (e.event === 'MIGRATION' && states.includes(e.data.status)) { this.qmp.off('event', h); resolve(e.data.status); } };
      this.qmp.on('event', h);
    });
    const pre = reached(['pre-switchover', 'failed']);
    await this.cmd('migrate', { uri: `file:${statePath}` });
    let got = null;
    for (const step of converge) {
      got = await Promise.race([pre, sleep(step.afterMs, null, { ref: false })]);
      if (got) break;
      if (step.stop) await this.stop();
      else await this.cmd('migrate-set-parameters', { 'downtime-limit': step.downtimeMs });
    }
    if ((got ?? await pre) === 'failed') throw new Error('snapshot: migration failed');
    const done = reached(['completed', 'failed']);
    let swapError = null;
    try {
      await this.cmd('blockdev-snapshot', { node: cur, overlay: nodeName });
    } catch (e) {
      swapError = e;
    } finally {
      await this.cmd('migrate-continue', { state: 'pre-switchover' });
    }
    const status = await done;
    await this.#contAfterMigration();
    if (swapError) throw swapError;
    if (status !== 'completed') throw new Error('snapshot: migration failed');
    return cur;
  }

  async commitDown(top, base, jobId = `commit-${top}`) {
    await this.cmd('block-commit', { 'job-id': jobId, device: top, 'top-node': top, 'base-node': base, 'auto-dismiss': false });
    const job = async (want) => {
      for (;;) {
        const j = (await this.cmd('query-jobs')).find((x) => x.id === jobId);
        if (!j) throw new Error(`commit: job ${jobId} vanished`);
        if (j.status === 'concluded' || j.status === want) return j;
        await sleep(10);
      }
    };
    let j = await job('ready');
    if (j.status === 'ready') {
      await this.cmd('job-complete', { id: jobId });
      j = await job('concluded');
    }
    await this.cmd('job-dismiss', { id: jobId });
    if (j.error) throw new Error(`commit: ${j.error}`);
    await this.cmd('blockdev-del', { 'node-name': top });
  }

  async chain() {
    const out = [];
    for (let img = (await this.cmd('query-block')).find((b) => b.inserted)?.inserted.image; img; img = img['backing-image']) out.push(img.filename);
    return out;
  }

  async hibernate(path) {
    await this.cmd('migrate-set-capabilities', { capabilities: [
      { capability: 'mapped-ram', state: true }, { capability: 'pause-before-switchover', state: false }] });
    await this.cmd('migrate-set-parameters', { 'max-bandwidth': MIGRATE_BPS });
    await this.stop();
    await this.cmd('migrate', { uri: `file:${path}` });
    const m = await this.#waitMigration();
    if (m.status !== 'completed') throw new Error(`hibernate failed: ${JSON.stringify(m)}`);
  }

  async resumeFrom(path) {
    await this.cmd('migrate-set-capabilities', { capabilities: [{ capability: 'mapped-ram', state: true }] });
    await this.cmd('migrate-incoming', { uri: `file:${path}` });
    while ((await this.status()) === 'inmigrate') await sleep(50);
    await this.#contAfterMigration();
  }
}
