import RFB from '/vendor/novnc/core/rfb.js';

const VERT = `
attribute vec2 p;
varying vec2 uv;
uniform vec4 rect; // x, y, w, h of the picture in the canvas, 0..1
void main() {
  uv = p;
  vec2 q = rect.xy + p * rect.zw;
  gl_Position = vec4(q.x * 2.0 - 1.0, 1.0 - q.y * 2.0, 0.0, 1.0);
}`;
const FRAG = `
precision highp float;
varying vec2 uv;
uniform sampler2D tex;
uniform vec2 src;   // guest size in pixels
uniform vec2 scale; // output pixels per guest pixel, at least 1
void main() {
  vec2 texel = uv * src;
  vec2 base = floor(texel);
  vec2 d = fract(texel) - 0.5;
  vec2 range = 0.5 - 0.5 / scale;
  vec2 f = (d - clamp(d, -range, range)) * scale + 0.5;
  gl_FragColor = texture2D(tex, (base + f) / src);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export const vncAgain = { stale: 0, quiet: 0 };

const BITMAP_DECODE = false;

function sample(canvas) {
  try {
    if (!canvas?.width) return null;
    const c = (sample.c ??= document.createElement('canvas'));
    c.width = 32;
    c.height = 24;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(canvas, 0, 0, 32, 24);
    return g.getImageData(0, 0, 32, 24).data.slice();
  } catch { return null; }
}

function differs(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let sum = 0, big = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3;
    sum += d;
    if (d > 40) big++;
  }
  return sum / (a.length / 4) > 4 || big >= 8;
}

export class Screen {
  constructor(canvas, hold, { url, onLeds = () => {}, onCursor = () => {} }) {
    Object.assign(this, { canvas, hold, url, onLeds, onCursor });
    (window.vmScreens ??= []).push(this);
    this.rfb = null;
    this.dirty = false;
    this.frames = 0;
    this.size = [0, 0];
    this.wanted = false;
    this.retry = 500;
    this.timer = null;
    this.gl = null;
    try { this.#initGL(); } catch (e) { console.warn('stage: no WebGL, plain scaling', e); this.gl = null; }
    canvas.classList.toggle('plain', !this.gl);
    this.#onLost(canvas);
    addEventListener('pagehide', () => this.gl?.getExtension('WEBGL_lose_context')?.loseContext());
  }

  #onLost(canvas) {
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      if (canvas !== this.canvas) return;
      console.warn('stage: WebGL context lost, plain scaling');
      this.gl = null;
      canvas.classList.add('plain');
      this.dirty = true;
    });
  }

  #initGL() {
    const gl = this.canvas.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) return;
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.u = { rect: gl.getUniformLocation(prog, 'rect'), src: gl.getUniformLocation(prog, 'src'), scale: gl.getUniformLocation(prog, 'scale') };
    this.texSize = [0, 0];
    this.gl = gl;
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  setBacking(w, h) {
    w = Math.round(w); h = Math.round(h);
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.dirty = true;
  }

  fit() {
    const [w, h] = this.size[0] ? this.size : [4, 3];
    const a = w / h;
    const { l = 0, t = 0, r = 0, b = 0, ax = 0.5, ay = 0.5 } = this.inset ?? {};
    const bw = (1 - l - r) * 4;
    const bh = (1 - t - b) * 3;
    const [pw, ph] = a >= bw / bh ? [bw, bw / a] : [bh * a, bh];
    return { x: l + ((bw - pw) * ax) / 4, y: t + ((bh - ph) * ay) / 3, w: pw / 4, h: ph / 3 };
  }

  get source() {
    return this.rfb?._canvas ?? null;
  }

  want(on) {
    if (on === this.wanted) return;
    this.wanted = on;
    if (on) this.#connect();
    else {
      clearTimeout(this.timer);
      clearInterval(this.watchdog);
      const r = this.rfb;
      this.rfb = null;
      try { r?.disconnect(); } catch { }
    }
  }

  #connect() {
    if (!this.wanted || this.rfb) return;
    this.canvas.parentElement?.querySelectorAll('.screen-plain').forEach((e) => e.remove());
    let rfb;
    try {
      rfb = new RFB(this.hold, this.url, { shared: true });
    } catch (e) {
      console.warn('stage: VNC', e);
      return this.#later();
    }
    rfb.viewOnly = true;
    rfb.focusOnClick = false;
    rfb.showDotCursor = false;
    rfb.qualityLevel = 6;
    rfb.compressionLevel = 2;
    rfb.background = '#000';
    this.rfb = rfb;
    this.frames = 0;
    this.since = performance.now();
    const d = rfb._display;
    if (BITMAP_DECODE && typeof createImageBitmap === 'function') {
      d.imageRect = (x, y, width, height, mime, arr) => {
        if (!width || !height) return;
        const f = { ready: false, frame: null };
        f.promise = createImageBitmap(new Blob([arr], { type: mime })).then((bmp) => { f.frame = bmp; f.ready = true; }, () => {
          const none = document.createElement('canvas');
          none.close = () => {};
          f.frame = none;
          f.ready = true;
        });
        d._renderQPush({ type: 'frame', frame: f, x, y, width, height });
      };
    }
    const flip = d.flip.bind(d);
    d.flip = (fromQueue) => {
      flip(fromQueue);
      if (!fromQueue && d._renderQ.length) return;
      this.dirty = true;
      this.heard = performance.now();
      this.flips = (this.flips ?? 0) + 1;
    };
    this.heard = performance.now();
    const led = rfb._handleLedEvent.bind(rfb);
    rfb._handleLedEvent = () => {
      if (rfb._sock.rQwait('LED status', 1)) return false;
      const b = rfb._sock.rQpeek8();
      const r = led();
      if (r !== false) this.onLeds({ scroll: !!(b & 1), num: !!(b & 2), caps: !!(b & 4) });
      return r;
    };
    const cursor = rfb._updateCursor.bind(rfb);
    rfb._updateCursor = (rgba, hotx, hoty, w, h) => {
      cursor(rgba, hotx, hoty, w, h);
      let seen = false;
      for (let i = 3; i < rgba.length && !seen; i += 4) seen = rgba[i] > 0;
      this.onCursor(seen && w > 0 && h > 0 ? { rgba: new Uint8ClampedArray(rgba), hotx, hoty, w, h } : null);
    };
    rfb.addEventListener('connect', () => {
      this.retry = 500;
      this.#watch(rfb);
      for (const ms of [1000, 3000, 6000, 10000]) {
        setTimeout(() => {
          if (this.rfb !== rfb || !rfb._fbWidth) return;
          try { RFB.messages.fbUpdateRequest(rfb._sock, false, 0, 0, rfb._fbWidth, rfb._fbHeight); } catch { }
        }, ms);
      }
    });
    rfb.addEventListener('disconnect', () => {
      this.onCursor(null);
      if (this.rfb === rfb) this.rfb = null;
      this.#later();
    });
  }

  #watch(rfb) {
    clearInterval(this.watchdog);
    let asked = 0, flips = 0, before = null;
    const again = (why) => {
      clearInterval(this.watchdog);
      console.warn(`stage: VNC ${why}, connecting again`);
      vncAgain[why === 'went quiet' ? 'quiet' : 'stale'] += 1;
      this.rfb = null;
      try { rfb.disconnect(); } catch { }
      this.onCursor(null);
      this.#later();
    };
    this.watchdog = setInterval(() => {
      if (this.rfb !== rfb) return clearInterval(this.watchdog);
      const now = performance.now();
      if (asked && this.heard > asked) {
        const stale = this.flips === flips + 1 && before && differs(before, sample(rfb._canvas));
        asked = 0;
        before = null;
        if (stale) again('stopped sending changes');
        return;
      }
      if (now - this.heard < 2000) { asked = 0; return; }
      if (!asked) {
        asked = now;
        flips = this.flips ?? 0;
        before = sample(rfb._canvas);
        try { RFB.messages.fbUpdateRequest(rfb._sock, false, 0, 0, rfb._fbWidth || 1, rfb._fbHeight || 1); } catch { }
      } else if (now - asked >= 4000) again('went quiet');
    }, 1000);
  }

  #later() {
    clearTimeout(this.timer);
    if (!this.wanted) return;
    this.timer = setTimeout(() => this.#connect(), this.retry);
    this.retry = Math.min(5000, this.retry * 2);
  }

  draw() {
    const src = this.source;
    if (src && (src.width !== this.size[0] || src.height !== this.size[1])) {
      this.size = [src.width, src.height];
      this.dirty = true;
    }
    if (!this.dirty || !src || !src.width) return false;
    this.dirty = false;
    if (!this.gl) return this.#plain(src);
    const gl = this.gl;
    const [sw, sh] = this.size;
    if (this.texSize[0] !== sw || this.texSize[1] !== sh) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      this.texSize = [sw, sh];
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
    }
    const W = this.canvas.width;
    const H = this.canvas.height;
    const f = this.fit();
    gl.viewport(0, 0, W, H);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform4f(this.u.rect, f.x, f.y, f.w, f.h);
    gl.uniform2f(this.u.src, sw, sh);
    gl.uniform2f(this.u.scale, Math.max(1, (W * f.w) / sw), Math.max(1, (H * f.h) / sh));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.frames += 1;
    if (performance.now() - (this.checkedAt ?? 0) > 5000) this.#check(src, f, W, H);
    return true;
  }

  #check(src, f, W, H) {
    this.checkedAt = performance.now();
    try {
      const gl = this.gl;
      const out = new Uint8Array(4);
      gl.readPixels(Math.floor(W * (f.x + f.w / 2)), Math.floor(H * (1 - f.y - f.h / 2)), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
      const inn = src.getContext('2d').getImageData(src.width >> 1, src.height >> 1, 1, 1).data;
      const lit = (p) => p[0] + p[1] + p[2];
      const bad = lit(inn) > 60 && lit(out) < 10;
      this.black = !bad ? 0 : gl.isContextLost() ? 2 : (this.black ?? 0) + 1;
    } catch { this.black = 0; return; }
    if (this.black < 2) return;
    this.black = 0;
    this.heals = (this.heals ?? 0) + 1;
    console.warn('stage: the tile drew black over a lit guest, making its canvas again');
    if (this.heals >= 2 && window.parent !== window) parent.postMessage({ t: 'reload' }, location.origin);
    const c = this.canvas.cloneNode(false);
    this.canvas.replaceWith(c);
    this.canvas = c;
    this.gl = null;
    try { this.#initGL(); } catch { this.gl = null; }
    c.classList.toggle('plain', !this.gl);
    this.#onLost(c);
    this.dirty = true;
  }

  #plain(src) {
    if (src.parentElement !== this.canvas.parentElement) {
      src.classList.add('screen-plain');
      this.canvas.after(src);
    }
    const f = this.fit();
    Object.assign(src.style, { left: `${f.x * 1440}px`, top: `${f.y * 1080}px`, width: `${f.w * 1440}px`, height: `${f.h * 1080}px` });
    this.frames += 1;
    return true;
  }
}
