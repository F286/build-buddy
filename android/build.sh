#!/usr/bin/env bash
# Builds the Build Buddy tablet app (build/BuildBuddy.apk) without Gradle or Android Studio:
# aapt2 + javac + d8 + zipalign + apksigner. Needs a JDK 17 and an Android SDK with
# platforms/android-30 (android.jar) and build-tools (d8.jar, apksigner.jar, aapt2, zipalign).
#   ANDROID_SDK=~/Android-sdk ./build.sh
# On this ARM Linux computer: ANDROID_SDK=~/Android-sdk (see android/README.md).
set -euo pipefail
cd "$(dirname "$0")"
SDK=${ANDROID_SDK:-$HOME/Android-sdk}
JAVA_HOME=${JAVA_HOME:-$SDK/jdk}
JAR=${ANDROID_JAR:-$SDK/android-11/android.jar}
BT=${BUILD_TOOLS:-$SDK/android-14}       # d8.jar and apksigner.jar live in lib/
AAPT2=${AAPT2:-$(command -v aapt2 || echo "$SDK/tools/build-tools/aapt2")}
ZIPALIGN=${ZIPALIGN:-$(command -v zipalign || echo "$SDK/tools/build-tools/zipalign")}
J="$JAVA_HOME/bin"
rm -rf build && mkdir -p build-runtime && mkdir -p build/res/mipmap-mdpi build/res/mipmap-hdpi build/res/mipmap-xhdpi build/res/mipmap-xxhdpi build/classes build/dex
# The app icon, from the same robot as the computer's.
for d in mdpi:48 hdpi:72 xhdpi:96 xxhdpi:144; do
  rsvg-convert -w "${d#*:}" -h "${d#*:}" ../public/icon.svg -o "build/res/mipmap-${d%%:*}/icon.png"
done
"$AAPT2" compile --dir build/res -o build/res.zip
# The on-tablet runtime (runtime.sh), when it's been packed: then the app can run Build Buddy by itself.
mkdir -p build/assets
if [ -f build-runtime/runtime.tar.gz ] && [ "${NO_RUNTIME:-}" != 1 ]; then
  ln -f build-runtime/runtime.tar.gz build/assets/runtime.tar.gz
  sha256sum build-runtime/runtime.tar.gz | cut -c1-16 > build/assets/runtime.version
fi
"$AAPT2" link -I "$JAR" --manifest AndroidManifest.xml -o build/base.apk build/res.zip --auto-add-overlay -A build/assets -0 gz -0 version
"$J/javac" --release 8 -classpath "$JAR" -d build/classes -Xlint:-options $(find src -name '*.java')
"$J/java" -cp "$BT/lib/d8.jar" com.android.tools.r8.D8 --release --min-api 26 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
cp build/base.apk build/unsigned.apk
(cd build/dex && zip -q ../unsigned.apk classes.dex)
"$ZIPALIGN" -f -p 4 build/unsigned.apk build/aligned.apk
# Signed with a key of its own, kept next to this script (not in git) so updates install over it.
KS=${KEYSTORE:-$PWD/buildbuddy.keystore}
[ -f "$KS" ] || "$J/keytool" -genkeypair -keystore "$KS" -storepass buildbuddy -keypass buildbuddy -alias buildbuddy \
  -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Build Buddy" >/dev/null 2>&1
# (--v4-signing-enabled false: skip the .idsig file so `adb install -r` never uses incremental
# install, which can roll back and remove the app if the 700 MB runtime asset isn't streamed.)
"$J/java" -jar "$BT/lib/apksigner.jar" sign --v4-signing-enabled false --ks "$KS" --ks-pass pass:buildbuddy --ks-key-alias buildbuddy --out build/BuildBuddy.apk build/aligned.apk
echo "built $(pwd)/build/BuildBuddy.apk"
