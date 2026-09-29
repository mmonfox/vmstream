import { listSystems } from './systems.js';

export const defaults = {
  memoryMb: 1024,
  cpus: 2,
  machine: 'pc',
  vga: 'std',
  nic: 'e1000',
  pointer: 'tablet',
  mouseScale: 1,
  bootCentred: false,
  pointerWarps: false,
  audio: 'hda',
  lan: true,
  lanPerSlot: false,
  helper: false,
  helperTimeoutMs: 2000,
  playState: false,
  setsClock: true,
  blackGuard: true,
  needsBaseState: false,
  baseKeys: [],
  gpu: false,
  feed: false,
  firmware: 'bios',
  cdrom: null,
  boot: null,
  mode: '1024x768',
  memoryMax: '3G',
  cpuQuota: '400%',
  extra: [],
};

export function systems() {
  return Object.fromEntries(listSystems().map((s) => [s.id, { label: s.label, ...s.vm }]));
}
