import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Frame } from '../vm.js';
import { MBR_CODE, hexdumpToBuffer } from '../mbr.js';
import { SerialShell } from '../serial.js';

const ppm = (w, h, fill) => {
  const head = Buffer.from(`P6\n${w} ${h}\n255\n`);
  const px = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) px.set(fill(i % w, Math.floor(i / w)), i * 3);
  return Buffer.concat([head, px]);
};

test('Frame: parse, colour share in a box, pixel diff', () => {
  const a = Frame.parse(ppm(10, 10, (x) => (x < 5 ? [255, 255, 255] : [0, 0, 170])));
  assert.equal(a.w, 10);
  assert.deepEqual(a.px(7, 3), [0, 0, 170]);
  assert.equal(a.share([0, 0, 1, 1], [0, 0, 170], 8), 0.5);
  assert.equal(a.share([0, 0, 5, 10], [255, 255, 255]), 1);
  const b = Frame.parse(ppm(10, 10, (x, y) => (x === 9 && y === 9 ? [1, 2, 3] : x < 5 ? [255, 255, 255] : [0, 0, 170])));
  assert.equal(a.diff(b), 1);
  assert.equal(a.diff(b, [0, 0, 5, 10]), 0);
  assert.equal(a.diff(Frame.parse(ppm(4, 4, () => [0, 0, 0]))), Infinity, 'another size never matches');
  assert.throws(() => Frame.parse(Buffer.from('P3 1 1 255 0 0 0')), /not a PPM/);
});

test('mbr: qemu-io hex dump back to bytes; the boot code ends before the disk signature', () => {
  const dump = '00000000:  fa 31 c0 8e d0 bc 00 7c 8e d8 8e c0 fb fc be 00  .1..............\n' +
    '00000010:  7c bf                                            |.\nread 18/18 bytes at offset 0\n';
  assert.deepEqual([...hexdumpToBuffer(dump)], [0xfa, 0x31, 0xc0, 0x8e, 0xd0, 0xbc, 0x00, 0x7c, 0x8e, 0xd8, 0x8e, 0xc0, 0xfb, 0xfc, 0xbe, 0x00, 0x7c, 0xbf]);
  assert.ok(MBR_CODE.length <= 440, 'fits before the disk signature and partition table');
  assert.equal(MBR_CODE[0], 0xfa, 'starts with cli');
  assert.ok(MBR_CODE.includes(Buffer.from([0xcd, 0x13])), 'reads with INT 13h');
});

test('SerialShell: framed output and exit status, echo and stray lines ignored', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'images-serial-'));
  const path = join(dir, 'console.sock');
  const srv = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        c.write(`${line}\r\n`);
        const m = /^echo (\S+)'<'; (.*); echo \1'>'\$\?$/.exec(line);
        if (!m) { c.write('console:/ # '); continue; }
        const [out, code] = m[2] === 'false' ? ['', 1] : m[2] === 'printf x' ? ['x', 0] : [`ran ${m[2]}\r\n`, 0];
        c.write(`[  12.3] random kernel line\r\n${m[1]}<\r\n${out}${m[1]}>${code}\r\nconsole:/ # `);
      }
    });
  });
  await new Promise((r) => srv.listen(path, r));
  const sh = new SerialShell(path);
  t.after(async () => { sh.close(); srv.close(); await rm(dir, { recursive: true, force: true }); });
  await sh.connect(2000);
  await sh.ready(5000);
  assert.deepEqual(await sh.run('getprop x'), { out: 'ran getprop x\n', code: 0 });
  assert.deepEqual(await sh.run('printf x'), { out: 'x', code: 0 }, 'output without a final newline');
  assert.deepEqual(await sh.run('false', { check: false }), { out: '', code: 1 });
  await assert.rejects(sh.run('false'), /exited 1/);
});

