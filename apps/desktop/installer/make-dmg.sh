#!/bin/sh
# Builds Apollo.app and its DMG on a Mac from the folder scripts/package-desktop.mjs --platform darwin staged
# (app/, electron.zip, icon.png, version). Run it from anywhere: sh make-dmg.sh
# Signing: SIGN_IDENTITY names a "Developer ID Application" identity for a distributable build (then notarize the DMG
# with xcrun notarytool); without it the app is ad-hoc signed, which runs here but is blocked by Gatekeeper elsewhere.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
version=$(cat "$here/version")
arch=$(basename "$here" | sed 's/^darwin-//')
work="$here/build"
appdir="$work/Apollo.app"
plist="$appdir/Contents/Info.plist"
dmg="$here/Apollo-$version-darwin-$arch.dmg"
pb=/usr/libexec/PlistBuddy

rm -rf "$work" "$dmg"
mkdir -p "$work/dmg"
ditto -x -k "$here/electron.zip" "$work"
mv "$work/Electron.app" "$appdir"
rm -f "$appdir/Contents/Resources/default_app.asar"
ditto "$here/app" "$appdir/Contents/Resources/app"
# Staged on Windows, the plugins' native executables (Codex, Claude, node-pty's spawn-helper) lost their mode bits.
find "$appdir/Contents/Resources/app" -type f ! -name '*.js' ! -name '*.json' ! -name '*.md' ! -name '*.ts' -size +1k -print0 |
  xargs -0 file | grep 'Mach-O.*executable' | cut -d: -f1 | while read -r f; do chmod 755 "$f"; done

# Icon: every size iconutil wants, from the 256 px source.
iconset="$work/Apollo.iconset"
mkdir -p "$iconset"
for s in 16 32 128 256; do
  sips -z $s $s "$here/icon.png" --out "$iconset/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  sips -z $d $d "$here/icon.png" --out "$iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$appdir/Contents/Resources/Apollo.icns"
rm -f "$appdir/Contents/Resources/electron.icns"

$pb -c "Set :CFBundleName Apollo" "$plist"
$pb -c "Set :CFBundleDisplayName Apollo" "$plist" 2>/dev/null || $pb -c "Add :CFBundleDisplayName string Apollo" "$plist"
$pb -c "Set :CFBundleIdentifier com.example.apollo.desktop" "$plist"
$pb -c "Set :CFBundleIconFile Apollo.icns" "$plist"
$pb -c "Set :CFBundleShortVersionString $version" "$plist"
$pb -c "Set :CFBundleVersion $version" "$plist"
# apollo:// deep links and the sign-in callback reach the app through open-url.
$pb -c "Delete :CFBundleURLTypes" "$plist" 2>/dev/null || true
$pb -c "Add :CFBundleURLTypes array" "$plist"
$pb -c "Add :CFBundleURLTypes:0 dict" "$plist"
$pb -c "Add :CFBundleURLTypes:0:CFBundleURLName string Apollo" "$plist"
$pb -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" "$plist"
$pb -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string apollo" "$plist"

# Apollo, not Electron, in the Dock, Activity Monitor and crash reports. Electron finds "<CFBundleName> Helper*.app".
mv "$appdir/Contents/MacOS/Electron" "$appdir/Contents/MacOS/Apollo"
$pb -c "Set :CFBundleExecutable Apollo" "$plist"
for helper in "$appdir/Contents/Frameworks/Electron Helper"*.app; do
  kind=${helper##*/Electron Helper}
  kind=${kind%.app}
  renamed="$appdir/Contents/Frameworks/Apollo Helper$kind.app"
  mv "$helper" "$renamed"
  mv "$renamed/Contents/MacOS/Electron Helper$kind" "$renamed/Contents/MacOS/Apollo Helper$kind"
  suffix=$(printf '%s' "$kind" | tr -d ' ()')
  hp="$renamed/Contents/Info.plist"
  # Electron's helper plists omit CFBundleExecutable/CFBundleName (they default to the bundle name), so add them.
  for key in CFBundleExecutable CFBundleName CFBundleDisplayName; do
    $pb -c "Set :$key Apollo Helper$kind" "$hp" 2>/dev/null || $pb -c "Add :$key string Apollo Helper$kind" "$hp"
  done
  $pb -c "Set :CFBundleIdentifier com.example.apollo.desktop.helper${suffix:+.$suffix}" "$hp"
done

# Changing the bundle broke Electron's signature, so it is signed again. Notarization needs the hardened runtime, under
# which V8 needs JIT; an ad-hoc signature has no team, so it skips the runtime (its library validation would refuse
# Electron's own framework).
entitlements="$work/entitlements.plist"
cat > "$entitlements" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.cs.allow-jit</key><true/>
<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
</dict></plist>
EOF
identity="${SIGN_IDENTITY:--}"
# Apple's timestamp server drops the odd request in a run of hundreds; retry a signature a few times before failing.
sign() { n=0; until codesign --force $flags --sign "$identity" "$@"; do n=$((n + 1)); [ "$n" -ge 4 ] && return 1; sleep $((n * 5)); done; }
flags="--timestamp=none"
if [ "$identity" != "-" ]; then
  flags="--timestamp --options runtime --entitlements $entitlements"
  # Notarization needs every Mach-O signed by the same identity with a timestamp and the hardened runtime: the plugins'
  # CLIs and native modules, and Electron's own loose libraries and helpers (libffmpeg, libvk_swiftshader, Squirrel's
  # ShipIt), which `codesign --deep` leaves alone. Sign inside out: loose files, then frameworks and helper apps
  # (deepest first), then Apollo.app itself.
  find "$appdir/Contents" -type f \( -perm -u+x -o -name '*.node' -o -name '*.dylib' -o -name '*.so' \) | while read -r f; do
    if file "$f" | grep -q Mach-O; then sign "$f"; fi
  done
  find "$appdir/Contents" -type d \( -name '*.framework' -o -name '*.app' \) | awk '{ print gsub("/", "/"), $0 }' | sort -rn | cut -d' ' -f2- | while read -r b; do
    sign "$b"
  done
  sign "$appdir"
else
  codesign --force --deep $flags --sign "$identity" "$appdir"
fi
codesign --verify --deep --strict "$appdir"

ln -s /Applications "$work/dmg/Applications"
mv "$appdir" "$work/dmg/Apollo.app"
hdiutil create -quiet -volname Apollo -srcfolder "$work/dmg" -fs HFS+ -format UDZO "$dmg"
# The DMG itself is signed too: Gatekeeper reports "no usable signature" for an unsigned one, notarized or not.
sign "$dmg"
mv "$work/dmg/Apollo.app" "$appdir"
rm -rf "$work/dmg"
# The release channel's artifact: Apollo.app in a zip, which an installed Apollo swaps in after codesign checks it.
zip="$here/Apollo-$version-darwin-$arch.zip"
rm -f "$zip"
ditto -c -k --keepParent "$appdir" "$zip"
echo "APOLLO_APP:$appdir"
echo "APOLLO_DMG:$dmg ($(du -h "$dmg" | cut -f1), sha256 $(shasum -a 256 "$dmg" | cut -d' ' -f1))"
echo "APOLLO_ZIP:$zip ($(du -h "$zip" | cut -f1), sha256 $(shasum -a 256 "$zip" | cut -d' ' -f1))"
