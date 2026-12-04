// Injected at the top of every AI-made page (inside the sandboxed frame). It reports crashes
// so the app can fix them, keeps the "talk" keys working while the page has focus, carries the
// kid's progress across updates (KB.keep), reports how the page is running to the overwatch,
// and smooths over things the locked-down frame doesn't allow.
(() => {
  const post = m => parent.postMessage({ kidbuild: true, ...m }, '*');
  const errors = [];
  const report = message => {
    errors.push(message);
    if (errors.length > 10) errors.shift();
    post({ type: 'error', message });
  };

  addEventListener('error', e => {
    if (e.message) report(`${e.message} (line ${e.lineno})`);
  });
  addEventListener('unhandledrejection', e => {
    report(`Unhandled promise rejection: ${e.reason?.message || e.reason}`);
  });

  let lastInput = performance.now();
  for (const type of ['keydown', 'pointerdown', 'touchstart']) {
    addEventListener(type, () => (lastInput = performance.now()), { capture: true, passive: true });
  }

  // ---- Keeping progress across updates. The page calls KB.keep({ score: 0, ... }) and gets an
  // object to play with; the app saves it and hands it back to the next version of the page.
  // Saved values only come back where they still fit the new defaults (same kind of value),
  // so a changed page can't be pushed into a state it doesn't understand.
  const saved = window.__kbRestore?.keep;
  // A trial run (the app trying a fix out of sight before showing it): silent.
  const trial = Boolean(window.__kbRestore?.trial);
  // Fingers on the page, for the app: it doesn't change the page under a finger (that jams the
  // tablet's touch handling), and it watches for taps that never arrive here.
  if (!trial) {
    const down = new Set();
    let movedAt = 0;
    const tell = d => post({ type: 'fingers', n: down.size, down: d });
    addEventListener('pointerdown', e => (down.add(e.pointerId), (movedAt = performance.now()), tell(true)), { capture: true, passive: true });
    // Keep the app aware while a long drag is still moving (so it doesn't think the lift was missed).
    addEventListener('pointermove', () => {
      if (!down.size) return;
      const now = performance.now();
      if (now - movedAt >= 1000) {
        movedAt = now;
        tell(false);
      }
    }, { capture: true, passive: true });
    for (const type of ['pointerup', 'pointercancel'])
      addEventListener(type, e => (down.delete(e.pointerId), tell(false)), { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => document.hidden && down.size && (down.clear(), tell(false)));
  }
  delete window.__kbRestore;
  const plain = v => v && typeof v === 'object' && !Array.isArray(v);
  const fits = (def, val) =>
    typeof def === typeof val && (typeof val !== 'number' || Number.isFinite(val)) && (typeof val !== 'string' || val.length < 2000);
  function fit(def, val) {
    if (plain(def)) {
      const out = {};
      for (const k of Object.keys(def)) out[k] = fit(def[k], plain(val) ? val[k] : undefined);
      return out;
    }
    if (Array.isArray(def)) {
      if (!Array.isArray(val) || val.length > 500) return def;
      const sample = def[0];
      // With an empty list to start from: simple values, or flat objects of them (like the things
      // the kid placed, { x, y, kind }).
      const simple = v => ['number', 'string', 'boolean'].includes(typeof v) && fits(v, v);
      const flat = v => simple(v) || (plain(v) && Object.values(v).every(simple));
      const ok = val.every(v => (sample === undefined ? flat(v) : fits(sample, v)));
      return ok ? val.slice() : def;
    }
    return val !== undefined && fits(def, val) ? val : def;
  }
  let kept = null;
  const copy = v => {
    try {
      return JSON.parse(JSON.stringify(v));
    } catch {
      return null;
    }
  };
  window.KB = {
    keep(defaults = {}) {
      kept = fit(plain(defaults) ? defaults : {}, saved);
      return kept;
    },
    get restored() {
      return saved != null;
    },
    get current() {
      return kept;
    },
  };
  setInterval(() => kept && post({ type: 'keep', keep: copy(kept) }), 2000);

  // An element's own background color, or the first color of its background gradient.
  function backgroundOf(el) {
    if (!el) return '';
    const st = getComputedStyle(el);
    if (!/^(transparent|rgba\(0, 0, 0, 0\))$/.test(st.backgroundColor)) return st.backgroundColor;
    return /rgba?\([^)]*\)|#[0-9a-f]{3,8}/i.exec(st.backgroundImage || '')?.[0] || '';
  }

  // The page as the kid sees it, as a small JPEG (at most 640 wide), plus whether it's all one
  // color. Called right after a frame is drawn: that's when WebGL canvases still hold their
  // picture, so every canvas's picture and a copy of the page's elements are taken straight away.
  // The elements are drawn from that copy as an SVG picture, which the browser paints without
  // running anything in it. A canvas that covers what's behind it (a game's whole picture) goes
  // under the elements; a see-through one (sparkles over a page) goes on top.
  async function snapshot() {
    const vw = innerWidth;
    const vh = innerHeight;
    if (!vw || !vh) return null;
    const w = Math.round(Math.min(640, vw));
    const h = Math.round((vh * w) / vw);
    const k = w / vw;
    const layers = [...document.querySelectorAll('canvas')]
      .map(c => ({ c, r: c.getBoundingClientRect() }))
      .filter(l => l.c.width && l.c.height && l.r.width > 0 && l.r.height > 0)
      .map(l => ({ r: l.r, bitmap: createImageBitmap(l.c).catch(() => null) }));
    const page = document.documentElement.cloneNode(true);
    const biggest = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    const behind = backgroundOf(biggest) || backgroundOf(document.body) || backgroundOf(document.documentElement) || '#ffffff';

    const mkCanvas = (cw, ch) => {
      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      return c;
    };
    const shot = mkCanvas(w, h);
    const g = shot.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'medium';
    // See-through parts show the page's background: paint that first, or they come out black
    // and the overwatch thinks the screen is dark.
    g.fillStyle = behind;
    g.fillRect(0, 0, w, h);
    const pictures = [];
    const probe8 = mkCanvas(8, 8).getContext('2d', { willReadFrequently: true });
    for (const l of layers) {
      const bitmap = await l.bitmap;
      if (!bitmap) continue;
      probe8.clearRect(0, 0, 8, 8);
      probe8.drawImage(bitmap, 0, 0, 8, 8);
      const px = probe8.getImageData(0, 0, 8, 8).data;
      let alpha = 0;
      for (let i = 3; i < px.length; i += 4) alpha += px[i];
      pictures.push({ r: l.r, bitmap, under: alpha > 64 * 230 });
    }
    const put = p => {
      g.drawImage(p.bitmap, p.r.left * k, p.r.top * k, p.r.width * k, p.r.height * k);
      p.bitmap.close();
    };
    pictures.filter(p => p.under).forEach(put);
    try {
      page.querySelectorAll('script').forEach(el => el.remove());
      page.querySelectorAll('canvas').forEach(el => (el.style.visibility = 'hidden'));
      if (pictures.some(p => p.under)) for (const el of [page, page.querySelector('body')]) if (el) el.style.background = 'transparent';
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}"><foreignObject width="100%" height="100%">${new XMLSerializer().serializeToString(page)}</foreignObject></svg>`;
      const img = new Image();
      // A data: URL: in the sandbox, a blob: picture would make the snapshot unreadable.
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      await img.decode();
      g.drawImage(img, 0, 0, w, h);
    } catch {
      // The canvases alone, then.
    }
    pictures.filter(p => !p.under).forEach(put);
    const tiny = mkCanvas(24, 16).getContext('2d', { willReadFrequently: true });
    tiny.drawImage(shot, 0, 0, 24, 16);
    const px = tiny.getImageData(0, 0, 24, 16).data;
    // (toDataURL on a software 2D canvas avoids an Android WebView hang in OffscreenCanvas.convertToBlob
    // seen on Phaser 4 WebGL scenes - measured 18 ms vs >2.5 s timeout.)
    const url = shot.toDataURL('image/jpeg', 0.75);
    return { url, blank: px.every((v, i) => v === px[i % 4]) };
  }

  // Briefly watch 2D/WebGL draw calls during the tail of inspect() only (zero overhead during
  // normal play AND zero observer overhead during FPS counting), so polishers see the real cause.
  function startDrawProbe() {
    const c = { fill: 0, stroke: 0, dashed: 0, rect: 0, img: 0, text: 0, clip: 0, grad: 0, shadow: 0, filter: 0, gl: 0, fbo: 0 };
    const restore = [];
    let restored = false;
    const patch = (proto, name, fn) => {
      if (!proto || typeof proto[name] !== 'function') return;
      const orig = proto[name];
      const wrapped = function () {
        if (!restored) fn.apply(this, arguments);
        return orig.apply(this, arguments);
      };
      proto[name] = wrapped;
      restore.push(() => {
        if (proto[name] === wrapped) proto[name] = orig;
      });
    };
    const P = window.CanvasRenderingContext2D?.prototype;
    if (P) {
      const checkFx = ctx => {
        if (ctx.shadowBlur > 0) c.shadow++;
        if (ctx.filter && ctx.filter !== 'none') c.filter++;
      };
      patch(P, 'fill', function () { c.fill++; checkFx(this); });
      patch(P, 'stroke', function () { c.stroke++; if (this.getLineDash?.().length) c.dashed++; checkFx(this); });
      patch(P, 'fillRect', function () { c.rect++; checkFx(this); });
      patch(P, 'strokeRect', function () { c.rect++; if (this.getLineDash?.().length) c.dashed++; checkFx(this); });
      patch(P, 'drawImage', function () { c.img++; checkFx(this); });
      patch(P, 'fillText', function () { c.text++; checkFx(this); });
      patch(P, 'strokeText', function () { c.text++; checkFx(this); });
      patch(P, 'clip', function () { c.clip++; });
      patch(P, 'createLinearGradient', function () { c.grad++; });
      patch(P, 'createRadialGradient', function () { c.grad++; });
    }
    for (const GL of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!GL) continue;
      for (const m of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
        patch(GL, m, () => { c.gl++; });
      }
      patch(GL, 'bindFramebuffer', function (_target, fb) { if (fb) c.fbo++; });
    }
    return frames => {
      if (!restored) {
        restored = true;
        for (let i = restore.length - 1; i >= 0; i--) restore[i]();
      }
      if (!frames) return '';
      const pf = n => Math.round(n / frames);
      const total2d = pf(c.fill + c.stroke + c.rect + c.img + c.text);
      const parts = [];
      if (total2d > 0) {
        const detail = [
          pf(c.fill) && `${pf(c.fill)} fill`,
          pf(c.stroke) && `${pf(c.stroke)} stroke`,
          pf(c.dashed) && `${pf(c.dashed)} dashed`,
          pf(c.rect) && `${pf(c.rect)} rect`,
          pf(c.img) && `${pf(c.img)} drawImage`,
          pf(c.text) && `${pf(c.text)} text`,
          pf(c.clip) && `${pf(c.clip)} clip`,
          pf(c.grad) && `${pf(c.grad)} new gradients`,
          pf(c.shadow) && `${pf(c.shadow)} shadowBlur`,
          pf(c.filter) && `${pf(c.filter)} ctx.filter`,
        ].filter(Boolean);
        parts.push(detail.length ? `~${total2d} 2D draws/frame (${detail.join(', ')})` : `~${total2d} 2D draws/frame`);
      }
      const fbo = pf(c.fbo);
      if (pf(c.gl) > 0) parts.push(`~${pf(c.gl)} WebGL draws/frame${fbo ? ` (${fbo} shadow/FBO ${fbo === 1 ? 'pass' : 'passes'})` : ''}`);
      return parts.join('; ');
    };
  }

  // ---- A look at how the page is running, for the checker and the overwatch: frame rate,
  // per-frame drawing counts, errors, kept values, and a small screenshot. If the screenshot takes
  // more than 2 s (a page that's very slow to paint), the report goes without it rather than not at all.
  let inspecting = null;
  let inspected = false;
  let warmupTimer = null;
  function inspect() {
    if (inspecting) return inspecting;
    inspected = true;
    clearTimeout(warmupTimer);
    let fpsFrames = 0;
    let fpsElapsed = 0;
    let probeFrames = 0;
    let finishProbe = null;
    let wasHidden = document.hidden;
    const onVis = () => { if (document.hidden) wasHidden = true; };
    document.addEventListener('visibilitychange', onVis);
    const t0 = performance.now();
    inspecting = new Promise(done => {
      let settled = false;
      const finish = (now, timedOut = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(safety);
        document.removeEventListener('visibilitychange', onVis);
        const draw = finishProbe ? finishProbe(probeFrames) : '';
        const measuredMs = fpsElapsed || Math.max(1, now - t0);
        const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
        const out = {
          fps: !timedOut && fpsFrames && !wasHidden && !document.hidden ? Math.round((fpsFrames * 1000) / measuredMs) : null,
          idleSec: Math.round((now - lastInput) / 1000),
          errors: errors.slice(),
          keep: copy(kept),
          elements: document.getElementsByTagName('*').length,
          text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
          canvas: canvas ? `${canvas.width}x${canvas.height}` : '',
          ...(draw && { draw }),
        };
        if (document.hidden) return done(out);
        Promise.race([snapshot(), new Promise(r => setTimeout(r, timedOut ? 1000 : 2000))])
          .then(shot => {
            if (!shot) return;
            out.screenshot = shot.url;
            out.blank = shot.blank;
          })
          .catch(() => {})
          .then(() => done(out));
      };
      // Ensure prototype wrappers are always restored even if rAF pauses (e.g. tab hidden).
      const safety = setTimeout(() => finish(performance.now(), true), 2500);
      // Measure FPS first for 750 ms with zero prototype wrappers, then probe draws for ~250 ms.
      const tick = now => {
        if (settled) return;
        if (!finishProbe) {
          fpsFrames++;
          if (now - t0 >= 750) {
            fpsElapsed = Math.max(1, now - t0);
            finishProbe = startDrawProbe();
          }
          return requestAnimationFrame(tick);
        }
        probeFrames++;
        if (now - t0 < 1000 || probeFrames < 4) return requestAnimationFrame(tick);
        finish(now, false);
      };
      requestAnimationFrame(tick);
    }).finally(() => (inspecting = null));
    return inspecting;
  }

  // Space and Enter belong to the app (talk / type), so the page never sees them.
  const appKey = e =>
    e.code === 'Space' || e.key === ' ' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Escape' ||
    ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyP');
  const forward = e => {
    // Browser shortcuts aren't for kids (F1 opens Chrome's help page over the whole app, Ctrl+P
    // prints, Alt+Left goes back...). The page still sees the keys; the browser doesn't act on them.
    if (/^F\d+$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey) e.preventDefault();
    if (!appKey(e)) return;
    if (e.code !== 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    post({ type: 'key', event: e.type, code: e.key === ' ' ? 'Space' : e.code, repeat: e.repeat, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey });
  };
  addEventListener('keydown', forward, true);
  addEventListener('keyup', forward, true);

  // Sharp screens (2x) make canvas and 3D pages draw four times the pixels. Pages that size
  // themselves by devicePixelRatio get at most 1.5x: a little softer, a lot smoother.
  // (The tablet may ask for fewer still while frames are being missed - see `sharpness` in app.js:
  // the page then sizes its canvases smaller, its layout untouched, and the stage scales them up.)
  const realRatio = window.devicePixelRatio || 1;
  let density = window.__kbDensity || 1;
  try {
    Object.defineProperty(window, 'devicePixelRatio', { get: () => Math.min(realRatio, 1.5) * density, configurable: true });
  } catch {}

  // Track the page's sound so the app can hush it while the kid is talking.
  const contexts = [];
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC) {
    class TrackedAudioContext extends AC {
      constructor(...args) {
        super(...args);
        contexts.push(this);
        if (trial) {
          this.suspend();
          this.resume = () => Promise.resolve();
        }
      }
    }
    window.AudioContext = window.webkitAudioContext = TrackedAudioContext;
  }

  if (trial && window.HTMLMediaElement) HTMLMediaElement.prototype.play = () => Promise.resolve();
  // ... nor take the keyboard from the creation on stage (Phaser focuses its window when it starts).
  if (trial) {
    window.focus = () => {};
    if (window.HTMLElement) HTMLElement.prototype.focus = () => {};
  }

  // How smoothly the page is running, every second, for the tablet's adaptive sharpness (see
  // `sharpness` in app.js): it draws the page a little softer while frames are being missed.
  if (!trial) {
    let n = 0, t0 = performance.now();
    const tick = now => {
      n++;
      if (now - t0 >= 1000) {
        post({ type: 'rate', fps: Math.round((n * 1000) / (now - t0)) });
        n = 0;
        t0 = now;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  addEventListener('message', e => {
    const d = e.data;
    if (e.source !== parent || !d?.kidbuild) return;
    if (d.type === 'mute') contexts.forEach(c => c.state === 'running' && c.suspend());
    if (d.type === 'unmute') contexts.forEach(c => c.state === 'suspended' && c.resume());
    if (d.type === 'keep?') post({ type: 'keep', keep: copy(kept), id: d.id });
    if (d.type === 'inspect?') inspect().then(r => post({ type: 'inspect', report: r, id: d.id }));
    // A peek (the builder's, before a new version is shown): the picture as it is after two more
    // frames and the errors so far - no counting frames, the kid is waiting.
    if (d.type === 'peek?') {
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          Promise.race([snapshot(), new Promise(r => setTimeout(r, 1500))])
            .catch(() => null)
            .then(shot => post({ type: 'peek', id: d.id, screenshot: shot?.url || '', blank: Boolean(shot?.blank), errors: errors.slice() })),
        ),
      );
    }
    if (d.type === 'density' && d.ratio > 0 && d.ratio !== density) {
      density = d.ratio;
      dispatchEvent(new Event('resize')); // (pages size their canvases on resize)
    }
    if (d.type === 'fps?') {
      // Count animation frames for a second (shown in the grown-up panel).
      let frames = 0;
      const t0 = performance.now();
      const tick = now => {
        frames++;
        if (now - t0 < 1000) requestAnimationFrame(tick);
        else post({ type: 'fps', fps: Math.round((frames * 1000) / (now - t0)) });
      };
      requestAnimationFrame(tick);
    }
    if (d.type === 'key') {
      const ev = new KeyboardEvent(d.event, { key: d.key, code: d.code, bubbles: true, cancelable: true });
      (document.activeElement || document.body || document).dispatchEvent(ev);
    }
  });

  // Storage throws in a sandboxed frame; hand the page a forgetful stand-in instead.
  const memoryStorage = () => {
    const m = new Map();
    return {
      getItem: k => (m.has(String(k)) ? m.get(String(k)) : null),
      setItem: (k, v) => m.set(String(k), String(v)),
      removeItem: k => m.delete(String(k)),
      clear: () => m.clear(),
      key: i => [...m.keys()][i] ?? null,
      get length() {
        return m.size;
      },
    };
  };
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      window[name].length;
    } catch {
      try {
        Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
      } catch {}
    }
  }

  addEventListener('contextmenu', e => e.preventDefault());
  addEventListener('wheel', e => e.ctrlKey && e.preventDefault(), { passive: false });
  addEventListener('load', () => post({ type: 'loaded' }));

  // Warm up the screenshot machinery with a tiny practice shot soon after the page starts: the
  // first real one would otherwise make the game stutter for a moment when the overwatch looks.
  addEventListener('load', () => {
    if (trial || inspected || inspecting) return;
    warmupTimer = setTimeout(() => requestAnimationFrame(() => {
      const canvas = document.querySelector('canvas');
      if (!canvas?.width) return;
      createImageBitmap(canvas, { resizeWidth: 4, resizeHeight: 4 })
        .then(bitmap => {
          const practice = document.createElement('canvas');
          practice.width = practice.height = 4;
          const pg = practice.getContext('2d', { willReadFrequently: true });
          pg.drawImage(bitmap, 0, 0);
          bitmap.close();
          pg.getImageData(0, 0, 1, 1);
          practice.toDataURL('image/jpeg', 0.75);
        })
        .catch(() => {});
    }), 800);
  });
})();
