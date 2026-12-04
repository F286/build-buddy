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
// After the creation on screen, before the building programs (giveWay in bins.mjs): on Linux this is
// this thread and the ones it starts.
try { require('node:os').setPriority(0, 5); } catch {}
const sherpa = require(workerData.sherpa);
const cancel = workerData.cancel ? new Int32Array(workerData.cancel) : null;
const cancelled = id => Boolean(cancel && Atomics.load(cancel, id & 15) === id);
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
// Long talk is heard in pieces of at most ~10 s, each cut at its quietest moment (between words).
// The recognizer keeps the memory its longest piece needed, for good (measured: 1.1 GB loaded, 1.33 GB
// after a 25 s clip, 1.56 GB after 45 s) - on a 3 GB tablet that was out of memory once a build ran
// alongside (Android then killed the app). In pieces it stays at ~1.2 GB however long the kid
// talks, and hears the same words (checked on 28 s of continuous speech).
function pieces(x, rate) {
  if (!rate || x.length <= rate * 10) return [x];
  const most = rate * 10, least = rate * 5, step = Math.max(1, Math.round(rate / 50)); // (20 ms windows)
  const out = [];
  let at = 0;
  while (x.length - at > most) {
    let cut = at + most, quietest = Infinity;
    for (let i = at + least; i + step <= at + most; i += step) {
      let e = 0;
      for (let j = i; j < i + step; j++) e += x[j] * x[j];
      if (e < quietest) (quietest = e), (cut = i + (step >> 1));
    }
    out.push(x.subarray(at, cut));
    at = cut;
  }
  out.push(x.subarray(at));
  return out;
}
parentPort.on('message', ({ id, file }) => {
  try {
    if (cancelled(id)) return parentPort.postMessage({ id, text: '' });
    const w = sherpa.readWave(file);
    const said = [];
    for (const piece of pieces(w.samples, w.sampleRate)) {
      if (cancelled(id)) return parentPort.postMessage({ id, text: '' });
      const s = rec.createStream();
      s.acceptWaveform({ sampleRate: w.sampleRate, samples: piece });
      rec.decode(s);
      const t = (rec.getResult(s).text || '').trim();
      if (t) said.push(t);
    }
    parentPort.postMessage({ id, text: said.join(' ') });
  } catch (e) {
    parentPort.postMessage({ id, error: String(e && e.message || e) });
  }
});
`;

let ears = null; // { worker, ready: Promise, pending: Map }
let nextId = 1;

function startEars({ model, threads }) {
  const pending = new Map();
  const cancelBuf = typeof SharedArrayBuffer === 'function' ? new SharedArrayBuffer(64) : null;
  const cancel = cancelBuf ? new Int32Array(cancelBuf) : null;
  const worker = new Worker(WORKER, { eval: true, workerData: { sherpa: require.resolve('sherpa-onnx-node'), model, threads, cancel: cancelBuf } });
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
  // A load that fails (or never finishes) mustn't break listening until a restart: stop this
  // worker and forget it, so the next use tries loading again.
  const loading = setTimeout(() => readyReject(new Error('listening took too long to load')), 120_000);
  ready.then(() => clearTimeout(loading), () => {
    clearTimeout(loading);
    if (ears?.worker === worker) ears = null;
    worker.terminate();
  });
  ears = { worker, ready, pending, cancel, key: `${model}|${threads}` };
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

let line = Promise.resolve(); // one at a time, so one no longer wanted can be skipped before it starts
export function hear(file, p, signal) {
  const mine = line.then(() => (signal?.aborted ? '' : hearNow(file, p, signal)));
  line = mine.catch(() => {});
  return mine;
}

async function hearNow(file, p, signal) {
  const e = !ears || ears.key !== `${p.model}|${p.threads}` ? (warm(p), ears) : ears;
  await e.ready;
  if (signal?.aborted) return '';
  const id = nextId++;
  if (e.cancel) Atomics.store(e.cancel, id & 15, 0);
  return new Promise((resolve, reject) => {
    // Signal the worker across pieces when the request is aborted (e.g. dropEarly when the kid
    // keeps talking), while still waiting for the current piece to return so file cleanup stays safe.
    const onAbort = () => { if (e.cancel) Atomics.store(e.cancel, id & 15, id); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const timer = setTimeout(() => {
      cleanup();
      e.pending.delete(id);
      reject(new Error('listening took too long'));
      e.worker.terminate(); // (stuck: start afresh next time)
    }, 60_000);
    e.pending.set(id, {
      resolve: v => { cleanup(); resolve(v); },
      reject: err => { cleanup(); reject(err); },
      timer,
    });
    e.worker.postMessage({ id, file });
  });
}

// ---- Talking --------------------------------------------------------------------------------

let mouth = null; // { child, waiting: Map(file -> { resolve, reject, timer }), key }

function startMouth({ bin, voice, lengthScale }) {
  const child = spawn(bin, ['-m', voice, '--json-input', '--length_scale', String(lengthScale), '--sentence_silence', '0.25'], {
    env: { ...process.env, LD_LIBRARY_PATH: [path.dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const m = { child, waiting: new Map(), key: `${bin}|${voice}|${lengthScale}`, buf: '', heardAt: Date.now() };
  const failAll = err => {
    for (const q of m.waiting.values()) { clearTimeout(q.timer); q.reject(err); }
    m.waiting.clear();
    if (mouth === m) mouth = null;
  };
  // Piper prints each finished file's path on a line of its own. Match by that path, not by
  // order: if Piper skips a sentence (an error on one line), the later ones still get their own
  // file instead of each getting the one before it.
  child.stdout.on('data', d => {
    m.buf += d;
    m.heardAt = Date.now();
    let nl;
    while ((nl = m.buf.indexOf('\n')) >= 0) {
      const line = m.buf.slice(0, nl).trim();
      m.buf = m.buf.slice(nl + 1);
      if (!line) continue;
      const file = m.waiting.has(line) ? line : [...m.waiting.keys()].find(f => path.basename(f) === path.basename(line));
      const q = file && m.waiting.get(file);
      if (q) { m.waiting.delete(file); clearTimeout(q.timer); q.resolve(); }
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
    const sentAt = Date.now();
    // Only this sentence fails when it takes too long. If Piper hasn't finished anything at all
    // since it was sent, it's stuck: stop it (everything waiting fails) and it starts afresh next time.
    const timer = setTimeout(() => {
      m.waiting.delete(file);
      reject(new Error('the voice took too long'));
      if (m.heardAt < sentAt) m.child.kill();
    }, 45_000);
    m.waiting.set(file, { resolve, reject, timer });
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

