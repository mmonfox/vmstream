import { ordinal } from './textfold.js';

export const State = Object.freeze({
  OK: 'ok',
  ADJUSTED: 'adjusted',
  FAILED: 'failed',
  WAITING: 'waiting',
  RUNNING: 'running',
  PAUSED: 'paused',
  VOTE: 'vote',
});

export class Lines {
  constructor(data = { n: 0 }) {
    this.d = data;
  }

  make(person, command, vm, state, detail = '') {
    return { id: ++this.d.n, who: person.name, platform: person.platform, vm, raw: command.raw, state, detail, command };
  }
}

export function waitingDetail(position, paused) {
  const place = position === 1 ? 'next up' : `${ordinal(position)} in line`;
  if (paused) return `paused for others, ${place}`;
  return position === 1 ? place : `waiting, ${place}`;
}
