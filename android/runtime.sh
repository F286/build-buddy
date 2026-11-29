#!/usr/bin/env bash
# Packs what Build Buddy needs to run on the tablet by itself (no computer): a tiny Linux userland
# run by proot (Termux's build), Node, this Build Buddy, and its speech engines and models
# -> build/runtime.tar.gz, which build.sh puts in the app. Claude Code itself is not packed: the
# tablet downloads Anthropic's own release (npm @anthropic-ai/claude-code-linux-arm64) on first start.
#   android/runtime.sh            (needs this ARM64 Linux computer's glibc, and network once)
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$(cd .. && pwd)
VENDOR=${VENDOR:-$ROOT/vendor}
[ -d "$VENDOR/parakeet" ] || VENDOR=$HOME/Work/kidbuild/vendor   # (a worktree has no vendor/ of its own)
NODE_VER=${NODE_VER:-v22.21.1}
CACHE=${CACHE:-$HOME/Android-sdk/runtime-cache}
OUT=build-runtime/rt
mkdir -p "$CACHE" build-runtime
rm -rf "$OUT" && mkdir -p "$OUT/bin" "$OUT/root"/{lib,usr/lib,usr/bin,etc,tmp,opt,home,bb}

fetch() { [ -s "$CACHE/$2" ] || curl -fsSL "$1" -o "$CACHE/$2"; }
T=https://packages.termux.dev/apt/termux-main/pool/main
fetch "$T/p/proot/proot_5.1.107.102_aarch64.deb" proot.deb
fetch "$T/libt/libtalloc/libtalloc_2.5.0_aarch64.deb" libtalloc.deb
fetch "$T/liba/libandroid-shmem/libandroid-shmem_0.7_aarch64.deb" libandroid-shmem.deb
fetch "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-arm64.tar.xz" node.tar.xz
X=$(mktemp -d); trap 'rm -rf "$X"' EXIT
for d in proot libtalloc libandroid-shmem; do mkdir "$X/$d" && (cd "$X/$d" && ar x "$CACHE/$d.deb" && tar xf data.tar.*); done
U=data/data/com.termux/files/usr
cp "$X/proot/$U/bin/proot" "$OUT/bin/proot"
cp "$X/proot/$U/libexec/proot/loader" "$OUT/bin/loader"
cp "$X/libtalloc/$U/lib/libtalloc.so.2.5.0" "$OUT/bin/libtalloc.so.2"
cp "$X/libandroid-shmem/$U/lib/libandroid-shmem.so" "$OUT/bin/"
for l in "$OUT"/bin/proot "$OUT"/bin/*.so*; do   # (everything proot needs must be in bin/)
  for n in $(readelf -d "$l" | sed -n 's/.*NEEDED.*\[\(.*\)\]/\1/p'); do
    case $n in libc.so|libdl.so|libm.so|liblog.so) ;; *) [ -e "$OUT/bin/$n" ] || { echo "proot needs $n"; exit 1; };; esac
  done
done

R=$OUT/root
# glibc and the C++ runtime, from this computer (Arch Linux ARM, same CPU family as the tablet).
cp -L /usr/lib/ld-linux-aarch64.so.1 "$R/lib/"
for l in libc.so.6 libm.so.6 libpthread.so.0 libdl.so.2 librt.so.1 libstdc++.so.6 libgcc_s.so.1 libresolv.so.2 libnss_dns.so.2 libnss_files.so.2 libutil.so.1; do
  [ -e /usr/lib/$l ] && cp -L /usr/lib/$l "$R/usr/lib/"
done
ln -s usr/lib "$R/lib64"
# script(1) gives a program a terminal of its own: agy will only sign in when it thinks a person
# is typing (OnTablet.startGeminiSignIn).
cp /usr/bin/script "$R/usr/bin/script"
printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' > "$R/etc/resolv.conf"
printf '127.0.0.1 localhost\n::1 localhost\n' > "$R/etc/hosts"
printf 'hosts: files dns\n' > "$R/etc/nsswitch.conf"
echo 'root:x:0:0:root:/home:/bin/sh' > "$R/etc/passwd"
echo 'root:x:0:' > "$R/etc/group"
# CA certificates for Node's own HTTPS (Claude Code carries its own).
cp -L /etc/ssl/certs/ca-certificates.crt "$R/etc/ca-certificates.crt"

tar xf "$CACHE/node.tar.xz" -C "$R/opt" && mv "$R/opt/node-$NODE_VER-linux-arm64" "$R/opt/node"
rm -rf "$R/opt/node/include" "$R/opt/node/share" "$R/opt/node/lib/node_modules/npm" "$R/opt/node/lib/node_modules/corepack"

# This Build Buddy: the server, the page, the game libraries and the speech engines.
B=$R/opt/kidbuild
mkdir -p "$B/vendor"
cp -r "$ROOT/server" "$ROOT/public" "$ROOT/package.json" "$B/"
rm -f "$B"/server/*.test.mjs
for v in three phaser matter spirv; do [ -d "$VENDOR/$v" ] && cp -r "$VENDOR/$v" "$B/vendor/"; done
mkdir -p "$B/vendor/kokoro" "$B/vendor/parakeet" "$B/vendor/piper"
cp -r "$VENDOR/kokoro/sherpa-onnx" "$B/vendor/kokoro/"
cp -r "$VENDOR/parakeet/tdt-0.6b-v2" "$B/vendor/parakeet/"
cp -r "$VENDOR/piper/piper" "$B/vendor/piper/"
cp "$VENDOR/piper/voice.onnx" "$VENDOR/piper/voice.onnx.json" "$B/vendor/piper/"
# Sparky's voice on the tablet: Kokoro (the computer's voice) is ~6x too slow for this processor, so
# Piper's LibriTTS-R voice, speaker 810 - of 909 Piper voices, the one whose voice print is closest
# to Kokoro's af_heart (speaker-embedding cosine 0.66; the usual Amy voice: 0.57).
VO=$CACHE/voices
[ -s "$VO/en_US-libritts_r-medium.onnx" ] || { mkdir -p "$VO" && H=https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/libritts_r/medium
  curl -fsSL "$H/en_US-libritts_r-medium.onnx" -o "$VO/en_US-libritts_r-medium.onnx" && curl -fsSL "$H/en_US-libritts_r-medium.onnx.json" -o "$VO/en_US-libritts_r-medium.onnx.json"; }
cp "$VO/en_US-libritts_r-medium.onnx" "$B/vendor/piper/sparky.onnx"
# (this Piper reads only one-character phoneme names; newer voice files list a few longer ones it never uses)
node -e 'const fs=require("fs"),[f,o]=process.argv.slice(1),j=JSON.parse(fs.readFileSync(f));for(const k of Object.keys(j.phoneme_id_map))if([...k].length>1)delete j.phoneme_id_map[k];fs.writeFileSync(o,JSON.stringify(j))' "$VO/en_US-libritts_r-medium.onnx.json" "$B/vendor/piper/sparky.onnx.json"
# The tablet's own settings (see android/README.md): Claude only, voice by Piper (Kokoro is too
# slow for the tablet's processor), Parakeet listening, no second "watch" run.
# Speech kept loaded (server/resident.mjs) needs sherpa-onnx's Node addon.
SN=$CACHE/sherpa-node
[ -d "$SN/node_modules/sherpa-onnx-node" ] || { mkdir -p "$SN" && (cd "$SN" && npm init -y >/dev/null && npm i sherpa-onnx-node@2.0.3 --no-audit --no-fund >/dev/null); }
mkdir -p "$B/node_modules" && cp -r "$SN/node_modules/sherpa-onnx-node" "$SN/node_modules/sherpa-onnx-linux-arm64" "$B/node_modules/"
cp tablet-config.json "$B/config.base.json"
# config.json holds the grown-up's own choices (kept across updates, see OnTablet.java); it starts
# with the kids' and buddy's names from this computer's config.json, if it has them.
echo '{}' > "$B/config.json"
LIVE=${LIVE_CONFIG:-$ROOT/config.json}; [ -f "$LIVE" ] || LIVE=$HOME/Work/kidbuild/config.json
[ -f "$LIVE" ] && node -e '
  const fs = require("fs"), [live, out] = process.argv.slice(1);
  const l = JSON.parse(fs.readFileSync(live, "utf8")), o = JSON.parse(fs.readFileSync(out, "utf8"));
  for (const k of ["kidName", "kidAge", "buddyName", "creationsButton"]) if (k in l) o[k] = l[k];
  fs.writeFileSync(out, JSON.stringify(o, null, 2) + "\n");' "$LIVE" "$B/config.json"

(cd build-runtime && tar --format=gnu --owner=0 --group=0 -cf - -C rt . | gzip -1 > runtime.tar.gz && rm -rf rt)
echo "packed $(pwd)/build-runtime/runtime.tar.gz ($(du -h build-runtime/runtime.tar.gz | cut -f1))"
