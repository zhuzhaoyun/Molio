import { protectedCodexArgs } from './file-policy.js';
import type { RuntimeAgentDef } from '@molio/contracts';

export const codexAgentDef: RuntimeAgentDef = {
  id: 'codex',
  name: 'Codex CLI',
  bin: 'codex',
  versionArgs: ['--version'],

  permissionModes: ['full', 'readonly'],

  fallbackModels: [],

  buildArgs: (_prompt, options = {}, runtimeContext = {}) => {
    let args: string[];
    if (runtimeContext.permissionMode === 'readonly') {
      // #478 的只读档：read-only 沙箱 + 只传白名单供应商字段（设计稿 §5.3）。
      args = protectedCodexArgs(runtimeContext.codexHome, runtimeContext.codexProvider, options.model);
    } else {
      // full（= v0.4.11 行为）。ask 阶段 1 不支持（resolvePermission 回退/拒绝）。
      const needsDanger = process.platform === 'win32'
        || !!process.env['WSL_DISTRO_NAME'];
      args = needsDanger
        ? ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'danger-full-access']
        : ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write'];
    }

    if (runtimeContext.cwd) {
      args.push('-C', runtimeContext.cwd);
    }
    if (options.model && options.model !== 'default') {
      args.push('--model', options.model);
    }
    return args;
  },

  promptViaStdin: true,
  streamFormat: 'json-event-stream',
  eventParser: 'codex',

  install: {
    source: {
      type: 'npm-native',
      // Install the latest Codex CLI at install time (dist-tags.latest).
      // fallbackVersion: last manually verified good version — bump on release.
      version: 'latest',
      fallbackVersion: '0.149.0',
      // Unlike Claude Code (separate per-platform packages), Codex publishes
      // platform builds as version-suffixed variants of ONE package:
      // @openai/codex@0.149.0-win32-x64 → codex-0.149.0-win32-x64.tgz.
      // Each tarball contains a full vendor tree (binary + rg/sandbox/zsh
      // helpers resolved relative to it), so the whole tree is extracted.
      // Linux builds are static musl — they run on glibc too, so both
      // linux-* platform keys map to the same tarball.
      packages: {
        'win32-x64': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
          tarballVersion: '{version}-win32-x64',
          extractDir: 'package/vendor/x86_64-pc-windows-msvc/',
        },
        'win32-arm64': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/aarch64-pc-windows-msvc/bin/codex.exe',
          tarballVersion: '{version}-win32-arm64',
          extractDir: 'package/vendor/aarch64-pc-windows-msvc/',
        },
        'darwin-arm64': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/aarch64-apple-darwin/bin/codex',
          tarballVersion: '{version}-darwin-arm64',
          extractDir: 'package/vendor/aarch64-apple-darwin/',
        },
        'darwin-x64': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/x86_64-apple-darwin/bin/codex',
          tarballVersion: '{version}-darwin-x64',
          extractDir: 'package/vendor/x86_64-apple-darwin/',
        },
        'linux-x64': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
          tarballVersion: '{version}-linux-x64',
          extractDir: 'package/vendor/x86_64-unknown-linux-musl/',
        },
        'linux-x64-musl': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
          tarballVersion: '{version}-linux-x64',
          extractDir: 'package/vendor/x86_64-unknown-linux-musl/',
        },
        'linux-arm64': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/aarch64-unknown-linux-musl/bin/codex',
          tarballVersion: '{version}-linux-arm64',
          extractDir: 'package/vendor/aarch64-unknown-linux-musl/',
        },
        'linux-arm64-musl': {
          pkgName: '@openai/codex',
          binInTar: 'package/vendor/aarch64-unknown-linux-musl/bin/codex',
          tarballVersion: '{version}-linux-arm64',
          extractDir: 'package/vendor/aarch64-unknown-linux-musl/',
        },
      },
      // Mirror-first: Molio's user base is primarily in China, where direct
      // downloads from registry.npmjs.org are slow; npmmirror is the fallback
      // mirror. Official registry stays as the last-resort fallback.
      registries: [
        'https://registry.npmmirror.com',
        'https://registry.npmjs.org',
      ],
    },
    requirements: {
      minWindowsBuild: 17763,
    },
  },
  installUrl: 'https://github.com/openai/codex',
};
