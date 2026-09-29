import { stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { lanMac } from './qemu.js';
import { QCODE } from './keys.js';

const AUDIO = new Set(['hda', 'usb', 'ac97', 'sb16', 'pcspk', 'none']);
const POINTER = new Set(['tablet', 'ps2']);

export async function loadProfiles(file) {
  const { mtimeMs } = await stat(file);
  const { defaults, systems: all } = await import(`${pathToFileURL(file)}?v=${mtimeMs}`);
  const systems = typeof all === 'function' ? all() : all;
  const out = Object.fromEntries(Object.entries(systems).map(([os, over]) => {
    const p = { os, ...defaults, ...over };
    check(p);
    const [w, h] = p.mode.split('x').map(Number);
    return [os, Object.freeze({ ...p, size: [w, h] })];
  }));
  const macs = new Map();
  for (const p of Object.values(out).filter((x) => x.lan)) {
    const other = macs.get(lanMac(p.os));
    if (other) throw new Error(`config/guests.js ${p.os}: its LAN MAC would be ${other}'s; pick another name`);
    macs.set(lanMac(p.os), p.os);
  }
  return out;
}

function check(p) {
  const bad = (what) => { throw new Error(`config/guests.js ${p.os}: ${what}`); };
  if (typeof p.helper !== 'boolean') bad(`helper must be true or false, not ${JSON.stringify(p.helper)}`);
  if (!Number.isInteger(p.helperTimeoutMs) || p.helperTimeoutMs < 100 || p.helperTimeoutMs > 60_000) bad('helperTimeoutMs must be a whole number of ms from 100 to 60000');
  if (!AUDIO.has(p.audio ?? 'none')) bad(`audio must be one of ${[...AUDIO].join(', ')}`);
  if (!POINTER.has(p.pointer)) bad(`pointer must be tablet or ps2`);
  if (typeof p.mouseScale !== 'number' || !(p.mouseScale > 0) || !Number.isFinite(p.mouseScale)) bad('mouseScale must be a number above 0');
  if (typeof p.bootCentred !== 'boolean') bad('bootCentred must be true or false');
  if (typeof p.pointerWarps !== 'boolean') bad('pointerWarps must be true or false');
  if (typeof p.needsBaseState !== 'boolean') bad('needsBaseState must be true or false');
  if (typeof p.gpu !== 'boolean') bad('gpu must be true or false');
  if (!Array.isArray(p.baseKeys) || !p.baseKeys.every((k) => Array.isArray(k) && k.length === 2 && Number.isInteger(k[0]) && k[0] >= 0 && k[0] <= 600_000 && (k[1] === null || (typeof k[1] === 'string' && Object.hasOwn(QCODE, k[1]))))) bad('baseKeys must be [ms, key or null] pairs: a whole number of ms up to 600000, a key core knows (core/keys.js)');
  if (p.gpu && !p.helper) bad('gpu needs the helper: its undo points are world saves the helper makes');
  if (p.gpu && p.needsBaseState) bad('gpu has no base state (QEMU can\'t save a GPU\'s state): needsBaseState must be false');
  if (typeof p.setsClock !== 'boolean') bad('setsClock must be true or false');
  if (typeof p.blackGuard !== 'boolean') bad('blackGuard must be true or false');
  if (typeof p.lanPerSlot !== 'boolean') bad('lanPerSlot must be true or false');
  if (p.lanPerSlot && !(p.lan && p.helper)) bad('lanPerSlot needs the LAN and the helper');
  if (p.playState !== undefined && typeof p.playState !== 'boolean') bad('playState must be true or false');
  if (p.playState && !p.helper) bad('playState needs the helper');
  if (p.feed !== undefined && typeof p.feed !== 'boolean') bad('feed must be true or false');
  if (p.feed && !p.gpu) bad('feed is only on the GPU: a software run loads a state of RAM, whose devices must stay as they were');
  if (!/^\d{3,4}x\d{3,4}$/.test(p.mode ?? '')) bad(`mode must be like 1024x768`);
  if (!['bios', 'uefi', undefined].includes(p.firmware)) bad('firmware must be bios or uefi');
  if (p.boot != null && !(p.boot && [p.boot.kernel, p.boot.initrd].every((f) => /^[\w.-]+$/.test(f ?? '')) && typeof p.boot.append === 'string')) bad('boot must be { kernel, initrd, append }: file names in its folder and a kernel line');
  if (p.cdrom != null && !/^[\w.-]+\.iso$/i.test(p.cdrom)) bad('cdrom must be an .iso file name in the system\'s folder');
}
