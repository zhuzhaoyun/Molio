import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { parseSkillMd } from '@molio/contracts';
import { BUILTIN_SKILLS, resolveSkillsSourceDir } from '../../../src/core/skill-installer.js';

describe('bundled rule-sandbox skill', () => {
  it('distinguishes graph overlays from stored inputs without guessing button state', () => {
    const file = path.join(resolveSkillsSourceDir(), 'rule-sandbox', 'SKILL.md');
    const { instructions } = parseSkillMd(fs.readFileSync(file, 'utf8'));
    assert.match(instructions, /「对比初始图像」.*叠加/);
    assert.match(instructions, /alternatives.*无需.*加入对比/);
    assert.match(instructions, /不.*按钮.*操作/);
    assert.doesNotMatch(instructions, /点击「加入对比」保留当前值/);
  });

  it('is registered as a built-in skill', () => {
    assert.ok(BUILTIN_SKILLS.includes('rule-sandbox'));
  });

  it('ships a readable SKILL.md with the protocol and source rule', () => {
    const file = path.join(resolveSkillsSourceDir(), 'rule-sandbox', 'SKILL.md');
    assert.ok(fs.existsSync(file), `missing ${file}`);

    const parsed = parseSkillMd(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.name, 'rule-sandbox');
    assert.ok(parsed.description.length > 0, 'description drives trigger matching');
    assert.ok(parsed.instructions.includes('```rule-sandbox'), 'must document the fenced protocol');
    assert.ok(parsed.instructions.includes('sources'), 'must require sources');
    assert.ok(parsed.instructions.includes('JSON.parse'), 'must require valid JSON');
  });

  it('requires retrieval before generating and forbids training-memory content', () => {
    const file = path.join(resolveSkillsSourceDir(), 'rule-sandbox', 'SKILL.md');
    const parsed = parseSkillMd(fs.readFileSync(file, 'utf8'));
    assert.ok(parsed.instructions.includes('wiki/INDEX.md'), 'must retrieve from the vault index first');
    assert.ok(parsed.instructions.includes('训练记忆'), 'must forbid generating from training memory');
  });

  it('includes a sourced graph example and advertises parameter adjustment', () => {
    const file = path.join(resolveSkillsSourceDir(), 'rule-sandbox', 'SKILL.md');
    const skill = parseSkillMd(fs.readFileSync(file, 'utf8'));
    assert.match(skill.description, /调参/);
    const examples = [...skill.instructions.matchAll(/^```rule-sandbox\r?\n([\s\S]*?)\r?\n```/gm)]
      .map(match => JSON.parse(match[1]!));
    const calculation = examples.find(example => example.template === 'calculation');
    assert.ok(calculation.sources[0].path);
    assert.deepEqual(calculation.steps[0].args, calculation.params.map((p: { id: string }) => p.id));
    assert.match(skill.description, /多参数试算/);
    assert.match(skill.description, /多方案对比/);
    assert.deepEqual(calculation.alternatives, [
      { values: { length: 5, width: 4 } }, { values: { length: 5, width: 5 } },
    ]);
    const graph = examples.find(example => example.template === 'geometry-2d');
    assert.ok(graph?.sources[0].path);
    assert.equal(graph.vars.c, graph.params[0].id);
    const shapes = examples.filter(example => example.template === 'plane-geometry');
    assert.match(skill.description, /三角形/);
    assert.deepEqual(shapes.map(example => example.shape).sort(), ['circle', 'right-triangle', 'triangle']);
    assert.match(skill.description, /勾股定理/);
    const right = shapes.find(example => example.shape === 'right-triangle');
    assert.deepEqual(right.points, [[2, -1.5], [-2, 1.5], [-2, -1.5]]);
    assert.ok(shapes.every(example => example.sources[0].path));
    assert.ok(examples.some(example => example.template === 'threshold-axis'));
  });

  it('lets the question choose component order while keeping presentation data only', () => {
    const file = path.join(resolveSkillsSourceDir(), 'rule-sandbox', 'SKILL.md');
    const { instructions } = parseSkillMd(fs.readFileSync(file, 'utf8'));
    assert.match(instructions, /先看结论.*result/);
    assert.match(instructions, /不能添加代码、样式、链接或动作/);
    assert.match(instructions, /离散选项只能用已有选项/);
    assert.match(instructions, /其他输入保留当前值/);
  });

  it('documents the single-param rule and the plain-number condition values', () => {
    const file = path.join(resolveSkillsSourceDir(), 'rule-sandbox', 'SKILL.md');
    const parsed = parseSkillMd(fs.readFileSync(file, 'utf8'));
    // P1 是单轴模板：params 恰好 1 个。
    assert.ok(parsed.instructions.includes('恰好 1 个'), 'must state the single-param rule');
    // 条件值必须数字裸写，不能是 "55" 这种字符串数字。
    assert.ok(parsed.instructions.includes('"55"'), 'must warn about string-number condition values');
  });
});
