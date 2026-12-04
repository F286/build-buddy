import test from 'node:test';
import assert from 'node:assert/strict';
import { config, choppyBelow, perfNote, buildNote, deviceNote } from './config.mjs';
import { run, giveUp, carryOn, isQuitting } from './bins.mjs';
import { kitCode } from './kit.mjs';
import { voiceSystem } from './team.mjs';
import { buddyIntro, warmAgy } from './ai.mjs';
import * as speech from './speech.mjs';

test('perfNote includes per-frame draw breakdown and tablet-specific 60fps guidance only below 56 fps', () => {
  const prev = config().touchOnly;
  try {
    config().touchOnly = true;
    assert.equal(choppyBelow(), 56);
    const fast = perfNote({ fps: 60, draw: '~18 2D draws/frame (9 fill, 9 drawImage)' });
    assert.match(fast, /Drawing: ~18 2D draws\/frame/);
    assert.doesNotMatch(fast, /below 60 fps/);

    const slow = perfNote({ fps: 52, draw: '~404 2D draws/frame (227 fill, 98 dashed, 24 clip)' });
    assert.match(slow, /Drawing: ~404 2D draws\/frame/);
    assert.match(slow, /below 60 fps/);
    assert.match(slow, /offscreen canvases\/sprites/);
    assert.match(slow, /Do NOT just shrink canvas resolution/);

    const slow3d = perfNote({ fps: 42, draw: '~65 WebGL draws/frame (2 shadow/FBO passes)' });
    assert.match(slow3d, /Drawing: ~65 WebGL draws\/frame \(2 shadow\/FBO passes\)/);
    assert.match(slow3d, /renderer\.shadowMap/);
    assert.match(slow3d, /InstancedMesh/);
    assert.match(slow3d, /Phaser/);
    assert.doesNotMatch(slow3d, /setLineDash/);

    // Desktop threshold stays at 30 fps
    config().touchOnly = false;
    assert.equal(choppyBelow(), 30);
    const desktop52 = perfNote({ fps: 52, draw: '~200 2D draws/frame' });
    assert.match(desktop52, /Drawing: ~200 2D draws\/frame/);
    assert.doesNotMatch(desktop52, /lighter/);
    const desktop20 = perfNote({ fps: 20 });
    assert.match(desktop20, /lighter/);
  } finally {
    config().touchOnly = prev;
  }
});

test('buildNote includes tablet GPU rules while deviceNote stays concise for voice', () => {
  const prev = config().touchOnly;
  try {
    config().touchOnly = true;
    assert.match(buildNote(), /setLineDash/);
    assert.match(buildNote(), /clip\(\)/);
    assert.match(buildNote(), /InstancedMesh/);
    assert.doesNotMatch(deviceNote(), /setLineDash/);
  } finally {
    config().touchOnly = prev;
  }
});

test('giveUp cancels in-flight build runs without killing or blocking speech runs', async () => {
  const buildRun = run(process.execPath, ['-e', 'setTimeout(() => console.log("late"), 5000)'], { timeoutSec: 10, build: true });
  const speechRun = run(process.execPath, ['-e', 'setTimeout(() => console.log("ok"), 120)'], { timeoutSec: 10, build: false });
  await new Promise(r => setTimeout(r, 30));
  giveUp();
  assert.equal(isQuitting(), true);
  // While givingUp is active, a new speech tool (build: false) still runs, while a new build fails immediately.
  const speechWhileGivingUp = run(process.execPath, ['-e', 'console.log("tts-ok")'], { timeoutSec: 10, build: false });
  await assert.rejects(() => run(process.execPath, ['-e', 'console.log("no")'], { timeoutSec: 10, build: true }), /quitting/);
  await assert.rejects(() => buildRun);
  assert.equal((await speechRun).trim(), 'ok');
  assert.equal((await speechWhileGivingUp).trim(), 'tts-ok');
  carryOn();
  assert.equal(isQuitting(), false);
});

test('3D kit updates renderer pixelRatio inside resize handler and releases lost pointer capture', () => {
  const code = kitCode('3d');
  assert.match(code, /const kitFit = \(\) => \{[^}]*renderer\.setPixelRatio\(Math\.min\(devicePixelRatio, 1\.5\)\)/);
  assert.match(code, /lostpointercapture/);
});

test('speech.stop is exported and warmAgy returns 0 when team.warm is false without warmVoice', () => {
  assert.equal(typeof speech.stop, 'function');
  const prevWarm = config().team.warm;
  const prevWarmVoice = config().team.warmVoice;
  try {
    config().team.warm = false;
    config().team.warmVoice = false;
    assert.deepEqual(warmAgy(), { warm: 0 });
  } finally {
    config().team.warm = prevWarm;
    config().team.warmVoice = prevWarmVoice;
  }
});

test('voiceSystem and buddyIntro include toddler speech-to-text decoding examples and correction rule', () => {
  for (const text of [voiceSystem(), buddyIntro()]) {
    assert.match(text, /walket/);
    assert.match(text, /cloudwash/);
    assert.match(text, /dinner store/);
    assert.match(text, /sieve it/);
  }
  assert.match(buddyIntro(), /ALWAYS update or rebuild/);
});
