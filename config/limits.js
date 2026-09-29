import { local } from './settings.js';

export default local('limits', {
  rate: { commands: 3, windowS: 6 },

  queue: { maxWaiting: 2 },

  turn: { sliceS: 3 },

  ceilings: {
    repeatPresses: 100,
    holdMs: 10000,
    holdMinMs: 50,
    holdDefaultMs: 500,
    comboSteps: 6,
    textChars: 200,
    movePx: 100,
    scrollNotches: 20,
    scrollDefault: 3,
    commandMs: 10000,
  },

  timing: { keyMs: 50, charMs: 40, clickMs: 500, dragMs: 1500, pressMs: 1300, moveMs: 450, scrollMs: 400 },

  people: {
    activeMinutes: 3,
    newMinutes: 5,
  },

  votes: {
    seconds: 60,
    maxOpen: 2,
    againS: 60,
    idWrap: 1000,
    size: {
      revert: { share: 0.10, min: 2, max: 6 },
      unrevert: { share: 0.10, min: 2, max: 6 },
      save: { share: 0.10, min: 2, max: 6 },
      timeout: { share: 0.10, min: 3, max: 8 },
      reset: { share: 0.15, min: 3, max: 10 },
      reboot: { share: 0.15, min: 3, max: 10 },
      os: { share: 0.15, min: 3, max: 10 },
      load: { share: 0.15, min: 3, max: 10 },
      close: { share: 0.15, min: 3, max: 10 },
    },
  },

  timeouts: {
    reportMinutes: 10,
    strikes: 3,
    strikeWindowMinutes: 10,
    strikeMinutes: 10,
  },

  names: { maxLen: 20, reportPrefixMin: 4, reserved: [] },

  abuse: {
    halfLifeMinutes: 10,
    gateAt: 10,
    releaseAt: 5,
    quickMinutes: 2,
    workSeconds: 60,
    points: {
      bigChange: 1,
      quickBigChange: 2,
      afterOthersWork: 2,
      voteFailed: 1,
      votedDown: 3,
      vetoed: 4,
      undoneByOthers: 3,
      reported: 3,
      filterHit: 3,
      timedOut: 5,
      rateLimited: 0.5,
      gestureFlood: 0.5,
      repeats: 1,
      destructiveKeys: 2,
      destructiveText: 2,
      destructiveTextNearOthers: 4,
    },
  },

  bookmarks: {
    perSystem: 5,
    nameMax: 12,
    saveEveryMinutes: 10,
  },

  snapshots: {
    revertDefaultMinutes: 1,
    undoMinutes: 10,
    diskCapGiB: 400,
    diskFloorGiB: 100,
    parkMinutes: 0,
    tiers: [
      { everyMinutes: 1, keepMinutes: 15 },
      { everyMinutes: 10, keepMinutes: 180 },
      { everyMinutes: 60, keepMinutes: 1440 },
    ],
  },

  autoClose: { idleMinutes: 10, favour: { minecraft: 3 } },
  vms: { max: 1 },

  words: {
    linkTlds: ['com', 'net', 'org', 'gg', 'ru', 'io', 'tv', 'me', 'co', 'xyz', 'ly'],
    currentWordMax: 24,
  },
});
