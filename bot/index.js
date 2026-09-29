import { ConfigStore } from './config.js';
import { Gate } from './gate.js';

export { ConfigStore, CONFIG_DIR } from './config.js';
export { Gate, voteView } from './gate.js';
export { parse } from './parser.js';
export { State } from './lines.js';
export { upgradeState } from './state.js';

export async function createBot({ configDir, ...ports }) {
  const config = new ConfigStore(configDir);
  await config.load();
  return { config, gate: new Gate({ config, ...ports }) };
}
