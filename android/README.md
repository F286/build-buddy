# Build Buddy on Android tablets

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
4. Open **Build Buddy** in the parent profile once. Type the computer's address and the key,
   tap *Start Build Buddy*, and allow the microphone.
5. In the Amazon Parent Dashboard (or Settings → Profiles & Family Library → the child →
   Add Content → Apps), **share Build Buddy with each child profile**.

The second tablet works the same way with the same key. Both tablets use the one Build Buddy on
the computer, so they see the same creation and take turns talking, just as two kids would at
one computer.

## Using it on the tablet

- **Talking:** hold the big microphone button, which does what the space bar does on the
  computer. The kids tap and drag creations, as they would with a mouse.
- **Grown-up panel** (Ctrl+Shift+P on the computer): tap the **top-left corner 5 times quickly**.
  On a tablet, *Quit* closes the tablet app and leaves Build Buddy running on the computer.
- **Change computer or key:** tap the **top-right corner 5 times quickly**.
- **Back** closes whatever is open over the creation, the same as Escape. It never leaves the app.
- If the computer is asleep, or Build Buddy isn't running, the tablet says *Waking up Build Buddy…*
  and keeps trying.

## How it works

Browsers allow a microphone only on secure pages, and Build Buddy only answers to its own name.
For both reasons, the tablet's web view opens the page at `http://127.0.0.1:4321`, on the tablet
itself. A small relay in the app carries each connection to the computer's tablet door, on its
port plus 1. The relay sends the key first. The door (`server/tablets.mjs`) checks the key and
hands the connection to Build Buddy's own web server, as if it came from the computer. For that
reason, everything on the tablet works exactly as it does on the computer.
