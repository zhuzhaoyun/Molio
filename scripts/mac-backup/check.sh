#!/bin/bash
# Runs entirely inside a disposable guest. Keep in sync with PR Check and Release.
set -euo pipefail
release_smoke() {
  export CSC_IDENTITY_AUTO_DISCOVERY=false
  (cd apps/desktop && pnpm exec electron-builder --mac --arm64 --dir --publish never)
  local contents=apps/desktop/dist/mac-arm64/Molio.app/Contents
  node apps/desktop/scripts/vec-size-report.mjs "$contents/Resources"
  local base=http://localhost:3100
  "$contents/MacOS/Molio" >/tmp/daemon-stdout.log 2>&1 &
  app_pid=$!
  trap 'kill "$app_pid" 2>/dev/null || true' EXIT
  for i in {1..45}; do
    if curl -sf --max-time 2 "$base/api/health" >/dev/null; then break; fi
    if ! kill -0 "$app_pid" || [[ "$i" == 45 ]]; then
      tail -30 /tmp/daemon-stdout.log >&2
      return 1
    fi
    sleep 1
  done
  curl -fsS --max-time 10 "$base/" > /tmp/molio-web.html
  grep -qiE 'root|app|molio' /tmp/molio-web.html
  node apps/desktop/scripts/vec-smoke.mjs --base "$base" --timeout-ms 480000
  kill -0 "$app_pid"
}
test "$(uname -m)" = arm64
test "$(sw_vers -productVersion | cut -d. -f1)" = 15
# On macOS "route get" may return success even when no route exists.
routes=$(/usr/sbin/netstat -rn -f inet)
if grep -Eq '^default[[:space:]]' <<< "$routes"; then
  echo 'Unexpected default route' >&2
  exit 1
fi
export PATH="$HOME/kit/node/bin:$HOME/kit/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export CI=true GITHUB_ACTIONS=true RUNNER_OS=macOS RUNNER_ARCH=ARM64
export npm_config_registry=https://registry.npmjs.org PNPM_HOME="$HOME/pnpm"
cd "$HOME/source"
# pnpm may request policy metadata even with --offline if the verification
# cache is missing. A different lock needs a newly reviewed template.
test -s "$HOME/Library/Caches/pnpm/lockfile-verified.jsonl"
/usr/bin/shasum -a 256 -c "$HOME/kit/pnpm-lock.sha256"
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
test "$(pnpm --version)" = 11.5.0
set -x
pnpm install --offline --frozen-lockfile
pnpm build
if [[ "${1:-pr}" == release ]]; then
  release_smoke
  exit 0
fi
pnpm --filter @molio/daemon test
pnpm --filter @molio/cli test
pnpm --filter dsh-plugin-molio test
node --test packages/dsh-plugin-molio/test/bundle.test.mjs
pnpm --filter @molio/desktop test
pnpm --filter @molio/web test
(
  cd apps/desktop
  node scripts/prepare-resources.mjs
  test -f resources/daemon/daemon.mjs
  test -f resources/daemon/node_modules/better-sqlite3/build/Release/better_sqlite3.node
  test ! -e resources/daemon/daemon.js
)
pnpm typecheck
