import { readSettings } from '../config/settings.js';

export const PRESETS = {
  midnight: {},
  paper: { page: '#f4f1ea', rail: '#ebe6dc', card: '#ffffff', card2: '#f1ede4', line: 'rgba(0,0,0,.09)', edge: 'rgba(0,0,0,.1)', ink: '#1b1d22', muted: '#5d6470', faint: '#8a909b', accent: '#2f6fdd', vote: '#2f6fdd', scheme: 'light' },
  neon: { page: '#07030f', rail: '#05020b', card: '#150b26', card2: '#1f1036', ink: '#e9fbff', muted: '#a99cc8', faint: '#6f6391', accent: '#ff4fd8', vote: '#3ef3ff' },
  forest: { page: '#0b120d', rail: '#08100a', card: '#142018', card2: '#1c2b21', ink: '#e8f3ea', muted: '#9db3a3', faint: '#66796b', accent: '#7fd88f', vote: '#7fd88f' },
  sunset: { page: '#140b0b', rail: '#100808', card: '#221313', card2: '#2e1a19', ink: '#fff1e6', muted: '#c4a79a', faint: '#8a6d62', accent: '#ff9f5a', vote: '#ff9f5a' },
  contrast: { page: '#000000', rail: '#000000', card: '#111111', card2: '#1c1c1c', line: 'rgba(255,255,255,.3)', edge: 'rgba(255,255,255,.35)', ink: '#ffffff', muted: '#e0e0e0', faint: '#b0b0b0', accent: '#ffe600', vote: '#ffe600' },
};

export function themeCss(settings = readSettings()) {
  const t = settings.theme ?? {};
  const p = PRESETS[t.preset] ?? {};
  const vars = Object.entries(p).filter(([k]) => k !== 'scheme').map(([k, v]) => `  --${k}: ${v};`);
  const custom = String(t.css ?? '').slice(0, 64 * 1024)
    .replace(/@import[^;]*;?/gi, '/* @import removed */')
    .replace(/url\(\s*(['"]?)\s*(https?:|\/\/)[^)]*\)/gi, 'none');
  return `/* the stage's theme: ${t.preset ?? 'midnight'} (settings theme) */\n${vars.length ? `:root {\n${p.scheme ? `  color-scheme: ${p.scheme};\n` : ''}${vars.join('\n')}\n}\n` : ''}${custom ? `/* your own */\n${custom}\n` : ''}`;
}
