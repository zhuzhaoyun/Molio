#!/bin/bash
# Runs entirely inside a disposable guest. Keep these steps in sync with PR Check.
set -euo pipefail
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
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
test "$(pnpm --version)" = 11.5.0
set -x
pnpm install --offline --frozen-lockfile
pnpm build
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
