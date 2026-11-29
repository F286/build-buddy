// Tablets: lets Android tablets on the home Wi-Fi use Build Buddy, with this computer doing the
// thinking, listening and talking. Off unless started with --tablets (or "tablets": true in
// config.json).
//
// The tablet app (android/) shows the very same page in a full-screen web view. Microphones only
// work on secure pages, and the server only answers to its own name, so the page on the tablet
// is opened at http://127.0.0.1:<port> and the app carries each connection across the Wi-Fi to
// this door. A connection first says "KIDBUILD <key>\n"; with the right key it's handed to the
// app's own web server just as if it came from this computer (marked as a tablet's), and with
// the wrong one it's closed. The key is made once and kept in data/tablet-key.txt: a grown-up
// types it into each tablet once. (Anyone else on the Wi-Fi gets nothing without it.)
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DATA } from './config.mjs';

const KEY_FILE = path.join(DATA, 'tablet-key.txt');

export function tabletKey() {
  try {
    const k = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (/^[a-z0-9]{6,}$/.test(k)) return k;
  } catch {}
  // Easy to type on a tablet: 8 lowercase letters and digits, without look-alikes.
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const k = Array.from(crypto.randomBytes(8), b => abc[b % abc.length]).join('');
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(KEY_FILE, k + '\n', { mode: 0o600 });
  return k;
}

// This computer's addresses on the local network, for the grown-up to type into the tablet.
export function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(a => a && a.family === 'IPv4' && !a.internal)
    .map(a => a.address);
}

const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Open the door on `doorPort` and hand good connections to `httpServer`.
export function openDoor(httpServer, doorPort) {
  const key = tabletKey();
  const door = net.createServer(sock => {
    sock.setNoDelay(true);
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => sock.destroy(), 5000);
    const onData = chunk => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(10);
      if (nl < 0) return head.length > 200 && sock.destroy();
      sock.off('data', onData);
      clearTimeout(timer);
      const m = /^KIDBUILD ([a-z0-9]+)\r?$/.exec(head.subarray(0, nl).toString('latin1'));
      if (!m || !safeEqual(m[1], key)) return sock.end('NO\n');
      sock.pause();
      sock.tablet = true; // (requests on it can't quit the app on this computer)
      httpServer.emit('connection', sock);
      const rest = head.subarray(nl + 1);
      if (rest.length) sock.unshift(rest);
      sock.resume();
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });
  door.on('error', err => console.error(`tablets: can't open port ${doorPort} (${err.code || err.message})`));
  door.listen(doorPort, '0.0.0.0', () => {
    const where = lanAddresses();
    console.log(`  tablets: open on port ${doorPort} - in the tablet app type  ${where[0] || "this computer's address"}  and the key  ${key}`);
    if (where.length > 1) console.log(`           (this computer is also at ${where.slice(1).join(', ')})`);
  });
  return door;
}
