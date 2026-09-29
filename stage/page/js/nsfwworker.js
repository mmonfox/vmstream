importScripts('/vendor/tfjs/tf.min.js');

const SIDE = 224;
const model = tf.ready().then(() => tf.loadLayersModel('/vendor/nsfw/model.json'));

onmessage = async ({ data: { id, px } }) => {
  try {
    const m = await model;
    const out = tf.tidy(() => m.predict(tf.tensor3d(new Uint8Array(px), [SIDE, SIDE, 4]).slice([0, 0, 0], [SIDE, SIDE, 3]).toFloat().div(255).expandDims(0)));
    const [, hentai, , porn, sexy] = await out.data();
    out.dispose();
    postMessage({ id, score: porn + hentai + sexy / 2 });
  } catch (e) {
    postMessage({ id, error: String(e?.message ?? e) });
  }
};
