import { readFile, stat, writeFile, rename, mkdir, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const KEYS_DIR = process.env.VMSTREAM_KEYS ?? join(homedir(), '.config/vmstream/keys');

export async function writeKeyFile(name, value, dir = KEYS_DIR) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  const part = `${path}.part`;
  await writeFile(part, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(part, 0o600);
  await rename(part, path);
}

export async function readKeyFile(name, dir = KEYS_DIR) {
  const path = join(dir, name);
  let info;
  try {
    info = await stat(path);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`can't read keys/${name}: ${e.code}`);
  }
  if (info.mode & 0o077) throw new Error(`keys/${name} can be read by others; chmod 600 it`);
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`keys/${name} isn't valid JSON`);
  }
}
