import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchScreenSize } from '../../core/screensize.js';

function fakeVnc(path, [w, h]) {
  const clients = [];
  const got = [];
  const server = net.createServer((c) => {
    clients.push(c);
    let step = 0;
    c.write('RFB 003.008\n');
    c.on('data', (d) => {
      got.push([...d]);
      if (step === 0) { c.write(Buffer.from([1, 1])); step++; }
      else if (step === 1) { c.write(Buffer.alloc(4)); step++; }
      else if (step === 2) {
        const init = Buffer.alloc(24 + 4);
        init.writeUInt16BE(w, 0); init.writeUInt16BE(h, 2); init.writeUInt32BE(4, 20); init.write('QEMU', 24);
        c.write(init);
        step++;
      }
    });
  });
  const resize = (nw, nh) => {
    const m = Buffer.alloc(16);
    m[0] = 0; m.writeUInt16BE(1, 2); m.writeUInt16BE(nw, 8); m.writeUInt16BE(nh, 10); m.writeInt32BE(-223, 12);
    for (const c of clients) c.write(m);
  };
  return new Promise((r) => server.listen(path, () => r({ server, clients, got, resize })));
}
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); };

test("a guest's screen size: the one it has when core connects, each change, and again after its QEMU restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-size-'));
  const path = join(dir, 'vnc.sock');
  try {
    let vnc = await fakeVnc(path, [1024, 768]);
    const seen = [];
    const stop = watchScreenSize(path, (s) => seen.push(s), { retryMs: 20 });
    await until(() => seen.length === 1);
    assert.deepEqual(seen, [[1024, 768]]);
    await until(() => vnc.got.length >= 4);
    assert.deepEqual(vnc.got[3], [2, 0, 0, 1, 0xff, 0xff, 0xff, 0x21], 'it asks for DesktopSize only, no pictures');
    vnc.resize(640, 480);
    await until(() => seen.length === 2);
    assert.deepEqual(seen.at(-1), [640, 480]);
    for (const c of vnc.clients) c.destroy();
    await new Promise((r) => vnc.server.close(r));
    await until(() => seen.length === 3);
    assert.equal(seen.at(-1), null, 'no QEMU: not known');
    vnc = await fakeVnc(path, [800, 600]);
    await until(() => seen.length === 4);
    assert.deepEqual(seen.at(-1), [800, 600]);
    stop();
    for (const c of vnc.clients) c.destroy();
    await new Promise((r) => vnc.server.close(r));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
