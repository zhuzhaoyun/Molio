// 仓库跨文件同源与文档不变量守卫（/correct Encode Lessons in Structure）：
// 放置在 apps/desktop/test/ 下（与 release-workflow-publish-race.test.js 等仓库级脚本守卫同级），
// 无需修改 pr-check.yml 或根 package.json 即可在 PR CI（Windows + macOS）与根 `pnpm test` 中自动执行。
//
// 1. install.sh 内嵌的 COMPOSE_EOF 有效 YAML 行必须与根 docker-compose.yml 完全一致（引号与块标量感知剥除注释），
//    且内嵌的 ENV_EXAMPLE_EOF 必须与根 .env.example（含全部 # 注释示例行）严格逐行一致。
// 2. daemon 与 desktop 的 DEFAULT_AUTH_URL 必须一致。
// 3. 根 AGENTS.md 与 CLAUDE.md 禁止带 UTF-8 BOM、禁止批量替换乱码、禁止循环自指（AGENTS.md 必须保留 ocr review 方式 A），
//    引用的子包文档与 Rule <-> Enforcement 表中列出的所有门禁产物文件必须 100% 真实存在，关键同步文档不得残留 Git 冲突标记。
// 4. AGENTS.md 与 CLAUDE.md 的共享规范章节（核心流程保护清单、项目结构包集、CI 工作流、分支/PR/可发布性/版本发布规范、结构化门禁表）
//    必须逐节同源对齐（提取章节时感知围栏代码块，避免把脚本注释 `#` 误判为 Markdown 标题）。
// 5. apps/cli/CLAUDE.md 不得残留过期“不做 write / import”或误导性“离线只读回退”描述。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function readRepoFile(relPath) {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
}

/**
 * 引号与块标量感知的 YAML 行尾注释剥离：
 * - 单引号 `'...'`（`''` 转义）与双引号 `"..."`（`\"` 转义）内部的 `#` 视为字面值保留；
 * - 块标量（行尾 `|` / `>` / `|-` / `>+` 等）的缩进内容行整体保留不剥 `#`；
 * - 仅剥除引号外部且前置空白（或行首）的 `#` 注释。
 */
export function activeComposeLines(text) {
  const out = [];
  let blockScalarIndent = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const leadingSpaces = /^(\s*)/.exec(rawLine)[1].length;
    const trimmed = rawLine.trim();

    if (blockScalarIndent !== null) {
      if (trimmed.length === 0) continue;
      if (leadingSpaces > blockScalarIndent) {
        out.push(rawLine.trimEnd());
        continue;
      }
      blockScalarIndent = null;
    }

    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;

    let inSingle = false;
    let inDouble = false;
    let commentIdx = -1;

    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (inSingle) {
        if (ch === '\'' && rawLine[i + 1] === '\'') {
          i++;
          continue;
        }
        if (ch === '\'') inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === '\'') {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
        commentIdx = i;
        break;
      }
    }

    const effective = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trimEnd();
    if (!effective.trim()) continue;
    out.push(effective);

    // Detect YAML block scalar indicator (`|` or `>`) at end of key/list line
    if (
      /:\s*[|>](?:[+-]?\d*|\d*[+-]?)$/.test(effective) ||
      /^-\s*[|>](?:[+-]?\d*|\d*[+-]?)$/.test(effective.trim())
    ) {
      blockScalarIndent = leadingSpaces;
    }
  }

  return out;
}

/**
 * 从 shell 脚本中提取 `cat > <targetFile> << '<delimiter>'` 单引号 heredoc 正文：
 * - 允许 `cat` / `>` / `<<` 之间出现合法横向空白（空格或制表符）；
 * - 结束符必须独占一整行精确匹配（防止 `COMPOSE_EOF_BAD` 或尾随字符蒙混过关）。
 */
export function extractHeredoc(scriptText, targetFile, delimiter) {
  const normalized = scriptText.replace(/\r\n/g, '\n');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `^[ \\t]*cat[ \\t]+>[ \\t]*${esc(targetFile)}[ \\t]+<<[ \\t]*'${esc(delimiter)}'[ \\t]*\\n([\\s\\S]*?)\\n${esc(delimiter)}(?:\\n|$)`,
    'm',
  );
  const match = re.exec(normalized);
  return match ? match[1] : null;
}

/**
 * 按 Markdown 标题提取指定小节正文（从该标题下一行直到同级或更高级标题之前）。
 * 全程跟踪围栏代码块（行首可选缩进 + 三个及以上 `` ` `` 或 `~`），围栏内忽略 `#` 标题匹配。
 */
export function extractMarkdownSection(markdown, headingLine) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const levelMatch = /^(#+)\s+/.exec(headingLine);
  assert.ok(levelMatch, `非法标题模式：${headingLine}`);
  const level = levelMatch[1].length;

  let fenceChar = null;
  let fenceLen = 0;

  const updateFence = (line) => {
    if (fenceChar === null) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2];
        // CommonMark: backtick fence info string cannot contain backticks
        if (marker[0] === '`' && info.includes('`')) return false;
        fenceChar = marker[0];
        fenceLen = marker.length;
        return true;
      }
      return false;
    }
    const closeMatch = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
      fenceChar = null;
      fenceLen = 0;
      return true;
    }
    return false;
  };

  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const toggled = updateFence(lines[i]);
    if (!toggled && fenceChar === null && lines[i].trim() === headingLine.trim()) {
      startIdx = i;
      break;
    }
  }
  assert.ok(startIdx >= 0, `未找到章节标题：${headingLine}`);

  const body = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const toggled = updateFence(lines[i]);
    if (!toggled && fenceChar === null) {
      const m = /^(#+)\s+/.exec(lines[i]);
      if (m && m[1].length <= level) break;
    }
    body.push(lines[i]);
  }
  return body.join('\n').trim();
}

describe('跨文件配置与 Agent 指令同源守卫', () => {
  it('install.sh 内嵌的 docker-compose.yml 与 .env.example 与根目录文件完全一致（严格校验 heredoc 与注释）', () => {
    const installSh = readRepoFile('install.sh');
    const composeBlock = extractHeredoc(installSh, 'docker-compose.yml', 'COMPOSE_EOF');
    assert.ok(composeBlock !== null, 'install.sh 中未找到合法的 COMPOSE_EOF 内嵌块');
    const embedded = activeComposeLines(composeBlock);
    const rootCompose = activeComposeLines(readRepoFile('docker-compose.yml'));
    assert.deepEqual(
      embedded,
      rootCompose,
      'install.sh 内嵌的 docker-compose.yml 与根目录 docker-compose.yml 配置不一致',
    );

    const envBlock = extractHeredoc(installSh, '.env.example', 'ENV_EXAMPLE_EOF');
    assert.ok(envBlock !== null, 'install.sh 中未找到合法的 ENV_EXAMPLE_EOF 内嵌块');
    const normalizeEnvText = (txt) => txt.replace(/\r\n/g, '\n').trim();
    assert.deepEqual(
      normalizeEnvText(envBlock).split('\n'),
      normalizeEnvText(readRepoFile('.env.example')).split('\n'),
      'install.sh 内嵌的 ENV_EXAMPLE_EOF 与根目录 .env.example（含注释示例行）逐行不一致',
    );

    // 自检：heredoc 结束符必须独占一整行精确匹配，前缀/后缀字符不得蒙混过关
    assert.equal(
      extractHeredoc("cat  >  docker-compose.yml  <<  'COMPOSE_EOF'\nservices:\nCOMPOSE_EOF\n", 'docker-compose.yml', 'COMPOSE_EOF'),
      'services:',
      'extractHeredoc 应允许合法横向空白',
    );
    assert.equal(
      extractHeredoc("cat > docker-compose.yml << 'COMPOSE_EOF'\nservices:\nCOMPOSE_EOF_BAD\n", 'docker-compose.yml', 'COMPOSE_EOF'),
      null,
      'extractHeredoc 不得把 COMPOSE_EOF_BAD 误判为 COMPOSE_EOF 结束符',
    );
    assert.equal(
      extractHeredoc("cat > .env.example << 'ENV_EXAMPLE_EOF'\n# A=1\nENV_EXAMPLE_EOF trailing\n", '.env.example', 'ENV_EXAMPLE_EOF'),
      null,
      'extractHeredoc 不得接受带尾随字符的结束符行',
    );

    // 自检：双引号/单引号/块标量内的 ` #` 字面量不得被当成注释剥离
    assert.notDeepEqual(
      activeComposeLines('TOKEN: "abc # 111" # trailing comment'),
      activeComposeLines('TOKEN: "abc # 999" # other comment'),
      'activeComposeLines 不得误剥双引号字符串内的 # 字面值',
    );
    assert.notDeepEqual(
      activeComposeLines("TOKEN: 'abc # 111'"),
      activeComposeLines("TOKEN: 'abc # 999'"),
      'activeComposeLines 不得误剥单引号字符串内的 # 字面值',
    );
    assert.notDeepEqual(
      activeComposeLines('cmd: |\n  echo "hello # 1"\n  # block line 1'),
      activeComposeLines('cmd: |\n  echo "hello # 1"\n  # block line 2'),
      'activeComposeLines 不得误剥 YAML 块标量内的有效内容行',
    );
  });

  it('daemon 与 desktop 的 DEFAULT_AUTH_URL 常量保持同源一致', () => {
    const daemonAuth = readRepoFile('apps/daemon/src/core/auth/auth-client.ts');
    const desktopMain = readRepoFile('apps/desktop/src/main.js');
    const m1 = /DEFAULT_AUTH_URL\s*=\s*['"]([^'"]+)['"]/.exec(daemonAuth);
    const m2 = /DEFAULT_AUTH_URL\s*=\s*['"]([^'"]+)['"]/.exec(desktopMain);
    assert.ok(m1 && m2, '未能从 auth-client.ts 或 desktop/src/main.js 提取 DEFAULT_AUTH_URL');
    assert.equal(m1[1], m2[1], `DEFAULT_AUTH_URL 漂移：daemon=${m1[1]} vs desktop=${m2[1]}`);
  });

  it('AGENTS.md 与 CLAUDE.md 无 BOM/自指/死链，门禁产物路径 100% 存在，且共享规范章节严格同源', () => {
    const agentsMd = readRepoFile('AGENTS.md');
    const claudeMd = readRepoFile('CLAUDE.md');

    for (const [docName, content] of [['AGENTS.md', agentsMd], ['CLAUDE.md', claudeMd]]) {
      assert.ok(!content.startsWith('\uFEFF'), `${docName} 首行不得包含 UTF-8 BOM`);
      assert.doesNotMatch(content, /Codex\s*[/、]\s*Codex/, `${docName} 残留批量替换乱码 "Codex / Codex"`);
      assert.doesNotMatch(content, /\.Codex\//, `${docName} 残留错误配置目录名 ".Codex/"`);

      const refs = [...content.matchAll(/→\s*((?:apps|packages)\/[A-Za-z0-9_./-]+\.md)/g)].map((m) => m[1]);
      assert.ok(refs.length >= 5, `${docName} 应列出各子包指令文档指引`);
      const missingRefs = refs.filter((rel) => !existsSync(resolve(REPO_ROOT, rel)));
      assert.deepEqual(missingRefs, [], `${docName} 引用了不存在的子包文档：\n  ${missingRefs.join('\n  ')}`);

      for (const pkg of ['@molio/contracts', 'dsh-plugin-molio', '@molio/daemon', '@molio/web', '@molio/desktop', '@molio/cloud', '@molio/cli']) {
        assert.ok(content.includes(pkg), `${docName} 的项目结构缺失活跃包 ${pkg}`);
      }

      // 校验 Rule <-> Enforcement 表中列出的所有反引号仓库路径 100% 真实存在（禁止引用未合入分支的悬空文件）
      const gateSection = extractMarkdownSection(content, '## 结构化门禁映射 (Rule <-> Enforcement)');
      const tableRows = gateSection
        .split('\n')
        .filter((l) => l.trim().startsWith('|') && !l.includes('Rule / Mistake Class') && !l.includes(':---'));
      assert.ok(tableRows.length >= 6, `${docName} 的 Rule <-> Enforcement 表至少应包含 6 条门禁记录`);

      const missingArtifacts = [];
      for (const row of tableRows) {
        const cols = row.split('|').map((c) => c.trim()).filter(Boolean);
        const artifactCol = cols[2] || '';
        const paths = [...artifactCol.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        assert.ok(paths.length >= 1, `${docName} 门禁表行缺少反引号产物路径：${row}`);
        for (const p of paths) {
          if (!existsSync(resolve(REPO_ROOT, p))) {
            missingArtifacts.push(`${docName} → ${p}`);
          }
        }
      }
      assert.deepEqual(
        missingArtifacts,
        [],
        `Rule <-> Enforcement 表引用了当前分支不存在的文件：\n  ${missingArtifacts.join('\n  ')}`,
      );
    }

    // AGENTS.md 必须保留跨工具 `ocr review` 全自动审查说明，且不得出现“见仓库根 AGENTS.md”的循环自指
    assert.ok(
      agentsMd.includes('ocr review --from origin/main --to HEAD'),
      'AGENTS.md 必须包含 `ocr review` 全自动审查命令配置（供非 Claude 工具与人工使用）',
    );
    assert.ok(
      !agentsMd.includes('见仓库根 `AGENTS.md`'),
      'AGENTS.md 不得出现“见仓库根 `AGENTS.md`”的循环自指',
    );

    // 共享章节逐节同源比对（仅允许 Project Structure 中 `AGENTS.md` vs `CLAUDE.md` 的文件名差异）
    const normalizeEntryDocName = (s) =>
      s
        .replace(/`AGENTS\.md`（与同目录 `CLAUDE\.md` 同源）/g, '`ENTRY.md`')
        .replace(/`CLAUDE\.md` 文件/g, '`ENTRY.md`')
        .replace(/\bAGENTS\.md\b/g, 'ENTRY.md')
        .replace(/\bCLAUDE\.md\b/g, 'ENTRY.md');

    const sharedHeadings = [
      '## Project Structure (pnpm Monorepo)',
      '### E2E 核心流程保护',
      '### CI 工作流',
      '### 分支命名',
      '### Commit Message',
      '### PR 合并规则',
      '### 可发布性要求（硬性）',
      '### 版本发布规范（Semver）',
      '## 结构化门禁映射 (Rule <-> Enforcement)',
    ];
    for (const heading of sharedHeadings) {
      const aSec = normalizeEntryDocName(extractMarkdownSection(agentsMd, heading));
      const cSec = normalizeEntryDocName(extractMarkdownSection(claudeMd, heading));
      assert.equal(aSec, cSec, `AGENTS.md 与 CLAUDE.md 的共享章节「${heading}」内容漂移不一致`);
    }

    // 显式确认提取出的 Semver 规范未被围栏代码块中的 `# 内部测试` 截断，真正包含后半节内容
    const semverSection = extractMarkdownSection(agentsMd, '### 版本发布规范（Semver）');
    assert.ok(
      semverSection.includes('dsh-plugin-molio 独立发布') &&
        semverSection.includes('registry.npmmirror.com/dsh-plugin-molio/sync'),
      'extractMarkdownSection 提取「### 版本发布规范（Semver）」被代码块内 # 注释截断，缺失后半节内容',
    );

    // 自检：extractMarkdownSection 必须同时感知 ``` 与 ~~~ 围栏，忽略围栏内的 `#` 行
    const fencedSample = [
      '### 示例小节',
      '```bash',
      '# 围栏内井号注释不得截断',
      'echo ok',
      '```',
      '~~~sh',
      '## 波浪线围栏内也不得截断',
      '~~~',
      '后半节正文',
      '### 下一小节',
      '不应包含',
    ].join('\n');
    const extractedSample = extractMarkdownSection(fencedSample, '### 示例小节');
    assert.ok(
      extractedSample.includes('后半节正文') && !extractedSample.includes('不应包含'),
      'extractMarkdownSection 必须跳过 ``` / ~~~ 围栏代码块中的 # 行并正确停在下一个同级标题',
    );

    // 关键同步文档不得残留 Git 合并冲突标记
    const conflictMarkerRe = /^(?:<{7}(?:\s|$)|>{7}(?:\s|$)|={7}\r?$)/m;
    const syncedDocs = [
      'AGENTS.md',
      'CLAUDE.md',
      'apps/cli/CLAUDE.md',
      'apps/cli/AGENTS.md',
      'apps/cloud/AGENTS.md',
      'apps/daemon/AGENTS.md',
      'apps/desktop/AGENTS.md',
      'apps/web/AGENTS.md',
      'install.sh',
      'docker-compose.yml',
      '.env.example',
    ];
    for (const relPath of syncedDocs) {
      assert.doesNotMatch(
        readRepoFile(relPath),
        conflictMarkerRe,
        `${relPath} 残留 Git 合并冲突标记`,
      );
    }
  });

  it('apps/cli/CLAUDE.md 的架构说明与现行写入/离线回退能力一致（无过期只读误导）', () => {
    const cliDoc = readRepoFile('apps/cli/CLAUDE.md');
    assert.doesNotMatch(
      cliDoc,
      /不做\s*write\s*\/\s*import/,
      'apps/cli/CLAUDE.md 仍残留过期的“不做 write / import”红线（0.2.0 已支持 kb write/append/import）',
    );
    assert.doesNotMatch(
      cliDoc,
      /离线只读回退|离线只读访问/,
      'apps/cli/CLAUDE.md 不得误称 local-fallback.ts 为“离线只读回退/离线只读访问”（daemon 不可达且未显式指定 URL 时读写命令均可回退到本地文件操作）',
    );
    assert.ok(
      cliDoc.includes('local-fallback.ts'),
      'apps/cli/CLAUDE.md 应说明 local-fallback.ts 的离线本地回退与路径安全边界',
    );
  });
});
