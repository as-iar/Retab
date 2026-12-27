#!/bin/bash
# Build Retab (menu bar app + Safari web extension) and install to /Applications,
# plus the Chromium extension and native host for Helium.
# Signed with the Apple Development certificate from the Personal Team, so
# Safari loads it as a signed extension (no "Allow unsigned extensions") in
# every profile, and macOS keeps the Accessibility grant across rebuilds.
set -euo pipefail
cd "$(dirname "$0")/App/Retab"
# Your 10-character Apple team ID, kept out of git: put it in .team-id next to this script.
[ -s ../../.team-id ] || { echo "Put your Apple team ID in a file called .team-id next to build.sh"; exit 1; }
TEAM_ID="$(cat ../../.team-id)"

xcodebuild -project Retab.xcodeproj -scheme Retab -configuration Release \
  -derivedDataPath ../build -allowProvisioningUpdates \
  CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY="Apple Development" DEVELOPMENT_TEAM="$TEAM_ID" \
  build > ../build.log 2>&1 || { grep -E "error" ../build.log; echo "BUILD FAILED (see App/build.log)"; exit 1; }

# Chromium (Helium) build: native messaging host plus an unpacked extension
# that shares the Safari extension's scripts. Load the extension folder once in
# helium://extensions; afterwards just press its reload button after a build.
SUPPORT="$HOME/Library/Application Support/Retab"
CHROMIUM_EXT="$SUPPORT/Chromium Extension"
mkdir -p "$SUPPORT" "$CHROMIUM_EXT"
swiftc -O ../../Chromium/RetabHost.swift -o "$SUPPORT/retab-host" >> ../build.log 2>&1 \
  || { echo "HOST BUILD FAILED (see App/build.log)"; exit 1; }
rsync -a --delete --exclude manifest.json ../../Extension/ "$CHROMIUM_EXT/"
cp ../../Chromium/manifest.json "$CHROMIUM_EXT/"
# Shortcut in the repo so the right folder is easy to find for Load unpacked.
ln -sfn "$CHROMIUM_EXT" "../../Retab for Chromium"
HOSTS="$HOME/Library/Application Support/net.imput.helium/NativeMessagingHosts"
mkdir -p "$HOSTS"
cat > "$HOSTS/com.aswin.retab.json" <<JSON
{
  "name": "com.aswin.retab",
  "description": "Retab",
  "path": "$SUPPORT/retab-host",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://omldgikeklalkkjeehlaffjahhgkmpal/"]
}
JSON

pkill -x Retab || true
BUILT=../build/Build/Products/Release/Retab.app
# Update the installed app in place: if it vanishes even briefly, Safari marks
# the extension removed in some profiles and silently stops loading it there.
mkdir -p /Applications/Retab.app
rsync -a --delete "$BUILT/" /Applications/Retab.app/
# Remove the build copy so Safari doesn't list the extension twice.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$BUILT"
rm -rf "$BUILT"
open /Applications/Retab.app
echo "Installed /Applications/Retab.app"
echo "Helium extension: $CHROMIUM_EXT"
