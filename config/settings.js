import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const DATA_DIR = process.env.VMSTREAM_DATA ?? join(ROOT, 'data');

export function settingsFile() {
  if (process.env.VMSTREAM_SETTINGS) return process.env.VMSTREAM_SETTINGS;
  return process.env.NODE_TEST_CONTEXT ? null : join(DATA_DIR, 'settings.json');
}

export function readSettings(file = settingsFile()) {
  if (!file) return {};
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  if (!text.trim()) return {};
  const s = JSON.parse(text);
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`${file}: must be a JSON object`);
  return s;
}

const plain = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

export function merge(base, over) {
  if (!plain(base) || !plain(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v);
  return out;
}

export function local(section, defaults, file = settingsFile()) {
  return merge(defaults, readSettings(file)[section]);
}
