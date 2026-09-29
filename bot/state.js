import { arbiterData } from './arbiter.js';
import { featData } from './feats.js';
import { VMS } from './machines.js';

export function upgradeState(s = {}) {
  s.names ??= { byId: new Map(), byName: new Map() };
  s.people ??= { all: new Map() };
  s.machines ??= { os: new Map([[1, 'vista']]) };
  s.machines.available ??= null;
  s.machines.perVm ??= false;
  s.votes ??= { seq: 0, open: new Map(), passedAt: new Map() };
  s.rolling ??= { times: new Map() };
  s.bookmarks ??= { list: [] };
  s.words ??= { words: new Map() };
  s.lines ??= { n: 0 };
  s.cursors ??= new Map();
  s.undo ??= new Map();
  s.systemUndo ??= new Map();
  if (s.systemPoints) {
    for (const [os, p] of s.systemPoints) s.systemUndo.set(os, { reset: p.at, hib: null });
    delete s.systemPoints;
  }
  s.host ??= { held: new Set(), chatPaused: false };
  s.hostPerson ??= { id: 'host', platform: 'host', channelId: 'host', name: 'host', vm: 1 };
  s.activity ??= {};
  s.work ??= {};
  s.abuse ??= { byId: new Map() };
  s.lastBig ??= {};
  s.feats ??= featData();
  s.arbiters ??= {};
  for (const vm of VMS) {
    s.arbiters[vm] ??= arbiterData();
    s.activity[vm] ??= {};
    s.work[vm] ??= {};
    s.lastBig[vm] ??= null;
  }
  return s;
}
