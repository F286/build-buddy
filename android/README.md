# Build Buddy on Android tablets

**Two ways to run it** (picked in the app's grown-up setup):
- **On this tablet** (new): the whole Build Buddy runs on the tablet - only the internet and a
  Claude subscription are needed, no computer. See *Running on the tablet by itself* below.
- **With the home computer**: the computer does the work over the Wi-Fi (the rest of this file).

The tablet app is the same Build Buddy, full screen on the tablet. Your computer still does the
thinking, listening and talking: the AI subscriptions, speech recognition and the voice stay
on the computer, and the tablet works like a touch screen connected to it over the home Wi-Fi.
It was made for the **Amazon Fire HD 8 Kids (2024)**, which runs Fire OS 8 (Android 11). It
should work on any Android 8 or newer tablet whose Android System WebView is version 89 or newer.

## 1. On the computer

```sh
./start.sh --tablets            # or put "tablets": true in config.json
```

It prints a line like this:

```
  tablets: open on port 4322 - in the tablet app type  192.168.1.20  and the key  xjfnr5db
```

**Firewall:** if the computer runs a firewall (this one runs ufw, which blocks incoming
connections), let the home network reach the tablet port once:

```sh
sudo ufw allow from 10.0.0.0/24 to any port 4322 proto tcp   # use your home network's range
```

The key is made once and kept in `data/tablet-key.txt`. Delete that file to make a new key; then
every tablet needs the new one. Anyone on the Wi-Fi without the key gets nothing. Leave the
computer awake while the kids play.

## 2. Build the app (once)

```sh
ANDROID_SDK=~/Android-sdk android/build.sh   # → android/build/BuildBuddy.apk
```

You need JDK 17, `platforms/android-30/android.jar`, build-tools' `lib/d8.jar` and
`lib/apksigner.jar`, `aapt2` and `zipalign` for your CPU, plus `rsvg-convert`. Gradle isn't used.
Look at the top of `build.sh` for the variables that point to each one. The app is signed with
`android/buildbuddy.keystore`, which is made on the first build and isn't kept in git. Keep that
file: a new build installs over the old one only when it's signed with the same keystore.

## 3. Put it on a Fire Kids tablet

The Kids tablet has a parent profile, which is a normal Fire tablet, and the child profiles.

1. In the **parent profile**, open Settings → Device Options → About Fire Tablet and tap the
   serial number 7 times. Developer options appear.
2. Settings → Device Options → Developer Options: turn on **USB debugging**.
3. Connect the tablet to the computer with USB and allow it on the tablet. Then run:
   `adb install -r android/build/BuildBuddy.apk`
   Without USB, copy the APK to the tablet, open it with the Files app, and allow "unknown
   sources" for Files when the tablet asks.
4. Open **Build Buddy** in the parent profile. Type the computer's address and the key,
   tap *Start Build Buddy*, and allow the microphone.

**Child profiles:** Amazon generally doesn't let apps installed this way into Amazon Kids child
profiles. Only Appstore apps can be shared there, and the workarounds people describe online
are unreliable. The dependable setup is to let the kids use Build Buddy in the **parent
profile**, which is a normal Fire tablet. Lock it down there:
- Set a lock-screen PIN, so the tablet starts locked.
- Turn on screen pinning, if your Fire OS version has it. Look for "Screen pinning" or
  "App pinning" in Settings → Security & Privacy. Then pin Build Buddy so the kids can't
  leave it. Unpinning needs the PIN.
- Build Buddy already runs full screen, keeps the screen on, and ignores the Back button.

**Two tablets** use the one Build Buddy on the computer and see the same creation. That's like
two kids sharing one computer: what one asks for changes what both see. Running a separate
Build Buddy for each child (each with its own folder and port) isn't set up yet.

## Using it on the tablet

- **Talking:** hold the big microphone button, which does what the space bar does on the
  computer. The kids tap and drag creations, as they would with a mouse.
- **Grown-up panel** (Ctrl+Shift+P on the computer): tap the **top-left corner 5 times quickly**.
  On a tablet, *Quit* closes the tablet app and leaves Build Buddy running on the computer.
- **Change computer or key:** tap the **top-right corner 10 times quickly**.
- **Back** closes whatever is open over the creation, the same as Escape. It never leaves the app.
- If the computer is asleep, or Build Buddy isn't running, the tablet says *Waking up Build Buddy…*
  and keeps trying.

## Trying it without a tablet

On this computer, an Android VM (Google's Cuttlefish, under KVM) stands in for a tablet. See
`~/Android-vm/README.md` for how it was set up. With Build Buddy running (`./start.sh --tablets`):

```sh
android/emulator.sh     # starts the VM if needed, installs the app, connects it and opens it
```

You can watch and use it at https://localhost:8443 (accept the self-signed certificate). The VM's
microphone hears nothing, so test talking on a real tablet, or type with Enter in the grown-up
way.

## How it works

Browsers allow a microphone only on secure pages, and Build Buddy only answers to its own name.
For both reasons, the tablet's web view opens the page at `http://127.0.0.1:4321`, on the tablet
itself. A small relay in the app carries each connection to the computer's tablet door, on its
port plus 1. The relay sends the key first. The door (`server/tablets.mjs`) checks the key and
hands the connection to Build Buddy's own web server, as if it came from the computer. For that
reason, everything on the tablet works exactly as it does on the computer.

## Running on the tablet by itself

The app carries a small Linux (proot, from Termux), Node, this Build Buddy, Parakeet (listening)
and Piper (Sparky's voice), packed by `android/runtime.sh` into the app (~720 MB APK). On first
start it unpacks (about a minute) and downloads Anthropic's own Claude Code (npm
`@anthropic-ai/claude-code-linux-arm64`, checked against npm's checksum).

1. Build: `android/runtime.sh && android/build.sh`, then `adb install -r android/build/BuildBuddy.apk`.
2. On any computer with Claude Code: `claude setup-token`. In the app's setup pick *On this tablet*
   and paste the token (it lasts a year).
3. Optional, Gemini: tap *Sign in to Google for Gemini*. The app downloads Google's agy (checked
   against Google's checksum) and opens Google's sign-in in the browser: sign in, copy the code
   Google shows, come back - the app picks the code up. agy waits only about a minute, so sign in
   to Google in the browser beforehand. Then pick the brains in the grown-up panel.
4. Sparky's voice: the tablet's own Amazon voice (Ivona). A Fire comes with no English voice
   installed: Settings → Accessibility → Text-to-Speech → Download Additional Voices →
   *English (United States) Salli* (the nearest to the computer's Kokoro af_heart). Then pick
   *Salli* under Talking → Voice in the grown-up panel and tap *Hear it*. Without a voice installed
   Sparky is silent (the words still show); *Fast voice (Piper)* works with nothing to download.

What it's like on a Fire HD 8 (2024) (6 slow cores, 3 GB): hearing a kid ~2 s, each sentence of
Sparky's ~1 s, something new ~50-60 s, a change ~10-15 s (Claude, team way). Kokoro, the
computer's voice, is ~6x too slow here, so the tablet speaks with Amazon's own voice (instant and
natural; the app plays it, `tts: "tablet"`). Piper's LibriTTS-R speaker 810 (of 909 Piper voices,
the closest voice print to af_heart) is still there as *Fast voice (Piper)*.

Where things are (`/data/data/app.buildbuddy/files`):
- `rt/` the runtime from the app (replaced whole on an update; unpacked beside, then swapped);
- `keep/` what survives updates: `data/` (the creations), `claude/`, `agy/`, `home/` (sign-ins),
  `config.json` (grown-up panel settings; the tablet's own defaults are `config.base.json`, from
  `android/tablet-config.json`);
- `server.log`.

The server runs in a foreground service, restarts by itself if it stops, keeps the Claude sign-in
across restarts, and stops 20 minutes after the app is left. Only the app's own web view can use
it (a per-install secret cookie). The app is built debuggable, so `adb shell run-as app.buildbuddy`
can read the log and data over USB.
