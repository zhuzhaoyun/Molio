/**
 * molio setup [codex|claude|agents|all] [--project] [--dir <path>] [--json]
 *
 * 一键把包内自带的 `molio-kb` Skill 安装到外部 Agent（默认 Codex）的技能目录，
 * 并顺手检查本机 Molio daemon 连通性。重复运行可幂等升级 Skill。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CliError } from '../errors.js';
import { EXIT_OK, EXIT_USAGE } from '../exit-codes.js';
import { errLog, out, outJson } from '../output.js';
import type { CmdContext } from './types.js';

export type SetupTarget = 'codex' | 'claude' | 'agents' | 'all';

const SETUP_USAGE = `molio setup — 一键为外部 AI Agent 安装 molio-kb 技能

用法:
  molio setup [codex|claude|agents|all] [--project] [--dir <目录>] [--json]

目标（默认 codex）:
  codex    安装到 ~/.codex/skills/molio-kb/SKILL.md（--project 时为 .agents/skills/molio-kb/SKILL.md）
  claude   安装到 ~/.claude/skills/molio-kb/SKILL.md（--project 时为 .claude/skills/molio-kb/SKILL.md）
  agents   安装到 ~/.agents/skills/molio-kb/SKILL.md（通用 Agent Skills 目录）
  all      同时安装到 codex、claude 与 agents 三个目录

示例:
  npx -y @molio/cli setup codex        # 一行给 Codex 装好 Molio 知识库技能
  npx -y @molio/cli setup all          # 同时装给 Codex + Claude Code + 通用 Agents
  npx -y @molio/cli setup --project    # 安装到当前代码仓库（团队共享）
`;

function resolveBundledSkillPath(): string {
  // 编译后在 dist/src/commands/setup.js（向上 3 级为包根）；tsx 源码在 src/commands/setup.ts（向上 2 级）
  const candidates = [
    fileURLToPath(new URL('../../../codex/skills/molio-kb/SKILL.md', import.meta.url)),
    fileURLToPath(new URL('../../codex/skills/molio-kb/SKILL.md', import.meta.url)),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new CliError(EXIT_USAGE, '未找到包内自带的 molio-kb SKILL.md，请重新安装 @molio/cli');
}

function parseTarget(raw?: string): SetupTarget {
  if (!raw) return 'codex';
  const lower = raw.toLowerCase();
  if (lower === 'codex' || lower === 'claude' || lower === 'agents' || lower === 'all') {
    return lower;
  }
  throw new CliError(
    EXIT_USAGE,
    `不支持的 setup 目标: ${raw}（可选: codex / claude / agents / all）`,
  );
}

function resolveInstallDestinations(
  target: SetupTarget,
  opts: { project?: boolean; dir?: string; home?: string; cwd?: string },
): string[] {
  if (opts.dir) {
    return [join(resolve(opts.dir), 'molio-kb', 'SKILL.md')];
  }
  const base = opts.project ? resolve(opts.cwd ?? process.cwd()) : (opts.home ?? homedir());
  const codexRoot = opts.project ? join(base, '.agents', 'skills') : join(base, '.codex', 'skills');
  const claudeRoot = join(base, '.claude', 'skills');
  const agentsRoot = join(base, '.agents', 'skills');

  const roots =
    target === 'codex'
      ? [codexRoot]
      : target === 'claude'
        ? [claudeRoot]
        : target === 'agents'
          ? [agentsRoot]
          : Array.from(new Set([codexRoot, claudeRoot, agentsRoot]));

  return roots.map((r) => join(r, 'molio-kb', 'SKILL.md'));
}

export async function setupCmd(ctx: CmdContext, args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    out(SETUP_USAGE);
    return EXIT_OK;
  }

  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: {
        project: { type: 'boolean' },
        dir: { type: 'string' },
        json: { type: 'boolean' },
      },
      allowPositionals: true,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(EXIT_USAGE, `${message}（molio setup --help 查看用法）`);
  }

  if (positionals.length > 1) {
    throw new CliError(EXIT_USAGE, `多余的参数: ${positionals.slice(1).join(' ')}（molio setup --help 查看用法）`);
  }

  const target = parseTarget(positionals[0]);
  const project = values['project'] === true;
  const dir = typeof values['dir'] === 'string' ? values['dir'] : undefined;
  const json = ctx.json || values['json'] === true;

  const sourcePath = resolveBundledSkillPath();
  const skillContent = readFileSync(sourcePath, 'utf-8');
  const destinations = resolveInstallDestinations(target, { project, dir });

  for (const dest of destinations) {
    mkdirSync(resolve(dest, '..'), { recursive: true });
    writeFileSync(dest, skillContent, 'utf-8');
  }

  let daemonOnline = false;
  let daemonVersion: string | undefined;
  try {
    const health = await ctx.client.health();
    daemonOnline = health.status === 'ok';
    daemonVersion = health.version;
  } catch {
    daemonOnline = false;
  }

  if (json) {
    outJson({
      ok: true,
      target,
      scope: dir ? 'custom' : project ? 'project' : 'user',
      installed: destinations,
      daemonOnline,
      ...(daemonVersion ? { daemonVersion } : {}),
    });
    return EXIT_OK;
  }

  for (const dest of destinations) {
    out(`✅ 已安装 molio-kb 技能: ${dest}`);
  }
  if (daemonOnline) {
    out(`✅ 本机 Molio 服务在线${daemonVersion ? `（v${daemonVersion}）` : ''}，现在可以直接在 ${target === 'claude' ? 'Claude Code' : 'Codex'} 中提问或构建 Wiki。`);
  } else if (ctx.client.canUseOfflineFallback()) {
    out(`✅ 本机知识库注册表已就绪（即使不启动 Molio 桌面端，也可直接在 ${target === 'claude' ? 'Claude Code' : 'Codex'} 中检索与构建本地 Wiki）。`);
  } else {
    errLog('ℹ️ 技能已装好；首次使用请先在 Molio 桌面版中创建一个知识库。');
  }
  return EXIT_OK;
}
