import net from 'node:net';

const DESKTOP_SIZE = -223;

export function watchScreenSize(path, onSize, { retryMs = 1000 } = {}) {
  let stopped = false;
  let sock = null;
  let timer = null;
  let known = null;
  const tell = (size) => {
    if (String(size) === String(known)) return;
    known = size;
    onSize(size);
  };
  const again = () => {
    tell(null);
    if (!stopped && !timer) timer = setTimeout(() => { timer = null; connect(); }, retryMs);
    timer?.unref?.();
  };
  function connect() {
    if (stopped) return;
    let buf = Buffer.alloc(0);
    let step = 'version';
    const s = (sock = net.connect(path));
    const fail = () => s.destroy();
    s.on('error', () => {});
    s.on('close', again);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (step === 'version') {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          s.write('RFB 003.008\n');
          step = 'security';
        } else if (step === 'security') {
          if (buf.length < 1 || buf.length < 1 + buf[0]) return;
          const types = [...buf.subarray(1, 1 + buf[0])];
          buf = buf.subarray(1 + buf[0]);
          if (!types.includes(1)) return fail();
          s.write(Buffer.from([1]));
          step = 'result';
        } else if (step === 'result') {
          if (buf.length < 4) return;
          if (buf.readUInt32BE(0) !== 0) return fail();
          buf = buf.subarray(4);
          s.write(Buffer.from([1]));
          step = 'init';
        } else if (step === 'init') {
          if (buf.length < 24 || buf.length < 24 + buf.readUInt32BE(20)) return;
          tell([buf.readUInt16BE(0), buf.readUInt16BE(2)]);
          buf = buf.subarray(24 + buf.readUInt32BE(20));
          const enc = Buffer.alloc(8);
          enc[0] = 2;
          enc.writeUInt16BE(1, 2);
          enc.writeInt32BE(DESKTOP_SIZE, 4);
          s.write(enc);
          step = 'messages';
        } else {
          if (buf.length < 1) return;
          const type = buf[0];
          if (type === 0) {
            if (buf.length < 4) return;
            const n = buf.readUInt16BE(2);
            if (buf.length < 4 + 12 * n) return;
            for (let i = 0; i < n; i++) {
              const r = buf.subarray(4 + 12 * i);
              if (r.readInt32BE(8) !== DESKTOP_SIZE) return fail();
              tell([r.readUInt16BE(4), r.readUInt16BE(6)]);
            }
            buf = buf.subarray(4 + 12 * n);
          } else if (type === 2) buf = buf.subarray(1);
          else if (type === 3) {
            if (buf.length < 8 || buf.length < 8 + buf.readUInt32BE(4)) return;
            buf = buf.subarray(8 + buf.readUInt32BE(4));
          } else return fail();
        }
      }
    });
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    sock?.destroy();
  };
}
