export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const h = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};

const EL_C = (2 * Math.PI) / 0.3;
const EL_C2 = 0.3 / 4;
const EL_OFF_FULL = 2 ** -11;
const EL_OFF_Q = 2 ** -10 * Math.sin((0.25 - EL_C2) * EL_C);
export const Easing = {
  None: (t) => t,
  OutQuint: (t) => { t -= 1; return t * t * t * t * t + 1; },
  OutElastic: (t) => 2 ** (-10 * t) * Math.sin((t - EL_C2) * EL_C) + 1 - EL_OFF_FULL * t,
  OutElasticQuarter: (t) => 2 ** (-10 * t) * Math.sin((0.25 * t - EL_C2) * EL_C) + 1 - EL_OFF_Q * t,
  InOutSine: (t) => -(Math.cos(Math.PI * t) - 1) / 2,
};
export const EZ = { outQuint: 'cubic-bezier(0.22, 1, 0.36, 1)' };
export const anim = (el, kf, opt) => el.animate(kf, { fill: 'forwards', ...opt });

export const clock = { t: performance.now() };

export class Tween {
  constructor(v) { this.from = this.to = v; this.t0 = -Infinity; this.dur = 0; this.ease = Easing.None; }
  at(t = clock.t) {
    if (this.dur <= 0) return this.to;
    const k = (t - this.t0) / this.dur;
    if (k <= 0) return this.from;
    if (k >= 1) return this.to;
    return this.from + (this.to - this.from) * this.ease(k);
  }
  go(target, dur, ease = Easing.None) { this.from = this.at(); this.to = target; this.t0 = clock.t; this.dur = dur; this.ease = ease; }
  set(v) { this.from = this.to = v; this.t0 = clock.t; this.dur = 0; }
}

export const server = {
  skew: 0,
  samples: [],
  note(serverNow) {
    this.samples.push(serverNow - Date.now());
    if (this.samples.length > 20) this.samples.shift();
    this.skew = Math.max(...this.samples);
  },
  now() { return Date.now() + this.skew; },
  toPage(ms) { return clock.t - (this.now() - ms); },
};
