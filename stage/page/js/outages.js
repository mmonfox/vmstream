import { h, anim, EZ } from './util.js';
import { icon } from './icons.js';
import { esc } from './words.js';

const TEXT = {
  greenheat: 'Twitch clicks on the video are down · use chat',
  twitch: 'Chat commands are down · nothing reaches the VMs',
};

export class Outages {
  constructor(box) {
    this.el = h('div', 'outages', '');
    box.prepend(this.el);
    this.lines = new Map();
  }

  render(list, motion = true) {
    const want = new Map(Object.entries(list ?? {}).sort((a, b) => a[1].since - b[1].since));
    for (const [key, el] of this.lines) if (!want.has(key)) this.#remove(key, el, motion);
    for (const [key, o] of want) {
      const html = `${icon('unplug')}<span>${esc(TEXT[key] ?? o.text)}</span>`;
      let el = this.lines.get(key);
      if (el) { if (el.innerHTML !== html) el.innerHTML = html; continue; }
      el = h('div', 'outage', html);
      this.lines.set(key, el);
      this.el.appendChild(el);
      if (motion) anim(el, [{ transform: 'translateY(-16px)', clipPath: 'inset(0 0 100% 0)' }, { transform: 'none', clipPath: 'inset(0 0 0 0)' }], { duration: 450, easing: EZ.outQuint, fill: 'none' });
    }
  }

  #remove(key, el, motion) {
    this.lines.delete(key);
    if (!motion) return el.remove();
    anim(el, [{ transform: 'none', clipPath: 'inset(0 0 0 0)' }, { transform: 'translateY(-16px)', clipPath: 'inset(0 0 100% 0)' }], { duration: 350, easing: EZ.outQuint, fill: 'forwards' })
      .finished.then(() => el.remove(), () => el.remove());
  }
}
