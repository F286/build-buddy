// Speech engines kept loaded between uses ("speech.resident" in config.json; on by default on the
// tablet, where loading Parakeet from scratch took ~20 s of every 23 s listen). On a computer the
// usual way (a fresh program per use, see speech.mjs) costs ~1 s and keeps memory free, so this
// is off there.
//   - Listening: Parakeet in a worker thread (sherpa-onnx's Node addon), loaded once at start.
//   - Talking: one Piper process reading sentences as JSON lines (--json-input), voice loaded once.
// Both start again by themselves if they stop.
import { Worker } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function available() {
  try {
    require.resolve('sherpa-onnx-node');
    return true;
  } catch {
    return false;
  }
}

// ---- Listening ------------------------------------------------------------------------------

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const sherpa = require(workerData.sherpa);
const m = f => workerData.model + '/' + f;
let rec;
try {
  rec = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: m('encoder.int8.onnx'), decoder: m('decoder.int8.onnx'), joiner: m('joiner.int8.onnx') },
      tokens: m('tokens.txt'), numThreads: workerData.threads, modelType: 'nemo_transducer', debug: 0,
    },
    decodingMethod: 'greedy_search',
  });
  parentPort.postMessage({ ready: true });
} catch (e) {
  parentPort.postMessage({ failed: String(e && e.message || e) });
}
parentPort.on('message', ({ id, file }) => {
  try {
    const w = sherpa.readWave(file);
    const s = rec.createStream();
    s.acceptWaveform({ sampleRate: w.sampleRate, samples: w.samples });
    rec.decode(s);
    parentPort.postMessage({ id, text: rec.getResult(s).text || '' });
  } catch (e) {
    parentPort.postMessage({ id, error: String(e && e.message || e) });
  }
});
`;

let ears = null; // { worker, ready: Promise, pending: Map }
let nextId = 1;

function startEars({ model, threads }) {
  const pending = new Map();
  const worker = new Worker(WORKER, { eval: true, workerData: { sherpa: require.resolve('sherpa-onnx-node'), model, threads } });
  let readyResolve, readyReject;
  const ready = new Promise((res, rej) => ((readyResolve = res), (readyReject = rej)));
  ready.catch(() => {});
  worker.on('message', msg => {
    if (msg.ready) return readyResolve();
    if (msg.failed) return readyReject(new Error(msg.failed));
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.text);
  });
  const fail = err => {
    readyReject(err);
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); }
    pending.clear();
    if (ears?.worker === worker) ears = null; // (started again on the next use)
  };
  worker.on('error', fail);
  worker.on('exit', code => fail(new Error(`listening stopped (${code})`)));
  ears = { worker, ready, pending, key: `${model}|${threads}` };
  return ears;
}

// Load the ears now (at start), so the first word heard isn't slow.
export function warm(p) {
  if (!ears || ears.key !== `${p.model}|${p.threads}`) {
    if (ears) ears.worker.terminate();
    startEars(p);
  }
  return ears.ready;
}

export async function hear(file, p) {
  const e = !ears || ears.key !== `${p.model}|${p.threads}` ? (warm(p), ears) : ears;
  await e.ready;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      e.pending.delete(id);
      reject(new Error('listening took too long'));
      e.worker.terminate(); // (stuck: start afresh next time)
    }, 60_000);
    e.pending.set(id, { resolve, reject, timer });
    e.worker.postMessage({ id, file });
  });
}

// ---- Talking --------------------------------------------------------------------------------

let mouth = null; // { child, queue: [{ file, resolve, reject, timer }], key }

function startMouth({ bin, voice, lengthScale }) {
  const child = spawn(bin, ['-m', voice, '--json-input', '--length_scale', String(lengthScale), '--sentence_silence', '0.25'], {
    env: { ...process.env, LD_LIBRARY_PATH: [path.dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const m = { child, queue: [], key: `${bin}|${voice}|${lengthScale}`, buf: '' };
  const failAll = err => {
    for (const q of m.queue) { clearTimeout(q.timer); q.reject(err); }
    m.queue = [];
    if (mouth === m) mouth = null;
  };
  // Piper prints each finished file's path on a line of its own, in order.
  child.stdout.on('data', d => {
    m.buf += d;
    let nl;
    while ((nl = m.buf.indexOf('\n')) >= 0) {
      const line = m.buf.slice(0, nl).trim();
      m.buf = m.buf.slice(nl + 1);
      if (!line) continue;
      const q = m.queue.shift();
      if (q) { clearTimeout(q.timer); q.resolve(); }
    }
  });
  child.stderr.on('data', () => {});
  child.stdin.on('error', () => {});
  child.on('error', failAll);
  child.on('exit', code => failAll(new Error(`the voice stopped (${code})`)));
  mouth = m;
  return m;
}

export function say(text, file, opts) {
  const key = `${opts.bin}|${opts.voice}|${opts.lengthScale}`;
  if (mouth && mouth.key !== key) { mouth.child.kill(); mouth = null; }
  const m = mouth || startMouth(opts);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('the voice took too long'));
      m.child.kill(); // (stuck: everything waiting fails, and it starts afresh next time)
    }, 45_000);
    m.queue.push({ resolve, reject, timer });
    m.child.stdin.write(JSON.stringify({ text, output_file: file, ...(opts.speaker != null && { speaker_id: opts.speaker }) }) + '\n');
  });
}

export function warmMouth(opts) {
  if (!mouth) startMouth(opts);
}

export function stop() {
  if (ears) ears.worker.terminate();
  if (mouth) mouth.child.kill();
}

