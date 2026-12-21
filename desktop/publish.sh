#!/usr/bin/env bash
# Compile l'app Windows depuis Linux et la publie sur le site (public/desktop).
# Les apps déjà installées se mettent à jour toutes seules au prochain lancement.
# Avant de lancer : augmenter "version" dans src-tauri/Cargo.toml et src-tauri/tauri.conf.json.
set -euo pipefail
cd "$(dirname "$0")"
npx tauri build --runner cargo --target x86_64-pc-windows-gnu --no-bundle
OUT=src-tauri/target/x86_64-pc-windows-gnu/release
DEST=../public/desktop
mkdir -p "$DEST"
cp "$OUT/muisic.exe" "$DEST/Muisic.exe"
cp "$OUT/WebView2Loader.dll" "$DEST/WebView2Loader.dll"
VERSION=$(grep -m1 '^version' src-tauri/Cargo.toml | cut -d'"' -f2)
SHA=$(sha256sum "$DEST/Muisic.exe" | cut -d' ' -f1)
printf '{\n  "version": "%s",\n  "exe": "/desktop/Muisic.exe",\n  "sha256": "%s"\n}\n' "$VERSION" "$SHA" > "$DEST/version.json"
(cd "$DEST" && rm -f Muisic-Windows.zip && python3 -c "
import zipfile
with zipfile.ZipFile('Muisic-Windows.zip','w',zipfile.ZIP_DEFLATED) as z:
    z.write('Muisic.exe','Muisic/Muisic.exe'); z.write('WebView2Loader.dll','Muisic/WebView2Loader.dll')
")
echo "Publié : version $VERSION"
