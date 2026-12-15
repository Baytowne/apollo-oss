#!/bin/bash
# Builds and signs .build/ApolloWindowView.app. SIGN_IDENTITY picks the codesign identity (default ad hoc "-").
# macOS ties privacy grants to the signature: a stable identity keeps them across rebuilds, ad hoc builds need re-granting.
set -euo pipefail
cd "$(dirname "$0")"
swift build -c release --product apollo-window-view
app=.build/ApolloWindowView.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$(swift build -c release --show-bin-path)/apollo-window-view" "$app/Contents/MacOS/"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.example.apollo.window-view</string>
  <key>CFBundleName</key><string>Apollo Window View</string>
  <key>CFBundleExecutable</key><string>apollo-window-view</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app"
codesign --verify --strict "$app"
echo "$PWD/$app"
