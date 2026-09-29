import { icon } from './icons.js';
import { esc, osShort, osLong, osCmd, systemsOf, otherOs, pressableNow, lanNow, OS, VMS } from './words.js';

const laidOut = (S) => (S.layout === 2 ? [1, 2] : S.layout === 4 ? VMS : [1]);
const NUMBER = { 2: 'Two', 3: 'Three', 4: 'Four' };

const STREAM_CLICKS = true;
const CARD_MS = 7000;
const SLIDE_MS = 700;

const shown = {};
const built = new WeakMap();

const c = (t) => `<code>${esc(t)}</code>`;
const NINE = `<svg class="g-sq nine" viewBox="0 0 30 30" width="24" height="24" aria-hidden="true"><rect x="1" y="1" width="28" height="28" rx="3"/><path d="M10.33 1V29M19.67 1V29M1 10.33H29M1 19.67H29"/><rect class="mid" x="10.33" y="10.33" width="9.33" height="9.33"/></svg>`;

const COLS = 'BCDEF', CELL = 22, X0 = 20, Y0 = 20;
const at = (sq) => [X0 + COLS.indexOf(sq[0]) * CELL + CELL / 2, Y0 + (Number(sq.slice(1)) - 6) * CELL + CELL / 2];
const on = (sq) => { const [x, y] = at(sq); return `<rect class="on" x="${x - 9.5}" y="${y - 9.5}" width="19" height="19" rx="2"/>`; };
function grid(draw) {
  let s = `<svg class="g-grid" viewBox="0 0 132 110" width="132" height="110" aria-hidden="true">`;
  s += [...COLS].map((l, i) => `<text x="${X0 + i * CELL + CELL / 2}" y="15" text-anchor="middle">${l}</text>`).join('');
  s += [6, 7, 8, 9].map((n, j) => `<text x="8" y="${Y0 + j * CELL + 17}" text-anchor="middle">${n}</text>`).join('');
  for (let j = 0; j < 4; j++) for (let i = 0; i < 5; i++) s += `<rect x="${X0 + i * CELL + 1.5}" y="${Y0 + j * CELL + 1.5}" width="${CELL - 3}" height="${CELL - 3}" rx="2"/>`;
  return `${s}${draw}</svg>`;
}
const ART = {
  squares: grid(on('C7')),
  drag: (() => { const [a, b] = [at('C7'), at('F9')]; return grid(`${on('C7')}<path d="M${a[0]} ${a[1]}L${b[0]} ${b[1]}M${b[0] - 9} ${b[1] - 2}L${b[0]} ${b[1]}L${b[0] - 2} ${b[1] - 9}"/>`); })(),
  scroll: (() => { const [x, y] = at('C7'); return grid(`${on('C7')}<path d="M${x + 33} ${y + 30}V${y - 16}M${x + 25} ${y - 8}L${x + 33} ${y - 16}L${x + 41} ${y - 8}"/>`); })(),
  point: (() => { const [x, y] = at('C7'); return grid(`<path class="arrow" d="M${x - 2} ${y - 6}l0 20l5-5l4 8l3-1.5l-4-8l7 0z"/>`); })(),
};
const big = (name) => `<span class="g-icon">${icon(name)}</span>`;

const sysImg = (os) => `/sys/${encodeURIComponent(os)}.png`;
const sysKept = new Map();
const keepImg = (os) => { if (!sysKept.has(os) && globalThis.Image) { const i = new Image(); i.src = sysImg(os); sysKept.set(os, i); } };
const isGame = (os) => OS[os]?.kind === 'game';
const byGames = (list) => [...list.filter(isGame), ...list.filter((os) => !isGame(os))];

function kinds(S) {
  const vms = laidOut(S).filter((vm) => S.slots?.[vm]);
  const mcs = vms.filter((vm) => S.slots[vm] === 'minecraft');
  const m64s = vms.filter((vm) => S.slots[vm] === 'sm64');
  const mc = mcs.length > 0;
  return { mc, m64: m64s.length > 0, pc: vms.length === mcs.length + m64s.length ? !vms.length : true, menu: mcs.some((vm) => S.items?.[vm] === true) };
}

function itemScreenOf(S) {
  for (const vm of laidOut(S)) {
    if (S.slots?.[vm] !== 'minecraft' || S.items?.[vm] !== true) continue;
    const rows = S.slotmap?.[vm] ?? [];
    return {
      kind: S.itemScreen?.[vm] ?? null,
      first: (...roles) => rows.find((r) => roles.includes(r[4]))?.[0] ?? null,
      label: (n) => rows.find((r) => r[0] === n)?.[6] ?? '',
    };
  }
  return null;
}
const FURNACES = new Set(['furnace', 'blast_furnace', 'smoker']);
const CRAFTS = new Set(['inventory', 'crafting', 'crafter']);
const STORES = new Set(['chest', 'hopper', 'dispenser', 'horse']);

function menuCore(scr) {
  const cell = (ic, cmd, what) => `<div>${icon(ic)}${c(cmd)}<span>${what}</span></div>`;
  const f = scr?.first ?? (() => null);
  if (FURNACES.has(scr?.kind) && f('input') && f('fuel') && f('result')) {
    return cell('flame', `!mv 12 ${f('input')}`, 'smelt') + cell('layers', `!mv 12 ${f('fuel')}`, 'fuel') + cell('hand', `!c ${f('result')}`, 'take');
  }
  if (CRAFTS.has(scr?.kind) && f('grid') && f('result')) return cell('layers', `!mv 12 ${f('grid')}`, 'into the grid') + cell('hand', `!c ${f('result')}`, 'take') + cell('x', '!k esc', 'close');
  if (STORES.has(scr?.kind) && f('store')) return cell('chevrons-down', '!mv 12', 'put in') + cell('chevrons-up', `!mv ${f('store')}`, 'take out') + cell('x', '!k esc', 'close');
  return cell('mouse', '!c 12', 'take, put') + cell('arrow-right-left', '!mv 12 3', 'move') + cell('x', '!k esc', 'close');
}

const menuCards = (scr) => {
  const f = scr?.first ?? (() => null);
  const own = [
    CRAFTS.has(scr?.kind) && f('result') && ['inv-craft', big('hammer'), 'Craft by name', [`${c('!craft torch')} makes one`, `${c('!craft stick 4')} makes 4`]],
    CRAFTS.has(scr?.kind) && f('grid') && f('result') && ['inv-grid', big('layers'), 'The grid', [`${c(`!mv 12 ${f('grid')}`)} blue: into it`, `${c(`!c ${f('result')}`)} green: take it`]],
    FURNACES.has(scr?.kind) && f('input') && f('fuel') && ['inv-smelt', big('flame'), 'Smelt', [`${c(`!mv 12 ${f('input')}`)} blue: what to smelt`, `${c(`!mv 12 ${f('fuel')}`)} amber: coal, planks`]],
    scr?.kind === 'creative' && f('button') && ['inv-tabs', big('layers'), 'Tabs', [`${c(`!c ${f('button')}`)} ${esc(scr.label(f('button')).slice(0, 18))}`, 'the violet numbers']],
    scr?.kind === 'creative' && ['inv-search', big('text-cursor-input'), 'Search', [`${c('!k t')} the search tab`, `then ${c('!t diamond')}`]],
    scr?.kind === 'creative' && f('store') && ['inv-get', big('hand'), 'Take one', [`${c(`!mv ${f('store')} 1`)} into slot 1`, 'endless: it stays there']],
    scr?.kind !== 'creative' && f('button') && ['inv-pick', big('check'), 'Choose', [`${c(`!c ${f('button')}`)} ${esc(scr.label(f('button')).slice(0, 18))}`, 'the violet numbers']],
  ].filter(Boolean);
  const store = !scr?.kind || STORES.has(scr.kind);
  const creative = scr?.kind === 'creative';
  return [
    ...own,
    ['inv-nums', big('backpack'), 'Slot numbers', ['1 to 9 the hotbar, 10 to 36 yours', store ? '37 and up the chest' : creative ? '37 and up the items' : 'this screen\'s from 37']],
    ['inv-mv', big('arrow-right-left'), 'Move', [`${c('!mv 12 3')} the stack to 3`, `${c('!mv 12 3 16')} only 16`]],
    store && ['inv-quick', big('chevrons-down'), 'Other side', [`${c('!mv 12')} into the chest`, 'or back into yours']],
    ['inv-take', big('mouse'), 'Click a slot', [`${c('!c 12')} takes or puts`, `${c('!rc 12')} half, or one`]],
    ['inv-name', big('rectangle-horizontal'), 'By name', [c('!p iron ingot'), 'clicks that item']],
    !own.length && ['inv-craft', big('book-open'), 'Recipes', [c('!p recipe book'), 'a recipe fills the grid']],
    ['inv-spread', big('move'), 'Spread', [c('!d 10 18'), 'a stack over the slots between']],
  ].filter(Boolean);
};
const mcCards = () => [
  ['mc-walk', big('footprints'), 'Walk', [`${c('!walk 2')} ${c('!back 1')} in seconds`, `${c('!walk tree')} to the nearest`]],
  ['mc-look', big('crosshair'), 'Look at', [`${c('!look cow')} the nearest one`, `${c('!left 90')} ${c('!look north')}`]],
  ['mc-mine', big('pickaxe'), 'Mine, use', [`${c('!mine log')} finds one, mines it`, `${c('!mine')} ${c('!use')} what you face`]],
  ['mc-hit', big('sword'), 'Fight', [`${c('!hit')} swings once`, `${c('!hit 4')} four times`]],
  ['mc-run', big('arrow-big-up'), 'Run, jump', [`${c('!sprint 3')} ${c('!jump')}`, `${c('!walk 2 jump')} over gaps`]],
  ['mc-fly', big('chevrons-up'), 'Fly', [`${c('!fly')} starts, stops`, `${c('!fly up 2')} ${c('!fly down 1')}`]],
  ['mc-items', big('backpack'), 'Items', [`${c('!slot 3')} ${c('!p torch')} to hold`, `${c('!inv')} the inventory`]],
  ['mc-lan', big('network'), 'Play together', [`${c('!p multiplayer')} on another VM`, `${c('!p lan world')} joins`]],
  ['mc-keys', big('keyboard'), 'Keys', [`${c('!sneak')} crouch on, off`, `${c('!k esc')} menu, ${c('!k f5')} view`]],
];

const m64Cards = () => [
  ['m64-walk', big('footprints'), 'Run', [`${c('!walk 2')} ${c('!back 1')} in seconds`, `${c('!walk left 1')} to the side`]],
  ['m64-run', big('arrow-big-up'), 'Jump', [`${c('!jump')} ${c('!walk 2 jump')}`, `${c('!jump 1')} held: higher`]],
  ['m64-hit', big('hand'), 'Punch', [`${c('!punch')} ${c('!punch 3')} in a row`, `${c('!sneak')} in the air: a ground pound`]],
  ['m64-look', big('rotate-cw'), 'Camera', [`${c('!left 90')} ${c('!right 45')}`, `${c('!look up 20')}`]],
  ['m64-keys', big('gamepad-2'), 'Keys', [`${c('!k enter')} pause`, `${c('!k left')} C: camera`]],
];

const UAC = { has: (os) => OS[os]?.family === 'windows' && parseFloat(OS[os]?.version) >= 6 };
const onScreen = (S) => laidOut(S).map((vm) => S.slots?.[vm]).filter(Boolean);

export function cardsFor(S, want) {
  const other = otherOs(S);
  const { pc, mc, m64, menu } = kinds(S);
  if (menu && !pc) return menuCards(itemScreenOf(S));
  const open = laidOut(S).filter((vm) => S.slots?.[vm]).length;
  const max = S.vmsMax ?? VMS.length;
  const all = [
    ...(mc ? mcCards() : []),
    ...(m64 ? m64Cards() : []),
    pc
      ? ['squares', ART.squares, 'Squares', [`${c('C7')} column C, row 7`, `${c('!grid')} shows them, ${c('C7.5')} ${NINE}`]]
      : mc && ['squares', big('rectangle-horizontal'), 'Menus', [`${c('!p Options')} a button by name`, `${c('!k esc')} back`]],
    pc && want.stream && ['video', big('mouse-pointer-click'), 'Or click the video', ['right on the stream', `it clicks like ${c('!c')}`]],
    pc && ['clicks', big('mouse'), 'Double, right', [`${c('!dc C7')} ${c('!rc C7')}`, 'a double or a right click']],
    pc && ['drag', ART.drag, 'Drag', [c('!d C7 F9'), 'hold at C7, let go at F9']],
    pc && ['scroll', ART.scroll, 'Scroll', [c('!scroll C7 up 3'), 'three notches, over C7']],
    pc && ['keys', big('keyboard'), 'Keys', [`${c('!k esc')} ${c('!k down 5')} 5 times`, `${c('!keys')} every key's name`]],
    pc && ['typing', big('corner-down-left'), 'Send, clear', [`${c('!s hi')} types, then Enter`, `${c('!clear')} empties the line`]],
    pc && ['combo', big('chevrons-down'), 'In a row', [c('!combo c C7, s hi'), 'up to 6 steps']],
    pc && want.p && ['press', big('rectangle-horizontal'), 'Press by name', [c('!p Recycle Bin'), 'an icon or a button, by its name']],
    onScreen(S).some((os) => UAC.has(os)) && ['admin', big('shield'), 'As admin', [`${c('!k win+r')} ${c('!t cmd')}`, `${c('!k ctrl+shift+enter')}, then Yes`]],
    ['os', null, 'Switch system', [other ? c(`!os ${osCmd(other)}`) : c('!os')], { systems: byGames(systemsOf(S)), on: onScreen(S) }],
    open < 2
      ? max >= 2 && ['join', big('monitor'), 'A second VM', [c('!join 2'), 'opens VM2 beside this one']]
      : open < max
        ? ['join', big('monitor'), 'More VMs', [`${c('!join 1')} to ${c(`!join ${open}`)} pick one`, `${c(`!join ${open + 1}`)} opens VM${open + 1}`]]
        : ['join', big('monitor'), `${NUMBER[open]} VMs`, [`${c('!join 1')} to ${c(`!join ${open}`)} pick one`, `${c(`!close ${open}`)} closes VM${open}`]],
    ['reset', big('rotate-ccw'), 'Start over', [`${c('!reset')} a fresh system`, `${c('!reboot')} restarts it`]],
    pc && ['point', ART.point, 'Point', [`${c('!hv C7')} no click`, `${c('!move 10 -5')} by pixels`]],
    pc && ['hold', big('timer'), 'Hold', [c('!hold w 800'), 'for 0.8 s, for games']],
    ['vote', big('vote'), 'Votes', [`${c('!yes 4')} ${c('!no 4')} on #4`, 'big changes ask chat first']],
    ['report', big('flag'), 'Report', [c('!report name'), 'a vote to time them out']],
    want.tip && ['tip', big('play'), 'Stay live', ['play at 1.05×', 'YouTube lags behind at 1×']],
  ];
  return all.filter(Boolean);
}

const round = { cards: [], i: 0, el: null, pager: null, timer: null, focusAt: -Infinity };

const HELPS = {
  click: 'squares', dclick: 'clicks', rclick: 'clicks', drag: 'drag', scroll: 'scroll', hover: 'point', move: 'point',
  key: 'keys', keys: 'keys', combo: 'combo', repeat: 'keys', send: 'typing', type: 'typing', clear: 'typing', hold: 'hold', press: 'press', install: 'press',
  grid: 'squares', os: 'os', join: 'join', close: 'join', reset: 'reset', reboot: 'reset', yes: 'vote', no: 'vote', report: 'report',
  walk: 'mc-walk', back: 'mc-walk', left: 'mc-walk', right: 'mc-walk', look: 'mc-look', mine: 'mc-mine', use: 'mc-mine',
  hit: 'mc-hit', sprint: 'mc-run', jump: 'mc-run', fly: 'mc-fly', slot: 'mc-items', inv: 'mc-items', sneak: 'mc-keys',
  mv: 'inv-mv',
};

export function guideFocus(verb) {
  const key = HELPS[verb];
  const find = (k) => (k ? round.cards.findIndex((x) => x[0] === k) : -1);
  let i = find(key);
  if (i < 0 && key?.startsWith('mc-')) i = find(key.replace('mc-', 'm64-'));
  const now = performance.now();
  if (i < 0 || i === round.i || now - round.focusAt < CARD_MS / 2) return;
  round.focusAt = now;
  round.i = i;
  showCard(true);
  clearInterval(round.timer);
  round.timer = setInterval(tick, CARD_MS);
}

function cardHtml([, art, title, lines, more]) {
  if (more?.systems) {
    more.systems.forEach(keepImg);
    const tiles = more.systems.map((os) => `<div${more.on.includes(os) ? ' class="on"' : ''}><img src="${sysImg(os)}" alt=""><span>${esc(osCmd(os))}</span></div>`).join('');
    return `<div class="g-syshead"><b>${esc(title)}</b>${lines.join(' ')}</div><div class="g-sysgrid">${tiles}</div>`;
  }
  return `<div class="g-art">${art}</div><div class="g-txt"><b>${esc(title)}</b>${lines.map((l) => `<p>${l}</p>`).join('')}</div>`;
}

function showCard(slide) {
  const box = round.el;
  if (!box?.isConnected || !round.cards.length) return;
  const card = document.createElement('div');
  card.className = round.cards[round.i][4]?.systems ? 'g-card sys' : 'g-card';
  card.innerHTML = cardHtml(round.cards[round.i]);
  const old = [...box.children];
  box.appendChild(card);
  fit(card);
  const still = !slide || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (still) old.forEach((o) => o.remove());
  else {
    const w = box.clientWidth + 24;
    const opts = { duration: SLIDE_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
    card.animate([{ transform: `translateX(${w}px)` }, { transform: 'none' }], opts);
    for (const o of old) o.animate([{ transform: 'none' }, { transform: `translateX(${-w}px)` }], { ...opts, fill: 'forwards' }).finished.then(() => o.remove(), () => o.remove());
  }
  pager(still);
}

function pager(still) {
  const p = round.pager;
  if (!p?.isConnected) return;
  const bars = p.querySelector('.g-bars');
  if (bars.children.length !== round.cards.length + 1) bars.innerHTML = `${'<i></i>'.repeat(round.cards.length)}<b></b>`;
  const b = bars.lastElementChild;
  b.style.transition = still ? 'none' : '';
  b.style.transform = `translateX(${bars.children[round.i].offsetLeft}px)`;
}

function tick() {
  if (!round.cards.length) return;
  round.i = (round.i + 1) % round.cards.length;
  showCard(true);
}

export function renderGuide(S, bar, card, { phone = false } = {}) {
  const one = S.layout !== 2;
  const max = S.vmsMax ?? VMS.length;
  const sysVms = S.layout === 2 ? [1, 2] : S.layout === 4 ? VMS.filter((vm) => S.slots?.[vm] || vm <= max) : max >= 2 ? [1, 2] : [1];
  const want = { p: pressableNow(S), net: lanNow(S), tip: !!S.live?.youtube, stream: !phone && (STREAM_CLICKS || !!S.streamClicks) };
  const opt = (k) => `g-opt" data-opt="${k}`;
  const head = `<div class="p-head">${icon('gamepad-2')}<b>How to play</b><span>${want.stream && kinds(S).pc ? 'click the video, or type' : 'type in chat'}</span></div>`;
  const vmSys = (name) => sysVms.map((vm) => `<div><b>VM${vm}</b><span>${esc(vm === 1 ? name(S.slots?.[1]) : S.slots?.[vm] ? osShort(S.slots[vm]) : 'free')}</span></div>`).join('');
  const sys = (name) => `<div class="g-sys${sysVms.length > 2 ? ' four' : ''}">${vmSys(name)}
      <div class="g-net ${opt('net')}"><b aria-label="No internet">${icon('wifi-off')}</b><em>LAN only</em></div></div>`;
  const k = kinds(S);
  const core = k.pc
    ? `<div>${icon('mouse')}${c('!c C7')}<span>click</span></div><div>${icon('text-cursor-input')}${c('!t hi')}<span>type</span></div><div>${icon('keyboard')}${c('!k ctrl+v')}<span>keys</span></div>`
    : k.menu
      ? menuCore(itemScreenOf(S))
      : k.m64 && !k.mc
        ? `<div>${icon('footprints')}${c('!walk 2')}<span>run</span></div><div>${icon('arrow-big-up')}${c('!jump')}<span>jump</span></div><div>${icon('hand')}${c('!punch')}<span>punch</span></div>`
        : `<div>${icon('footprints')}${c('!walk 2')}<span>walk</span></div><div>${icon('rotate-ccw')}${c('!left')}<span>look</span></div><div>${icon('pickaxe')}${c('!mine')}<span>mine</span></div>`;
  const body = `<div class="g-core">${core}</div>
    <div class="g-spot"></div>
    <div class="g-pager"><span class="g-bars"></span></div>`;
  const cardHtmlNow = one ? `${head}${sys(S.layout === 4 ? osShort : osLong)}${body}` : `<div class="g-top">${head}${sys(osShort)}</div>${body}`;

  const was = Object.fromEntries(Object.keys(want).map((k) => [k, shown[k] ?? want[k]]));
  Object.assign(shown, want);
  let fresh = false;
  if (built.get(card) !== cardHtmlNow) {
    card.innerHTML = cardHtmlNow;
    built.set(card, cardHtmlNow);
    for (const g of card.querySelectorAll('.g-opt')) g.classList.toggle('off', !was[g.dataset.opt]);
    fresh = true;
  }
  if (Object.keys(want).some((k) => was[k] !== want[k])) {
    void card.offsetWidth;
    for (const g of card.querySelectorAll('.g-opt')) g.classList.toggle('off', !want[g.dataset.opt]);
  }
  if (bar && built.get(bar) !== '') { bar.textContent = ''; built.set(bar, ''); }

  const cards = cardsFor(S, want);
  const key = round.cards[round.i]?.[0];
  const same = cards.length === round.cards.length && cards.every((x, i) => x[0] === round.cards[i][0] && x[3].join() === round.cards[i][3].join() && JSON.stringify(x[4] ?? null) === JSON.stringify(round.cards[i][4] ?? null));
  round.cards = cards;
  if (!same) round.i = Math.max(0, cards.findIndex((x) => x[0] === key));
  round.el = card.querySelector('.g-spot');
  round.pager = card.querySelector('.g-pager');
  if (fresh || !same) showCard(false);
  round.timer ??= setInterval(tick, CARD_MS);
  fitted = [card];
  fitted.forEach(fit);
}

function fit(el) {
  for (const p of el.querySelectorAll('p')) {
    p.classList.remove('fit');
    if (p.scrollWidth > p.clientWidth + 1) p.classList.add('fit');
  }
}
let fitted = [];
globalThis.document?.fonts?.ready.then(() => fitted.forEach(fit));
