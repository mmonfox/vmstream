import net from 'node:net';
import { deflateSync, crc32 } from 'node:zlib';

export function grabFrame(sockPath, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const s = net.connect(sockPath);
    let buf = Buffer.alloc(0);
    let step = 'version';
    let w = 0, h = 0, rgb = null, rects = 0, rect = null, skip = 0;
    const done = (err, v) => {
      clearTimeout(timer);
      s.destroy();
      if (err) reject(err); else resolve(v);
    };
    const timer = setTimeout(() => done(new Error(`no frame from ${sockPath} in ${timeoutMs / 1000} s`)), timeoutMs);
    timer.unref?.();
    const take = (n) => {
      if (buf.length < n) return null;
      const b = buf.subarray(0, n);
      buf = buf.subarray(n);
      return b;
    };
    const pump = () => {
      for (;;) {
        if (step === 'version') {
          if (!take(12)) return;
          s.write('RFB 003.008\n');
          step = 'types';
        } else if (step === 'types') {
          if (buf.length < 1 || buf.length < 1 + buf[0]) return;
          const types = take(1 + buf[0]).subarray(1);
          if (!types.includes(1)) return done(new Error('the VNC server wants a password'));
          s.write(Buffer.from([1]));
          step = 'result';
        } else if (step === 'result') {
          const r = take(4);
          if (!r) return;
          if (r.readUInt32BE(0) !== 0) return done(new Error('the VNC server refused'));
          s.write(Buffer.from([1]));
          step = 'init';
        } else if (step === 'init') {
          if (buf.length < 24 || buf.length < 24 + buf.readUInt32BE(20)) return;
          const si = take(24 + buf.readUInt32BE(20));
          w = si.readUInt16BE(0);
          h = si.readUInt16BE(2);
          rgb = Buffer.alloc(w * h * 3);
          const pf = Buffer.alloc(20);
          pf[4] = 32; pf[5] = 24; pf[6] = 0; pf[7] = 1;
          pf.writeUInt16BE(255, 8); pf.writeUInt16BE(255, 10); pf.writeUInt16BE(255, 12);
          pf[14] = 16; pf[15] = 8; pf[16] = 0;
          const enc = Buffer.alloc(8);
          enc[0] = 2;
          enc.writeUInt16BE(1, 2);
          enc.writeInt32BE(0, 4);
          const req = Buffer.alloc(10);
          req[0] = 3;
          req[1] = 0;
          req.writeUInt16BE(w, 6);
          req.writeUInt16BE(h, 8);
          s.write(Buffer.concat([pf, enc, req]));
          step = 'message';
        } else if (step === 'message') {
          if (buf.length < 1) return;
          const t = buf[0];
          if (t === 0) {
            const hdr = take(4);
            if (!hdr) return;
            rects = hdr.readUInt16BE(2);
            step = 'rects';
          } else if (t === 2) take(1);
          else if (t === 1) {
            if (buf.length < 6 || buf.length < 6 + buf.readUInt16BE(4) * 6) return;
            take(6 + buf.readUInt16BE(4) * 6);
          } else if (t === 3) {
            if (buf.length < 8 || buf.length < 8 + buf.readUInt32BE(4)) return;
            take(8 + buf.readUInt32BE(4));
          } else return done(new Error(`VNC message ${t}`));
        } else if (step === 'rects') {
          if (rects === 0) return done(null, { w, h, rgb });
          if (!rect) {
            const r = take(12);
            if (!r) return;
            rect = { x: r.readUInt16BE(0), y: r.readUInt16BE(2), w: r.readUInt16BE(4), h: r.readUInt16BE(6), e: r.readInt32BE(8) };
            if (rect.e !== 0) return done(new Error(`VNC encoding ${rect.e}`));
            skip = rect.w * rect.h * 4;
          }
          if (buf.length < skip) return;
          const px = take(skip);
          for (let row = 0; row < rect.h; row++) {
            for (let col = 0; col < rect.w; col++) {
              const x = rect.x + col, y = rect.y + row;
              if (x >= w || y >= h) continue;
              const i = (row * rect.w + col) * 4, o = (y * w + x) * 3;
              rgb[o] = px[i + 2]; rgb[o + 1] = px[i + 1]; rgb[o + 2] = px[i];
            }
          }
          rect = null;
          rects--;
        }
      }
    };
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      try { pump(); } catch (e) { done(e); }
    });
    s.on('error', (e) => done(e));
    s.on('close', () => done(new Error('the VNC server closed')));
  });
}

export function pngOf({ w, h, rgb }) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    td.copy(out, 4);
    out.writeUInt32BE(crc32(td), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
