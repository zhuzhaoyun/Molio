/**
 * area-map.json 与 E2E 覆盖率提醒工作流的结构及行为契约。
 *
 * 1. 合法 JSON（防 git 文本合并漏逗号导致整条 PR 门禁崩溃）。
 * 2. areas.*.specs 里的每个名字都在 specs 表注册。
 * 3. specs.<name>.file 指向真实存在的 spec 文件，且无重复指向。
 * 4. 所有 apps/web/e2e/*.spec.ts 文件都必须显式声明 @area 与 @priority P0|P1|P2（关闭无注释豁免后门）：
 *    - @area 必须存在于 area-map.json 的 areas 表；
 *    - 所有 P0/P1/P2 spec 都必须在 specs 表注册，且头注释 @priority 必须与 specs.<name>.priority 一致；
 *    - P0/P1 spec 还必须挂入头注释声明的 areas.<@area>.specs（并至少归属一个 area，防 select-specs 漏选或 impact-analysis 漏报）；
 *      P2 仅在 nightly 全量执行，允许不挂入 areas.*.specs。
 * 5. coreFlowFiles 作为核心流程保护的单一数据源存在于 area-map.json 且路径真实存在；
 *    直接提取并执行 .github/workflows/coverage-reminder.yml 的脚本，实测验证：
 *    并发互斥、schedule 真写建单、缺失 needs-e2e 标签 404 自动补建、>30 文件 PR 分页不截断、
 *    非 .spec.ts 不豁免、独立夹具 dry_run 生效、已关闭/无标签降级单去重、查重失败 fail-closed、
 *    建单失败显式报错以及 lookback_hours 上限护栏。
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

  it('coreFlowFiles 完整且 coverage-reminder.yml 结构合规（无表达式注入 + concurrency 互斥）', () => {
    const map = readAreaMap();
    assert.ok(Array.isArray(map.coreFlowFiles) && map.coreFlowFiles.length >= 20, 'area-map.json 必须提供完整的 coreFlowFiles 列表');
    const missingCore = map.coreFlowFiles.filter((rel) => !existsSync(resolve(REPO_ROOT, rel)));
    assert.deepStrictEqual(missingCore, [], `coreFlowFiles 包含不存在的路径：\n  ${missingCore.join('\n  ')}`);

    const wf = readFileSync(COVERAGE_WORKFLOW_PATH, 'utf8');
    assert.match(wf, /^concurrency:\r?\n\s+group:\s*coverage-reminder\r?\n\s+cancel-in-progress:\s*false\b/m, 'coverage-reminder.yml 必须在顶层配置 concurrency 防定时与手动并发双跑');
    const scriptBody = extractGithubScriptBody(wf);
    assert.ok(!scriptBody.includes('${{'), 'script 内部不得直接把 ${{ ... }} 拼接进 JS 代码，应通过 env 传入');
  });
});

interface MockPr {
  number: number;
  title: string;
  html_url: string;
  merged_at: string;
  updated_at: string;
}

interface MockIssue {
  title: string;
  state?: 'open' | 'closed';
  labels?: string[];
  pull_request?: Record<string, unknown>;
}

interface HarnessOptions {
  prPages: MockPr[][];
  filesByPr: Record<number, Array<{ filename: string }>>;
  existingIssues?: MockIssue[];
  labelExists?: boolean;
  listIssuesError?: Error & { status?: number };
  onCreateIssue?: (params: { title: string; labels?: string[] }) => Promise<void> | void;
}

function createCoverageReminderHarness(opts: HarnessOptions) {
  const wf = readFileSync(COVERAGE_WORKFLOW_PATH, 'utf8');
  const scriptBody = extractGithubScriptBody(wf);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...vals: unknown[]) => Promise<void>;
  const runner = new AsyncFunction('github', 'context', 'core', 'process', 'require', 'console', scriptBody);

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

  const createdLabels: unknown[] = [];
  const createdIssues: Array<{ title: string; labels?: string[] }> = [];
  const failedMessages: string[] = [];
  const storedIssues: MockIssue[] = [...(opts.existingIssues ?? [])];
  let hasLabel = opts.labelExists ?? false;
  let pullsListCalls = 0;
  let listFilesPaginateCalls = 0;
  let listIssuesPaginateCalls = 0;
  let lastListIssuesOpts: Record<string, unknown> | undefined;

  const listFilesFn = async () => {
    throw new Error('must call github.paginate(github.rest.pulls.listFiles, ...) instead of unpaginated listFiles');
  };
  const listForRepoFn = async () => {
    throw new Error('must call github.paginate(github.rest.issues.listForRepo, ...) instead of unpaginated listForRepo');
  };

  const mockGithub = {
    rest: {
      pulls: {
        list: async ({ page }: { page: number }) => {
          pullsListCalls++;
          return { data: opts.prPages[page - 1] ?? [] };
        },
        listFiles: listFilesFn,
      },
      issues: {
        listForRepo: listForRepoFn,
        getLabel: async () => {
          if (hasLabel) return { data: { name: 'needs-e2e' } };
          const e = new Error('Not Found') as Error & { status: number };
          e.status = 404;
          throw e;
        },
        createLabel: async (params: unknown) => {
          hasLabel = true;
          createdLabels.push(params);
          return { data: params };
        },
        create: async (params: { title: string; labels?: string[] }) => {
          if (opts.onCreateIssue) {
            await opts.onCreateIssue(params);
          }
          createdIssues.push(params);
          storedIssues.push({ title: params.title, state: 'open', labels: params.labels });
          return { data: params };
        },
      },
    },
    paginate: async (fn: unknown, paginateOpts: Record<string, unknown>) => {
      if (fn === listForRepoFn) {
        listIssuesPaginateCalls++;
        lastListIssuesOpts = paginateOpts;
        if (opts.listIssuesError) throw opts.listIssuesError;
        return [...storedIssues];
      }
      if (fn === listFilesFn) {
        listFilesPaginateCalls++;
        return opts.filesByPr[Number(paginateOpts.pull_number)] ?? [];
      }
      throw new Error('Unexpected github.paginate target');
    },
  };

  const mockCore = {
    setFailed: (msg: string) => {
      failedMessages.push(msg);
    },
  };
  const silentConsole = { log: () => {}, warn: () => {}, error: () => {} };

  return {
    createdLabels,
    createdIssues,
    failedMessages,
    get pullsListCalls() {
      return pullsListCalls;
    },
    get listFilesPaginateCalls() {
      return listFilesPaginateCalls;
    },
    get listIssuesPaginateCalls() {
      return listIssuesPaginateCalls;
    },
    get lastListIssuesOpts() {
      return lastListIssuesOpts;
    },
    async run(eventName: 'schedule' | 'workflow_dispatch', env: { INPUT_DRY_RUN?: string; INPUT_LOOKBACK_HOURS?: string }) {
      await runner(
        mockGithub,
        { eventName, repo: { owner: 'zhuzhaoyun', repo: 'Molio' } },
        mockCore,
        { env: { INPUT_DRY_RUN: env.INPUT_DRY_RUN ?? '', INPUT_LOOKBACK_HOURS: env.INPUT_LOOKBACK_HOURS ?? '' } },
        fakeRequire,
        silentConsole,
      );
    },
  };
}

describe('coverage-reminder.yml 行为契约与回归防护', () => {
  const sampleCoreFile = readAreaMap().coreFlowFiles![0]!;
  const recentIso = () => new Date(Date.now() - 60_000).toISOString();

  it('schedule 覆盖 >30 文件分页、404 自动建标签、跨页同 PR 去重、排除 PR 对象与重跑幂等', async () => {
    const nowIso = recentIso();
    // 35 个文件：第 35 个是核心文件 + 非 spec 的 area-map.json（不得豁免）
    const pr101Files = [
      ...Array.from({ length: 33 }, (_, idx) => ({ filename: `apps/web/src/utils/dummy-${idx}.ts` })),
      { filename: 'apps/web/e2e/area-map.json' },
      { filename: sampleCoreFile },
    ];
    // 35 个文件：第 1 个是核心文件，第 35 个是真 E2E spec（分页完整时不误报）
    const pr102Files = [
      { filename: sampleCoreFile },
      ...Array.from({ length: 33 }, (_, idx) => ({ filename: `apps/web/src/utils/other-${idx}.ts` })),
      { filename: 'apps/web/e2e/home.spec.ts' },
    ];
    // 模拟 pulls.list 翻页抖动导致 PR #101 在第 1 页和第 2 页重复出现
    const page1 = [
      { number: 101, title: 'Core change without spec', html_url: 'https://example/pr/101', merged_at: nowIso, updated_at: nowIso },
      { number: 102, title: 'Core change with 35th file spec', html_url: 'https://example/pr/102', merged_at: nowIso, updated_at: nowIso },
      { number: 103, title: 'Already reminded core change', html_url: 'https://example/pr/103', merged_at: nowIso, updated_at: nowIso },
      { number: 104, title: 'PR object must not block issue creation', html_url: 'https://example/pr/104', merged_at: nowIso, updated_at: nowIso },
      // 补足 100 条以触发第 2 页拉取
      ...Array.from({ length: 96 }, (_, i) => ({
        number: 1000 + i,
        title: `Unmerged closed PR ${i}`,
        html_url: `https://example/pr/${1000 + i}`,
        merged_at: '',
        updated_at: nowIso,
      })),
    ];
    const page2 = [
      { number: 101, title: 'Core change without spec', html_url: 'https://example/pr/101', merged_at: nowIso, updated_at: nowIso },
    ];

    const h = createCoverageReminderHarness({
      prPages: [page1, page2],
      filesByPr: {
        101: pr101Files,
        102: pr102Files,
        103: [{ filename: sampleCoreFile }],
        104: [{ filename: sampleCoreFile }],
      },
      existingIssues: [
        { state: 'open', title: '[needs-e2e] PR #103: Already reminded core change', labels: ['needs-e2e'] },
        // GitHub issues.listForRepo 会返回 PR 对象，带 pull_request 字段的必须排除
        { state: 'open', title: '[needs-e2e] PR #104: PR object must not block issue creation', pull_request: { url: 'https://example/pr/104' } },
      ],
      labelExists: false,
    });

    await h.run('schedule', { INPUT_DRY_RUN: '', INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(h.failedMessages, []);
    assert.strictEqual(h.listFilesPaginateCalls, 4, '跨页重复的 PR #101 去重后仅查 4 个 PR 的文件列表');
    assert.strictEqual(h.listIssuesPaginateCalls, 1, '建单前应走 github.paginate 拉取已有提醒单去重');
    assert.strictEqual(h.lastListIssuesOpts?.state, 'all', '查重必须使用 state=all');
    assert.strictEqual('labels' in (h.lastListIssuesOpts ?? {}), false, '查重不得强绑定 labels 过滤');
    assert.strictEqual(h.createdLabels.length, 1, '远端 404 时应自动补建 needs-e2e 标签');
    assert.strictEqual(h.createdIssues.length, 2, '仅 PR #101（同轮去重后建 1 次）与 PR #104（排除 PR 对象）应建单');
    assert.deepStrictEqual(
      h.createdIssues.map((i) => i.title),
      [
        '[needs-e2e] PR #101: Core change without spec',
        '[needs-e2e] PR #104: PR object must not block issue creation',
      ],
    );
    assert.deepStrictEqual(h.createdIssues[0]!.labels, ['needs-e2e']);

    // 同一窗口重跑 schedule：全部已有提醒单，不得重复创建
    await h.run('schedule', { INPUT_DRY_RUN: '', INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(h.failedMessages, []);
    assert.strictEqual(h.createdIssues.length, 2, '已有提醒单时重跑 schedule 不得重复建单');
  });

  it('独立夹具验证 workflow_dispatch dry_run：true/缺省时 0 写入，false 时真实补建标签并建单', async () => {
    const nowIso = recentIso();
    const makeFixture = () =>
      createCoverageReminderHarness({
        prPages: [
          [{ number: 201, title: 'Unreminded core PR', html_url: 'https://example/pr/201', merged_at: nowIso, updated_at: nowIso }],
        ],
        filesByPr: { 201: [{ filename: sampleCoreFile }] },
        existingIssues: [],
        labelExists: false,
      });

    // dry_run=true：面对尚未提醒的 PR 也必须是 0 createLabel、0 issues.create
    const dryTrue = makeFixture();
    await dryTrue.run('workflow_dispatch', { INPUT_DRY_RUN: 'true', INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(dryTrue.failedMessages, []);
    assert.strictEqual(dryTrue.createdLabels.length, 0, 'dry_run=true 不得创建标签');
    assert.strictEqual(dryTrue.createdIssues.length, 0, 'dry_run=true 不得创建 Issue');
    assert.strictEqual(dryTrue.listIssuesPaginateCalls, 0, 'dry_run=true 不应进入建单查重写路径');

    // dry_run 缺省（空串）：同样必须保持 dry-run 安全默认
    const dryDefault = makeFixture();
    await dryDefault.run('workflow_dispatch', { INPUT_DRY_RUN: '', INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(dryDefault.failedMessages, []);
    assert.strictEqual(dryDefault.createdLabels.length, 0, 'dry_run 缺省不得创建标签');
    assert.strictEqual(dryDefault.createdIssues.length, 0, 'dry_run 缺省不得创建 Issue');

    // dry_run=false：同一夹具下恰好补建标签并建出 1 条提醒单（证明上方 dry-run 测试非假绿）
    const dryFalse = makeFixture();
    await dryFalse.run('workflow_dispatch', { INPUT_DRY_RUN: 'false', INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(dryFalse.failedMessages, []);
    assert.strictEqual(dryFalse.createdLabels.length, 1, 'dry_run=false 应自动补建标签');
    assert.strictEqual(dryFalse.createdIssues.length, 1, 'dry_run=false 应为尚未提醒的 PR #201 建单');
    assert.match(dryFalse.createdIssues[0]!.title, /^\[needs-e2e\] PR #201:/);
  });

  it('已关闭的 [needs-e2e] Issue（即便摘掉标签）去重生效，不重复开单', async () => {
    const nowIso = recentIso();
    const h = createCoverageReminderHarness({
      prPages: [
        [{ number: 301, title: 'Closed reminder PR', html_url: 'https://example/pr/301', merged_at: nowIso, updated_at: nowIso }],
      ],
      filesByPr: { 301: [{ filename: sampleCoreFile }] },
      existingIssues: [
        { state: 'closed', title: '[needs-e2e] PR #301: Closed reminder PR', labels: [] },
      ],
      labelExists: true,
    });

    await h.run('schedule', { INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(h.failedMessages, []);
    assert.strictEqual(h.lastListIssuesOpts?.state, 'all');
    assert.strictEqual('labels' in (h.lastListIssuesOpts ?? {}), false);
    assert.strictEqual(h.createdIssues.length, 0, '窗口内已关闭提醒单不得被重复开单');
  });

  it('422 无标签降级建单后再次运行仍能按标题去重，不重复刷单', async () => {
    const nowIso = recentIso();
    const h = createCoverageReminderHarness({
      prPages: [
        [{ number: 302, title: 'Label rejected 422 PR', html_url: 'https://example/pr/302', merged_at: nowIso, updated_at: nowIso }],
      ],
      filesByPr: { 302: [{ filename: sampleCoreFile }] },
      existingIssues: [],
      labelExists: true,
      onCreateIssue: (params) => {
        if (params.labels && params.labels.length > 0) {
          const e = new Error('Validation Failed: invalid label') as Error & { status: number };
          e.status = 422;
          throw e;
        }
      },
    });

    await h.run('schedule', { INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(h.failedMessages, []);
    assert.strictEqual(h.createdIssues.length, 1, '带标签 422 后应降级无标签建单成功');
    assert.strictEqual(h.createdIssues[0]!.labels, undefined, '降级建单不应携带 labels');

    // 再次运行：能识别之前无标签降级建出的单并去重
    await h.run('schedule', { INPUT_LOOKBACK_HOURS: '24' });
    assert.deepStrictEqual(h.failedMessages, []);
    assert.strictEqual(h.createdIssues.length, 1, '无标签降级单重跑时仍必须去重，不得二次建单');
  });

  it('查重 listForRepo 抛 503 时 fail-closed：0 建单并显式失败', async () => {
    const nowIso = recentIso();
    const err503 = Object.assign(new Error('Service Unavailable'), { status: 503 });
    const h = createCoverageReminderHarness({
      prPages: [
        [{ number: 303, title: 'Should not duplicate on 503', html_url: 'https://example/pr/303', merged_at: nowIso, updated_at: nowIso }],
      ],
      filesByPr: { 303: [{ filename: sampleCoreFile }] },
      existingIssues: [],
      labelExists: false,
      listIssuesError: err503,
    });

    await h.run('schedule', { INPUT_LOOKBACK_HOURS: '24' });
    assert.strictEqual(h.createdLabels.length, 0, '查重失败时不得继续补建标签');
    assert.strictEqual(h.createdIssues.length, 0, '查重失败必须 fail-closed，0 次建单');
    assert.strictEqual(h.failedMessages.length, 1, '查重失败必须调用 core.setFailed');
    assert.match(h.failedMessages[0]!, /deduplication|Service Unavailable/i);
  });

  it('issues.create 抛 403 或 422 回退仍失败时，任务显式失败而不静默吞错', async () => {
    const nowIso = recentIso();
    const h403 = createCoverageReminderHarness({
      prPages: [
        [{ number: 304, title: 'Forbidden issue create PR', html_url: 'https://example/pr/304', merged_at: nowIso, updated_at: nowIso }],
      ],
      filesByPr: { 304: [{ filename: sampleCoreFile }] },
      existingIssues: [],
      labelExists: true,
      onCreateIssue: () => {
        throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
      },
    });

    await h403.run('schedule', { INPUT_LOOKBACK_HOURS: '24' });
    assert.strictEqual(h403.createdIssues.length, 0);
    assert.strictEqual(h403.failedMessages.length, 1, '403 建单失败必须显式调用 core.setFailed');
    assert.match(h403.failedMessages[0]!, /PR #304/);

    const h422RetryFail = createCoverageReminderHarness({
      prPages: [
        [{ number: 305, title: 'Fallback also fails PR', html_url: 'https://example/pr/305', merged_at: nowIso, updated_at: nowIso }],
      ],
      filesByPr: { 305: [{ filename: sampleCoreFile }] },
      existingIssues: [],
      labelExists: true,
      onCreateIssue: (params) => {
        if (params.labels) {
          throw Object.assign(new Error('Validation Failed'), { status: 422 });
        }
        throw Object.assign(new Error('Internal Server Error'), { status: 500 });
      },
    });

    await h422RetryFail.run('schedule', { INPUT_LOOKBACK_HOURS: '24' });
    assert.strictEqual(h422RetryFail.createdIssues.length, 0);
    assert.strictEqual(h422RetryFail.failedMessages.length, 1, '422 无标签回退仍失败时也必须显式失败');
    assert.match(h422RetryFail.failedMessages[0]!, /PR #305/);
  });

  it('lookback_hours 超过上限（720h）或非法值时直接拦截且不触发 API 请求', async () => {
    const nowIso = recentIso();
    for (const badVal of ['721', '99999', '0', '-12', 'abc', '24.5']) {
      const h = createCoverageReminderHarness({
        prPages: [
          [{ number: 306, title: 'Should never be queried', html_url: 'https://example/pr/306', merged_at: nowIso, updated_at: nowIso }],
        ],
        filesByPr: { 306: [{ filename: sampleCoreFile }] },
      });
      await h.run('workflow_dispatch', { INPUT_DRY_RUN: 'true', INPUT_LOOKBACK_HOURS: badVal });
      assert.strictEqual(h.pullsListCalls, 0, `非法 lookback_hours='${badVal}' 不得调用 pulls.list`);
      assert.strictEqual(h.createdIssues.length, 0);
      assert.strictEqual(h.failedMessages.length, 1, `非法 lookback_hours='${badVal}' 必须调用 core.setFailed`);
    }

    // 边界值 720h 放行
    const hValid = createCoverageReminderHarness({
      prPages: [[]],
      filesByPr: {},
    });
    await hValid.run('workflow_dispatch', { INPUT_DRY_RUN: 'true', INPUT_LOOKBACK_HOURS: '720' });
    assert.deepStrictEqual(hValid.failedMessages, []);
    assert.strictEqual(hValid.pullsListCalls, 1, '边界值 720h 应正常执行查询');
  });
});
