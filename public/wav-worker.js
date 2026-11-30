// The recording, turned up and as a WAV file (see packWav in app.js).
onmessage = ({ data: { samples, gain, rate, port } }) => {
  const buf = encodeWav(samples, gain, rate);
  port.postMessage(buf, [buf]);
};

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
