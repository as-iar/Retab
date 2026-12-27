# Retab

Arc-style most-recently-used tab switching for Safari. Hold Control and press
Tab to cycle through the tabs of the current window in the order you last used
them, with a thumbnail overlay.

It has two parts:

- **Retab.app** (`App/Retab`): a menu bar app that intercepts Control-Tab and
  passes it to the extension. It needs Accessibility access.
- **Retab Extension** (`Extension`): the Safari web extension that tracks tab
  order, takes thumbnails and draws the overlay. Its settings (on/off, accent
  colour, overlay delay) are in Safari > Settings > Extensions > Retab.

## Install on a new Mac

1. **Install Xcode** from the App Store, open it once to finish installing its
   components, then point the command-line tools at it:
   ```
   sudo xcode-select -s /Applications/Xcode.app
   ```
2. **Sign in with your Apple ID** in Xcode > Settings > Accounts. A free
   Personal Team is enough; the Apple Development certificate is created on the
   first build.
3. **Clone and build:**
   ```
   git clone https://github.com/as-iar/Retab.git
   cd Retab
   echo YOUR_TEAM_ID > .team-id   # Xcode > Settings > Accounts
   ./build.sh
   ```
   This builds the app, installs it to `/Applications/Retab.app` and launches it.
4. **Enable the extension** in Safari > Settings > Extensions by ticking Retab,
   in every Safari profile you use.
5. **Grant Accessibility access** when Retab asks, in System Settings > Privacy &
   Security > Accessibility.

## Helium

`build.sh` also builds a Chromium version of the extension for Helium, plus
the small native helper it talks to. Retab.app handles Control-Tab in Helium
the same way it does in Safari.

1. Run `./build.sh`.
2. In Helium, open `helium://extensions`, turn on **Developer mode**, click
   **Load unpacked** and choose the **Retab for Chromium** folder in this repo
   (a shortcut to `~/Library/Application Support/Retab/Chromium Extension`).
   Not the `Extension` folder: that is the Safari build, and Helium can't
   connect it to Retab.app. Do this in every Helium profile you use.
3. After later builds, press the extension's reload button in
   `helium://extensions`.

Settings are on the extension's Details page > Extension options. The on/off
switch is shared with Safari.

## Notes

- `build.sh` sets `TEAM_ID` to the Personal Team of the Apple ID it was set up
  with. If you sign in with a different Apple ID, replace it with that account's
  team ID (shown in Xcode > Settings > Accounts).
- Signing profiles from a free Personal Team expire after about 7 days. If
  Retab stops launching or Safari stops loading the extension, run
  `./build.sh` again.
- Build on each Mac rather than copying `Retab.app` between machines; each Mac
  signs it with its own certificate.
- Build output and logs go to `App/build` and `App/build.log`.
