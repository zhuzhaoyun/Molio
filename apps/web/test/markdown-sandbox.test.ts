/**
 * markdown.ts 的围栏分段：rule-sandbox 段类型 + 连字符语言名不被截断。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';

const { splitContent } = await import('../src/utils/markdown.ts');

describe('splitContent — sandbox segments', () => {
  it('splits a closed rule-sandbox fence into its own segment', () => {
    const segs = splitContent('前言\n```rule-sandbox\n{"version":1}\n```\n后记');
    assert.deepEqual(segs.map((s) => s.type), ['text', 'sandbox', 'text']);
    const sandbox = segs[1];
    assert.equal(sandbox.type, 'sandbox');
    if (sandbox.type !== 'sandbox') throw new Error('expected sandbox segment');
    assert.equal(sandbox.complete, true);
    assert.match(sandbox.raw, /"version":1/);
  });

  it('marks an unclosed fence incomplete and keeps the tail in raw', () => {
    const segs = splitContent('前言\n```rule-sandbox\n{"version":1');
    assert.deepEqual(segs.map((s) => s.type), ['text', 'sandbox']);
    const sandbox = segs[1];
    if (sandbox.type !== 'sandbox') throw new Error('expected sandbox segment');
    assert.equal(sandbox.complete, false);
    assert.match(sandbox.raw, /"version":1/);
  });

  it('leaves ordinary code blocks untouched', () => {
    const segs = splitContent('```ts\nconst x = 1;\n```');
    assert.equal(segs.length, 1);
    assert.equal(segs[0].type, 'code');
    if (segs[0].type !== 'code') throw new Error('expected code segment');
    assert.equal(segs[0].lang, 'ts');
  });

  it('does not truncate hyphenated language names', () => {
    // 围栏正则若用 \w*，`objective-c` 会被截成 `objective`。
    const segs = splitContent('```objective-c\nint main(){}\n```');
    assert.equal(segs[0].type, 'code');
    if (segs[0].type !== 'code') throw new Error('expected code segment');
    assert.equal(segs[0].lang, 'objective-c');
    assert.equal(segs[0].code, 'int main(){}\n');
  });

  it('does not eat a leading hyphen of a bare fence whose first line starts with one', () => {
    // 正则若允许语言名以 - 开头，「```- 项目说明」的 `-` 会被吃成语言名。
    const segs = splitContent('```- 项目说明\n内容\n```');
    assert.equal(segs[0].type, 'code');
    if (segs[0].type !== 'code') throw new Error('expected code segment');
    assert.equal(segs[0].lang, '');
    assert.equal(segs[0].code, '- 项目说明\n内容\n');
  });

  it('keeps quiz and sandbox fences independent', () => {
    const segs = splitContent(
      '```quiz\n{"version":1}\n```\n中间\n```rule-sandbox\n{"version":1}\n```',
    );
    assert.deepEqual(segs.map((s) => s.type), ['quiz', 'text', 'sandbox']);
    assert.equal(segs[0].type === 'quiz' && segs[0].complete, true);
    assert.equal(segs[2].type === 'sandbox' && segs[2].complete, true);
  });
});

describe('Codex algebra in chat', () => {
  it('reads common fractions and boxed answers without changing precedence or copying code as math', async () => {
    const { renderMarkdown, plainAlgebra } = await import('../src/utils/markdown.ts');
    const value = '\\(y=\\frac{6}{2}=\\boxed{3}\\)';
    assert.equal(plainAlgebra(value), 'y=6/2=3');
    assert.equal(plainAlgebra('\\[\\boxed{\\dfrac{a+b}{2c}}\\]'), '(a+b)/(2c)');
    assert.equal(plainAlgebra('\\(x=2t-\\frac12t^2\\)'), 'x=2t-(1/2)t²');
    assert.equal(plainAlgebra('\\(\\tfrac{x}{2}^2\\)'), '(x/2)²');
    assert.equal(plainAlgebra('$x=\\frac{-b}{2a}$'), 'x=(-b)/(2a)');
    // Adjacent factors must never merge into the denominator (1/23 or 1/22/3).
    for (const expr of ['\\frac{1}{2}3', '\\frac{1}{2}\\frac{2}{3}', '\\frac{1}{2} .5']) {
      const raw = '\\(' + expr + '\\)';
      assert.equal(plainAlgebra(raw), raw);
    }
    for (const unsupported of ['\\frac{}{2}', '\\frac{1}{\\sqrt{2}}', '2\\frac{1}{3}',
      '\\boxed{\\href{url}{x}}', '\\boxed{a+b}x', '\\frac{6}{2}+\\unknown']) {
      const raw = '\\(' + unsupported + '\\)';
      assert.equal(plainAlgebra(raw), raw);
    }
    const ticks = String.fromCharCode(96).repeat(3);
    const html = renderMarkdown(value + '\n\n' + ticks + 'tex\n' + value + '\n' + ticks);
    assert.ok(html.includes('y=6/2=3'));
    assert.ok(html.includes('<pre><code>' + value + '</code></pre>'));
  });

  it('keeps code, unsupported expressions and ordinary amounts verbatim', async () => {
    const { renderMarkdown, plainAlgebra } = await import('../src/utils/markdown.ts');
    const text = '\\(x^2\\) and ' + String.fromCharCode(96) + '\\(x^2\\)' + String.fromCharCode(96);
    assert.ok(renderMarkdown(text).includes('x² and <code>\\(x^2\\)</code>'));
    assert.equal(plainAlgebra('\\((2,0)、(4,0)\\)'), '(2,0)、(4,0)');
    assert.equal(plainAlgebra('\\[\ny=(x-3)^2+c-9\n\\]'), 'y=(x-3)²+c-9');
    assert.equal(plainAlgebra('\\(x^2.5\\)'), '\\(x^2.5\\)');
    assert.equal(plainAlgebra('\\(x\\approx2.414\\)'), 'x≈2.414');
    assert.equal(plainAlgebra('\\(x\\approxeq y\\)'), '\\(x\\approxeq y\\)');
    assert.equal(plainAlgebra('$a>0$，$|a|$'), 'a>0，|a|');
    assert.equal(plainAlgebra('\\(x^20\\) and $20 to $50'), '\\(x^20\\) and $20 to $50');
    assert.equal(plainAlgebra('\\(\\href{url}{text}\\)'), '\\(\\href{url}{text}\\)');
  });
});
