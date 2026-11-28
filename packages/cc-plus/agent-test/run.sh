#!/usr/bin/env bash
# Agent self-test loop for the cc-plus extension.
#
#   pnpm test:ext                       # build + seed + drive + report
#   SKIP_BUILD=1 pnpm test:ext          # reuse the existing build
#   HEADED=1 pnpm test:ext              # watch it in a real window
#   COMMENTS=2000 CAPTIONS=3000 pnpm test:ext
#
# Exit code: 0 passed, 1 failed, 2 environment problem (build, browser).
# Output:    packages/cc-plus/.agent-test/{report.json,console.log,shot-*.png}
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="$(cd "$HERE/.." && pwd)"
export OUT_DIR="${OUT_DIR:-$PKG/.agent-test}"
export EXT_DIR="${EXT_DIR:-$PKG/.output/chrome-mv3}"
COMMENTS="${COMMENTS:-200}"
CAPTIONS="${CAPTIONS:-300}"

mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR/report.json" "$OUT_DIR/console.log" "$OUT_DIR"/shot-*.png
rm -rf "$OUT_DIR/site"

cd "$PKG"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  echo "[run] building extension..."
  rm -rf "$EXT_DIR"
  if ! pnpm build >"$OUT_DIR/build.log" 2>&1; then
    echo "[run] build failed, tail of $OUT_DIR/build.log:" >&2
    tail -40 "$OUT_DIR/build.log" >&2
    exit 2
  fi
fi
if [ ! -f "$EXT_DIR/manifest.json" ]; then
  echo "[run] no build at $EXT_DIR (drop SKIP_BUILD=1)" >&2
  exit 2
fi

if ! node -e 'const {chromium}=require("playwright");const fs=require("fs");process.exit(fs.existsSync(chromium.executablePath())?0:1)' 2>/dev/null; then
  echo "[run] Playwright Chromium missing. Run: pnpm --filter cc-plus exec playwright install chromium" >&2
  exit 2
fi

node "$HERE/seed.mjs" "$OUT_DIR" --comments "$COMMENTS" --captions "$CAPTIONS" || exit 2
node "$HERE/driver.mjs"
