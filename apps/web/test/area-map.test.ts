/**
 * area-map.json 与 E2E 覆盖率提醒工作流的结构及行为契约。
 *
 * 1. 合法 JSON（防 git 文本合并漏逗号导致整条 PR 门禁崩溃）。
 * 2. areas.*.specs 里的每个名字都在 specs 表注册。
 * 3. specs.<name>.file 指向真实存在的 spec 文件，且无重复指向。
 * 4. 所有 apps/web/e2e/*.spec.ts 文件都必须显式声明 @area 与 @priority P0|P1|P2（关闭无注释豁免后门）：
 *    - @area 必须存在于 area-map.json 的 areas 表；
 *    - P0/P1 必须在 specs 表注册，且必须至少挂入一个 areas.*.specs（防 select-specs 漏选或 impact-analysis 漏报）；
 *    - 已注册 spec 的头注释 @priority 必须与 specs.<name>.priority 一致，且头注释 @area 必须包含该 spec。
 * 5. coreFlowFiles 作为核心流程保护的单一数据源存在于 area-map.json 且路径真实存在；
 *    直接提取并执行 .github/workflows/coverage-reminder.yml 的脚本，实测验证：
 *    schedule 真写建单、缺失 needs-e2e 标签 404 自动补建、>30 文件 PR 分页不截断、非 .spec.ts 不豁免、dry_run 生效。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const E2E_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../e2e');
const REPO_ROOT = resolve(E2E_DIR, '../../..');
const AREA_MAP_PATH = resolve(E2E_DIR, 'area-map.json');
const COVERAGE_WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/coverage-reminder.yml');

interface SpecEntry {
  priority: string;
  file: string;
}
interface AreaEntry {
  paths: string[];
  specs: string[];
}
interface AreaMap {
  areas: Record<string, AreaEntry>;
  specs: Record<string, SpecEntry>;
  coreFlowFiles?: string[];
}

function readRaw(): string {
  return readFileSync(AREA_MAP_PATH, 'utf8');
}

function readAreaMap(): AreaMap {
  return JSON.parse(readRaw()) as AreaMap;
}

function extractGithubScriptBody(workflowYaml: string): string {
  const lines = workflowYaml.split(/\r?\n/);
  const idx = lines.findIndex((l) => /^\s*script:\s*\|/.test(l));
  assert.ok(idx >= 0, 'coverage-reminder.yml 中未找到 `script: |` 代码块');
  const scriptIndentMatch = /^(\s+)/.exec(lines[idx + 1] ?? '');
  assert.ok(scriptIndentMatch, 'coverage-reminder.yml 的 script 块为空');
  const indent = scriptIndentMatch[1]!.length;

  const bodyLines: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') {
      bodyLines.push('');
      continue;
    }
    const curIndent = /^(\s*)/.exec(line)?.[1]?.length ?? 0;
    if (curIndent < indent) break;
    bodyLines.push(line.slice(indent));
  }
  return bodyLines.join('\n');
}

describe('area-map.json 结构契约', () => {
  it('是合法 JSON（合并产物缺一个逗号就会让整条 PR 门禁崩）', () => {
    const raw = readRaw();
    try {
      JSON.parse(raw);
    } catch (err) {
      const message = (err as Error).message;
      const at = /position (\d+)/.exec(message)?.[1];
      const line = at ? raw.slice(0, Number(at)).split('\n').length : undefined;
      const context =
        line === undefined
          ? ''
          : '\n出错处附近：\n' +
            raw
              .split('\n')
              .slice(Math.max(0, line - 4), line + 2)
              .map((l, i) => `${Math.max(1, line - 3) + i}| ${l}`)
              .join('\n');
      assert.fail(`area-map.json 不是合法 JSON：${message}${context}`);
    }
  });

  it('areas.*.specs 里的每个名字都在 specs 表注册', () => {
    const map = readAreaMap();
    const unregistered: string[] = [];
    for (const [areaName, area] of Object.entries(map.areas)) {
      for (const name of area.specs) {
        if (!Object.hasOwn(map.specs, name)) unregistered.push(`${name}（areas.${areaName}）`);
      }
    }
    assert.deepStrictEqual(unregistered, [], `未在 specs 表注册：\n  ${unregistered.join('\n  ')}`);
  });

  it('specs.<name>.file 指向真实存在的 spec 文件且不重复', () => {
    const map = readAreaMap();
    const missing = Object.entries(map.specs)
      .filter(([, entry]) => !existsSync(resolve(E2E_DIR, entry.file)))
      .map(([name, entry]) => `${name} → ${entry.file}`);
    assert.deepStrictEqual(missing, [], `找不到 spec 文件：\n  ${missing.join('\n  ')}`);

    const seen = new Map<string, string>();
    const dup: string[] = [];
    for (const [name, entry] of Object.entries(map.specs)) {
      const prev = seen.get(entry.file);
      if (prev) dup.push(`${entry.file}：${prev} 与 ${name}`);
      else seen.set(entry.file, name);
    }
    assert.deepStrictEqual(dup, [], `多个条目指向同一个文件：\n  ${dup.join('\n  ')}`);
  });

  it('priority 只用 P0 / P1 / P2，且 P0 与 P1 spec 均必须至少归属一个 area（防选片漏跑与影响面漏报）', () => {
    const map = readAreaMap();
    const bad = Object.entries(map.specs)
      .filter(([, entry]) => !['P0', 'P1', 'P2'].includes(entry.priority))
      .map(([name, entry]) => `${name} → ${entry.priority}`);
    assert.deepStrictEqual(bad, [], `非法 priority：\n  ${bad.join('\n  ')}`);

    const referencedInAreas = new Set(Object.values(map.areas).flatMap((a) => a.specs));
    const orphans = Object.entries(map.specs)
      .filter(([name, entry]) => (entry.priority === 'P0' || entry.priority === 'P1') && !referencedInAreas.has(name))
      .map(([name, entry]) => `${name} [${entry.priority}] (${entry.file})`);
    assert.deepStrictEqual(
      orphans,
      [],
      `这些 P0/P1 spec 未挂入任何 areas.*.specs（P1 会永不被选中，P0 会在 impact-analysis 评论中漏报）：\n  ${orphans.join('\n  ')}`,
    );
  });

  it('所有 e2e/*.spec.ts 必须声明 @area 与 @priority，且与 area-map.json 优先级及挂载位置一致', () => {
    const map = readAreaMap();
    const fileToEntry = new Map(Object.entries(map.specs).map(([name, e]) => [e.file, { name, ...e }]));
    const issues: string[] = [];

    for (const f of readdirSync(E2E_DIR).sort()) {
      if (!f.endsWith('.spec.ts')) continue;
      const head = readFileSync(resolve(E2E_DIR, f), 'utf8').slice(0, 1800);
      const areaMatch = /@area\s+([a-z0-9-]+)/i.exec(head);
      const prioMatch = /@priority\s+(P0|P1|P2)/.exec(head);

      const declaredArea = areaMatch?.[1];
      if (!declaredArea) {
        issues.push(`${f}：缺少 @area 注释`);
      } else if (!Object.hasOwn(map.areas, declaredArea)) {
        issues.push(`${f}：@area ${declaredArea} 不在 area-map.json 的 areas 表中`);
      }

      if (!prioMatch) {
        issues.push(`${f}：缺少 @priority P0|P1|P2 注释`);
        continue;
      }

      const prio = prioMatch[1]!;
      const reg = fileToEntry.get(f);
      if (!reg) {
        issues.push(`${f}：声明了 @priority ${prio}，但未在 area-map.json specs 表注册`);
      }
      if (reg) {
        if (reg.priority !== prio) {
          issues.push(`${f}：头注释 @priority ${prio} 与 area-map.json specs.${reg.name}.priority (${reg.priority}) 不一致`);
        }
        if ((prio === 'P0' || prio === 'P1') && declaredArea && Object.hasOwn(map.areas, declaredArea) && !map.areas[declaredArea]!.specs.includes(reg.name)) {
          issues.push(`${f}：头注释声明 @area ${declaredArea}，但 areas.${declaredArea}.specs 未包含 ${reg.name}`);
        }
      }
    }

    assert.deepStrictEqual(
      issues,
      [],
      `E2E spec 元数据与 area-map.json 存在漂移或漏网：\n  ${issues.join('\n  ')}`,
    );
  });

  it('coreFlowFiles 完整且 coverage-reminder.yml 行为测试覆盖分页、404 自动建标签、spec 识别与 dry-run', async () => {
    const map = readAreaMap();
    assert.ok(Array.isArray(map.coreFlowFiles) && map.coreFlowFiles.length >= 20, 'area-map.json 必须提供完整的 coreFlowFiles 列表');
    const missingCore = map.coreFlowFiles.filter((rel) => !existsSync(resolve(REPO_ROOT, rel)));
    assert.deepStrictEqual(missingCore, [], `coreFlowFiles 包含不存在的路径：\n  ${missingCore.join('\n  ')}`);

    const wf = readFileSync(COVERAGE_WORKFLOW_PATH, 'utf8');
    const scriptBody = extractGithubScriptBody(wf);
    assert.ok(!scriptBody.includes('${{'), 'script 内部不得直接把 ${{ ... }} 拼接进 JS 代码，应通过 env 传入');

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...vals: unknown[]) => Promise<void>;
    const runner = new AsyncFunction('github', 'context', 'process', 'require', 'console', scriptBody);

    const realRequire = createRequire(import.meta.url);
    const fakeRequire = (id: string) => {
      if (id === 'node:fs' || id === 'fs') {
        return {
          readFileSync: (p: string, enc: BufferEncoding) =>
            readFileSync(p === 'apps/web/e2e/area-map.json' ? AREA_MAP_PATH : p, enc),
        };
      }
      return realRequire(id);
    };

    const nowIso = new Date(Date.now() - 60_000).toISOString();
    const sampleCoreFile = map.coreFlowFiles[0]!;
    // 构造 35 个文件：第 35 个才是核心文件，且附带非 spec 的 area-map.json（不应被误判为补了 E2E）
    const pr101Files = [
      ...Array.from({ length: 33 }, (_, idx) => ({ filename: `apps/web/src/utils/dummy-${idx}.ts` })),
      { filename: 'apps/web/e2e/area-map.json' },
      { filename: sampleCoreFile },
    ];
    // 构造 35 个文件：第 1 个是核心文件，第 35 个是真 E2E spec（分页正常时不应误报）
    const pr102Files = [
      { filename: sampleCoreFile },
      ...Array.from({ length: 33 }, (_, idx) => ({ filename: `apps/web/src/utils/other-${idx}.ts` })),
      { filename: 'apps/web/e2e/home.spec.ts' },
    ];

    const createdLabels: unknown[] = [];
    const createdIssues: Array<{ title: string; labels?: string[] }> = [];
    const openReminderIssues: Array<{ title: string }> = [
      { title: '[needs-e2e] PR #103: Already reminded core change' },
    ];
    let listFilesPaginateCalls = 0;
    let listIssuesPaginateCalls = 0;

    const listFilesFn = async () => {
      throw new Error('must call github.paginate(github.rest.pulls.listFiles, ...) instead of unpaginated listFiles');
    };
    const listForRepoFn = async () => {
      throw new Error('must call github.paginate(github.rest.issues.listForRepo, ...) instead of unpaginated listForRepo');
    };

    const mockGithub = {
      rest: {
        pulls: {
          list: async ({ page }: { page: number }) => ({
            data:
              page === 1
                ? [
                    { number: 101, title: 'Core change without spec', html_url: 'https://example/pr/101', merged_at: nowIso, updated_at: nowIso },
                    { number: 102, title: 'Core change with 35th file spec', html_url: 'https://example/pr/102', merged_at: nowIso, updated_at: nowIso },
                    { number: 103, title: 'Already reminded core change', html_url: 'https://example/pr/103', merged_at: nowIso, updated_at: nowIso },
                  ]
                : [],
          }),
          listFiles: listFilesFn,
        },
        issues: {
          listForRepo: listForRepoFn,
          getLabel: async () => {
            if (createdLabels.length > 0) return { data: createdLabels[0] };
            const e = new Error('Not Found') as Error & { status: number };
            e.status = 404;
            throw e;
          },
          createLabel: async (params: unknown) => {
            createdLabels.push(params);
            return { data: params };
          },
          create: async (params: { title: string; labels?: string[] }) => {
            createdIssues.push(params);
            openReminderIssues.push({ title: params.title });
            return { data: params };
          },
        },
      },
      paginate: async (fn: unknown, opts: { pull_number?: number }) => {
        if (fn === listForRepoFn) {
          listIssuesPaginateCalls++;
          return [...openReminderIssues];
        }
        listFilesPaginateCalls++;
        return opts.pull_number === 102 ? pr102Files : pr101Files;
      },
    };

    const silentConsole = { log: () => {}, warn: () => {}, error: () => {} };

    // 1. schedule 触发：应自动补建 needs-e2e 标签，跳过已有 open 提醒单的 PR #103 与含 spec 的 PR #102，仅为 PR #101 创建提醒 Issue
    await runner(
      mockGithub,
      { eventName: 'schedule', repo: { owner: 'zhuzhaoyun', repo: 'Molio' } },
      { env: { INPUT_DRY_RUN: '', INPUT_LOOKBACK_HOURS: '24' } },
      fakeRequire,
      silentConsole,
    );
    assert.strictEqual(listFilesPaginateCalls, 3, '每个合并 PR 都应走 github.paginate 拉全量文件');
    assert.strictEqual(listIssuesPaginateCalls, 1, '建单前应走 github.paginate 拉取已有 open 提醒单去重');
    assert.strictEqual(createdLabels.length, 1, '远端 404 时应自动补建 needs-e2e 标签');
    assert.strictEqual(createdIssues.length, 1, '仅缺真 .spec.ts 且未建过单的 PR #101 应被建单');
    assert.match(createdIssues[0]!.title, /PR #101/);
    assert.deepStrictEqual(createdIssues[0]!.labels, ['needs-e2e']);

    // 2. 同一窗口重跑 schedule：PR #101 与 PR #103 均已有 open 提醒单，不得重复创建
    await runner(
      mockGithub,
      { eventName: 'schedule', repo: { owner: 'zhuzhaoyun', repo: 'Molio' } },
      { env: { INPUT_DRY_RUN: '', INPUT_LOOKBACK_HOURS: '24' } },
      fakeRequire,
      silentConsole,
    );
    assert.strictEqual(createdIssues.length, 1, '已有 open 提醒单时重跑 schedule 不得重复建单');

    // 3. workflow_dispatch 默认 dry_run=true：不得创建任何 Issue
    createdIssues.length = 0;
    await runner(
      mockGithub,
      { eventName: 'workflow_dispatch', repo: { owner: 'zhuzhaoyun', repo: 'Molio' } },
      { env: { INPUT_DRY_RUN: 'true', INPUT_LOOKBACK_HOURS: '24' } },
      fakeRequire,
      silentConsole,
    );
    assert.strictEqual(createdIssues.length, 0, 'workflow_dispatch dry_run=true 时不得建单');
  });
});
