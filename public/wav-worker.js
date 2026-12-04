// The recording, turned up and as a WAV file (see packWav in app.js).
onmessage = ({ data: { samples, gain, rate, port } }) => {
  const buf = encodeWav(samples, robustGain(samples, gain, rate), rate);
  port.postMessage(buf, [buf]);
};

// A finger tap on the tablet glass creates a 10-20 ms full-scale spike (peak = 1.0) that would
// otherwise keep gain at 1x and leave a quiet toddler voice unboosted. Compute gain from the peak
// ignoring the loudest ~60 ms (3x 20 ms windows) so quiet voices still get turned up cleanly.
function robustGain(samples, fallbackGain, rate) {
  const win = Math.max(1, Math.round(rate / 50));
  const n = Math.floor(samples.length / win);
  if (n < 10) return fallbackGain;
  const peaks = new Float32Array(n);
  for (let w = 0; w < n; w++) {
    let p = 0;
    const end = (w + 1) * win;
    for (let i = w * win; i < end; i++) {
      const a = Math.abs(samples[i]);
      if (a > p) p = a;
    }
    peaks[w] = p;
  }
  peaks.sort();
  const ref = Math.max(0.04, peaks[n - 4]);
  return Math.max(fallbackGain, Math.min(16, 0.85 / ref));
}

function encodeWav(samples, gain, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  // (A plain array of numbers, not one DataView call per sample: that held the screen up for 70 ms.)
  const pcm = new Int16Array(buf, 44);
  for (let i = 0; i < pcm.length; i++) {
    const s = samples[i] * gain;
    pcm[i] = s >= 1 ? 32767 : s <= -1 ? -32768 : s * 32767;
  }
  return buf;
}
