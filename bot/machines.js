import { liveTable } from '../config/systems.js';

export const VMS = [1, 2, 3, 4];

export const OS_LABEL = liveTable((s) => s.name);

export const OS_WORD = liveTable((s) => s.word);

export const machineKey = (os, unit) => (unit > 1 ? `${os}@vm${unit}` : os);
export const osOfMachine = (key) => String(key ?? '').replace(/@vm\d$/, '') || null;
export const unitOfMachine = (key) => Number(/@vm(\d)$/.exec(String(key ?? ''))?.[1] ?? 1);

export const closedHint = (vm, next = null) => (vm === next ? `VM${vm} isn't open · !join ${vm}` : `VM${vm} isn't open`);

export class Machines {
  constructor(first = 'vista', data = null) {
    this.d = data ?? { os: new Map([[1, first]]), available: null };
  }

  isAvailable(os) {
    return !this.d.available || this.d.available.includes(os);
  }

  get perVm() {
    return Boolean(this.d.perVm);
  }

  setPerVm() {
    this.d.perVm = true;
  }

  key(vm, os = this.osOf(vm)) {
    if (!os) return null;
    return this.perVm ? machineKey(os, this.unitOf(vm)) : os;
  }

  owns(vm, key) {
    return !this.perVm || unitOfMachine(key) === this.unitOf(vm);
  }

  unitOf(vm) {
    return this.d.units?.[vm] ?? vm;
  }

  setUnits(units) {
    const want = VMS.map((vm) => Number(units?.[vm] ?? vm));
    if (new Set(want).size !== VMS.length || !want.every((u) => VMS.includes(u))) return;
    this.d.units = Object.fromEntries(VMS.map((vm, i) => [vm, want[i]]));
  }

  swap(a = 1, b = 2) {
    const { os } = this.d;
    const [x, y] = [os.get(a) ?? null, os.get(b) ?? null];
    os.set(a, y);
    os.set(b, x);
    const last = (this.d.last ??= {});
    [last[a], last[b]] = [last[b] ?? null, last[a] ?? null];
    const units = Object.fromEntries(VMS.map((vm) => [vm, this.unitOf(vm)]));
    [units[a], units[b]] = [units[b], units[a]];
    this.d.units = units;
  }

  available() {
    return this.d.available ?? null;
  }

  setAvailable(list) {
    this.d.available = list ? [...list] : null;
  }

  osOf(vm) {
    return this.d.os.get(vm) ?? null;
  }

  isOpen(vm) {
    return this.osOf(vm) !== null;
  }

  open() {
    return VMS.filter((vm) => this.isOpen(vm));
  }

  count() {
    return this.open().length;
  }

  next() {
    return VMS.find((vm) => !this.isOpen(vm)) ?? null;
  }

  runningOn(os, but = null) {
    return VMS.find((vm) => vm !== but && this.osOf(vm) === os) ?? null;
  }

  checkSwitch(vm, os) {
    if (!this.isOpen(vm)) return closedHint(vm, this.next());
    if (this.osOf(vm) === os) return `already ${OS_LABEL[os]}`;
    const on = this.perVm ? null : this.runningOn(os, vm);
    if (on) return `${OS_LABEL[os]} is on VM${on}`;
    if (!this.isAvailable(os)) return `${OS_LABEL[os]} isn't here yet`;
    return null;
  }

  checkSpawn(os, max = VMS.length) {
    const vm = this.next();
    if (!vm || vm > max) return `${max === 1 ? 'one VM' : `${max} VMs`} at most · !os switches`;
    const on = this.perVm ? null : this.runningOn(os);
    if (on) return `${OS_LABEL[os]} is on VM${on}`;
    if (!this.isAvailable(os)) return `${OS_LABEL[os]} isn't here yet`;
    return null;
  }

  set(vm, os) {
    const last = os ?? this.d.os.get(vm);
    if (last) (this.d.last ??= {})[vm] = last;
    this.d.os.set(vm, os);
  }

  lastOf(vm) {
    return this.d.last?.[vm] ?? null;
  }
}
