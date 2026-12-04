// Build Buddy: the kid holds Space (or the big red button), says what to build, and the
// AI-made page appears on the stage. Everything else here is about making that loop feel
// friendly and hard to break.

const $ = s => document.querySelector(s);
const frame = $('#frame');
const micBtn = $('#micBtn');
const pick = list => list[Math.floor(Math.random() * list.length)];
const sleep = ms => new Promise(r => setTimeout(r, ms));

const state = {
  config: {},
  project: null,
  html: '',
  busy: false,
  building: '', // what the kid asked for in the build that's running
  queue: [], // things said while a build was running
  fixStreak: 0,
  fixedVersions: new Set(),
  pageErrors: [],
  lastActivity: Date.now(),
  loadedAt: 0, // when the current page was put on the stage
  restoredAt: 0, // ...and if it was handed the kid's progress, when
  kept: null, // the latest KB.keep values the page reported: { projectId, keep }
  timeUp: false, // the time limit ran out: the creation is put away until a grown-up adds time
  resumeKeep: null, // ...and this is the kid's progress to hand back when it returns
  sketch: null, // team mode's first look is on the stage: { html, kept } of what was there before
  buildEpoch: 0, // which build the stage is waiting for (New moves on from a build: see leaveBuild)
  buildStop: null, // AbortController for the in-flight /api/build request
};

async function api(path, body) {
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-kidbuild': '1' }, body: JSON.stringify(body) };
  const res = await fetch(path, opts);
  return res.json();
}

// ------------------------------------------------------------------------------------- robot

for (const slot of document.querySelectorAll('.robot-slot')) slot.append($('#robotTpl').content.cloneNode(true));
const buddyEls = [$('#buddy'), $('.big-buddy'), $('#timeUp .robot-slot')];

function mood(name) {
  for (const el of buddyEls) {
    el.classList.remove('listening', 'thinking', 'talking');
    if (name) el.classList.add(name);
  }
}

// Blinking and the microphone's invitation, a moment at a time: endless animations would keep the
// whole screen redrawing (a third of a tablet's processor) under the creation.
function once(el, name, ms) {
  el.classList.add(name);
  setTimeout(() => el.classList.remove(name), ms);
}
let fidgets = 0;
setInterval(function fidget() {
  if (document.hidden) return;
  for (const el of buddyEls) if (el.offsetParent && !el.closest('[hidden]')) once(el, 'blink', 350);
  if (fidgets++ % 2 === 0 && !micBtn.matches('.listening, .thinking, .nomic')) once(micBtn, 'invite', 1400);
}, 4500);

function cheer() {
  for (const el of buddyEls) {
    el.classList.remove('happy');
    void el.offsetWidth;
    el.classList.add('happy');
  }
  // One hop only: left on, it would come back whenever another animation (a yawn) ends.
  clearTimeout(cheer.done);
  cheer.done = setTimeout(() => buddyEls.forEach(el => el.classList.remove('happy')), 1100);
}

// ------------------------------------------------------------------------------------- sounds

const audio = new AudioContext();
const resumeAudio = () => audio.state === 'suspended' && audio.resume();
addEventListener('pointerdown', resumeAudio, true);
// (Every tap the page gets is reported to the tablet app, which watches for taps that never arrive.)
addEventListener('pointerdown', () => window.BuildBuddyTablet?.touched?.(), true);
addEventListener('keydown', resumeAudio, true);

function tone(freq, at, dur, type = 'sine', gain = 0.12) {
  const t = audio.currentTime + at;
  const osc = audio.createOscillator();
  const g = audio.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(audio.destination);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

// A sliding note through [seconds, frequency] points, for yawns, snores and sleepy mumbles.
function glide(points, type = 'sine', gain = 0.06, at = 0) {
  const t0 = audio.currentTime + at;
  const end = points.at(-1)[0];
  const osc = audio.createOscillator();
  const g = audio.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(points[0][1], t0);
  for (const [s, f] of points.slice(1)) osc.frequency.linearRampToValueAtTime(f, t0 + s);
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(gain, t0 + Math.min(0.15, end / 4));
  g.gain.setValueAtTime(gain, t0 + end * 0.7);
  g.gain.linearRampToValueAtTime(0.0001, t0 + end);
  osc.connect(g).connect(audio.destination);
  osc.start(t0);
  osc.stop(t0 + end + 0.05);
}

const sfx = {
  listen: () => (tone(660, 0, 0.1), tone(990, 0.08, 0.14)),
  stop: () => (tone(800, 0, 0.08), tone(520, 0.07, 0.14)),
  pop: () => tone(380 + Math.random() * 500, 0, 0.07, 'triangle', 0.04),
  tada: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.09, 0.3, 'triangle', 0.12)),
  oops: () => (tone(420, 0, 0.16, 'sawtooth', 0.05), tone(300, 0.14, 0.24, 'sawtooth', 0.05)),
  sparkle: () => [1319, 1568, 2093].forEach((f, i) => tone(f, i * 0.07, 0.25, 'sine', 0.05)),
  tick: () => tone(880, 0, 0.06, 'triangle', 0.06),
  tap: () => tone(1250, 0, 0.035, 'triangle', 0.05),
  timeUp: () => [784, 659, 523, 392].forEach((f, i) => tone(f, i * 0.18, 0.5, 'triangle', 0.12)),
  // A big yawn: up, then a long slide down.
  yawn: () => glide([[0, 330], [0.35, 520], [0.6, 500], [1.5, 220]], 'triangle', 0.07),
  // A cartoon snore: a low rumble in, a little whistle out.
  snore: () => (glide([[0, 80], [0.9, 100]], 'sawtooth', 0.02), glide([[0, 900], [0.35, 1400]], 'sine', 0.025, 1)),
  mumble: () => glide([[0, 260], [0.2, 300], [0.5, 210]], 'triangle', 0.05),
};

// ------------------------------------------------------------------------------------- voice out

// Everything the buddy says on its own, in one place so it can be prepared ahead of time.
const LINES = {
  fixing: ['Oops! Let me fix a wobbly bit.'],
  filler: ['Ooh! Let me think...', 'Okay! Building now...', 'Hmm, let me build that!'],
  together: ["Now I'm putting it all together!"], // (said by the server while the kid waits: see 'narrate')
  tangled: ['Oh no, my brain got a little tangled. Can you say that again?', 'Hmm, that one was tricky. Can you try again?'],
  blocked: ["Hmm, I can't build that one. Can you think of something else?"],
  queued: ["Okay! I'll do that next.", "Got it! That's next."],
  noMic: ["I can't hear you. Ask a grown-up to check the microphone."],
  muted: ['My ears are turned off! Ask a grown-up to turn on the microphone.'],
  silence: ["I didn't hear anything. Hold the space bar and talk to me!", 'Hold the space bar while you talk!'],
  unclear: ["Hmm, I didn't catch that. Can you say it again?", 'Say that one more time?'],
  wait: ["Wait a moment, I'm still building!"],
  stuck: ['Oops, that one got stuck! What should we build now?'],
  atStart: ["We're already at the very beginning!"],
  wentBack: ['Okay, I went back!', 'Back one step!'],
  alreadyFresh: ['This page is fresh and empty! What should we build?'],
  freshPage: ['A fresh new page! What should we build?', "Brand new page! What's your idea?"],
  nothingYet: ["You haven't built anything yet. Let's make something!"],
  gallery: ['Here are the things you made! Pick one!'],
  oneMinute: ["One more minute! I'm getting sleepy..."],
  lastAsk: ["Time's up! You can ask me for one last thing!"],
  playOn: ['No more building today. Have fun playing!'],
  timeUp: ["Time's up! Great building today."],
  sleepy: ["I'm so sleepy... Good night!"],
  asleep: ["I'm sleeping now."],
  stirred: ["Shhh... I'm sleeping.", "Mmm... I'm sleeping. See you next time!", "I'm sleeping... dreaming about what you made."],
  moreTime: ["Oh! I'm awake! More time! Let's keep building!"],
  // Nudges when the screen sits blank: open invitations only, never ideas (those are the kid's job).
  ideas: [
    'What do you want to build? Hold the space bar and tell me!',
    "I'm ready when you are! Hold the space bar and tell me your idea.",
    'Think of something fun, then hold the space bar and tell me all about it!',
  ],
};
const line = key => pick(LINES[key]);
const normSpeech = t => (t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
// Ignore an exact match to Sparky's own stock phrases (can bleed in from a sibling's tablet nearby).
const BUDDY_ECHOES = new Set(
  Object.values(LINES).flat().flatMap(t => [t, t.replace(/\bthe space bar\b/g, 'the microphone button')]).map(normSpeech),
);

const voice = { queue: [], current: null, hideTimer: null, preparing: Promise.resolve(), said: 0, waiting: null, speaking: false, stoppedAt: 0 };
// Tell the microphone worklet when Sparky is talking so its own voice never enters the preroll.
function setSpeaking(on) {
  if (voice.speaking === on) return;
  voice.speaking = on;
  if (!on) voice.stoppedAt = Date.now();
  mic.nodes?.[1]?.port.postMessage({ type: 'speaking', on });
}
// The Android app calls this when the tablet voice has finished (or stopped) line `id`.
window.bbSaid = id => {
  if (voice.waiting?.id !== id) return;
  const { finish } = voice.waiting;
  voice.waiting = null;
  finish();
};
const buddySaid = $('#buddySaid');
const sleepTalk = $('#sleepTalk'); // the sleeping robot's own bubble (the usual one is hidden then)
const serverVoice = () => ['kokoro', 'piper'].includes(state.config.tts);
const ttsUrl = text => `/api/tts?text=${encodeURIComponent(text)}`;

// Ask the server to make the audio now, one clip at a time, so it's ready when its turn comes.
function prepare(text) {
  voice.preparing = voice.preparing.then(() => fetch(ttsUrl(text)).catch(() => {}));
  return voice.preparing;
}

// Sentence by sentence, so the first can play while the rest are being made. Tiny bits like
// "Ooh!" stay attached to the next sentence.
function sentences(text) {
  const out = [];
  for (const part of text.match(/[^.!?]+(?:[.!?]+|$)\s*/g) || [text]) {
    if (out.length && out.at(-1).trim().length < 24) out[out.length - 1] += part;
    else out.push(part);
  }
  return out.map(t => t.trim()).filter(Boolean);
}

// On a touch screen with no mouse or keyboard (a tablet) the microphone button is how to talk.
// (Not any-pointer: Fire tablets also report a fine pointer - stylus support - with no stylus there.)
const TOUCH_ONLY = matchMedia('(pointer: coarse)').matches && matchMedia('(hover: none)').matches;
const forTouch = t => (TOUCH_ONLY ? t.replace(/\bthe space bar\b/g, 'the microphone button') : t);

// What the screen says about keys, said for a touch screen instead (the tablet has no keyboard:
// its grown-up panel opens with 5 quick taps in the top-left corner).
if (TOUCH_ONLY) {
  document.documentElement.classList.add('touch'); // (a slimmer dock: see app.css)
  // (No going back on the tablet: the new page button takes its place on the left, so the microphone
  // stays in the middle with the robot - and what it says - on the right.)
  $('#dock .side.left').prepend($('#newBtn'));
  $('.how').setAttribute('aria-label', 'Hold the microphone button and talk');
  $('.how .spacebar').className = 'mic-hint';
  $('#timeUp small').textContent = 'Grown-ups: tap the top-left corner 5 times quickly to add more time.';
  $('#typeInstead').hidden = false;
  $('#typeInput').placeholder = 'Type what to build, then tap Go';
  $('#parentHint').textContent = 'Tap the top-left corner 5 times quickly to open this panel. "Type instead" lets you type what to build.';
}

function say(text, { caption = text, card = false } = {}) {
  text = forTouch((text || '').trim());
  caption = forTouch(caption);
  if (!text) return;
  for (const part of sentences(text)) {
    voice.queue.push({ text: part, caption, card });
    if (serverVoice()) prepare(part);
  }
  if (!voice.current && !mic.recording) nextLine(); // never talk over the kid
}

// Make all the stock phrases once, in quiet moments (they're cached on disk afterwards).
async function warmUp() {
  if (!serverVoice()) return;
  // (Through forTouch, as say() sends them: otherwise the tablet makes clips it never plays.)
  for (const text of Object.values(LINES).flat().map(forTouch).flatMap(sentences)) {
    while (state.busy || voice.current || mic.recording || mic.transcribing) await sleep(2000);
    await prepare(text);
  }
}

function hush() {
  voice.queue = [];
  if (voice.current?.stop) voice.current.stop();
  voice.current = null;
  setSpeaking(false);
  window.speechSynthesis?.cancel();
  mood(null);
  buddySaid.hidden = true;
  sleepTalk.hidden = true;
}

function nextLine() {
  const item = voice.queue.shift();
  if (!item) {
    voice.current = null;
    setSpeaking(false);
    if (!micBtn.classList.contains('listening')) mood(state.busy ? 'thinking' : null);
    clearTimeout(voice.hideTimer);
    voice.hideTimer = setTimeout(() => {
      buddySaid.hidden = true;
      sleepTalk.hidden = true;
    }, TOUCH_ONLY ? 1000 : 3500); // (the kid can't read it yet: on the tablet it's out of the way quickly)
    return;
  }
  const { text } = item;
  clearTimeout(voice.hideTimer);
  buddySaid.textContent = item.caption;
  buddySaid.hidden = false;
  sleepTalk.textContent = item.caption;
  sleepTalk.hidden = !item.card;
  mood('talking');
  setSpeaking(true);
  const line = { stop: null };
  voice.current = line;
  const finish = () => {
    if (voice.current === line) nextLine();
  };
  const mode = state.config.tts;

  if (serverVoice()) {
    const el = new Audio(ttsUrl(text));
    line.stop = () => el.pause();
    el.onended = finish;
    el.onerror = () => setTimeout(finish, readingTime(text));
    el.play().catch(() => setTimeout(finish, readingTime(text)));
  } else if (mode === 'tablet' && window.BuildBuddyTablet?.speak) {
    // The tablet's own speech engine (the Android app; Amazon's voices on a Fire).
    const id = String(++voice.said);
    const t = setTimeout(() => window.bbSaid(id), readingTime(text) * 3); // (if the engine never says)
    voice.waiting = { id, finish: () => { clearTimeout(t); finish(); } };
    line.stop = () => { clearTimeout(t); voice.waiting = null; BuildBuddyTablet.hush(); };
    const tv = state.config.tabletVoice || {};
    const words = text.replace(/\p{Extended_Pictographic}|[\u{FE0F}\u{200D}]/gu, '').replace(/[*_#`~<>|\\]/g, '').trim();
    BuildBuddyTablet.speak(id, words, tv.name || '', tv.rate || 1, tv.pitch || 1);
  } else if (mode === 'browser' && window.speechSynthesis) {
    const u = new SpeechSynthesisUtterance(text.replace(/\p{Extended_Pictographic}/gu, ''));
    u.rate = 0.95;
    u.pitch = 1.25;
    u.voice = speechSynthesis.getVoices().find(v => /en[-_]US/i.test(v.lang) && /samantha|zira|female|aria|jenny/i.test(v.name)) || null;
    u.onend = u.onerror = finish;
    line.stop = () => speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } else {
    const t = setTimeout(finish, readingTime(text));
    line.stop = () => clearTimeout(t);
  }
}

const readingTime = text => 1200 + text.length * 55;

// ------------------------------------------------------------------------------------- the stage

let shim = '';
let expectLoad = false;
// Creations may load only the libraries this app ships (Phaser, Three.js); everything else is
// blocked.
const LIB = `${location.origin}/lib/`;
const IMPORT_MAP = JSON.stringify({
  imports: {
    phaser: `${LIB}phaser/phaser.esm.min.js`,
    three: `${LIB}three/build/three.module.js`,
    'three/addons/': `${LIB}three/addons/`,
  },
});
const CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' blob: ${LIB}`,
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  'worker-src blob:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

// `restore` (the kid's progress from the previous version) is handed to KB.keep in the page.
function wrap(html, restore) {
  const handOver =
    (restore ? `<script>window.__kbRestore=${JSON.stringify(restore).replace(/</g, '\\u003c')}<\/script>` : '') +
    (sharpness.level() < 1 && !restore?.trial ? `<script>window.__kbDensity=${sharpness.level()}<\/script>` : '');
  const head =
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">` +
    `${handOver}<script>${shim}<\/script><script type="importmap">${IMPORT_MAP}<\/script>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, m => m + head);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, m => `${m}<head>${head}</head>`);
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

// Adaptive sharpness (the tablet): a creation that misses frames is drawn with fewer pixels - its
// canvases sized for a lower pixel density, its layout untouched - and scaled up to fill the stage.
// Three slow seconds out of four (under 58) step it down; a step must then prove itself (the next
// eight seconds at least 2 fps quicker on average) or it's taken back and this version of the
// creation is left sharp (what slows it isn't drawing). Half a minute at full speed tries one step
// back up, once. Seconds with something over the stage, a build or listening don't count. What
// each version of each creation needed is remembered, so it starts there next time.
const sharpness = (() => {
  const LEVELS = [1, 0.7, 0.55];
  let i = 0, top = 0, recent = [], fast = 0, climbed = false, key = '', trial = null, fixed = false;
  const apply = () => tellPage({ type: 'density', ratio: LEVELS[i] });
  const save = () => {
    try {
      if (key) localStorage.setItem(key, JSON.stringify({ i, top, fixed }));
    } catch {}
  };
  const quiet = () => !document.hidden && state.html && !state.busy && !mic.recording && !mic.transcribing && !overlayOpen();
  return {
    level: () => LEVELS[i],
    // a new page on the stage: start where this creation ran smoothly before
    start(id, version) {
      key = TOUCH_ONLY && id ? `density2:${id}:${version}` : '';
      let was = null;
      try {
        was = key && JSON.parse(localStorage.getItem(key) || 'null');
      } catch {}
      i = Math.min(was?.i ?? 0, LEVELS.length - 1);
      top = Math.min(was?.top ?? 0, i);
      fixed = Boolean(was?.fixed);
      recent = [];
      fast = 0;
      climbed = false;
      trial = null;
    },
    rate(fps) {
      if (!key || fixed || !quiet()) return;
      if (Date.now() - state.loadedAt < 4000) return; // (starting up is always a little slow)
      if (trial) {
        trial.after.push(fps);
        if (trial.after.length < 8) return;
        const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
        if (avg(trial.after) < avg(trial.before) + 2 && avg(trial.after) < 59) {
          i = trial.from; // no better: drawing fewer pixels isn't what it needs
          fixed = true;
          apply();
        }
        trial = null;
        save();
        return;
      }
      recent = [...recent.slice(-3), fps];
      if (fps < 58) {
        fast = 0;
        if (recent.filter(x => x < 58).length < 3 || i === LEVELS.length - 1) return;
        if (climbed) top = i + 1; // the step up was too much: stay below it
        climbed = false;
        trial = { from: i, before: recent, after: [] };
        i++;
        recent = [];
        apply();
        save();
      } else if (fps >= 59) {
        if (++fast < 30 || i <= top) return;
        i--;
        fast = 0;
        climbed = true;
        apply();
        save();
      }
    },
  };
})();

let pageGen = 0;
let restartingFresh = false;
function showPage(html, { restore = null } = {}) {
  pageGen++;
  restartingFresh = false;
  state.html = html || '';
  state.pageErrors = [];
  state.loadedAt = Date.now();
  state.restoredAt = restore ? Date.now() : 0;
  fingers = 0; // (the previous page is gone: its finger lifts won't arrive)
  if (restore?.keep) state.kept = { projectId: state.project?.id, keep: restore.keep };
  else if (!restore) state.kept = null;
  $('#welcome').hidden = Boolean(state.html);
  sharpness.start(state.project?.id, state.project?.version);
  void frame.offsetWidth; // make sure the frame has its real size before the page starts
  expectLoad = true;
  // While time is up, nothing runs: keep the page (and any progress for it) for later.
  if (state.timeUp && restore) state.resumeKeep = restore.keep;
  frame.srcdoc = state.html && !state.timeUp ? wrap(state.html, restore) : '';
  // (An empty stage would keep the keys: the talk keys come back to the app.)
  if (!state.html || state.timeUp) {
    frame.blur();
    window.focus();
  }
}

// Fingers on the creation right now (its page tells: see stage-shim.js). Changing the page under a
// finger that's down jams the tablet's touch handling for the whole app until the page is loaded
// again (reproduced on Android's WebView 145: every tap after it is lost, the game's and the app's) -
// so a new version waits for the fingers to lift. (If it ever jams anyway: see bbUnfreeze.)
let fingers = 0, fingersAt = 0;
const fingersQuiet = () => (fingers === 0 || Date.now() - fingersAt >= 20000) && Date.now() - fingersAt >= 250;
async function fingersOff(maxWaitMs = 20000) {
  const until = Date.now() + maxWaitMs;
  // Wait until no finger is down and at least 250 ms after the last lift, re-checked after the
  // pause so rapid tapping can't land a new finger right before the swap. (A lift the page never
  // told about expires after 20 s without movement; maxWaitMs caps how long a build waits.)
  while (!fingersQuiet() && Date.now() < until) {
    const left = until - Date.now();
    const wait = fingers > 0 && Date.now() - fingersAt < 20000 ? 80 : Math.max(20, 250 - (Date.now() - fingersAt));
    await sleep(Math.min(wait, left));
  }
  return fingersQuiet();
}

// The tablet app noticed taps that never reached the page (the touch handling jammed): load the page
// again - the same creation, with the kid's progress, and without a word - so the next tap works.
window.bbUnfreeze = async () => {
  if (window.__unfreezing) return;
  window.__unfreezing = true;
  try {
    let keep = null;
    if (state.sketch) {
      keep = state.sketch.kept?.projectId === state.project?.id ? state.sketch.kept.keep : null;
    } else if (state.html) {
      keep = (await askPage('keep?', 300))?.keep ?? (state.kept?.projectId === state.project?.id ? state.kept.keep : null);
    }
    try {
      sessionStorage.setItem('unfrozen', JSON.stringify({ at: Date.now(), projectId: state.project?.id, keep }));
    } catch {}
    await Promise.race([api('/api/unfroze', {}).catch(() => {}), sleep(500)]); // (written in the log)
  } finally {
    location.reload();
  }
};

// Ask the page something and wait (briefly) for its answer.
let askId = 0;
const answers = new Map();
function askPage(type, timeoutMs) {
  const id = ++askId;
  return new Promise(resolve => {
    const timer = setTimeout(() => answers.delete(id) && resolve(null), timeoutMs);
    answers.set(id, d => (clearTimeout(timer), resolve(d)));
    tellPage({ type, id });
  });
}

// Put a new version of the same creation on the stage without losing the kid's progress: grab
// the latest KB.keep values from the running page and hand them to the new one.
async function swapPage(html, { continues = true, maxWaitMs = 20000, guard = null, beforeShow = null } = {}) {
  const was = state.project?.id, wasVersion = state.project?.version;
  const still = () => state.project?.id === was && state.project?.version === wasVersion && (!guard || guard());
  const deadline = Date.now() + maxWaitMs;
  let keep = null;
  for (;;) {
    await fingersOff(Math.max(0, deadline - Date.now()));
    // (Something else came on meanwhile - another creation, or a newer version: this one is old.)
    if (!still()) return false;
    keep = null;
    if (continues && state.html) {
      const fresh = await askPage('keep?', 300);
      if (!still()) return false;
      keep = fresh?.keep ?? (state.kept?.projectId === was ? state.kept.keep : null);
    }
    // A finger may have landed while asking for progress: wait for it to lift too.
    if (fingersQuiet() || Date.now() >= deadline) break;
  }
  beforeShow?.();
  showPage(html, { restore: keep ? { keep } : null });
  return true;
}

// The page should never wander off: if it navigates or reloads itself, put it back.
frame.addEventListener('load', () => {
  if (!expectLoad && state.html) {
    expectLoad = true;
    frame.srcdoc = wrap(state.html);
    return;
  }
  expectLoad = false;
  focusStage();
});

function focusStage() {
  if (overlayOpen() || !state.html || state.timeUp) return;
  frame.focus();
  try {
    frame.contentWindow.focus();
  } catch {}
}

function tellPage(msg) {
  try {
    frame.contentWindow?.postMessage({ kidbuild: true, ...msg }, '*');
  } catch {}
}

addEventListener('message', e => {
  const d = e.data;
  if (e.source !== frame.contentWindow || !d?.kidbuild) return;
  if (d.type === 'key') handleKey(d);
  if (d.type === 'error') pageError(d.message);
  if (d.type === 'fingers') {
    fingers = d.n;
    fingersAt = Date.now();
    if (d.down) window.BuildBuddyTablet?.touched?.();
  }
  if (d.type === 'keep' && d.keep && !state.sketch) state.kept = { projectId: state.project?.id, keep: d.keep };
  if (d.id && answers.has(d.id)) {
    answers.get(d.id)(d);
    answers.delete(d.id);
  }
  if (d.type === 'rate') sharpness.rate(d.fps);
  if (d.type === 'fps') {
    state.fps = d.fps;
    if (!$('#parent').hidden) showParentStatus();
  }
});

// When a page crashes, quietly ask the AI to fix it (at most twice in a row).
let fixTimer = null;
function pageError(message) {
  if (!state.html || restartingFresh) return;
  if (/ResizeObserver|^Script error/i.test(message)) return;
  if (state.sketch) return; // a first look, about to be replaced: nothing to fix
  // Crashed right after being handed the kid's progress? Maybe the old values don't suit the
  // new version: start this version fresh instead (no fix needed yet).
  if (state.restoredAt && Date.now() - state.restoredAt < 5000) {
    state.restoredAt = 0;
    restartingFresh = true;
    const crashedHtml = state.html;
    console.warn('crashed with restored progress, starting fresh:', message);
    swapPage(crashedHtml, { continues: false, guard: () => state.html === crashedHtml && !state.timeUp }).finally(() => (restartingFresh = false));
    return;
  }
  if (!state.pageErrors.includes(message) && state.pageErrors.length < 20) state.pageErrors.push(message);
  // The wait starts at the first error: one that repeats every frame would otherwise put it off forever.
  if (fixTimer) return;
  fixTimer = setTimeout(function tryFix() {
    // Not while the kid is talking or being heard: what they say comes first.
    if (mic.recording || mic.transcribing || mic.tail) return void (fixTimer = setTimeout(tryFix, 1000));
    fixTimer = null;
    const v = `${state.project?.id}:${state.project?.version}`;
    // The quick fixes didn't stick: ask the overwatch to take a careful look.
    if (state.fixStreak >= 2 || state.fixedVersions.has(v)) return checkCreation({ urgent: true });
    if (state.busy || !state.pageErrors.length || askingClosed() || timer.overtime) return;
    state.fixedVersions.add(v);
    const errors = [...new Set(state.pageErrors)].slice(0, 5).join('\n');
    say(line('fixing'));
    build({ fix: errors });
  }, 1500);
}

// ------------------------------------------------------------------------------------- building

const blocksEl = $('#blocks');
const COLORS = ['#ff5a5f', '#ffb020', '#ffd93d', '#3ddc84', '#14b8a6', '#38bdf8', '#8b5cf6', '#f472b6'];
const GRID = { cols: 6, rows: 3, cell: 16 };
const progress = { target: 0, shown: 0, lastEvent: 0, started: 0, timer: null };

function startBlocks(body) {
  blocksEl.replaceChildren();
  Object.assign(progress, { target: 0, shown: 0, lastEvent: Date.now(), started: Date.now() });
  const name = state.config.buddyName || 'Sparky';
  $('#buildingLabel').textContent = body.fix ? `${name} is fixing` : `${name} is building`;
  $('#buildingWhat').textContent = body.fix ? 'A wobbly bit 🔧' : `“${body.text}”`;
  $('#buildingTime').textContent = '';
  showHelpers(0);
  showNext();
  $('#building').hidden = false;
  clearInterval(progress.timer);
  progress.timer = setInterval(() => {
    // Backends that don't stream still get a lively build: add a block every so often.
    if (Date.now() - progress.lastEvent > 2500 && progress.shown >= progress.target) {
      progress.target = progress.shown + 1;
      progress.lastEvent = Date.now() - 1800; // next pretend block in ~0.7 s
    }
    if (progress.shown < progress.target) addBlock();
    $('#buildingTime').textContent = `${Math.floor((Date.now() - progress.started) / 1000)}s`;
  }, 140);
}

// Team mode: a little robot for each helper building a piece of it (see server/team.mjs). Before
// there are helpers - or when a lead makes a change itself - a robot for each lead at work.
// parts: what each helper is making, as a picture ([{ emoji, done }], from server/crew.mjs): the kid
// sees their truck, their cars and their crowd being made, each one popping in when it's ready.
function showHelpers(count, done = 0, leads = 0, parts = null) {
  const el = $('#buildingTeam');
  const name = state.config.buddyName || 'Sparky';
  const robots = count || leads;
  const team = leads > 0;
  if (!state.fixing) $('#buildingLabel').textContent = count ? `${name} + ${count} helper${count > 1 ? 's' : ''}` : team ? `${name}'s team` : `${name} is building`;
  while (el.children.length > robots) el.lastChild.remove();
  while (el.children.length < robots) el.append(Object.assign(document.createElement('span'), { textContent: '🤖' }));
  el.classList.toggle('parts', Boolean(parts));
  [...el.children].forEach((robot, i) => {
    robot.textContent = parts?.[i]?.emoji || '🤖';
    const ready = parts ? Boolean(parts[i]?.done) : i < done;
    if (parts && ready && !robot.classList.contains('done')) sfx.pop();
    robot.classList.toggle('done', ready);
  });
  el.hidden = !robots;
}

// What the kid asked for while this build was running (it's built next).
function showNext() {
  const el = $('#buildingNext');
  el.hidden = !state.queue.length;
  el.textContent = state.queue.length ? `Next: “${state.queue.join(' … ')}”` : '';
}

function addBlock() {
  const i = progress.shown++ % (GRID.cols * GRID.rows);
  if (i === 0) blocksEl.replaceChildren();
  const b = document.createElement('div');
  b.className = 'block';
  b.style.left = `${(i % GRID.cols) * GRID.cell + 1}px`;
  b.style.bottom = `${Math.floor(i / GRID.cols) * GRID.cell}px`;
  b.style.background = COLORS[(progress.shown * 3) % COLORS.length];
  blocksEl.append(b);
  sfx.pop();
}

function stopBlocks() {
  clearInterval(progress.timer);
  $('#building').hidden = true;
}

// Team mode's first look at something new: a quick sketch of it, on the stage within seconds and
// playable until the team's version replaces it. It's never saved, and nothing in it gets fixed.
async function showSketch(html) {
  if (state.timeUp || !html) return;
  const epoch = state.buildEpoch;
  await fingersOff();
  if (state.timeUp || !state.busy || epoch !== state.buildEpoch) return; // (the real thing came first, or New was tapped)
  state.sketch ??= { html: state.html, kept: state.kept };
  showPage(html);
  state.kept = state.sketch.kept; // the kid's progress belongs to the real creation
  sfx.pop();
}

// New while something builds: the kid has moved on. Clear the UI and queued requests for the old
// page right away; POST /api/new stops the server build cleanly, and `newPending` serializes any
// next request behind it so it never hits 409 busy or lands in the old project.
function leaveBuild() {
  state.buildEpoch++;
  state.repairStop?.abort();
  state.building = ''; // (asking for it again isn't a repeat any more)
  state.queue = [];
  showNext();
  stopBlocks();
  micBtn.classList.remove('thinking');
  if (!voice.current) mood(null);
}

async function build(body) {
  const epoch = ++state.buildEpoch;
  const left = () => epoch !== state.buildEpoch; // (the kid moved on to a fresh page)
  state.busy = true;
  state.building = body.text || '';
  state.fixing = Boolean(body.fix); // fixing a wobbly bit doesn't use up play time
  state.fixStreak = body.fix ? state.fixStreak + 1 : 0;
  micBtn.classList.add('thinking');
  mood(voice.current ? 'talking' : 'thinking');
  startBlocks(body);

  // If the AI hasn't said anything after a few seconds, fill the silence.
  let heardBack = false;
  // (agy's quick voice and cold-started tablet voice can take a little longer: avoid double-talking.)
  const filler = setTimeout(() => !heardBack && !body.fix && !timer.overtime && !left() && say(line('filler')), state.config?.lead === 'agy' || TOUCH_ONLY ? 5500 : 4000);

  let result = null;
  let stalled = null;
  const stop = new AbortController();
  state.buildStop = stop;
  try {
    // (peeks: this app can run a page out of sight and send its picture back - see 'peek' below.
    // Not on a computer where taking that picture held everything up: see peeksTooSlow.)
    // (The server sends a line at least every 15 s while it builds; nothing for 45 s means it's
    // stuck, and the buttons mustn't stay locked: stop waiting - the server then stops building too.)
    const heardFrom = () => (clearTimeout(stalled), (stalled = setTimeout(() => stop.abort(), 45000)));
    heardFrom();
    const res = await fetch('/api/build', { method: 'POST', headers: { 'content-type': 'application/json', 'x-kidbuild': '1' }, body: JSON.stringify({ ...body, peeks: !state.peeksTooSlow }), signal: stop.signal });
    if (res.status === 409) throw Object.assign(new Error('busy'), { busy: true });
    if (!res.ok) throw new Error((await res.json()).error || res.statusText);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read().finally(heardFrom);
      if (done) break;
      buf += value;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (left() && ['progress', 'say', 'narrate', 'sketch'].includes(ev.type)) continue;
        if (ev.type === 'progress') {
          progress.target = Math.max(progress.target, Math.floor(ev.chars / 110));
          progress.lastEvent = Date.now();
          if (ev.helpers) showHelpers(ev.helpers, ev.helpersDone, 0, ev.parts);
          else if (ev.note) showHelpers(0); // the team gave up: building the classic way
          else if (ev.team) showHelpers(0, 0, ev.leads || 1); // the team is at work: its leads plan
        } else if (ev.type === 'say') {
          heardBack = true;
          if (!body.fix) say(ev.text);
        } else if (ev.type === 'peek') {
          // The builder wants to see its page running before it's shown: out of sight, right now.
          // (Reading a page's picture back is quick with a graphics card - a peek takes a second or
          // two - and can take many seconds without one, with this app held up meanwhile, since the
          // page runs in the same process. One that slow, or that came back with no picture at all
          // - the page's own 1.5 s for taking it ran out - and this computer isn't asked again.)
          // (Not counted while the app's window is hidden: a page out of sight draws nothing then, and
          // answers nothing, however quick the computer.)
          const asked = performance.now();
          const shown = !document.hidden;
          peek(ev.html)
            .then(seen => {
              if (shown && !document.hidden && (!seen.screenshot || performance.now() - asked > 2600)) state.peeksTooSlow = true;
              return api('/api/peeked', { id: ev.id, ...seen });
            })
            .catch(() => {});
        } else if (ev.type === 'narrate') {
          // What it's making, said while the kid waits - only into a silence, never on top of the
          // first answer or the kid.
          if (!body.fix && !voice.current && !voice.queue.length && !mic.recording && !timer.overtime) say(ev.text);
        } else if (ev.type === 'sketch') {
          showSketch(ev.html);
        } else if (ev.type === 'done' || ev.type === 'error') {
          result = ev;
        } else if (ev.type === 'timer') {
          setTimer(ev); // the server added the time spent fixing back on
        }
      }
    }
  } catch (err) {
    result = { type: 'error', message: err.message, busy: err.busy };
  }
  if (state.buildStop === stop) state.buildStop = null;
  clearTimeout(stalled);
  // Try the team's page out of sight before it's shown, and if it crashes, have it repaired first,
  // so the kid never sees a page that crashes (a first look, if one is up, stays meanwhile).
  state.fixing = false; // the server counted the fix's time back up to here; trying it is play time
  const builtProjectId = state.project?.id;
  if (left()) result = null; // (it's saved with its own creation; this page has moved on)
  if (result?.html && /^claude (team|solo|agents)$/.test(result.backend)) result = await repairFirst(result, { projectId: builtProjectId, left });
  clearTimeout(filler);
  if (!left()) stopBlocks();
  micBtn.classList.remove('thinking');
  state.busy = false;
  state.fixing = false;

  const quiet = state.timeUp; // time ran out while it was building: keep the result for later
  const sketch = state.sketch;
  state.sketch = null;
  // The first look goes away: replaced by the real thing below, or by what was there before.
  if (sketch && !result?.html) {
    const wasId = state.project?.id;
    await fingersOff();
    if (!left() && state.project?.id === wasId) {
      showPage(sketch.html, { restore: sketch.kept?.keep ? { keep: sketch.kept.keep } : null });
      state.kept = sketch.kept;
    }
  }
  if (left()) {
    // (nothing to show or say)
  } else if (!result || result.type === 'error') {
    console.warn('build failed', result?.message);
    if (!quiet && !timer.overtime) {
      sfx.oops();
      say(line(result?.blocked ? 'blocked' : result?.busy ? 'wait' : 'tangled'));
    }
  } else {
    let shown = true;
    if (result.html) {
      shown = await swapPage(result.html, {
        continues: result.continues,
        guard: () => !left(),
        beforeShow: () => (state.project = { ...state.project, title: result.title, emoji: result.emoji, version: result.version }),
      });
      if (shown) {
        if (!quiet) {
          sfx.tada();
          cheer();
        }
        // (Solo mode and the agent way keep looking until the server says it's done.)
        if (/^claude (team|solo|agents)$/.test(result.backend)) checkTeamBuild(state.project.id, result.version, { solo: result.backend !== 'claude team' });
      }
    } else {
      state.project = { ...state.project, title: result.title, emoji: result.emoji, version: result.version };
    }
    if (shown && !body.fix && !quiet) {
      if (result.done) say(result.done);
      else if (!result.saidEarly) say(result.say);
    }
  }
  if (!voice.current) mood(null);

  // (Overtime's last thing, asked for while this was building.)
  if (timer.lastRequest && !state.timeUp) {
    const last = timer.lastRequest;
    timer.lastRequest = null;
    state.queue = [];
    showNext();
    return build({ ...last, grace: true });
  }
  if (state.queue.length && !askingClosed()) {
    const text = state.queue.splice(0).join(' ... and then: ');
    warmTeam();
    build({ text });
  }
}

// The kid never sees a page that crashes: the repair is tried out of sight too, and only taken
// if it runs. If the page only crashes with the kid's progress, the repair makes it carry on from
// there; if that doesn't work out, it starts fresh when shown (see pageError).
async function repairFirst(result, { projectId, left = () => false } = {}) {
  const keep = result.continues && state.kept?.projectId === projectId ? state.kept.keep : null;
  let errors = await tryPage(result.html, keep, 1500);
  if (left()) return result;
  let withKeep = false;
  if (errors.length && keep) {
    const fresh = await tryPage(result.html, null, 1500);
    if (left()) return result;
    if (fresh.length) errors = fresh;
    else withKeep = true;
  }
  errors = [...new Set(errors)];
  if (!errors.length || left()) return result;
  console.warn(`the new version crashed when tried${withKeep ? ' with the kid\'s progress' : ''}, repairing it first:`, errors[0]);
  $('#buildingLabel').textContent = `${state.config.buddyName || 'Sparky'} is fixing a wobbly bit`;
  const stop = new AbortController();
  state.repairStop = stop;
  try {
    // Not for long: after 30 s it's shown as it is, and the usual crash fixing takes over.
    const req = fetch('/api/repair', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kidbuild': '1' },
      body: JSON.stringify({ projectId, version: result.version, errors: errors.slice(0, 5).join('\n'), keep: withKeep ? keep : undefined }),
      signal: stop.signal,
    }).then(r => r.json());
    const r = await Promise.race([req, sleep(30000).then(() => ({}))]);
    if (left() || !r.html || (await tryPage(r.html, withKeep ? keep : null, 1500)).length || left()) return result;
    const took = await api('/api/repair', { projectId, version: result.version, accept: true });
    return took.version ? { ...result, html: r.html, version: took.version } : result;
  } catch {
    return result;
  } finally {
    if (state.repairStop === stop) state.repairStop = null;
  }
}

// What a kid says while waiting: "is it done yet?", "hurry up!"...
const STILL_BUILDING = /\b(done|ready|finished) yet\b|\bhurry\b|\bhow long\b|\b(are you|is it) (done|ready|finished)\b/i;
// A repeat of what's being built (or already waiting): every word that matters in it is in there,
// in the same order ("the cat chases the dog" isn't "the dog chases the cat").
const FILLER = new Set(['a', 'an', 'the', 'please', 'sparky', 'um', 'uh', 'oh', 'and', 'i', 'want', 'it', 'to', 'me', 'my', 'can', 'you', 'make', 'do', 'that', 'this']);
const words = t => (t || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(' ').filter(w => w && !FILLER.has(w));
function repeats(text, others) {
  const said = words(text);
  return others.some(o => {
    const there = words(o);
    let i = 0;
    return o && said.every(w => (i = there.indexOf(w, i) + 1) > 0);
  });
}

// `alt` is how the second speech listener heard it, when it heard something different.
async function heard(text, alt = '') {
  await newPending;
  if (state.timeUp) return;
  if (timer.overtime) return lastOne(text, alt);
  state.lastActivity = Date.now();
  if (state.busy) {
    // Saying it again, or asking if it's ready, isn't something new to build after this one.
    if (STILL_BUILDING.test(text) || repeats(text, [state.building, ...state.queue])) return say(line('wait'));
    state.queue.push(text);
    // (After New left a build behind, the stage is blank: what they just asked for is shown as on its
    // way, while the old build finishes out of sight.)
    if ($('#building').hidden) startBlocks({ text });
    showNext();
    say(line('queued'));
    warmTeam();
  } else {
    build({ text, alt });
  }
}

// ------------------------------------------------------------------------------------- overwatch

// A stronger, slower model checks on the creation once the kid has played with it for a while,
// then every few minutes while they keep playing it (or straight away if quick fixes didn't
// help), and quietly fixes it if it's broken or stuck. See server/watch.mjs.
const overwatch = { running: false, lastCheck: new Map(), urgentDone: new Set(), note: '', noteFor: null, busyUntil: 0 };

async function checkCreation({ urgent = false } = {}) {
  const cfg = state.config.watch;
  if (!cfg?.enabled || !state.html || askingClosed() || timer.overtime || overwatch.running || !state.project?.version) return;
  if (state.busy || mic.recording || mic.transcribing || Date.now() < overwatch.busyUntil) return;
  const { id: projectId, version } = state.project;
  const key = `${projectId}:${version}`;
  const last = overwatch.lastCheck.get(key);
  if (urgent) {
    if (overwatch.urgentDone.has(key)) return;
  } else {
    const shownSec = (Date.now() - state.loadedAt) / 1000;
    const due = last ? Date.now() - last >= cfg.everySec * 1000 : shownSec >= cfg.firstAfterSec;
    if (!due || overlayOpen()) return;
  }

  // Running from here on, so errors repeating while it looks don't start another one.
  overwatch.running = true;
  try {
    const answer = await askPage('inspect?', 4000);
    const report = answer?.report;
    if (!report) return;
    // Nobody's played for a while since the last look: nothing new to learn, skip the check.
    if (!urgent && last && report.idleSec > 90) return;
    const { screenshot, ...rest } = report;
    overwatch.lastCheck.set(key, Date.now());
    if (urgent) overwatch.urgentDone.add(key);
    const r = await api('/api/watch', {
      projectId,
      version,
      screenshot,
      report: { ...rest, shownSec: (Date.now() - state.loadedAt) / 1000, errors: [...new Set([...(rest.errors || []), ...state.pageErrors])] },
    });
    // (A pass of the builder's own was at work: this look didn't happen, so it's tried again in a
    // little while.)
    if (r.skipped === 'busy') {
      if (last) overwatch.lastCheck.set(key, last);
      else overwatch.lastCheck.delete(key);
      overwatch.urgentDone.delete(key);
      overwatch.busyUntil = Date.now() + 20000;
      return;
    }
    overwatch.note = r.fixed ? `${r.verdict === 'polish' ? 'polished' : 'fixed'}: ${r.why}` : r.verdict ? `all good (${r.why})` : `skipped (${r.skipped})`;
    overwatch.note += `, ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    overwatch.noteFor = projectId; // (a new page or another creation has no note yet)
    if (r.fixed) await applyFix(projectId, version, r);
  } catch (err) {
    console.warn('overwatch check failed', err);
  } finally {
    overwatch.running = false;
  }
}

// A peek at a page that isn't shown yet: it runs out of sight (silent, behind the stage, the stage's
// size) until it has drawn, and its picture and the errors it threw come back - within 3 s at most.
function peek(html) {
  return new Promise(resolve => {
    const trial = document.createElement('iframe');
    trial.setAttribute('sandbox', 'allow-scripts');
    trial.setAttribute('aria-hidden', 'true');
    trial.tabIndex = -1;
    const r = frame.getBoundingClientRect();
    Object.assign(trial.style, { position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, border: '0', opacity: '0.01', pointerEvents: 'none', zIndex: '-1' });
    const errors = [];
    let asked = false;
    const done = seen => {
      clearTimeout(giveUp);
      removeEventListener('message', onMessage);
      trial.remove();
      resolve({ screenshot: seen?.screenshot || '', blank: Boolean(seen?.blank), errors: [...new Set(errors)].filter(m => !/ResizeObserver|^Script error/i.test(m)).slice(0, 5) });
    };
    const ask = () => {
      if (asked) return;
      asked = true;
      trial.contentWindow?.postMessage({ kidbuild: true, type: 'peek?', id: 1 }, '*');
    };
    const onMessage = e => {
      const d = e.data;
      if (e.source !== trial.contentWindow || !d?.kidbuild) return;
      if (d.type === 'error') errors.push(d.message);
      // (Loaded: its libraries are in and its first code has run. A little longer, and it has drawn.)
      if (d.type === 'loaded') setTimeout(ask, 600);
      if (d.type === 'peek') done(d);
    };
    addEventListener('message', onMessage);
    // (A page that hasn't loaded isn't asked: its picture would be of nothing. No answer after 3 s: no picture.)
    const giveUp = setTimeout(() => done(null), 3000);
    document.body.append(trial);
    trial.srcdoc = wrap(html, { trial: true });
  });
}

// Run a page out of sight for a moment (silent, behind the stage, with a few arrow-key presses)
// and collect the errors it throws.
function tryPage(html, keep, ms = 2500) {
  return new Promise(resolve => {
    const trial = document.createElement('iframe');
    trial.setAttribute('sandbox', 'allow-scripts');
    trial.setAttribute('aria-hidden', 'true');
    trial.tabIndex = -1;
    const r = frame.getBoundingClientRect();
    Object.assign(trial.style, { position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, border: '0', opacity: '0.01', pointerEvents: 'none', zIndex: '-1' });
    const errors = [];
    const onMessage = e => {
      if (e.source === trial.contentWindow && e.data?.kidbuild && e.data.type === 'error') errors.push(e.data.message);
    };
    addEventListener('message', onMessage);
    document.body.append(trial);
    trial.srcdoc = wrap(html, { keep, trial: true });
    const press = (key, event) => trial.contentWindow?.postMessage({ kidbuild: true, type: 'key', event, key, code: key }, '*');
    setTimeout(() => ['ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown'].forEach(k => (press(k, 'keydown'), press(k, 'keyup'))), ms / 2);
    setTimeout(() => {
      removeEventListener('message', onMessage);
      trial.remove();
      resolve(errors.filter(m => !/ResizeObserver|^Script error/i.test(m)));
    }, ms);
  });
}

// Put a fix (the overwatch's, or the team's check and polish) in at a calm moment, keeping the
// kid's progress. If the kid has moved on to something newer meanwhile, the fix is for an old
// version: leave it.
async function applyFix(projectId, version, r) {
  while (state.busy || mic.recording || mic.transcribing || voice.current) await sleep(1000);
  if (state.project?.id !== projectId || state.project?.version !== version) return;
  // Try it out of sight first: a fix that throws errors the creation on stage doesn't have would
  // break something that works, so it's taken back instead.
  const known = new Set(state.pageErrors);
  const fresh = (await tryPage(r.html, state.kept?.projectId === projectId ? state.kept.keep : null)).filter(m => !known.has(m));
  if (fresh.length) {
    console.warn('a fix crashed when tried, so it was taken back:', fresh[0]);
    if (state.project?.id === projectId) api('/api/drop-fix', { projectId, version: r.version, error: fresh[0] }).catch(() => {});
    return;
  }
  // Wait for a calm moment with no finger on the creation: a background fix or polish never forces
  // a swap under an actively moving finger (that risks jamming the tablet's touch).
  for (;;) {
    while (state.busy || mic.recording || mic.transcribing || voice.current) await sleep(1000);
    if (state.project?.id !== projectId || state.project?.version !== version) return;
    if (!fingersQuiet()) {
      await fingersOff(2000);
      continue;
    }
    const swapped = await swapPage(r.html, {
      maxWaitMs: 0,
      guard: () => !(state.busy || mic.recording || mic.transcribing || voice.current) && fingersQuiet(),
      beforeShow: () => {
        state.project = { ...state.project, version: r.version };
        state.fixStreak = 0;
      },
    });
    if (swapped) {
      if (r.verdict === 'fix') sfx.sparkle(); // a polish slips in without a sound
      return;
    }
  }
}

setInterval(() => checkCreation(), 15000);

// Team mode: right after a creation appears, the checker takes a careful look at the whole page;
// its fixes slide in at a calm moment, keeping the kid's progress (see server/team.mjs check()).
// Then the finishing touches (team.polish), on whatever is on the stage after the check.
// Something built meanwhile doesn't stop it: it waits. A newer team build does (that one gets its
// own check).
let checkRun = 0;
// Solo mode's passes go on until the server says it's done (a pass the kid interrupted, or one
// taken back, happens again), with a few extra calls at most.
async function checkTeamBuild(projectId, version, { solo = false } = {}) {
  const run = ++checkRun;
  try {
    for (const polish of [false, ...Array((state.config.polishPasses ?? 1) + (solo ? 3 : 0)).fill(true)]) {
      // Let it start up, finish the tada animation, and warm up screenshots before measuring fps.
      await sleep(2500);
      // Something being built meanwhile, screen hidden, or mic/Parakeet active (4 CPU cores busy): wait for calm.
      while ((state.busy || document.hidden || mic.recording || mic.transcribing) && run === checkRun && !state.timeUp) await sleep(1000);
      if (run !== checkRun || state.timeUp || state.project?.id !== projectId) return;
      if (!polish && !(state.project?.version >= version)) return;
      const v = state.project.version;
      const { screenshot, ...report } = (await askPage('inspect?', 4000))?.report || {};
      report.errors = [...new Set([...(report.errors || []), ...state.pageErrors])];
      const r = await api('/api/check', { projectId, version: v, report, screenshot, polish });
      if (r.fixed) await applyFix(projectId, r.base ?? v, r); // (base: a newer version it was carried over onto)
      if (solo && /^(polished enough|off)$/.test(r.skipped || '')) return;
    }
  } catch (err) {
    console.warn('team check failed', err);
  }
}

// ------------------------------------------------------------------------------------- time limit

// Set from the grown-up panel (the server keeps the clock, so a reload can't reset it). For the
// last minute a clock counts down in the corner. When it runs out, it's "overtime", in three steps:
//   asking    LAST_ASK_MS to ask for one last thing (the clock counts that down; once they've
//             started saying it, it counts, however long it takes them)
//   building  what's being built finishes, and so does that last thing (waiting up to
//             OVERTIME_WAIT_MS) - no more asking
//   playing   one more minute to play with it, counted down like any last minute
// Then the creation is put away and the "Time's up!" screen stays until a grown-up adds time or
// removes the limit.
const LAST_ASK_MS = 30000;
const OVERTIME_WAIT_MS = 4 * 60000;
const timer = { endsAt: 0, warned: false, shownSec: -1, lastTick: Date.now(), overtime: null, askUntil: 0, graceUsed: false, lastRequest: null };
const timeLeft = () => (timer.endsAt ? timer.endsAt - Date.now() : null);
// (Overtime's last thing to ask for is the only one.)
const lastAskOpen = () => timer.overtime === 'asking' && !timer.graceUsed && Date.now() < timer.askUntil;
const askingClosed = () => state.timeUp || (Boolean(timer.overtime) && !lastAskOpen());
const clock = ms => `${Math.floor(Math.ceil(ms / 1000) / 60)}:${String(Math.ceil(ms / 1000) % 60).padStart(2, '0')}`;

function setTimer(info) {
  const left = info?.remainingMs;
  timer.endsAt = left == null ? 0 : Date.now() + left;
  timer.warned = left != null && left <= 60000; // already in the last minute: no announcement
  [timer.overtime, timer.graceUsed, timer.lastRequest] = [null, false, null];
  // Time ran out before this page knew (a reload, the window reopened): no last thing, no extra
  // minute - the time's up screen at once.
  if (left === 0 && !state.timeUp) return timeIsUp();
  tickTimer();
}

function tickTimer() {
  const now = Date.now();
  // The clock stands still while a wobbly bit is being fixed (the server does the same).
  if (state.fixing && timer.endsAt && !state.timeUp && !timer.overtime) timer.endsAt += now - timer.lastTick;
  timer.lastTick = now;
  const el = $('#countdown');
  const left = timeLeft() ?? Infinity;
  if (left <= 0) {
    if (state.timeUp) return (el.hidden = true);
    const listening = mic.recording || mic.transcribing;
    if (!timer.overtime) lastAsk();
    if (timer.overtime === 'asking') {
      // (They started saying it in time: it's still heard, and built.)
      if (now < timer.askUntil || listening) return showLastAsk(timer.askUntil - now);
      if (!state.busy) return lastMinute(); // nothing more to build
      timer.overtime = 'building';
    }
    el.hidden = true;
    if (timer.overtime === 'building') {
      if (!state.busy && !listening && !timer.lastRequest) lastMinute(); // it's done
      else if (left < -(LAST_ASK_MS + OVERTIME_WAIT_MS)) timeIsUp();
      return;
    }
    timeIsUp(); // the last minute of play is over
    return;
  }
  el.classList.remove('ask');
  if (state.timeUp) moreTime();
  if (left > 60000) {
    el.hidden = true;
    timer.warned = false;
    setSleepy(0);
    return;
  }
  const sec = Math.ceil(left / 1000);
  setSleepy(sec <= 15 ? 2 : 1);
  for (const at of [40, 22]) {
    if (sec > at || drowsy.yawned.has(at)) continue;
    drowsy.yawned.add(at);
    // Right on time only (not when the limit was set inside the last minute), and never over talk.
    if (sec > at - 3 && !voice.current && !mic.recording) yawn(buddyEls);
  }
  el.hidden = false;
  el.style.setProperty('--left', String(left / 60000));
  el.classList.toggle('hurry', sec <= 10);
  if (sec !== timer.shownSec) {
    timer.shownSec = sec;
    $('#countdownNum').textContent = sec;
    if (sec <= 10) sfx.tick();
  }
  if (!timer.warned) {
    timer.warned = true;
    say(line('oneMinute'));
  }
}

// Stop taking requests: forget the ones waiting and drop what's being said right now.
function stopAsking() {
  state.queue = [];
  showNext();
  if (mic.recording) {
    mic.recording = false;
    mic.chunks = [];
    micBtn.classList.remove('listening');
  }
}

// Time ran out: one last thing to ask for. What's building now still finishes; requests waiting
// their turn are dropped (what they're saying right now, or what's being heard, is the last one).
function lastAsk() {
  timer.overtime = 'asking';
  timer.askUntil = Date.now() + LAST_ASK_MS;
  [timer.graceUsed, timer.lastRequest] = [false, null];
  setSleepy(0); // awake for it; the extra minute after it gets sleepy afresh
  state.queue = [];
  showNext();
  if (!mic.recording && !mic.transcribing) say(line('lastAsk'));
}

// The clock in the corner counts down the time left to ask (in its own color).
function showLastAsk(ms) {
  const el = $('#countdown');
  const sec = Math.max(0, Math.ceil(ms / 1000));
  el.hidden = false;
  el.classList.add('ask');
  el.classList.toggle('hurry', sec <= 10);
  el.style.setProperty('--left', String(Math.max(0, ms) / LAST_ASK_MS));
  if (sec !== timer.shownSec) {
    timer.shownSec = sec;
    $('#countdownNum').textContent = sec;
  }
}

// Their last thing: built now, or right after what's building. Then no more asking.
function lastOne(text, alt) {
  if (timer.overtime !== 'asking' || timer.graceUsed) return voice.current || say(line('playOn'));
  // Asking if it's ready, or saying it again, isn't their last thing.
  if (state.busy && (STILL_BUILDING.test(text) || repeats(text, [state.building]))) return say(line('wait'));
  [timer.graceUsed, timer.overtime] = [true, 'building'];
  if (!state.busy) return build({ text, alt, grace: true });
  timer.lastRequest = { text, alt };
  state.queue = [text];
  showNext();
  say(line('queued'));
}

// It's all finished: one more minute to play with it, counted down like any last minute.
function lastMinute() {
  timer.overtime = 'playing';
  timer.endsAt = Date.now() + 60000;
  timer.warned = false;
  drowsy.yawned.clear(); // (sleepy all over again)
}

async function timeIsUp() {
  state.timeUp = true;
  timer.lastRequest = null;
  timer.overtime = null;
  stopAsking();
  hush();
  $('#gallery').hidden = true;
  $('#typeBox').hidden = true;
  // Put the creation away so it really stops, remembering the kid's progress for when it's back.
  const fresh = state.html ? await askPage('keep?', 300) : null;
  if (!state.timeUp) return; // (a grown-up added more time during the 300 ms keep? ask)
  state.resumeKeep = fresh?.keep ?? (state.kept?.projectId === state.project?.id ? state.kept.keep : null);
  tellPage({ type: 'mute' });
  $('#timeUp').hidden = false;
  document.body.classList.add('time-is-up');
  // (The emptied stage would keep the keys: Ctrl+Shift+P and the space bar come back to the app.)
  frame.blur();
  window.focus();
  sfx.timeUp();
  fallAsleep();
  // Wait for any finger on the creation to lift before emptying the frame, so time running out
  // mid-drag never jams the tablet's touch handling (leaving the grown-up panel untappable).
  await fingersOff();
  if (!state.timeUp) return;
  expectLoad = true;
  frame.srcdoc = '';
}

// Sparky gets sleepy in the last minute - heavy eyelids, a yawn or two, nodding off at the very
// end - and when time is up it says good night, yawns, falls asleep and says it's sleeping. Poked
// while asleep (a tap, the space bar), it wriggles and mumbles that it's sleeping.
const sleeper = $('#timeUp .sleeper');
const drowsy = { level: 0, yawned: new Set(), run: 0, stirs: 0, stirredAt: 0 };

function setSleepy(level) {
  if (level === drowsy.level) return;
  drowsy.level = level;
  for (const el of buddyEls) {
    el.classList.toggle('sleepy', level >= 1);
    el.classList.toggle('sleepier', level >= 2);
  }
  if (!level) drowsy.yawned.clear();
}

function yawn(els) {
  sfx.yawn();
  for (const el of els) {
    el.classList.remove('yawn');
    void el.offsetWidth;
    el.classList.add('yawn');
  }
  setTimeout(() => els.forEach(el => el.classList.remove('yawn')), 2000);
}

async function fallAsleep() {
  const run = ++drowsy.run;
  const still = () => run === drowsy.run && state.timeUp;
  const talked = async maxMs => {
    for (let t = 0; t < maxMs && (voice.current || voice.queue.length); t += 100) await sleep(100);
  };
  setSleepy(0); // the card's own robot does the rest
  drowsy.stirs = 0;
  sleeper.className = 'sleeper drowsy';
  sleeper.closest('.time-up').classList.remove('night');
  say(line('timeUp'));
  await talked(7000);
  if (!still()) return;
  yawn([sleeper]);
  await sleep(2100);
  if (!still()) return;
  say(line('sleepy'), { card: true });
  await talked(6000);
  if (!still()) return;
  sleeper.classList.replace('drowsy', 'asleep');
  sleeper.closest('.time-up').classList.add('night');
  await sleep(2400);
  if (!still()) return;
  const words = line('asleep');
  say(words, { caption: `💤 ${words}`, card: true });
  // A few soft snores, then only the Zs (the screen can stay up for a long time).
  for (let i = 0; i < 4; i++) {
    await sleep(7000);
    if (!still()) return;
    if (!voice.current) sfx.snore();
  }
}

function stir() {
  if (!sleeper.classList.contains('asleep') || voice.current) return;
  sleeper.classList.remove('stir');
  void sleeper.offsetWidth;
  sleeper.classList.add('stir');
  // Mumbles now and then; poked again right away (or a lot), it just wriggles.
  const now = Date.now();
  if (drowsy.stirs >= 6 || now - drowsy.stirredAt < 5000) return;
  drowsy.stirs++;
  drowsy.stirredAt = now;
  sfx.mumble();
  const words = line('stirred');
  say(words, { caption: `💤 ${words}`, card: true });
}
$('#timeUp').addEventListener('pointerdown', stir);

function moreTime() {
  state.timeUp = false;
  drowsy.run++;
  sleeper.className = 'sleeper';
  sleeper.closest('.time-up').classList.remove('night');
  $('#timeUp').hidden = true;
  document.body.classList.remove('time-is-up');
  hush();
  const keep = state.resumeKeep;
  state.resumeKeep = null;
  if (state.html) showPage(state.html, { restore: keep ? { keep } : null });
  say(line('moreTime'));
}

setInterval(tickTimer, 250);

// ------------------------------------------------------------------------------------- listening

const mic = {
  ready: false,
  recording: false,
  recGen: 0,
  chunks: [],
  rate: 48000,
  startedAt: 0,
  tapMode: false,
  speechMs: 0,
  silenceMs: 0,
  peak: 0,
  quietTalkChunks: 0,
  transcribing: 0, // recordings being turned into words right now
  floor: 0.002,
  tail: null, // the short wait after the key is let go
  recognizer: null,
  awaitingWords: false, // the browser's recognizer was stopped and its words haven't come yet
};

async function initMic() {
  if (state.config.stt === 'browser') return initBrowserRecognizer();
  if (mic.starting) return;
  mic.starting = true;
  try {
    // Noise suppression is off: it tends to smear small kids' high voices, and whisper copes with
    // background noise better than with those artifacts. Echo cancellation stays on so the
    // app's own sounds don't end up in the recording.
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
    // The microphone is open all the time (so recording starts instantly); if it goes away,
    // e.g. the sound system restarts, open it again.
    stream.getAudioTracks()[0].addEventListener('ended', () => {
      mic.ready = false;
      setTimeout(initMic, 1000);
    });
    // (The old microphone's nodes are let go first, so they don't pile up, one set per reconnect.)
    mic.nodes?.forEach(n => n.disconnect());
    if (mic.nodes) mic.nodes[1].port.onmessage = null;
    mic.stream?.getTracks().forEach(t => t.stop());
    await audio.audioWorklet.addModule('mic-worklet.js');
    const node = new AudioWorkletNode(audio, 'recorder');
    const silent = audio.createGain();
    silent.gain.value = 0;
    const source = audio.createMediaStreamSource(stream);
    source.connect(node).connect(silent).connect(audio.destination);
    node.port.onmessage = e => onWorklet(e.data);
    if (voice.speaking) node.port.postMessage({ type: 'speaking', on: true });
    Object.assign(mic, { nodes: [source, node, silent], stream });
    mic.rate = audio.sampleRate;
    mic.ready = true;
    micBtn.classList.remove('nomic'); // it's back
  } catch (err) {
    console.warn('no microphone', err);
    micBtn.classList.add('nomic');
  } finally {
    mic.starting = false;
  }
}

// The tablet app tells the page when it goes out of sight (another app on top, the screen off) and
// comes back: the microphone is let go of meanwhile (an always-open microphone in the background
// once crashed the tablet's audio) and opened again on the way back.
window.bbAway = away => {
  if (away) {
    if (mic.recording) {
      micPointer = null;
      stopListening();
    }
    mic.ready = false;
    mic.nodes?.forEach(n => n.disconnect());
    if (mic.nodes) mic.nodes[1].port.onmessage = null;
    mic.nodes = null;
    mic.stream?.getTracks().forEach(t => t.stop());
    mic.stream = null;
  } else if (!mic.ready && state.config.stt !== 'browser') {
    initMic();
  }
};

function onWorklet(msg) {
  if (!mic.recording) return;
  if (msg?.preroll) {
    if (msg.gen !== mic.recGen) return;
    if (typeof msg.floor === 'number') mic.floor = msg.floor;
    mic.chunks.unshift(...msg.preroll);
    return;
  }
  onSamples(msg);
}

function onSamples(frame) {
  if (!mic.recording) return;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  const rms = Math.sqrt(sum / frame.length);
  // "Talking" means clearly above the room's background noise. Built-in laptop mics can be
  // quiet, so keep the absolute minimum low.
  // (Capped: on a tablet the game's music and the buddy's own voice raise the background, and a
  // threshold that follows it all the way up stops hearing the kid at all - then a quick tap listens
  // for its full 7 s and nothing ends early.)
  const loud = rms > Math.min(Math.max(0.006, mic.floor * 4), 0.03);
  if (!loud) mic.floor = mic.floor * 0.985 + rms * 0.015; // follow the room's background noise

  showLevel(rms);
  mic.chunks.push(frame);
  for (let i = 0; i < frame.length; i++) mic.peak = Math.max(mic.peak, Math.abs(frame[i]));
  const ms = (frame.length / mic.rate) * 1000;
  if (loud) {
    mic.speechMs += ms;
    mic.silenceMs = 0;
  } else {
    mic.silenceMs += ms;
  }
  const elapsed = performance.now() - mic.startedAt;
  // Count sustained quiet-speech chunks after the first 80 ms (ignoring the initial finger-tap thump)
  // so quiet kid voices below the 0.03 loud ceiling still pass while single knocks are rejected.
  if (elapsed >= 80 && rms >= 0.012) mic.quietTalkChunks++;
  // Any sound at all (a softer bar than "loud") after the early listen began: it missed something.
  // (Two batches running, ~40 ms: one click or rustle isn't a word.)
  mic.stirring = rms > Math.min(Math.max(0.0035, mic.floor * 2.2), 0.016) ? mic.stirring + 1 : 0;
  if (mic.early && mic.stirring >= 2) dropEarly();
  // Wait for an 800 ms pause (and keep it to clips under 8 s) so brief mid-sentence toddler pauses
  // don't start an early decode that then stalls the real one on the tablet.
  if (mic.tapMode && mic.speechMs > 300 && mic.silenceMs > 800 && elapsed < 8000) listenEarly();
  // Tapped instead of held: stop by itself when they pause (or never start talking).
  if (mic.tapMode && mic.speechMs > 300 && mic.silenceMs > 1400) stopListening();
  else if (mic.tapMode && mic.speechMs <= 300 && elapsed > 7000 && mic.silenceMs > 1500) stopListening();
  else if (elapsed > 30000) stopListening();
}

// The ring around the button follows the voice: up at once, down gently. (Drawn once per frame, and
// only moved and scaled, which the tablet does without redrawing anything.)
const ring = micBtn.querySelector('.ring');
let level = 0;
let levelDrawing = false;
function showLevel(rms) {
  level = Math.max(level * 0.8, Math.min(1, Math.sqrt(rms) * 3.2));
  if (levelDrawing) return;
  levelDrawing = true;
  requestAnimationFrame(() => {
    levelDrawing = false;
    ring.style.transform = mic.recording ? `scale(${(1 + level * 0.5).toFixed(3)})` : '';
  });
}

// They seem to have finished, but we wait a moment to be sure: turn what there is into words
// meanwhile. If nothing more is heard those are the words, sooner; if it is, they're dropped.
function listenEarly() {
  if (state.config.stt !== 'parakeet') return; // (the others can't be told to stop)
  if (mic.early || mic.triedEarly === mic.speechMs || mic.recognizer || mic.speechMs < 150) return;
  mic.triedEarly = mic.speechMs;
  const { chunks, peak, speechMs } = mic;
  const stop = new AbortController();
  mic.early = { speechMs, stop, words: wordsOf([...chunks], { heldMs: performance.now() - mic.startedAt, peak, speechMs, signal: stop.signal }) };
}

// (Told to the server too: one still waiting its turn is skipped, so it can't hold up the real one.)
function dropEarly() {
  mic.early.stop.abort();
  mic.early = null;
}

function pressTalk() {
  if (state.timeUp) return;
  state.lastActivity = Date.now();
  if (overlayOpen()) return closeOverlays();
  // (A recording under way can always be finished: it started in time.)
  if (mic.recording) {
    if (!mic.tail) return stopListening(); // second tap finishes
    clearTimeout(mic.tail); // pressed again right after letting go: just keep listening
    mic.tail = null;
    return;
  }
  if (timer.overtime && !lastAskOpen()) return voice.current || say(line('playOn'));
  if (!mic.ready && !mic.recognizer) {
    sfx.oops();
    if (state.config.stt !== 'browser' && !mic.starting) initMic(); // (try again: it may be back)
    return say(line('noMic'));
  }
  const interrupted = Boolean(voice.current);
  const justSpoke = interrupted || Date.now() - voice.stoppedAt < 500;
  hush();
  resumeAudio();
  sfx.listen();
  tellPage({ type: 'mute' });
  mood('listening');
  micBtn.classList.add('listening');
  const gen = ++mic.recGen;
  Object.assign(mic, { recording: true, tapMode: false, startedAt: performance.now(), speechMs: 0, silenceMs: 0, peak: 0, quietTalkChunks: 0, early: null, triedEarly: 0, stirring: 0, chunks: [] });
  mic.nodes?.[1]?.port.postMessage({ type: 'start', gen, preroll: !justSpoke, skip: interrupted ? 5 : 0 });
  // The 30 s limit in onSamples needs sound to arrive; if the microphone stalls, this one still
  // stops listening, so the button can never stay stuck on "listening".
  clearTimeout(mic.safety);
  mic.safety = setTimeout(() => ((micPointer = null), stopListening()), 31000);
  if (mic.recognizer) mic.recognizer.start();
  warmTeam();
}

// Team mode: get the team's programs started while the kid is still talking, so they're ready
// the moment the request arrives (see server/team.mjs).
// Also while something is building: what the kid says now is built next, by a team that's ready.
function warmTeam() {
  if (state.config.teamActive || state.config.soloActive || state.config.agentsActive || state.config.agyActive) api('/api/warm', {}).catch(() => {});
}

function releaseTalk() {
  if (!mic.recording || mic.tail) return;
  if (mic.recognizer) return stopListening();
  if (performance.now() - mic.startedAt > 700) {
    // Walkie-talkie style. Kids often let go just before their last word ends, so keep
    // listening a moment longer.
    // (Already quiet for a bit: the early listen can start.)
    if (mic.silenceMs > 150) listenEarly();
    mic.tail = setTimeout(stopListening, 400);
  } else {
    mic.tapMode = true; // a quick tap: keep listening until they pause
  }
}

async function stopListening() {
  if (!mic.recording) return;
  mic.recording = false;
  mic.nodes?.[1]?.port.postMessage('stop');
  clearTimeout(mic.safety);
  clearTimeout(mic.tail);
  mic.tail = null;
  sfx.stop();
  tellPage({ type: 'unmute' });
  micBtn.classList.remove('listening');
  level = 0;
  ring.style.transform = '';
  mood(state.busy ? 'thinking' : null);
  focusStage();
  if (voice.queue.length && !voice.current) nextLine(); // anything the buddy held back

  if (mic.recognizer) {
    // (Until its words come, it's a request being turned into words, like a recording.)
    if (!mic.awaitingWords) {
      [mic.awaitingWords, mic.transcribing] = [true, mic.transcribing + 1];
      setTimeout(() => mic.awaitingWords && ([mic.awaitingWords, mic.transcribing] = [false, mic.transcribing - 1]), 5000); // (if its end never comes)
    }
    return mic.recognizer.stop(); // result arrives via onresult
  }

  const heldMs = performance.now() - mic.startedAt;
  const { peak, quietTalkChunks, speechMs, chunks, early } = mic;
  mic.early = null;
  mic.chunks = [];
  // Until it's words, what they said counts as a request in progress (if the time limit runs
  // out meanwhile, it still gets built).
  mic.transcribing++;
  let heardIt;
  try {
    heardIt = await toWords(chunks, { heldMs, peak, quietTalkChunks, speechMs, early });
  } finally {
    mic.transcribing--;
  }
  if (!state.busy && !mic.transcribing) micBtn.classList.remove('thinking');
  mood(state.busy ? 'thinking' : null);
  if (heardIt.muted) {
    sfx.oops();
    return say(line('muted'));
  }
  const echo = BUDDY_ECHOES.has(normSpeech(heardIt.text));
  if (timer.overtime && (!heardIt.text || echo) && !lastAskOpen()) return; // no "say that again" when there's no asking again
  if (heardIt.silent) return say(line('silence'));
  if (!heardIt.text || echo) return say(line('unclear'));
  heard(heardIt.text, heardIt.alt);
}

// What they said, as words: { text, alt }, or { silent: true }, or { muted: true }.
async function toWords(chunks, { heldMs, peak, quietTalkChunks, speechMs, early }) {
  // Nothing but quiet (or an accidental <350 ms double-tap bump whose finger thump alone hit peak=1):
  // don't send it (speech engines invent stray words from silence or a tap thump).
  const quietDesktop = !TOUCH_ONLY && peak >= 0.05;
  if ((heldMs < 350 && speechMs < 150) || (speechMs < 100 && quietTalkChunks < 3 && !quietDesktop)) {
    const { muted } = await api('/api/mic').catch(() => ({}));
    return muted ? { muted: true } : { silent: true };
  }

  mood('thinking');
  micBtn.classList.add('thinking');
  // Real follow-up speech already drops `early` via dropEarly() (stirring >= 2); allow a lone
  // finger-lift click (<= 60 ms) during the 400 ms release tail without discarding a valid early decode.
  if (early && speechMs - early.speechMs <= 60) {
    const w = await early.words;
    if (!w.failed) return w; // (else listen to all of it, as usual)
  } else {
    early?.stop.abort();
  }
  return wordsOf(chunks, { heldMs, peak, speechMs });
}

async function wordsOf(chunks, { heldMs, peak, speechMs, signal }) {
  // Quiet voices are easier to understand once they're turned up.
  // Speech engines want 16 kHz. The browser's own resampler does that cleanly (a quick average
  // muddied little voices, and the engines' built-in resamplers are rougher still).
  const gain = Math.max(1, Math.min(20, 0.9 / peak));
  try {
    const samples = await resample(concat(chunks), mic.rate, 16000);
    const wav = await packWav(samples, gain, 16000);
    const info = `ms=${Math.round(heldMs)}&speech=${Math.round(speechMs)}&peak=${peak.toFixed(4)}&floor=${mic.floor.toFixed(4)}`;
    const res = await fetch(`/api/transcribe?${info}`, { method: 'POST', headers: { 'content-type': 'audio/wav', 'x-kidbuild': '1' }, body: wav, signal });
    if (!res.ok) throw new Error(`listening failed (${res.status})`);
    const { text = '', alt = '', muted = false } = await res.json();
    return { text, alt, muted };
  } catch (err) {
    if (!signal?.aborted) console.warn('transcribe failed', err);
    return { text: '', failed: true };
  }
}

function initBrowserRecognizer() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return micBtn.classList.add('nomic');
  const r = new SR();
  r.lang = 'en-US';
  r.interimResults = false;
  r.continuous = true;
  let text = '';
  r.onresult = e => {
    for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) text += e.results[i][0].transcript + ' ';
  };
  r.onend = () => {
    if (mic.awaitingWords) [mic.awaitingWords, mic.transcribing] = [false, mic.transcribing - 1];
    const t = text.trim();
    text = '';
    if (t) heard(t);
    else if (!timer.overtime || lastAskOpen()) say(line('unclear')); // (no "say that again" when there's no asking again)
  };
  mic.recognizer = r;
}

function concat(chunks) {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) out.set(c, (o += c.length) - c.length);
  return out;
}

async function resample(input, from, to) {
  if (from === to) return input;
  const ctx = new OfflineAudioContext(1, Math.ceil((input.length * to) / from), to);
  const buffer = ctx.createBuffer(1, input.length, from);
  buffer.copyToChannel(input, 0);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  source.start();
  return (await ctx.startRendering()).getChannelData(0);
}

// Turned up and packed as a WAV by a worker (wav-worker.js), so the creation keeps moving.
let packer = null;
function packWav(samples, gain, rate) {
  packer ??= new Worker('wav-worker.js');
  const worker = packer;
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const fail = e => {
      if (packer === worker) packer = null; // (a fresh one next time)
      reject(new Error(e.message || 'packing the recording failed'));
    };
    worker.addEventListener('error', fail, { once: true });
    port1.onmessage = e => {
      worker.removeEventListener('error', fail);
      port1.close();
      resolve(new Blob([e.data], { type: 'audio/wav' }));
    };
    packer.postMessage({ samples, gain, rate, port: port2 }, [port2]);
  });
}

// ------------------------------------------------------------------------------------- buttons

// A button answers the moment a finger lands - it sinks in and clicks - even if what it does takes a
// moment (the server is busy, or the creation is heavy).
function onPress(el, fn) {
  el.addEventListener('pointerdown', e => {
    e.preventDefault(); // don't steal keyboard focus from the creation
    pressed(el);
    sfx.tap();
    fn(e);
  });
}
function pressed(el) {
  el.classList.remove('pressed');
  void el.offsetWidth; // (again from the start, for a second quick tap)
  el.classList.add('pressed');
  clearTimeout(el.pressedTimer);
  el.pressedTimer = setTimeout(() => el.classList.remove('pressed'), 220);
}

// One finger at a time: a second finger (or a palm) on the button mustn't stop or restart listening.
let micPointer = null;
// (A finger whose lift was never seen - the system took the touch, e.g. a swipe from the screen's edge -
// mustn't lock the button: a new first finger is the only one down, so it counts.)
micBtn.addEventListener('pointerdown', e => {
  e.preventDefault();
  if (micPointer !== null && !e.isPrimary) return;
  micPointer = e.pointerId;
  try { micBtn.setPointerCapture(e.pointerId); } catch {}
  pressTalk();
  if (!mic.recording) micPointer = null; // (nothing started: nothing to let go of)
});
const micLetGo = e => {
  if (e.pointerId !== micPointer) return;
  micPointer = null;
  releaseTalk();
};
// (On the window too: if capturing the finger failed, it may be let go of off the button.)
addEventListener('pointerup', micLetGo);
addEventListener('pointercancel', micLetGo);
micBtn.addEventListener('lostpointercapture', micLetGo);

onPress($('#undoBtn'), async () => {
  if (state.busy) return say(line('wait'));
  hush();
  checkRun++; // (the team's passes on what the kid went back from stop: they'd bring it back)
  const r = await api('/api/undo', {});
  if (!r.project) {
    sfx.oops();
    return say(line('atStart'));
  }
  if (await swapPage(r.html, { beforeShow: () => (state.project = r.project) })) {
    sfx.stop();
    say(line('wentBack'));
  }
});

let startingNew = false;
let newPending = Promise.resolve();
onPress($('#newBtn'), () => {
  if (startingNew) return;
  hush();
  if (!state.busy && !state.html && !state.project?.versions) return say(line('alreadyFresh'));
  startingNew = true;
  // (The stage clears at once; /api/new stops any in-flight server build cleanly, and heard() awaits
  // newPending so a follow-up request never races the cancellation or lands in the old project.)
  const oldStop = state.busy ? state.buildStop : null;
  if (state.busy) leaveBuild();
  else state.buildEpoch++;
  state.sketch = null;
  // Clear visually right away; if another hand is still resting on the stage, wait for it to lift
  // before emptying the frame so Android WebView touch handling never jams.
  if (fingersQuiet()) {
    showPage('');
  } else {
    const gen = pageGen;
    state.html = '';
    state.kept = null;
    tellPage({ type: 'mute' });
    $('#welcome').hidden = false;
    fingersOff().then(() => {
      if (gen === pageGen && !state.html && !state.sketch && !state.timeUp) {
        expectLoad = true;
        frame.srcdoc = '';
        fingers = 0;
      }
    });
  }
  sfx.tada();
  say(line('freshPage'));
  newPending = (async () => {
    try {
      const r = await api('/api/new', {}).catch(() => ({}));
      if (r.project) state.project = r.project;
      // Fallback abort if the old fetch stream is still open after /api/new finished.
      oldStop?.abort();
      // Give the old build() / tryPage() microtask time to unwind and clear state.busy before heard() runs.
      for (let i = 0; state.busy && i < 80; i++) await sleep(25);
    } finally {
      startingNew = false;
    }
  })();
});

onPress($('#galleryBtn'), openGallery);
onPress($('#galleryClose'), closeOverlays);

// The ⭐ My creations button only shows when a grown-up has turned it on.
function showButtons() {
  $('#galleryBtn').hidden = !state.config.creationsButton;
}

async function openGallery() {
  if (state.busy) return say(line('wait'));
  hush();
  const { projects, current } = await api('/api/projects');
  const grid = $('#galleryGrid');
  grid.replaceChildren();
  if (!projects.length) {
    say(line('nothingYet'));
    return;
  }
  let opening = false;
  for (const p of projects) {
    const card = document.createElement('button');
    card.className = `card${p.id === current ? ' current' : ''}`;
    card.tabIndex = -1;
    card.innerHTML = '<span class="emoji"></span><span class="name"></span>';
    card.querySelector('.emoji').textContent = p.emoji;
    card.querySelector('.name').textContent = p.title;
    // (On a touch screen, opened on a tap rather than the moment a finger lands, so a finger
    // can scroll the gallery without opening whatever it started on.)
    (TOUCH_ONLY ? (el, fn) => el.addEventListener('click', fn) : onPress)(card, async () => {
      if (opening) return;
      opening = true;
      try {
        hush();
        const r = await api('/api/open', { id: p.id });
        if (!r.project) return;
        state.project = r.project;
        closeOverlays();
        showPage(r.html);
        sfx.tada();
        say(`Here's your ${p.title}!`);
      } finally {
        opening = false;
      }
    });
    grid.append(card);
  }
  $('#gallery').hidden = false;
  say(line('gallery'));
}

// ------------------------------------------------------------------------------------- keyboard

const overlayOpen = () => !$('#gallery').hidden || !$('#parent').hidden || !$('#typeBox').hidden;

function closeOverlays() {
  $('#gallery').hidden = true;
  $('#parent').hidden = true;
  $('#usage').hidden = true; // (what it cost: opened over the grown-ups' panel)
  $('#typeBox').hidden = true;
  focusStage();
}

function handleKey(k) {
  state.lastActivity = Date.now();
  const down = k.event === 'keydown';
  if ((k.ctrl || k.meta) && k.shift && k.code === 'KeyP') {
    if (down) $('#parent').hidden ? openParent() : closeOverlays();
    return;
  }
  if (k.code === 'Escape') return down && closeOverlays();
  if (!$('#parent').hidden) return;
  if (state.timeUp) {
    if (down && !k.repeat && ['Space', 'Enter', 'NumpadEnter'].includes(k.code)) stir();
    return;
  }
  if (k.code === 'Space') {
    if (k.repeat) return;
    return down ? pressTalk() : releaseTalk();
  }
  if ((k.code === 'Enter' || k.code === 'NumpadEnter') && down) openTypeBox();
}

const APP_KEYS = new Set(['Space', 'Enter', 'NumpadEnter', 'Escape']);
for (const type of ['keydown', 'keyup']) {
  document.addEventListener(type, e => {
    if (/^F\d+$/.test(e.key)) e.preventDefault(); // F1 opens Chrome's help page over the whole app
    if (e.target.closest?.('#typeBox, #parent')) {
      if (e.target.id === 'typeInput' && type === 'keydown' && (e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === 'Enter')) { // (a screen keyboard's Enter often has no code)
        e.preventDefault();
        return $('#typeBox').requestSubmit();
      }
      if (e.code === 'Escape' || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyP')) {
        e.preventDefault();
        handleKey({ event: type, code: e.code, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey });
      }
      return; // let grown-ups type normally
    }
    // Browser shortcuts aren't for kids: Ctrl+plus zooms, Ctrl+P prints, Alt+Left goes back...
    if (e.ctrlKey || e.metaKey || e.altKey) e.preventDefault();
    const code = e.key === ' ' ? 'Space' : e.code;
    if (APP_KEYS.has(code) || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyP')) {
      e.preventDefault();
      handleKey({ event: type, code, repeat: e.repeat, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey });
    } else if (state.html && !overlayOpen() && !state.timeUp) {
      // Focus slipped out of the creation (e.g. after a click on the dock): pass keys along.
      if (e.key.startsWith('Arrow')) e.preventDefault();
      tellPage({ type: 'key', event: type, key: e.key, code: e.code });
      focusStage();
    }
  });
}

function openTypeBox() {
  hush();
  warmTeam();
  $('#typeBox').hidden = false;
  $('#typeInput').value = '';
  $('#typeInput').focus();
}

$('#typeBox').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('#typeInput').value.trim();
  closeOverlays();
  if (text) heard(text);
});

addEventListener('contextmenu', e => e.preventDefault());
addEventListener('dragstart', e => e.preventDefault());
addEventListener('wheel', e => e.ctrlKey && e.preventDefault(), { passive: false });

// ------------------------------------------------------------------------------------- grown-ups

async function openParent() {
  const c = (state.config = await api('/api/config'));
  const f = $('#parentForm');
  const brains = c.backends.join(',');
  // (A combination the list doesn't have - set in config.json, or for this run by --agents,
  // --team, --solo or KIDBUILD_BACKENDS - is kept, not reset on save.)
  f.brains.querySelector('option[data-extra]')?.remove();
  if (![...f.brains.options].some(o => o.value === brains)) {
    const name = b => ({ agy: 'Gemini (Antigravity)', claude: 'Claude', codex: 'ChatGPT', command: 'Custom command' })[b] || b;
    const extra = new Option(`${c.backends.map(name).join(', then ')} (in use now: from config.json, or for this run only)`, brains);
    extra.dataset.extra = '1';
    f.brains.append(extra);
  }
  f.brains.value = brains;
  // (A model the list doesn't have - set in config.json - is kept, not reset on save.)
  f.claudeModel.querySelector('option[data-extra]')?.remove();
  if (![...f.claudeModel.options].some(o => o.value === (c.claudeModel || ''))) {
    const extra = new Option(c.claudeModel ? `${c.claudeModel} (from config.json)` : "Claude Code's own default (from config.json)", c.claudeModel || '');
    extra.dataset.extra = '1';
    f.claudeModel.append(extra);
  }
  f.claudeModel.value = c.claudeModel || '';
  for (const [who, on] of [['Main', c.claudeFast], ['Helpers', c.claudeFastHelpers]]) for (const phase of FAST_PHASES) f[`fast${who}${phase}`].checked = Boolean(on?.[phase.toLowerCase()]);
  // (Who polishes while they play, and the polishing agent's model - one set in config.json is kept.)
  f.agentPolisher.value = c.agentPolisher ? 'on' : '';
  f.agentPolisherModel.querySelector('option[data-extra]')?.remove();
  if (![...f.agentPolisherModel.options].some(o => o.value === (c.agentPolisherModel || ''))) {
    const extra = new Option(`${c.agentPolisherModel} (from config.json)`, c.agentPolisherModel);
    extra.dataset.extra = '1';
    f.agentPolisherModel.append(extra);
  }
  f.agentPolisherModel.value = c.agentPolisherModel || '';
  f.building.value = c.solo ? 'solo' : c.team ? (c.agents ? (c.agentHelpers === 'direct' ? 'direct' : 'agents') : 'team') : '';
  state.buildingShown = f.building.value; // a one-run --team/--classic stays one-run unless changed here
  f.creationsButton.value = c.creationsButton ? 'show' : '';
  f.codexModel.value = c.codexModel || '';
  f.agyModel.value = c.agyModel || '';
  f.stt.value = c.stt;
  // (In the tablet app, the tablet's own voices are a choice too.)
  if (window.BuildBuddyTablet?.voiceList && ![...f.tts.options].some(o => o.value === 'tablet')) {
    f.tts.insertBefore(new Option('Tablet voice (Amazon, natural and quick)', 'tablet'), f.tts.options[0]);
  }
  f.tts.value = c.tts;
  fillVoices(c);
  f.buddyName.value = c.buddyName;
  f.kidName.value = c.kidName;
  // Time limit: leave it as it is, remove it, or start a new countdown from now.
  const left = timeLeft();
  const asIs = left == null ? '' : left > 0 ? `Keep going (${clock(left)} left)` : "Time's up (stay stopped)";
  f.timeLimit.replaceChildren(
    ...(asIs ? [new Option(asIs, 'keep')] : []),
    new Option('No limit', '0'),
    ...[2, 5, 10, 15, 20, 30, 45, 60].map(m => new Option(`${m} minutes${asIs ? ' from now' : ''}`, String(m))),
  );
  f.timeLimit.value = asIs ? 'keep' : '0';
  state.fps = null;
  showParentStatus();
  showFastHint();
  $('#parentMore').open = false; // (the everyday choices first: the rest is a tap away)
  $('#parent').hidden = false;
  if (state.html) tellPage({ type: 'fps?' }); // the answer fills in the frame rate
}

// Who builds each creation, and who takes over if it fails: the first brain in the list that's
// installed, then the next one installed. (Brains before the one that leads aren't installed; if
// the server doesn't say which are, the ones after it are taken to be.)
function brainsSaid(c) {
  const name = b => ({ agy: 'Gemini (Antigravity)', claude: 'Claude', codex: 'ChatGPT', command: 'your command' })[b] || b;
  const at = c.backends.indexOf(c.lead);
  const has = b => c.installed?.[b] ?? (at >= 0 && c.backends.indexOf(b) >= at);
  const missing = has(c.lead) ? c.backends.slice(0, at).filter(b => !has(b)) : c.backends;
  const next = c.backends.slice(at + 1).find(has);
  const builds = `${name(c.lead)} builds each creation${next ? `; ${name(next)} takes over if it fails` : ''}. `;
  const way = (c.team && !c.teamActive && !c.soloActive) || (c.solo && !c.soloActive) ? `${c.solo ? 'Solo' : 'Team'} building needs Claude to lead, so it builds the classic way. ` : '';
  if (!missing.length) return c.lead === 'agy' ? builds + way : way;
  // (setup.sh says how to install each brain; a custom command is set in config.json.)
  const absent = missing.filter(b => b !== 'command');
  const said = [
    absent.length && `${absent.length > 1 ? `${absent.slice(0, -1).map(name).join(', ')} and ${name(absent.at(-1))} aren't` : `${name(absent[0])} isn't`} installed (run setup.sh)`,
    missing.includes('command') && "your command isn't set (command.cmd in config.json)",
  ].filter(Boolean);
  return `${said.join(' and ')}, so ${has(c.lead) ? builds + way : 'nothing can build. '}`;
}

// Fast mode is switched on apart for the main agent and for the builders (the helpers that write a
// team's parts), in each phase: while the kid waits for something new, waits for a change, or plays.
const FAST_PHASES = ['New', 'Change', 'Play'];
const fastPicked = who => Object.fromEntries(FAST_PHASES.map(phase => [phase.toLowerCase(), $('#parentForm')[`fast${who}${phase}`].checked]));

// Fast builders, where the way of building picked can't give them a speed of their own: said under
// the switches, as they're picked.
function showFastHint() {
  const way = $('#parentForm').building.value;
  const polisher = $('#parentForm').agentPolisher.value === 'on';
  const [main, helpers] = [fastPicked('Main'), fastPicked('Helpers')];
  const hint = [
    !Object.values(helpers).some(Boolean)
      ? ''
      : way === 'solo' || way === ''
        ? 'This way of building has no builders: one AI writes it all, at the main agent’s speed.'
        : way === 'agents' && Object.keys(helpers).some(phase => helpers[phase] && !main[phase])
          ? 'In this way of building the builders run inside the main agent, so they are fast only where it is too. With direct helpers (How Claude builds) they can be fast on their own.'
          : '',
    // (Solo mode's first model - solo.firstModel in config.json - is Sonnet unless it's changed.)
    way === 'solo' && main.new && /sonnet|haiku/i.test(state.config?.soloFirstModel || '') ? 'In this way of building, something new is written with Sonnet first, which fast mode doesn’t run on: that switch does nothing here.' : '',
    // (The polishing agent is the recommended way's: the others polish their own way.)
    polisher && way !== 'agents' ? 'The polishing agent works with “A team led by one AI that remembers it”: this way of building polishes its own way.' : '',
    polisher && way === 'agents' ? 'With a polishing agent, the Polishing row is its speed (and its helpers’), whatever the main agent’s.' : '',
  ]
    .filter(Boolean)
    .join(' ');
  $('#fastHint').textContent = hint;
  $('#fastHint').hidden = !hint;
  $('#parentForm').agentPolisherModel.disabled = !polisher;
}
$('#parentForm').building.addEventListener('change', showFastHint);
$('#parentForm').agentPolisher.addEventListener('change', showFastHint);
$('#parentForm').querySelector('.speeds').addEventListener('change', showFastHint);

function showParentStatus() {
  const c = state.config;
  const s = c.speech || {};
  $('#parentStatus').textContent =
    `Listening: ${s.stt === false ? `${c.stt} NOT installed (run setup.sh)` : c.stt}. ` +
    `Talking: ${s.tts === false ? `${c.tts} NOT installed (run setup.sh)` : c.tts}. ` +
    ([c.claudeFast, c.claudeFastHelpers].some(on => Object.values(on || {}).some(Boolean)) && c.fastStatus?.note ? `Claude fast mode didn't run last time: ${c.fastStatus.note}. ` : '') +
    brainsSaid(c) +
    `Showing: ${state.project?.title || 'blank page'}` +
    (state.fps ? `, running at ${state.fps} frames per second.` : '.') +
    (overwatch.note && overwatch.noteFor === state.project?.id ? ` Overwatch: ${overwatch.note}.` : '') +
    (timeLeft() == null ? '' : timeLeft() > 0 ? ` Time left: ${clock(timeLeft())}.` : " Time's up.");
}

$('#parentForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  const c = await api('/api/config', {
    // (A brain order for one run - --agents, --team, --solo, KIDBUILD_BACKENDS - isn't saved unless changed here.)
    ...(f.brains.value !== state.config.backends.join(',') && { backends: f.brains.value.split(',') }),
    claudeModel: f.claudeModel.value,
    claudeFast: fastPicked('Main'),
    claudeFastHelpers: fastPicked('Helpers'),
    agentPolisher: f.agentPolisher.value === 'on',
    agentPolisherModel: f.agentPolisherModel.value,
    ...(f.building.value !== state.buildingShown && {
      team: ['team', 'agents', 'direct'].includes(f.building.value),
      agents: ['agents', 'direct'].includes(f.building.value),
      solo: f.building.value === 'solo',
      // (The agent way's helpers: Build Buddy's own programs, or Claude Code subagents as before.)
      ...(['agents', 'direct'].includes(f.building.value) && { agentHelpers: f.building.value === 'direct' ? 'direct' : 'subagents' }),
    }),
    creationsButton: f.creationsButton.value === 'show',
    codexModel: f.codexModel.value,
    ...(f.agyModel.value !== (state.config.agyModel || '') && { agyModel: f.agyModel.value }),
    stt: f.stt.value,
    ...voiceChoice(f),
    buddyName: f.buddyName.value,
    kidName: f.kidName.value,
  });
  const sttChanged = c.stt !== state.config.stt;
  state.config = c;
  showButtons();
  const limit = f.timeLimit.value;
  if (limit !== 'keep' && (limit !== '0' || timer.endsAt)) setTimer(await api('/api/timer', { minutes: Number(limit) }));
  closeOverlays();
  if (sttChanged) location.reload();
});
$('#parentClose').addEventListener('click', closeOverlays);
// (For a grown-up with no hardware Enter key - the tablet - to type a request instead of saying it.)
$('#typeInstead').addEventListener('click', () => {
  closeOverlays();
  openTypeBox();
});
// The voice list under "Talking": Kokoro's voices, or the tablet's own when that's picked.
let tabletVoices = null;
function fillVoices(c = state.config) {
  const f = $('#parentForm');
  if (f.tts.value === 'tablet') {
    tabletVoices ??= BuildBuddyTablet.voiceList().split('\n').filter(Boolean).map(l => l.split('|'));
    f.voice.replaceChildren(
      new Option('(the tablet\'s usual voice)', ''),
      ...tabletVoices.map(([name, locale]) => {
        const label = (name.replace(/^en[-_]\w+[-_]?/i, '') || name).replace(/^./, ch => ch.toUpperCase());
        return new Option(`${label} (${locale.split('_').slice(0, 2).join('-')})`, name);
      }),
    );
    f.voice.value = c.tabletVoice?.name || '';
    return;
  }
  const accent = { a: 'American', b: 'British' };
  f.voice.replaceChildren(
    ...c.voices.map(v => {
      const name = v.slice(3).replace(/^./, ch => ch.toUpperCase());
      const label = `${name} (${accent[v[0]]} ${v[1] === 'f' ? 'woman' : 'man'})${v === 'af_heart' ? ' - recommended' : ''}`;
      return new Option(label, v);
    }),
  );
  f.voice.value = c.voice;
}
const voiceChoice = f => (f.tts.value === 'tablet' ? { tts: 'tablet', tabletVoice: { ...state.config.tabletVoice, name: f.voice.value } } : { tts: f.tts.value, voice: f.voice.value });
$('#parentForm').tts.addEventListener('change', () => fillVoices());
$('#voicePreview').addEventListener('click', async () => {
  const f = $('#parentForm');
  state.config = await api('/api/config', voiceChoice(f));
  hush();
  say(`Hi! I'm ${state.config.buddyName}. What do you want to build today?`);
});
$('#quitBtn').addEventListener('click', () => api('/api/quit', {}).finally(() => window.close()));

// ------------------------------------------------------------------------------------- what it cost

// What Claude's work cost, a day at a time (a day is a play session): each phase by who did it,
// then each thing the kid asked for - what its wait cost, and the polishing that came after it.
const money = v => (v ? `$${v.toFixed(v < 0.995 ? 3 : 2)}` : '–');
const kilo = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n < 9950 ? 1 : 0)}k` : String(Math.round(n)));
const secs = ms => (ms == null ? '' : `${(ms / 1000).toFixed(ms < 9950 ? 1 : 0)} s`);
function make(tag, props, ...kids) {
  const e = Object.assign(document.createElement(tag), props || {});
  e.append(...kids.flat().filter(k => k != null && k !== ''));
  return e;
}
// A price, with the part of it that ran in fast mode under it.
const priced = c => make('td', { className: c.cost ? '' : 'none' }, money(c.cost), c.fast ? make('small', { className: 'fast' }, `⚡ ${money(c.fast)}`) : '');
// The tokens behind a price: what was written, and under it what was read to write it.
const written = c => make('td', null, kilo(c.out), make('small', null, `${kilo(c.in + c.cr + c.cw)} read`));

function showUsage(u) {
  const body = $('#usageBody');
  const days = $('#usageDay');
  const dayName = d => new Date(`${d}T12:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  days.replaceChildren(...u.days.map(d => new Option(`${dayName(d.day)} - ${d.asks} thing${d.asks === 1 ? '' : 's'} asked for, ${money(d.cost)}${d.fast ? ` (⚡ ${money(d.fast)})` : ''}`, d.day)));
  days.value = u.day || '';
  if (!u.day) return body.replaceChildren(make('p', { className: 'hint' }, 'Nothing yet: it fills in as Claude builds.'));

  const names = { new: ['Something new', 'the first build, while they wait'], change: ['Changes', 'what they asked for next, while they wait'], play: ['Polishing', 'while they play: nobody waits'] };
  const phaseRow = p => {
    const ph = u.phases[p];
    const about = p === 'play' ? `after ${ph.asks} of them` : `${ph.asks} asked for${ph.waitMs == null ? '' : `, ${secs(ph.waitMs)} wait on average`}`;
    return make('tr', null, make('td', null, names[p][0], make('small', null, `${names[p][1]} - ${about}`)), priced(ph.main), priced(ph.builders), priced(ph.other), priced(ph.total), written(ph.total));
  };
  const byPhase = make(
    'table',
    null,
    make('thead', null, make('tr', null, ...['', 'Main agent', 'Builders', 'Voice, overwatch', 'Total', 'Tokens written'].map(h => make('th', null, h)))),
    make('tbody', null, ...Object.keys(names).map(phaseRow)),
    make('tfoot', null, make('tr', null, make('td', null, 'The whole session'), make('td'), make('td'), make('td'), priced(u.total), written(u.total))),
  );

  const askRow = a => {
    const what = [a.phase === 'new' ? 'something new' : 'a change', a.title, ...a.models].filter(Boolean).join(' · ');
    const parts = [a.wait.main.cost && `main ${money(a.wait.main.cost)}`, a.wait.builders.cost && `builders ${money(a.wait.builders.cost)}`].filter(Boolean).join(', ');
    return make(
      'tr',
      null,
      make('td', null, `${new Date(a.t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} “${a.text}”`, make('small', null, what)),
      make('td', null, a.ok === false ? 'failed' : secs(a.waitMs)),
      make('td', { className: a.wait.total.cost ? '' : 'none' }, money(a.wait.total.cost), make('small', null, parts), a.wait.total.fast ? make('small', { className: 'fast' }, `⚡ ${money(a.wait.total.fast)}`) : ''),
      written(a.wait.total),
      priced(a.play),
    );
  };
  const byAsk = make(
    'table',
    null,
    make('thead', null, make('tr', null, ...['What they asked for', 'They waited', 'The wait cost', 'Tokens written', 'Polishing after'].map(h => make('th', null, h)))),
    make('tbody', null, ...u.asks.map(askRow)),
  );
  const notes = [
    u.total.unpriced && `${u.total.unpriced} program${u.total.unpriced === 1 ? ' was' : 's were'} stopped before reporting a price (a helper that lost a race, a turn cut short): their tokens are counted, their price isn't.`,
    u.loose.cost && `${money(u.loose.cost)} of the session belongs to none of these requests (the overwatch, or polishing that began the day before).`,
  ].filter(Boolean);
  body.replaceChildren(byPhase, make('h2', null, 'Each thing they asked for'), u.asks.length ? byAsk : make('p', { className: 'hint' }, 'Nothing was asked for that day.'), ...notes.map(n => make('p', { className: 'hint' }, n)));
}

async function openUsage(day) {
  showUsage(await api(`/api/usage${day ? `?day=${encodeURIComponent(day)}` : ''}`));
  $('#usage').hidden = false;
}
$('#usageOpen').addEventListener('click', () => openUsage());
$('#usageDay').addEventListener('change', e => openUsage(e.target.value));
$('#usageBack').addEventListener('click', () => ($('#usage').hidden = true));

// ------------------------------------------------------------------------------------- start

// Nudge with ideas if the screen sits blank and quiet for a while.
let nudges = 0;
setInterval(() => {
  if (state.html || state.busy || state.timeUp || voice.current || mic.recording || overlayOpen() || nudges >= 3) return;
  if (Date.now() - state.lastActivity < 75000) return;
  state.lastActivity = Date.now();
  nudges++;
  say(line('ideas'));
}, 5000);

(async function start() {
  let s;
  for (;;) {
    // The server may still be starting up: keep trying rather than show an error page.
    try {
      shim = await fetch('stage-shim.js').then(r => r.text());
      s = await api('/api/state');
      break;
    } catch {
      await sleep(1000);
    }
  }
  state.config = s.config;
  state.project = s.project;
  showButtons();
  setTimer(s.timer); // before the page: if time is already up, it stays put away
  // (#hung: the tablet app started this page again because the creation stopped it answering, twice
  // in a row - it isn't put back on the stage.)
  const hung = location.hash === '#hung';
  if (hung) history.replaceState(null, '', location.pathname);
  let unfrozen = null;
  try {
    unfrozen = JSON.parse(sessionStorage.getItem('unfrozen') || 'null');
    sessionStorage.removeItem('unfrozen');
  } catch {}
  if (!(unfrozen && Date.now() - unfrozen.at < 30000 && unfrozen.projectId === s.project?.id)) unfrozen = null;
  showPage(hung ? '' : s.html, { restore: !hung && unfrozen?.keep ? { keep: unfrozen.keep } : null });
  await initMic();
  if (unfrozen) return setTimeout(warmUp, 8000); // (back to where it was, without a word)
  await sleep(600);
  const name = state.config.kidName ? ` ${state.config.kidName}` : '';
  if (state.timeUp) return;
  if (hung) say(line('stuck'));
  else if (s.html) say(`Welcome back${name}! Hold the space bar to tell me what to change.`);
  else say(`Hi${name}! I'm ${state.config.buddyName}. Hold the space bar and tell me what you want to build!`);
  setTimeout(warmUp, 8000);
})();
