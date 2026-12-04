#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
for tool in node npm tar zip; do
  command -v "$tool" >/dev/null || { echo "Missing build prerequisite: $tool" >&2; exit 1; }
done
output="$root/build/openai-plugin"
if [[ -e "$output" ]]; then
  echo "Output already exists: $output. Move or remove it before rebuilding." >&2
  exit 1
fi

# Build the checked-out commit and keep the entire stamped npm package layout.
npm ci --engine-strict --no-audit --no-fund
npm run build
mkdir -p "$root/build"
stage="$(mktemp -d "$root/build/.openai-plugin.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
name="$(npm pack --ignore-scripts --pack-destination "$stage" --json | node -e 'process.stdin.on("data", c => { s += c; }); let s = ""; process.stdin.on("end", () => console.log(JSON.parse(s)[0].filename));')"
pkg="$stage/marketplace/plugins/orangepro-desktop"
mkdir -p "$pkg/server" "$stage/marketplace/.agents/plugins"
cp -R "$root/plugins/orangepro-desktop/." "$pkg/"
cp "$root/LICENSE" "$pkg/"
tar -xzf "$stage/$name" --strip-components=1 -C "$pkg/server"
cp "$root/package-lock.json" "$pkg/server/package-lock.json"
(
  cd "$pkg/server"
  # Runtime deps, including WASM, travel in the artifact. No install at launch.
  npm ci --omit=dev --ignore-scripts --engine-strict --no-bin-links --no-audit --no-fund
)
# Copy existing catalog policy rather than modifying either legacy marketplace.
node --input-type=module - "$stage/marketplace/.agents/plugins/marketplace.json" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const original = JSON.parse(readFileSync('.agents/plugins/marketplace.json', 'utf8'));
const entry = original.plugins.find(({name}) => name === 'orangepro');
if (!entry) throw new Error('Missing OrangePro marketplace entry');
const name = 'orangepro-desktop';
writeFileSync(process.argv[2], JSON.stringify({
  name,
  interface: { displayName: 'OrangePro Desktop' },
  plugins: [{ ...entry, name, source: { source: 'local', path: './plugins/orangepro-desktop' } }]
}, null, 2) + '\n');
JS
(cd "$pkg" && zip -q -r "$stage/orangepro-desktop.zip" .)
rm "$stage/$name"
mv "$stage" "$output"
printf 'Local marketplace: %s\nSubmission ZIP: %s\n' "$output/marketplace" "$output/orangepro-desktop.zip"
