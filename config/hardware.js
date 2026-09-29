const BIG = { machine: 'q35', memoryMb: 4096, cpus: 4, memoryMax: '6G', cpuQuota: '600%' };
const EDID_1024 = ['-global', 'VGA.xres=1024', '-global', 'VGA.yres=768'];

export function hardware({ family, version, arch, distro } = {}) {
  const v = versionNumber(version);
  if (family === 'windows') {
    if (v && v < 5) return { memoryMb: 256, cpus: 1, vga: 'cirrus', nic: 'ne2k_pci', pointer: 'ps2', audio: 'sb16', extra: ['-cpu', 'pentium3'] };
    if (v && v < 6) return { vga: 'cirrus', nic: 'rtl8139', audio: 'ac97' };
    if (v && v < 6.01) return { memoryMb: 2048, audio: 'ac97' };
    if (v && v < 6.02) return { memoryMb: 2048 };
    return { ...BIG, nic: 'e1000e', ...(arch === 'x86' && { memoryMb: 3072 }) };
  }
  if (family === 'android') {
    return { machine: 'q35', memoryMb: 2048, cpus: 4, vga: 'virtio', nic: 'virtio-net-pci', memoryMax: '4G', extra: ['-global', 'virtio-gpu-device.x-swap-rb=on'] };
  }
  if (family === 'steamos') {
    return { ...BIG, memoryMb: 6144, memoryMax: '8G', firmware: 'uefi', vga: 'virtio', nic: 'virtio-net-pci' };
  }
  if (family === 'templeos') {
    return { memoryMb: 512, cpus: 1, pointer: 'ps2', audio: 'pcspk', mouseScale: 0.5, bootCentred: true, lan: false, mode: '640x480' };
  }
  if (family === 'dos') return { memoryMb: 64, cpus: 1, vga: 'cirrus', nic: 'ne2k_pci', pointer: 'ps2', audio: 'sb16', lan: false, mode: '640x480' };
  if (family === 'linux') {
    if (distro === 'tinycore') return { memoryMb: 512, cpus: 2, memoryMax: '1G', cpuQuota: '200%', pointer: 'ps2', bootCentred: true, pointerWarps: true };
    return { ...BIG, ...(arch === 'x86' && { machine: 'pc', memoryMb: 2048, memoryMax: '3G' }), extra: EDID_1024 };
  }
  return {};
}

export function versionNumber(v) {
  const [a, b = 0] = String(v ?? '').split('.').map(Number);
  return Number.isFinite(a) ? a + (Number.isFinite(b) ? b / 100 : 0) : 0;
}
