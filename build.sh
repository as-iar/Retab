#!/bin/bash
# Build Retab (menu bar app + Safari web extension) and install to /Applications.
# Signed with the Apple Development certificate from the Personal Team, so
# Safari loads it as a signed extension (no "Allow unsigned extensions") in
# every profile, and macOS keeps the Accessibility grant across rebuilds.
TEAM_ID="2H3B8LAJVX"
set -euo pipefail
cd "$(dirname "$0")/App/Retab"

xcodebuild -project Retab.xcodeproj -scheme Retab -configuration Release \
  -derivedDataPath ../build -allowProvisioningUpdates \
  CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY="Apple Development" DEVELOPMENT_TEAM="$TEAM_ID" \
  build > ../build.log 2>&1 || { grep -E "error" ../build.log; echo "BUILD FAILED (see App/build.log)"; exit 1; }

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
