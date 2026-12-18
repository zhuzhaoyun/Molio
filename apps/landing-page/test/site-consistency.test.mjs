import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const site = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(site + file, 'utf8');
const pages = readdirSync(site, { recursive: true }).filter(name => name.endsWith('.html'));

test('官网正文、页脚、社交摘要和结构化数据使用仓库许可', () => {
  assert.match(read('../../LICENSE'), /modified version of the Apache License 2\.0/);
  for (const file of pages) {
    const html = read(file);
    assert.doesNotMatch(html, /\bMIT\b/i, file);
    if (html.includes('© 2026 Molio')) {
      assert.match(html, /href="https:\/\/github.com\/zhuzhaoyun\/Molio\/blob\/main\/LICENSE"[^>]*>Modified Apache 2\.0/, file);
    }
    for (const [, json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      assert.doesNotThrow(() => JSON.parse(json), file);
    }
  }
});

test('官网不把本地保存等同于所有处理均离线', () => {
  for (const file of pages) {
    assert.doesNotMatch(read(file), /数据全在|数据全程在|数据不出你|永远不会离开|永远不会被上传|不上传至任何|不会上传到任何|排版和发布全程|断网照跑|Windows、macOS 或 Linux/, file);
  }
  for (const file of ['privacy.html', 'terms.html']) {
    const html = read(file);
    for (const detail of ['云端模型', '模型提供方', 'Docker', '资源包', '未登录', 'ARMS']) {
      assert.ok(html.includes(detail), file + ' 缺少 ' + detail);
    }
    assert.doesNotMatch(html, /仅收集|仅登录用户|均不经过|完全在您的本地|不经过第三方|<script[^>]+(?:googletagmanager|hm.baidu)/, file);
  }
  for (const detail of ['微信', '飞书', '预览图', '账号标识', '对话记录']) {
    assert.ok(read('privacy.html').includes(detail), detail);
  }
});

test('隐私页区分验证码失效与记录删除，不承诺未经验证的清理期限', () => {
  const html = read('privacy.html');
  const item = label => html.split('<strong>' + label + '</strong>')[1].split('</li>')[0];
  assert.match(item('访问 IP 地址'), /验证码记录/);
  assert.match(item('验证码记录'), /哈希.*默认 5 分钟后失效/);
  assert.match(item('验证码记录'), /限频|限制发送频率/);
  assert.match(item('验证码记录'), /运维.*清理/);
  assert.doesNotMatch(item('访问 IP 地址') + item('验证码记录'), /[7七]\s*天|同步清理|定期清理|自动清理|到期删除/);
});

test('中英文 README 与首页安装包名、发布架构及模型处理说明一致', () => {
  const { build } = JSON.parse(read('../desktop/package.json'));
  for (const [os, arch] of [['win', 'x64'], ['mac', 'arm64']]) {
    assert.deepEqual(build[os].target[0].arch, [arch]);
  }
  for (const file of ['../../README.md', '../../README_zh.md', 'index.html']) {
    const content = read(file);
    for (const detail of ['Modified Apache 2.0', 'Windows', 'x64', 'Apple', 'Intel', 'Docker', 'linux/amd64', 'linux/arm64']) {
      assert.ok(content.includes(detail), file + ' 缺少 ' + detail);
    }
    assert.match(content, /cloud model|云端模型/i, file);
    assert.doesNotMatch(content, /never through|不经过任何|数据全在|没有安全问题/, file);
    if (file.endsWith('.md')) {
      assert.ok(content.includes('Molio-Setup-x.x.x-windows.exe'), file);
      assert.ok(content.includes('Molio-x.x.x-mac-arm64.dmg'), file);
      assert.ok(content.includes('https://molio.cn/privacy.html'), file);
    }
  }
});

test('用户协议的下载入口指向首页下载区，旧资源页重定向保留', () => {
  assert.match(read('terms.html'), /href="index\.html#download">下载/);
  assert.match(read('download.html'), /url=resources\.html/);
});

test('品牌图标使用正方形商标，所有静态分页保留统一页脚与有效入口', () => {
  const logo = readFileSync(site + 'images/home/logo-mark.png');
  assert.equal(logo.readUInt32BE(16), logo.readUInt32BE(20));
  for (const file of pages) {
    const html = read(file);
    if (!html.includes('class="site-footer"')) continue;
    for (const rel of ['icon', 'apple-touch-icon']) {
      assert.ok(html.includes('rel="' + rel + '"') && html.split('rel="' + rel + '"')[1].split('>')[0].includes('images/home/logo-mark.png'), file);
    }
    const nav = html.split('<div class="nav-links">')[1].split('</div>')[0];
    assert.deepEqual([...nav.matchAll(/class="nav-link(?: active)?">([^<]+)/g)].map(m => m[1]),
      ['首页', '资源', '博客', '定制服务'], file);
    const footer = html.split('<footer class="site-footer">')[1].split('</footer>')[0];
    assert.equal(footer.match(/class="footer-links"/g)?.length, 3, file);
    for (const link of ['terms.html', 'privacy.html', 'index.html#download', 'images/qrcode.png']) {
      assert.ok(footer.includes(link), file + ' ' + link);
    }
    assert.doesNotMatch(footer, /help\.html#step-|<br>/, file);
    assert.ok(html.includes('styles.css?v=20261214d'), file);
    assert.ok(html.includes('shared.js?v=20261218a'), file);
  }
});

test('长标题的面包屑保留原文，由浏览器按宽度截断', () => {
  for (const file of ['blog/local-knowledge-base.html', 'blog/workbuddy-obsidian-knowledge-base.html']) {
    const html = read(file);
    const title = html.match(/<h1 class="page-title">([^<]+)<\/h1>/)[1];
    const breadcrumb = html.match(/<div class="breadcrumb">([\s\S]+?)<\/div>/)[1];
    assert.ok(breadcrumb.trim().endsWith(title), file);
  }
});

test('页脚使用指南可以打开真实教程页', () => {
  assert.doesNotMatch(read('molio.conf'), /location = \/help\.html\s*\{\s*return 301/);
  assert.match(read('help.html'), /guide-video-frame/);
});
