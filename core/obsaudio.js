import net from 'node:net';
import { openSync, constants as C } from 'node:fs';
import { ensureFifo } from './audio.js';

const BEHIND = 256 * 1024;

export function audioTap(path, { log = () => {} } = {}) {
  const pages = new Set();
  let sock = null;
  const open = () => {
    ensureFifo(path);
    sock = new net.Socket({ fd: openSync(path, C.O_RDWR | C.O_NONBLOCK), readable: true, writable: false });
    sock.on('data', (b) => {
      for (const ws of pages) {
        if (ws.bufferedAmount > BEHIND) { ws.terminate?.(); pages.delete(ws); continue; }
        ws.send(b);
      }
    });
    sock.on('error', (e) => log(`audio for OBS: ${e.message}`));
  };
  const close = () => { sock?.destroy(); sock = null; };
  return {
    add(ws) {
      pages.add(ws);
      if (!sock) open();
      ws.on('close', () => { pages.delete(ws); if (!pages.size) close(); });
    },
    close() { for (const ws of pages) ws.terminate?.(); pages.clear(); close(); },
  };
}
