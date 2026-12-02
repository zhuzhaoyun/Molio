/**
 * release.yml 结构守卫（切片④）：smoke job 必须包含向量实装冒烟步与体积
 * tripwire。release.yml 只在 tag/dispatch 时运行、PR 不跑——结构断言就是它
 * 在合并前的唯一门禁（范式：release-workflow-publish-race.test.js）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workflow = readFileSync(
  path.resolve(__dirname, '../../../.github/workflows/release.yml'),
  'utf-8'
);

/** 取指定 name 的 step 块（到下一个 "- name:" 或文件尾） */
function stepBody(stepName) {
  const start = workflow.indexOf(`name: ${stepName}`);
  assert.notEqual(start, -1, `step "${stepName}" not found in release.yml`);
  const next = workflow.indexOf('- name:', start + 1);
  return workflow.slice(start, next === -1 ? undefined : next);
}

describe('release.yml: 向量实装冒烟步（vec-packaging）', () => {
  it('smoke-test job 超时抬到 30min（给向量模型下载留预算）', () => {
    const m = workflow.match(/smoke-test:[\s\S]*?timeout-minutes:\s*(\d+)/);
    assert.ok(m, 'smoke-test job timeout-minutes not found');
    assert.equal(Number(m[1]), 30, '向量下载＋索引需要预算，20min 会假红');
  });

  it('Windows 与 macOS 启动步内都跑 vec-smoke.mjs（带显式超时）', () => {
    for (const name of ['Launch app and verify (Windows)', 'Launch app and verify (macOS)']) {
      const body = stepBody(name);
      assert.ok(body.includes('vec-smoke.mjs'), `${name} must run vec-smoke.mjs`);
      assert.ok(body.includes('--timeout-ms'), `${name} must pass an explicit vec-smoke timeout`);
    }
  });

  it('打包后跑 vec-size-report.mjs 体积 tripwire', () => {
    assert.ok(
      workflow.includes('vec-size-report.mjs'),
      'release.yml must run vec-size-report.mjs against the unpacked app（抓「全平台 293MB 误进包」）'
    );
  });
});
