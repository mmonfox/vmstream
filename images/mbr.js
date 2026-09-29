import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);

export const MBR_CODE = Buffer.from(
  'fa31c08ed0bc007c8ed88ec0fbfcbe007cbf0006b90001f3a5ea1e06000088165e06bebe07b90400f604807507' +
  '83c610e2f6eb26668b440866a36706be5f06b4428a165e06cd137211813efe7d55aa75098a165e06ea007c0000' +
  'cd18ebfc0010000100007c00000000000000000000', 'hex');

export async function installMbr(image, { qemuIo = 'qemu-io' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-mbr-'));
  try {
    const old = join(dir, 'old.bin'), neu = join(dir, 'new.bin');
    await run(qemuIo, ['-f', 'qcow2', '-c', 'read -v 0 512', image]).then(({ stdout }) => writeFile(old, hexdumpToBuffer(stdout)));
    const sector = await readFile(old);
    if (sector.length !== 512 || sector[510] !== 0x55 || sector[511] !== 0xaa) throw new Error(`${image}: sector 0 is not an MBR`);
    const next = Buffer.from(sector);
    next.fill(0, 0, 440);
    MBR_CODE.copy(next, 0);
    await writeFile(neu, next);
    await run(qemuIo, ['-f', 'qcow2', '-c', `write -q -s ${neu} 0 512`, image]);
    return sector;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function hexdumpToBuffer(text) {
  const bytes = [];
  for (const line of text.split('\n')) {
    const m = /^[0-9a-f]{8}:\s+((?:[0-9a-f]{2}\s){1,16})/.exec(line);
    if (m) bytes.push(...m[1].trim().split(/\s+/).map((h) => parseInt(h, 16)));
  }
  return Buffer.from(bytes);
}
