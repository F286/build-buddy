// The kit: what every page the agent way makes while the kid waits starts from, so its lead only
// plans the creation - its look, its rules, its parts - and its helpers only write their parts.
// The kit makes the canvas (or the 3D scene), turns the arrow keys, taps and drags into calls on
// the parts, makes simple sounds and runs the one animation loop: run([parts]) does it all.
//
// Each part is an object with any of these (all optional):
//   init()                    once, when it starts (in order)
//   update(dt, t)             every frame (dt and t in seconds; dt at most 0.05)
//   draw(ctx, t)              every frame, after every update, in order (back to front) - 2D only
//   tap(x, y, ray)            a tap or click: the parts are asked from the front one back, until one
//                             returns true (in 3D, ray is a THREE.Raycaster through that point)
//   drag(x, y, dx, dy)        while a finger or the mouse moves, pressed (dx, dy: since last time)
//   release(x, y)             when it's let go
//   key(name, down)           'left' 'right' 'up' 'down', pressed (down) or let go (never space or
//                             Enter: those are the talk keys)
// What happens between parts goes through events: emit('basket', x, y) where it happens, and
// on('basket', (x, y) => ...) in init() in every part that reacts - so a part written early can be
// answered by one written later, and none needs to know another's insides.
// A hook that throws is left out from then on and the rest go on (its error is still reported, so
// it gets fixed).

const PRELUDE_2D = `// ---- kit (Build Buddy's: the canvas, input, sounds and the loop - run([parts]))
const canvas = document.createElement('canvas');
canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;display:block;touch-action:none';
document.body.append(canvas);
const ctx = canvas.getContext('2d');
// (A shape with a negative radius - a shrinking bubble - is drawn at its size instead of stopping the page;
// a gradient given a number that isn't one - NaN before something has its place - is made at 0 instead
// of throwing, which would leave that part's drawing out from then on.)
for (const f of ['arc', 'ellipse']) {
  const draw = CanvasRenderingContext2D.prototype[f];
  CanvasRenderingContext2D.prototype[f] = function (...a) { a[2] = Math.abs(a[2]) || 0; if (f === 'ellipse') a[3] = Math.abs(a[3]) || 0; return draw.apply(this, a); };
}
for (const f of ['createLinearGradient', 'createRadialGradient']) {
  const make = CanvasRenderingContext2D.prototype[f];
  CanvasRenderingContext2D.prototype[f] = function (...a) { return make.apply(this, a.map((v, i) => (Number.isFinite(+v) ? (f === 'createRadialGradient' && (i === 2 || i === 5) ? Math.abs(+v) : +v) : 0))); };
}
let W = innerWidth, H = innerHeight, kitFirstDraw = true;
const kitFillRect = CanvasRenderingContext2D.prototype.fillRect;
CanvasRenderingContext2D.prototype.fillRect = function (x, y, w, h) {
  if (this === ctx && !kitFirstDraw && this.globalAlpha > 0.5 && x <= W * 0.08 && y <= H * 0.08 && w >= W * 0.85 && h >= H * 0.22) return;
  return kitFillRect.call(this, x, y, w, h);
};
const kitFit = () => { W = canvas.width = innerWidth; H = canvas.height = innerHeight; };
kitFit();
addEventListener('resize', kitFit);`;

const PRELUDE_3D = `// ---- kit (Build Buddy's: the scene, camera, lights, input, sounds and the loop - run([parts]))
import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.domElement.style.cssText = 'position:fixed;inset:0;display:block;touch-action:none';
document.body.append(renderer.domElement);
const canvas = renderer.domElement;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 2000);
camera.position.set(0, 7, 14);
camera.lookAt(0, 0, 0);
scene.add(new THREE.HemisphereLight(0xffffff, 0x556655, 1.3));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(6, 12, 5);
scene.add(sun);
let W = innerWidth, H = innerHeight;
const kitFit = () => { W = innerWidth; H = innerHeight; renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5)); renderer.setSize(W, H); camera.aspect = W / H; camera.updateProjectionMatrix(); };
kitFit();
addEventListener('resize', kitFit);
const kitRay = new THREE.Raycaster();`;

const COMMON = `const input = { left: false, right: false, up: false, down: false, x: W / 2, y: H / 2, pressed: false };
let kitAudio = null, kitToneAt = 0, kitToneFreq = 0;
function tone(freq = 440, dur = 0.15, type = 'sine', vol = 0.15) {
  try {
    const now = performance.now();
    freq = Number.isFinite(+freq) ? Math.max(40, Math.min(4000, +freq)) : 440;
    if (now - kitToneAt < (Math.abs(freq - kitToneFreq) < 5 ? 85 : 35)) return;
    kitToneAt = now; kitToneFreq = freq;
    dur = Number.isFinite(+dur) ? Math.max(0.02, Math.min(1.5, +dur)) : 0.15;
    vol = Number.isFinite(+vol) ? Math.max(0.01, Math.min(0.25, +vol)) : 0.15;
    kitAudio ||= new AudioContext();
    const o = kitAudio.createOscillator(), g = kitAudio.createGain(), at = kitAudio.currentTime;
    o.type = ['sine', 'square', 'triangle', 'sawtooth'].includes(type) ? type : 'sine';
    o.frequency.setValueAtTime(freq, at);
    g.gain.setValueAtTime(vol, at); g.gain.exponentialRampToValueAtTime(0.001, at + dur);
    o.connect(g).connect(kitAudio.destination); o.start(at); o.stop(at + dur);
  } catch {}
}
const rand = (a = 1, b) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a));
const kitEvents = {}, kitEmitBusy = new Set(), kitEmitState = {};
function on(name, fn) { (kitEvents[name] ||= []).push(fn); }
function emit(name, ...args) {
  if (kitEmitBusy.has(name) || kitEmitBusy.size > 4) return;
  const now = performance.now(), st = (kitEmitState[name] ||= { at: 0, burst: 0 });
  const big = /party|celebrat|fanfare|win|goal|full|show|mega|erupt|overflow|launch|visit|hatch|complete|finish/i.test(name);
  if (big && now - st.at < 2500) return;
  st.burst = now - st.at < 180 ? st.burst + 1 : 0;
  if (st.burst > 3 && now - st.at < 320) return;
  st.at = now;
  kitEmitBusy.add(name);
  try {
    for (const fn of kitEvents[name] || []) { try { fn(...args); } catch (err) { setTimeout(() => { throw err; }); } }
  } finally {
    kitEmitBusy.delete(name);
  }
}
function run(parts) {
  parts = parts.filter(Boolean);
  const failed = new Set(); // (a part's hook that threw is left out from then on - the rest go on)
  const call = (p, fn, ...args) => {
    if (typeof p[fn] !== 'function' || failed.has(p[fn])) return undefined;
    try { return p[fn](...args); } catch (err) { failed.add(p[fn]); setTimeout(() => { throw err; }); }
  };
  parts.forEach(p => call(p, 'init'));
  const KEYS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
  addEventListener('keydown', e => { const k = KEYS[e.key]; if (!k) return; e.preventDefault(); if (input[k]) return; input[k] = true; parts.forEach(p => call(p, 'key', k, true)); });
  addEventListener('keyup', e => { const k = KEYS[e.key]; if (!k) return; input[k] = false; parts.forEach(p => call(p, 'key', k, false)); });
  const at = e => [e.clientX, e.clientY];
  let grabbed = null;
  // One finger at a time: a palm or a second finger mustn't move the press somewhere else (a drag
  // would jump), and a touch Android cancels (pointercancel, no pointerup) still lets go.
  let active = null;
  canvas.addEventListener('pointerdown', e => {
    // (A new first finger, though, always takes over: a press whose letting go was somehow
    // missed mustn't leave every later touch ignored.)
    if (active !== null && input.pressed && !e.isPrimary) return;
    active = e.pointerId;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    [input.x, input.y] = at(e); input.pressed = true; grabbed = null;
    try { kitAudio ||= new AudioContext(); kitAudio.resume(); } catch {}
    const extra = TAPRAY;
    for (const p of [...parts].reverse()) if (call(p, 'tap', input.x, input.y, extra) === true) { grabbed = p; break; }
  });
  addEventListener('pointermove', e => {
    if (input.pressed && e.pointerId !== active) return;
    const [x, y] = at(e), dx = x - input.x, dy = y - input.y;
    [input.x, input.y] = [x, y];
    if (!input.pressed) return;
    if (grabbed && typeof grabbed.drag === 'function') { call(grabbed, 'drag', x, y, dx, dy); return; }
    for (const p of [...parts].reverse()) if (call(p, 'drag', x, y, dx, dy) === true) break;
  });
  const letGo = e => {
    if (!input.pressed || e.pointerId !== active) return;
    input.pressed = false; grabbed = null; active = null;
    parts.forEach(p => call(p, 'release', ...at(e)));
  };
  addEventListener('pointerup', letGo);
  addEventListener('pointercancel', letGo);
  canvas.addEventListener('lostpointercapture', letGo);
  let last = performance.now(), t = 0;
  const frame = now => {
    const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now; t += dt;
    parts.forEach(p => call(p, 'update', dt, t));
    DRAW
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}`;

const DRAW_2D = 'ctx.fillStyle = (typeof pal === \'object\' && pal && (pal.sky || pal.bg || pal.backdrop || pal.space || pal.night || pal.water || pal.wall)) || \'#7ec8e3\'; kitFillRect.call(ctx, 0, 0, W, H); kitFirstDraw = true; parts.forEach(p => { if (typeof p.draw !== \'function\') return; ctx.save(); call(p, \'draw\', ctx, t); ctx.restore(); kitFirstDraw = false; });';
const DRAW_3D = 'if (!scene.background) try { scene.background = new THREE.Color((typeof pal === \'object\' && pal && (pal.sky || pal.bg || pal.backdrop || pal.space || pal.night)) || 0x7ec8e3); } catch {} renderer.render(scene, camera);';

export function kitCode(kind) {
  const three = kind === '3d';
  const tapRay = three ? '(kitRay.setFromCamera(new THREE.Vector2((input.x / W) * 2 - 1, -(input.y / H) * 2 + 1), camera), kitRay)' : 'undefined';
  return `${three ? PRELUDE_3D : PRELUDE_2D}\n${COMMON.replace('DRAW', three ? DRAW_3D : DRAW_2D).replace('TAPRAY', tapRay)}`;
}

// The names the kit declares (a part may not be called one of them).
export const KIT_NAMES = ['canvas', 'ctx', 'W', 'H', 'input', 'tone', 'rand', 'on', 'emit', 'run', 'scene', 'camera', 'renderer', 'sun', 'THREE'];

// What the lead and its helpers are told the kit gives them.
export function kitApi(kind) {
  const three = kind === '3d';
  return `${
    three
      ? 'The kit (3D) gives: THREE (imported), scene, camera (at 0, 7, 14 looking at the middle; a part may move it), renderer, sun (a light), W and H (the window size),'
      : 'The kit (2D) gives: canvas (the whole window), ctx (its 2D context), W and H (its size, kept up to date),'
  } input (left, right, up, down: the arrow keys held; x, y: the pointer; pressed: a finger or button down), tone(freq, dur, type, vol) for a quick sound (type: 'sine', 'square', 'triangle' or 'sawtooth'), rand(a, b), emit(name, ...args) and on(name, fn) for events between parts, and run(parts), which runs it all.
Each part is one object (const <name> = { ... }) with any of: init() once at the start; update(dt, t) every frame (seconds; dt at most 0.05);${three ? '' : " draw(ctx, t) every frame after every update, back to front in run order (the kit clears the canvas each frame, so something draws the background, and what should stay drawn - paint, trails, a picture the kid makes - is kept on a canvas of its own (document.createElement('canvas')) that its part draws each frame - and, so it's still there when the page changes, also in the keep list its job names (flat entries like { x, y, c, r }, x and y as fractions of W and H, at most 500), painted back onto that canvas in init(); each part's draw starts with a fresh ctx, so a translate or color set in one part never reaches the others - to scroll a world, keep its offset in a shared number and have each part that scrolls translate by it);"} tap(x, y${three ? ', ray' : ''}) - asked from the front part back until one returns true${three ? ' (ray: a THREE.Raycaster through the tap, for ray.intersectObjects(...))' : ''}; drag(x, y, dx, dy) while pressed and moving; release(x, y); key(name, down) for 'left', 'right', 'up', 'down' (never space or Enter: those are the talk keys). ${three ? 'The kit draws the scene every frame: parts add their meshes to scene in init().' : ''} The kit calls only those hooks: anything else in a part is called by other parts, exactly as the plan says.
How parts fit (they're written apart, at the same time): each thing on screen belongs to one part, which draws it, moves it and answers pokes on it. What happens between parts goes through events: the part where it happens calls emit('basket', x, y), and each part that reacts calls on('basket', (x, y) => ...) in its init() - use exactly the plan's event names. A part never works out where another part's things are: it reads them from that part's object (flowers.list[i].x) or from the shared code. Fields stay fields and methods stay methods (fill(n) is called, x is read), exactly as the plan writes them.
For a 5-year-old: a tap anywhere on a thing - its whole body and a little around it, never just its middle - counts as a tap on it; whatever a poke does shows at once, and what adds up shows within a few pokes or seconds, never minutes; a finger can do everything the arrow keys do (holding a finger moves or drives the star toward it); and nothing covers the star or the place it plays in. tap() returns true only when the tap is on your part's own thing (so the parts behind it get the others); the world's numbers (in world) and the counts in keep belong to the rules part: your part emits what happened (emit('ate', fish)) and reads them, and changes only its own things - where they are, how they look - never a count or a world number, even one its job mentions.`;
}

// The page: the kit, the plan's shared code, every part, and run([...]) in the plan's order.
export function kitPage(kind, shared, parts, order) {
  const names = parts.map(p => p.name);
  // (RUN may name a part by its object instead - //@part scene: const scene2 = { ... } run as
  // scene2 - and a part RUN leaves out goes last, in front of everything: a background there hides
  // the whole creation.)
  const flat = s => s.replace(/[-_]/g, '').toLowerCase();
  const nameOf = n => (names.includes(n) ? n : names.find(x => flat(idOf(x)) === flat(n)));
  const listed = [...new Set(order.map(nameOf).filter(Boolean))];
  const bgPart = n => /^(bg|background|backdrop|sky)$/i.test(n);
  const rawOrder = [...listed, ...names.filter(n => !listed.includes(n) && bgPart(n)), ...names.filter(n => !listed.includes(n) && !bgPart(n))];
  const ordered = [...rawOrder.filter(n => n === 'rules'), ...rawOrder.filter(bgPart), ...rawOrder.filter(n => n !== 'rules' && !bgPart(n))];
  // (The kit imports THREE: a copy in the shared code or a part would declare it twice.)
  const strip = code => (kind === '3d' ? code.replace(/^[ \t]*import\s+\*\s+as\s+THREE\s+from\s+['"]three['"];?[ \t]*$/gm, '') : code);
  // The name each part's own object has: the job's name is lowercased (dragonlook), but the part may
  // declare dragonLook or dragon_look.
  function idOf(n) {
    const p = parts.find(x => x.name === n);
    const want = n.replace(/[-_]/g, '').toLowerCase();
    const declared = [...(p?.code || '').matchAll(/(?:^[ \t]*(?:const|let|var|class|function)\s+|,\s*)([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
    // (Or, when none has its name - a camera job that wrote const cam = { ... } - the one object it declares.)
    const objects = [...(p?.code || '').matchAll(/(?:^[ \t]*(?:const|let|var)\s+|,\s*)([A-Za-z_$][\w$]*)\s*=\s*\{/gm)].map(m => m[1]);
    // (Or, when its own objects are all empty, the object it fills in: the shared code's
    // const car = { ... } that a racer part gives its hooks with Object.assign(car, { init() { ... } }) -
    // the one with the part's name, or else the one given hooks, never world given only numbers.)
    const code = p?.code || '';
    const fills = [...code.matchAll(/^Object\.assign\(\s*([A-Za-z_$][\w$]*)\s*,\s*\{/gm)].map((m, i, all) => ({ id: m[1], body: code.slice(m.index, all[i + 1]?.index ?? code.length) }));
    const hooked = f => /(?:^|[\s,{])(?:init|update|draw|tap|drag|release|key)\s*(?:\(|:\s*(?:function|\())/.test(f.body);
    const filled = (fills.find(f => f.id.replace(/_/g, '').toLowerCase() === want) || fills.find(hooked))?.id;
    const empty = [...code.matchAll(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{\s*\}/gm)].map(m => m[1]);
    if (filled && !declared.includes(filled) && !KIT_NAMES.includes(filled) && !['window', 'globalThis', 'self'].includes(filled) && objects.every(o => empty.includes(o))) return declared.find(id => id.replace(/_/g, '').toLowerCase() === want) || filled;
    return declared.find(id => id.replace(/_/g, '').toLowerCase() === want) || (objects.length === 1 && !KIT_NAMES.includes(objects[0]) ? objects[0] : n);
  }
  const ids = ordered.map(idOf);
  // A part with the name of something the kit declares (a 3D sun or camera, a 2D input): the plan
  // means the part, so it's the kit's own that is renamed.
  let kit = kitCode(kind);
  const declares = (code, id) => new RegExp(`^(?:const|let|var|class|function)\\s+${id}\\b`, 'm').test(code);
  for (const id of ids) if (declares(kit, id) && parts.some(p => declares(p.code, id))) kit = kit.replace(new RegExp(`(?<![\\w$.'"])${id}(?![\\w$'"])`, 'g'), `kit_${id}`);
  // (One that isn't there - a part that didn't declare its name - is left out, and said, so it's fixed.)
  const entry = id => (/^[A-Za-z_$][\w$]*$/.test(id) ? `typeof ${id} === 'undefined' ? (setTimeout(() => { throw new ReferenceError('the part ${id} is not defined'); }), null) : ${id}` : 'null');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}</style>
</head>
<body>
<script type="module">
${kit}

${strip(shared).trim()}

${parts.map(p => `// ---- ${p.name}\n${strip(p.code)}`).join('\n\n')}

// ---- main
run([
  ${[...new Set(ids)].map(entry).join(',\n  ')},
]);
</script>
</body>
</html>
`;
}
