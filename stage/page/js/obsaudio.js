const WORKLET = `
class Guests extends AudioWorkletProcessor {
  constructor() {
    super();
    this.q = []; this.off = 0; this.n = 0;
    this.port.onmessage = (e) => {
      this.q.push(e.data); this.n += e.data.length;
      while (this.n > 48000 && this.q.length > 1) { this.n -= this.q[0].length - this.off; this.q.shift(); this.off = 0; }
    };
  }
  process(_, outs) {
    const [l, r] = outs[0];
    for (let i = 0; i < l.length; i++) {
      const b = this.q[0];
      if (!b) { l[i] = 0; r[i] = 0; continue; }
      l[i] = b[this.off]; r[i] = b[this.off + 1];
      this.off += 2; this.n -= 2;
      if (this.off >= b.length) { this.q.shift(); this.off = 0; }
    }
    return true;
  }
}
registerProcessor('guests', Guests);`;

export async function playGuests() {
  const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'playback' });
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' })));
  const node = new AudioWorkletNode(ctx, 'guests', { outputChannelCount: [2] });
  node.connect(ctx.destination);
  const wake = () => ctx.resume();
  addEventListener('pointerdown', wake);
  addEventListener('keydown', wake);
  let carry = null;
  let retry = 500;
  const connect = () => {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/audio`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { retry = 500; };
    ws.onmessage = (e) => {
      let bytes = new Uint8Array(e.data);
      if (carry) { const b = new Uint8Array(carry.length + bytes.length); b.set(carry); b.set(bytes, carry.length); bytes = b; carry = null; }
      const whole = bytes.length - (bytes.length % 4);
      if (whole < bytes.length) carry = bytes.slice(whole);
      const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, whole / 2);
      const f = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
      node.port.postMessage(f, [f.buffer]);
    };
    ws.onclose = () => { setTimeout(connect, retry); retry = Math.min(retry * 2, 10_000); };
  };
  connect();
}
