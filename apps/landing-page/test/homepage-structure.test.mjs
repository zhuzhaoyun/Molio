// 首页信息架构回归测试（2026-12-14 重构版）。
// 契约：真实客户端界面做首屏主角、#472 三步叙事、设备自适应下载、
// Modified Apache 2.0 许可与数据边界、GitHub Releases 兜底（v0.3.29 死链回归）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');

function stripScripts(source) {
  return source.replace(/<script\b[\s\S]*?<\/script>/gi, '');
}

const body = stripScripts(html);

function section(id) {
  const re = new RegExp(`<section[^>]*id="${id}"[\\s\\S]*?</section>`);
  const m = body.match(re);
  assert.ok(m, `缺少 #${id} 区块`);
  return m[0];
}

function tagFor(htmlSrc, attr) {
  const re = new RegExp(`<a\\b[^>]*${attr}[^>]*>`, 'g');
  return htmlSrc.match(re) ?? [];
}

test('首页结构：八屏顺序固定 hero→workflow→graph→assistants→lab→resources→pricing→download，随后页脚', () => {
  const order = ['id="hero"', 'id="workflow"', 'id="graph"', 'id="assistants"', 'id="lab"', 'id="resources"', 'id="pricing"', 'id="download"', '<footer class="site-footer">'];
  let cursor = -1;
  for (const marker of order) {
    const at = body.indexOf(marker);
    assert.ok(at > cursor, `${marker} 必须出现在前一个区块之后`);
    cursor = at;
  }
});

test('首页挂载：body.home + data-float-qr-mode="pill"（首页用收起态二维码胶囊）', () => {
  assert.match(html, /<body[^>]*class="[^"]*\bhome\b[^"]*"[^>]*data-float-qr-mode="pill"/);
});

test('首页 Hero：居中叙事 + 原版产品标语 + 真实客户端窗口图 + 分体下载按钮', () => {
  const hero = section('hero');
  assert.match(hero, /把过去的积累/);
  assert.match(hero, /变成今天的生产力/);
  assert.match(hero.replace(/<\/?span>/g, ''), /Molio 把笔记、书籍、PDF、网页和项目资料，整理成本地个人知识底座，让 Agent 可以直接读取、调用，并将成果继续沉淀回来。/);
  assert.match(hero, /images\/home\/hero-app-944\.webp/, '1x 窗口图');
  assert.match(hero, /hero-app-944\.webp 944w,\s*\/?images\/home\/hero-app-1887\.webp 1887w|srcset="[^"]*hero-app-1887\.webp 1887w/, 'srcset 提供 2x');
  assert.match(hero, /fetchpriority="high"/, '首屏窗口图是 LCP，必须高优先级');
  assert.match(hero, /data-dl-primary/, '首屏必须有主下载按钮');
  assert.match(hero, /data-split-toggle/, '主按钮必须有平台下拉');
  assert.match(hero, /获取领域知识/);
  assert.match(hero, /已保存到知识库/, '保存回流提示卡片');
});

test('首页三步：打开已有笔记 → 向整个知识库提问 → 把答案存回知识库', () => {
  const wf = section('workflow');
  for (const step of ['打开你已有的笔记', '向整个知识库提问', '把答案存回知识库']) {
    assert.match(wf, new RegExp(step));
  }
  assert.match(wf, /images\/home\/step-tree\.webp/);
  assert.match(wf, /images\/home\/step-chat\.webp/);
  assert.match(wf, /images\/home\/step-save\.webp/);
});

test('首页图谱屏：浅色真图 + 点击播放（不再自动播放视频）', () => {
  const graph = section('graph');
  assert.match(graph, /从一篇笔记/);
  assert.match(graph, /读到整个主题/);
  assert.match(graph, /images\/home\/graph-light\.webp/);
  assert.match(graph, /data-graph-play/, '必须有播放按钮触发');
  assert.doesNotMatch(html, /heroVideoStack/, '旧的自动播放视频注入脚本已删除');
});

test('首页助手区：运行时与外部工具分开，Codex 和 Claude Code 分别安装', () => {
  const ag = section('assistants');
  for (const name of ['Claude Code', 'Codex', 'Gemini CLI', 'Qwen Code', 'DeepSeek Harness', 'Hermes Agent']) {
    assert.match(ag, new RegExp(name));
  }
  for (const cmd of ['dsh plugin add dsh-plugin-molio', 'npx -y @molio/cli setup claude', 'npx -y @molio/cli setup codex', 'npx -y @molio/cli mcp']) {
    assert.match(ag, new RegExp(cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `缺少命令：${cmd}`);
  }
  assert.match(ag, /问同一个知识库/);
  assert.match(ag, /<summary>开发者接入命令<\/summary>/);
  assert.match(ag, /WorkBuddy/);
  assert.doesNotMatch(ag, /home-agent-names/);
  assert.ok(section('download').includes('curl -fsSL https://molio-releases.oss-cn-guangzhou.aliyuncs.com/script/install.sh | bash'));
  assert.match(ag, /href="#download-docker"/);
  assert.equal(ag.match(/data-copy-cmd/g)?.length, 4);
  assert.doesNotMatch(ag, /setup all|Claude Code 或 Codex 技能/);
});

test('首页资源区：四张跨领域卡片 + 链接正确 + 不硬编码数量', () => {
  const res = section('resources');
  for (const id of ['01M10RZP9118BA6YRBZ1D4FKM2', '01M13QT669Q6E94PWACEH00YJF', '01M110NNMKNWXKBXT01HVJ06ZW', '01M10WWK7WNMM61QNJJJXHNWS2']) {
    assert.match(res, new RegExp(`resource/${id}\\.html`), `缺少资源链接 ${id}`);
  }
  assert.match(res, /进资源库看全部/);
  assert.doesNotMatch(res, /看全部\s*17\s*个/, '不允许硬编码资源数量（市场已扩容）');
  assert.match(res, /images\/home\/res-zizhi-tongjian\.webp/);
  assert.match(res, /images\/home\/res-rag\.webp/);
  assert.match(res, /images\/home\/res-hongloumeng\.webp/);
  assert.match(res, /images\/home\/res-shiji\.webp/);
});

test('下载兜底回归（v0.3.29 死链）：静态链接一律 GitHub 最新发布页，全文无带版本号 OSS 地址', () => {
  const dlTags = tagFor(html, 'data-dl="(win|mac)"');
  assert.ok(dlTags.length >= 2, '至少要有 Windows 与 macOS 两个下载锚点');
  for (const tag of dlTags) {
    assert.match(tag, /href="https:\/\/github\.com\/zhuzhaoyun\/Molio\/releases\/latest"/,
      `静态兜底必须是 GitHub 最新发布页：${tag}`);
  }
  assert.doesNotMatch(html, /releases\/v\d/, '全文不允许出现带版本号的 OSS 直链（防 404 死链）');
  assert.match(html, /home-download\.js/, '必须加载设备自适应脚本（运行时换成 OSS 直链）');
});

test('下载面板：五行结构 + 设备行钩子 + Docker 行锚点 + 手机说明', () => {
  const dl = section('download');
  for (const row of ['data-dl-row="win"', 'data-dl-row="mac-arm64"', 'data-dl-row="mac-intel"', 'data-dl-row="linux"', 'data-dl-row="mobile"']) {
    assert.match(dl, new RegExp(row), `下载面板缺少 ${row}`);
  }
  assert.match(dl, /id="download-docker"/, 'Docker 行必须有锚点供识别为 Linux 的访客滚动');
  assert.match(dl, /暂未提供安装包/, 'Intel Mac 必须如实标注');
  assert.match(dl, /data-dl-panel/, '面板必须有 data-dl-panel 容器');
  assert.match(dl, /data-dl-ver-copy/, '版本说明必须有动态钩子');
});

test('合规：Modified Apache 2.0 + 数据边界 + macOS 排障就地展开；全文无 MIT', () => {
  assert.doesNotMatch(html, /\bMIT\b/, '页面不允许再出现 MIT（仓库实为 Modified Apache 2.0）');
  assert.match(html, /Modified Apache 2\.0/);
  assert.match(html, /使用云端模型时，AI 助手会把问题和相关原文片段发送给模型提供方/, '必须如实写云模型数据边界');
  assert.match(html, /<details[^>]*>[^<]*[\s\S]*?macOS 提示无法打开/, '排障必须用 details 就地展开');
  assert.match(html, /sudo xattr -rd com\.apple\.quarantine \/Applications\/Molio\.app/, '排障步骤须含 xattr 命令（v0.4.11 发布说明原文）');
  assert.match(html, /blog\/web-clipper-guide\.html/, '网页剪藏入口必须指向教程页（旧版错链到资源页）');
});

test('页脚：微信交流群二维码 + 备案号保留', () => {
  const footer = body.match(/<footer class="site-footer">[\s\S]*?<\/footer>/)?.[0] ?? '';
  assert.ok(footer.length > 0, '页脚必须存在');
  assert.match(footer, /images\/qrcode\.png/);
  assert.match(footer, /微信交流群/);
  assert.match(footer, /粤ICP备2023134483号-4/);
});

test('首页降噪：删除旧淡线框世界、右侧四点导航与 extensions-latest.json 死脚本', () => {
  assert.doesNotMatch(html, /home-hero-world/);
  assert.doesNotMatch(html, /home-hero-veil/);
  assert.doesNotMatch(html, /anchor-nav/);
  assert.doesNotMatch(html, /extensions-latest\.json/);
  assert.doesNotMatch(html, /id="showcase"/, '旧的演示屏已并入图谱屏');
  assert.doesNotMatch(html, /看演示视频\s*<|home-demo-link/, '旧首屏演示小链接已删除');
});

test('脚本装载顺序：styles.css → home.css → plans.css → auth.js → shared.js → home-download.js，全部带新版本查询串', () => {
  const at = (s) => html.indexOf(s);
  const stylesAt = at('styles.css?v=20261214d');
  const homeAt = at('home.css?v=20261224a');
  const plansAt = at('plans.css?v=');
  const sharedAt = at('shared.js?v=20261218a');
  const dlAt = at('home-download.js?v=20261218a');
  assert.ok(stylesAt > -1, 'styles.css 带新查询串');
  assert.ok(homeAt > stylesAt, 'home.css 必须在 styles.css 之后加载');
  assert.ok(plansAt > homeAt, '价格区样式必须在首页样式之后加载');
  assert.ok(sharedAt > plansAt, 'shared.js 带新查询串');
  assert.ok(dlAt > sharedAt, 'home-download.js 必须在 shared.js 之后、</body> 之前同步加载');
});

test('版本与价格区分免费、自愿反馈和定制询价，未开售的会员不展示试验价', () => {
  const plans = section('pricing');
  assert.match(section('hero'), /href="#pricing"/);
  assert.match(plans, /个人与组织内部使用 Molio 免费/);
  assert.match(plans, /规划中[\s\S]+价格待定[\s\S]+暂未开放购买/);
  assert.match(plans, /第三方模型费用/);
  assert.match(plans, /单独购买/);
  assert.doesNotMatch(plans, /[¥￥]\s*[1-9]|\d+\s*元|立即开通|立即购买/);
  assert.match(plans, /enterprise\.html#services/);
  const enterprise = readFileSync(path.join(here, '..', 'enterprise.html'), 'utf8');
  for (const source of [html, enterprise]) {
    assert.match(source, /href="plans\.css\?v=\w+"/);
    assert.match(source, /href="index\.html#pricing"/);
  }
  assert.match(enterprise, /定制服务与参考价/);
  assert.match(enterprise, /自行部署无需购买定制服务/);
  assert.doesNotMatch(enterprise, /客户名保密|你的数据或样例/);
});
