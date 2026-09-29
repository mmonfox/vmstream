import { parentPort, workerData } from 'node:worker_threads';
import { AudioMix } from './audio.js';

const mix = new AudioMix({ ...workerData, log: (msg) => parentPort.postMessage({ t: 'log', msg }) });

parentPort.on('message', (m) => {
  switch (m.t) {
    case 'attach': mix.attach(m.vm, m.path); break;
    case 'expect': mix.expectHeader(m.vm); break;
    case 'ducks': mix.ducks(m.vm, m.on); break;
    case 'start': mix.start(); break;
    case 'close':
      mix.close();
      parentPort.close();
      break;
    default: break;
  }
});
