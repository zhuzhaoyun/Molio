// 首页视觉系统回归测试（2026-12-14 重构版）。
// 契约：home.css 作用域隔离（body.home）、陶土橘主按钮、系统字体栈、
// 移动端断点齐全；styles.css 旧 body.home 死样式块已清理。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const html = readFileSync(path.join(root, 'index.html'), 'utf8');
const homeCssPath = path.join(root, 'home.css');

test('装载顺序：home.css 在 styles.css 之后（各自带版本查询串）', () => {
  const stylesAt = html.indexOf('styles.css?v=20261214d');
  const homeAt = html.indexOf('home.css?v=20261214e');
  assert.ok(stylesAt > -1, 'styles.css 必须带 20261214d 查询串');
  assert.ok(homeAt > stylesAt, 'home.css 必须后于 styles.css 加载');
});

test('home.css 存在且规则限定在 body.home 作用域', () => {
  assert.ok(existsSync(homeCssPath), 'home.css 必须存在');
  const css = readFileSync(homeCssPath, 'utf8');
  // 除 :root 变量与 @keyframes/@media 外，类选择器必须挂在 body.home 作用域下
  const bare = css.match(/^\.[a-z][a-z0-9-]*\s*[,{]/m);
  assert.equal(bare, null, `发现未挂在 body.home 下的顶级类选择器：${bare ? bare[0] : ''}`);
  assert.match(css, /body\.home/);
});

test('全站共用首页色板和系统字体', () => {
  const css = readFileSync(path.join(root, 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /fonts\.googleapis/);
  assert.match(css, /#FAF8F5/, '主画布 #FAF8F5');
  assert.match(css, /#AC5737/, '陶土橘主按钮 #AC5737');
  assert.match(css, /#6E6B64/, '辅助文字 #6E6B64（≥5.0:1，不得用 #7A776F）');
  assert.doesNotMatch(css, /#7A776F/);
  assert.doesNotMatch(readFileSync(homeCssPath, 'utf8'), /--seal/, '首页不再引用印章红变量');
});

test('home.css 动效与断点：prefers-reduced-motion + 720px/900px 移动断点', () => {
  const css = readFileSync(homeCssPath, 'utf8');
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /@media\s*\(max-width:\s*720px\)/);
  assert.match(css, /@media\s*\(max-width:\s*900px\)/);
});

test('styles.css 清理：旧 body.home 首屏样式块已删除，其余区块样式保留', () => {
  const styles = readFileSync(path.join(root, 'styles.css'), 'utf8');
  assert.doesNotMatch(styles, /body\.home \.home-hero-world/, '旧淡线框世界样式应已删除');
  assert.doesNotMatch(styles, /body\.home \.home-hero-veil/, '旧中央柔光样式应已删除');
  assert.doesNotMatch(styles, /body\.home \.home-cta-primary/, '旧首屏按钮样式应已删除');
  // 不动其他页面共用的样式
  assert.match(styles, /\.rl-hero/, '资源目录页样式必须保留');
  assert.match(styles, /\.res-facts/, '商品页内容块样式必须保留');
  assert.match(styles, /\.float-qr-wrap/, '悬浮二维码卡样式（兼容旧版）必须保留');
});

test('带 height 属性的宽图必须设 height:auto（用户报告：首屏窗口图纵向拉伸）', () => {
  const css = readFileSync(homeCssPath, 'utf8');
  // .home-hero-window 规则块内必须有 height:auto，否则 HTML height 属性按原像素渲染
  const heroRule = css.match(/body\.home \.home-hero-window \{[^}]*\}/);
  assert.ok(heroRule, '缺少 .home-hero-window 规则');
  assert.match(heroRule[0], /height:\s*auto/, '首屏窗口图必须 height:auto 压掉属性提示');
  // 资源卡缩略图同理（卡片实际宽 ~295px，height=400 属性会把图拉高）
  const resRule = css.match(/body\.home \.home-res-card img \{[^}]*\}/);
  assert.ok(resRule, '缺少 .home-res-card img 规则');
  assert.match(resRule[0], /height:\s*auto/, '资源卡缩略图必须 height:auto');
});
