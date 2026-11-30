// said.mjs OUTDIR: Sparky's fixed lines, spoken ahead of time by the computer's own voice (Kokoro
// af_heart), as <sha1 of the sentence>.wav for server/speech.mjs. Keeps clips already made.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
const out = path.resolve(process.argv[2]);
const K = process.env.KOKORO || path.join(os.homedir(), 'Work/kidbuild/vendor/kokoro'), m = f => path.join(K, 'model', f);
const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const LINES = new Function(`${app.match(/const LINES = \{[\s\S]*?\n\};/)[0]}; return LINES`)();
const sentences = new Function(`${app.match(/function sentences\(text\) \{[\s\S]*?\n\}/)[0]}; return sentences`)();
const all = Object.values(LINES).flat().map(t => t.replace(/\bthe space bar\b/g, 'the microphone button')).flatMap(sentences);
fs.mkdirSync(out, { recursive: true });
for (const t of new Set(all)) {
  const f = path.join(out, `${crypto.createHash('sha1').update(t).digest('hex')}.wav`);
  if (fs.existsSync(f)) continue;
  execFileSync(path.join(K, 'sherpa-onnx/bin/sherpa-onnx-offline-tts'), [`--kokoro-model=${m('model.onnx')}`, `--kokoro-voices=${m('voices.bin')}`, `--kokoro-tokens=${m('tokens.txt')}`, `--kokoro-data-dir=${m('espeak-ng-data')}`, `--kokoro-lexicon=${m('lexicon-us-en.txt')}`, '--num-threads=2', '--sid=3', `--output-filename=${f}.part.wav`, t], { stdio: 'ignore' });
  fs.writeFileSync(f, louder(fs.readFileSync(`${f}.part.wav`)));
  fs.rmSync(`${f}.part.wav`);
}
// Piper makes every sentence as loud as it can; do the same here so the two sound alike.
function louder(b) {
  const at = b.indexOf('data') + 8; let top = 1;
  for (let i = at; i + 1 < b.length; i += 2) top = Math.max(top, Math.abs(b.readInt16LE(i)));
  for (let i = at; i + 1 < b.length; i += 2) b.writeInt16LE(Math.max(-32768, Math.round(b.readInt16LE(i) * 32000 / top)), i);
  return b;
}
console.log(`${new Set(all).size} fixed lines in ${out}`);
