import { h, anim, EZ, server } from './util.js';
import { icon } from './icons.js';
import { esc, colourOf } from './words.js';

const SHOW_MS = 2200;
const FADE_MS = 400;

export class Votes {
  constructor(box, ctx) {
    this.box = box;
    this.ctx = ctx;
    this.cards = new Map();
  }

  reset(votes) {
    for (const c of this.cards.values()) c.el.remove();
    this.cards.clear();
    const list = Object.entries(votes ?? {}).sort((a, b) => a[1].at - b[1].at);
    for (const [key, v] of list) {
      if (v.closedAt && server.now() - v.closedAt > SHOW_MS) continue;
      this.put(key, v, false);
    }
  }

  put(key, v, motion = true) {
    let c = this.cards.get(key);
    if (c && c.v.state !== 'open' && v.state === 'open') { this.#remove(c, false); c = null; }
    if (!c) {
      c = this.#make(key, v, this.#live().length > 0);
      this.cards.set(key, c);
      this.box.appendChild(c.el);
      if (motion) anim(c.el, [{ opacity: 0, transform: 'translateY(-20px)' }, { opacity: 1, transform: 'none' }], { duration: 450, easing: EZ.outQuint, fill: 'none' });
    }
    c.v = v;
    this.#fill(c);
  }

  drop(key) {
    const c = this.cards.get(key);
    if (c && !c.leaving) this.#remove(c, true);
  }

  #live() {
    return [...this.box.children].filter((el) => el.classList.contains('vcard') && ![...this.cards.values()].some((c) => c.el === el && c.leaving));
  }

  #make(key, v, slim) {
    const el = h('div', slim ? 'vcard slim' : 'vcard', `<div class="vq"><code class="vid">!yes ${v.id}</code> ${esc(v.question)}</div><div class="vcount"><b>0</b><small> / ${v.need}</small></div>
      <div class="vh">${esc(v.asker)} asked · <code>!yes ${v.id}</code>${v.cmd ? ` or <code>${esc(v.cmd)}</code>` : ''}<span class="vno"></span></div><div class="vtime">${icon('timer')}<span class="vtt"></span></div><div class="vdots"></div>`);
    return { key, v, el, need: 0, shownState: '' };
  }

  #fill(c) {
    const { v, el } = c;
    if (c.need !== v.need) {
      el.querySelector('.vdots').innerHTML = '<i></i>'.repeat(v.need);
      el.querySelector('.vcount small').textContent = ` / ${v.need}`;
      c.need = v.need;
    }
    const colours = this.ctx.colours();
    el.querySelectorAll('.vdots i').forEach((dot, i) => {
      const who = v.yes[i];
      dot.classList.toggle('on', !!who);
      if (who) dot.style.setProperty('--c', colourOf(who, colours));
    });
    el.querySelector('.vcount b').textContent = v.yes.length;
    const no = el.querySelector('.vno');
    if (no) no.textContent = v.no.length ? ` · ${v.no.length} against` : '';
    if (v.state !== c.shownState) {
      c.shownState = v.state;
      el.classList.toggle('passed', v.state === 'passed');
      el.classList.toggle('failed', v.state !== 'open' && v.state !== 'passed');
      const t = el.querySelector('.vtime');
      if (v.state === 'passed') t.innerHTML = `${icon('check')}<span>passed</span>`;
      else if (v.state === 'vetoed') t.innerHTML = `${icon('x')}<span>vetoed</span>`;
      else if (v.state !== 'open') t.innerHTML = `${icon('x')}<span>closed</span>`;
    }
    this.#time(c);
  }

  #time(c) {
    if (c.v.state !== 'open') return;
    const s = Math.max(0, Math.ceil((c.v.closesAt - server.now()) / 1000));
    const txt = `0:${String(Math.min(59, s)).padStart(2, '0')} left`;
    const el = c.el.querySelector('.vtt');
    if (el.textContent !== txt) el.textContent = txt;
  }

  tickSlow() {
    for (const c of this.cards.values()) {
      this.#time(c);
      if (c.v.closedAt && !c.leaving && server.now() - c.v.closedAt > SHOW_MS) this.#remove(c, true);
    }
  }

  #remove(c, motion) {
    c.leaving = true;
    const gone = () => {
      if (!c.el.isConnected) return;
      const dy = c.el.offsetHeight + 8;
      const below = [];
      for (let n = c.el.nextElementSibling; n; n = n.nextElementSibling) below.push(n);
      c.el.remove();
      if (this.cards.get(c.key) === c) this.cards.delete(c.key);
      below.forEach((n) => anim(n, [{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 450, easing: EZ.outQuint, fill: 'none' }));
      this.box.firstElementChild?.classList.remove('slim');
    };
    if (!motion) return gone();
    anim(c.el, [{ opacity: 1 }, { opacity: 0, transform: 'translateY(-20px)' }], { duration: FADE_MS, easing: EZ.outQuint }).onfinish = gone;
  }
}
