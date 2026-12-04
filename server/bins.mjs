// Find helper programs even when the app is started from a desktop shortcut or autostart,
// where PATH is often missing ~/.local/bin, mise, Homebrew, etc.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config, resolvePath, tellInstalled } from './config.mjs';

function isExecutable(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBin(name, configured, extraDirs = []) {
  if (configured) {
    const p = resolvePath(configured);
    return isExecutable(p) ? p : null;
  }
  const home = os.homedir();
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  const dirs = [
    ...extraDirs,
    ...(process.env.PATH || '').split(path.delimiter),
    path.join(home, '.local/bin'),
    path.join(home, `.local/share/mise/installs/${name}/latest`),
    path.join(home, `.local/share/mise/installs/${name}/latest/bin`),
    path.join(home, '.local/share/mise/shims'),
    path.join(home, '.npm-global/bin'),
    path.join(home, '.bun/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
  for (const d of dirs) {
    for (const n of names) {
      const f = path.join(d, n);
      if (d && isExecutable(f)) return f;
    }
  }
  return null;
}

// Is this brain installed (its program found, or a command set)?
export function installed(name) {
  const c = config();
  if (name === 'command') return Boolean(c.command?.cmd);
  if (name === 'claude' || name === 'codex' || name === 'agy') return Boolean(findBin(name, c[name]?.bin));
  return false;
}
tellInstalled(installed); // (config().backends puts the first installed brain first)

// The brain that leads: the first one in `backends` that's installed. Claude leads by default, with its
// own ways of building (team, agent, solo); without it, the next one does, the classic way.
export function leadBrain() {
  const c = config();
  return c.backends.find(installed) || c.backends[0];
}

// Run a program, feed `input` on stdin, stream stdout chunks to onStdout, and resolve with
// everything it printed. Rejects on a non-zero exit, a timeout, or an abort.
const runs = new Set(); // { child, build } programs run() started that are still running

// Build Buddy is quitting: they stop now, and no program is started from then on (the brains' own
// starters ask isQuitting() too), so no other brain takes over from the ones stopped.
let quitting = false;
// (Also while a build that took far too long or was left with New is given up - giveUp() - so that
// no other brain takes over from the ones stopped, until carryOn(). Speech tools keep running.)
let givingUp = false;
export const isQuitting = () => quitting || givingUp;
export function stopRuns() {
  quitting = true;
  for (const r of runs) r.child.kill('SIGKILL');
  runs.clear();
}
export function giveUp() {
  givingUp = true;
  for (const r of [...runs]) {
    if (!r.build) continue;
    r.child.kill('SIGKILL');
    runs.delete(r);
  }
}
export const carryOn = () => (givingUp = false);

// On the tablet (speech kept loaded) building gives way to hearing and answering the kid: with the
// processor busy, hearing took 3.5 s this way instead of 5. The programs it starts inherit it.
export function giveWay(child) {
  if (!config().speech?.resident || !child.pid) return;
  try { os.setPriority(child.pid, 15); } catch {}
}

export function run(bin, args, { input = '', cwd, env, timeoutSec = 120, onStdout, build = true } = {}) {
  return new Promise((resolve, reject) => {
    if (quitting || (build && givingUp)) return reject(new Error('Build Buddy is quitting'));
    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.cmd$/i.test(bin),
    });
    const entry = { child, build };
    runs.add(entry);
    if (/^(claude|agy|codex)/.test(path.basename(bin))) giveWay(child);
    child.on('close', () => runs.delete(entry));
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${path.basename(bin)} took longer than ${timeoutSec}s`));
    }, timeoutSec * 1000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      out += d;
      onStdout?.(d);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => (err += d));
    child.on('error', e => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(bin)} exited with ${code}: ${(err || out).trim().slice(-600)}`));
    });
    child.stdin.on('error', () => {}); // the program may exit before reading all input
    child.stdin.end(input);
  });
}
