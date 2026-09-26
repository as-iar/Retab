#!/bin/bash
# Build Retab (menu bar app + Safari web extension) and install to /Applications.
# Signed with a local self-signed certificate so macOS keeps the Accessibility
# grant across rebuilds. Safari still treats it as unsigned: Developer >
# "Allow unsigned extensions" must be re-ticked after each Safari launch.
SIGN_IDENTITY="Dynamic Notch Local Dev"
set -euo pipefail
cd "$(dirname "$0")/App/Retab"

xcodebuild -project Retab.xcodeproj -scheme Retab -configuration Release \
  -derivedDataPath ../build CODE_SIGN_IDENTITY="$SIGN_IDENTITY" CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= \
  build > ../build.log 2>&1 || { grep -E "error" ../build.log; echo "BUILD FAILED (see App/build.log)"; exit 1; }

pkill -x Retab || true
rm -rf /Applications/Retab.app
BUILT=../build/Build/Products/Release/Retab.app
cp -R "$BUILT" /Applications/
# Remove the build copy so Safari doesn't list the extension twice.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$BUILT"
rm -rf "$BUILT"
open /Applications/Retab.app
echo "Installed /Applications/Retab.app"
