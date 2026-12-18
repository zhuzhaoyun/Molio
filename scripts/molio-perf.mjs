// Run on Node 24 after pnpm build:contracts.
// node scripts/molio-perf.mjs [checkout-root]  (temporary vault only, no existing user data)
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const requireDaemon = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
requireDaemon('tsx/esm/api').register();
const root = resolve(process.argv[2] ?? '.');
const core = name => import(pathToFileURL(join(root, 'apps/daemon/src/core', name + '.ts')).href);
const web = name => import(pathToFileURL(join(root, 'apps/web/src', name + '.ts')).href);
const graph = await core('graph-build');
const { louvainCommunities } = await core('graph-louvain');
const { detectCommunities } = await core('graph-communities');
const { TurnTextCollector } = await core('turn-text-collector');
const { annotateTreeStatus, invalidateLogCache } = await core('wiki-status');
const { openDatabase } = await core('db');
const { searchVaultFiles } = await core('vault-search');
const lod = await web('components/graph/labelLod');
const refresh = await web('components/graph/refreshPolicy');
const { lineDiff } = await web('utils/diff');

const seq = (count, fn) => Array.from({ length: count }, (_, i) => fn(i));
async function measure(name, run, prepare = () => {}) {
  for (let i = 0; i < 3; i++) { prepare(); await run(); }
  const samples = [];
  let result;
  for (let i = 0; i < 11; i++) {
    prepare();
    const t = performance.now();
    result = await run();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  const hash = createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 16);
  console.log(name.padEnd(28), samples[5].toFixed(3).padStart(9), 'ms', hash);
}
const dir = mkdtempSync(join(tmpdir(), 'molio-bench-'));
const db = openDatabase(dir);
try {
  const nodes = seq(10000, i => {
    const path = (i < 1000 ? 'work/' : 'other/') + '页面' + i + '.md';
    return { key: path, label: '页面' + i, path, linkCount: 8 };
  });
  const edges = nodes.flatMap((n, i) => [1, 17, 1763, 3557].map(d =>
    ({ source: n.key, target: nodes[(i + d) % nodes.length].key })));
  const deadLinks = seq(300, i => ({ sourceFile: nodes[i].path, targetName: 'lost' + i }));
  for (const d of deadLinks) {
    const key = '__dead__' + d.targetName;
    nodes.push({ key, path: '', label: d.targetName, linkCount: 1, deadLink: true });
    edges.push({ source: d.sourceFile, target: key });
  }
  const full = { nodes, edges, deadLinks };
  const fresh = JSON.parse(JSON.stringify(full));
  await measure('graph/dir', () => graph.filterLocalGraph(full, { type: 'dir', path: 'work' }));
  const local = graph.filterCachedLocalGraph ?? graph.filterLocalGraph;
  await measure('graph/20-switches-cold', () => {
    const snapshot = { ...full };
    return seq(20, i => local(snapshot, { type: 'file', path: nodes[i * 411].path, depth: 1 }));
  });
  await measure('graph/20-file-switches', () => seq(20, i =>
    local(full, { type: 'file', path: nodes[i * 411].path, depth: 1 })));
  const fingerprint = refresh.graphFingerprint(full);
  await measure('graph/refresh-unchanged', () => refresh.sameGraph
    ? refresh.sameGraph(full, fresh) : fingerprint === refresh.graphFingerprint(fresh));
  const labels = nodes.map((n, i) => ({
    key: n.key, x: i % 100, y: Math.floor(i / 100), degree: (i * 73) % 47, radius: 3 + i % 6,
  }));
  const focus = { hoveredKey: labels[99].key, neighbourKeys: new Set(labels.slice(10, 20).map(n => n.key)) };
  await measure('graph/30-label-frames', () => {
    const ranked = lod.rankLabels ? lod.prioritizeLabels(lod.rankLabels(labels), focus) : null;
    return seq(30, i => {
      const input = { ...focus, view: { x: i, y: 5, w: 75, h: 75 }, k: 0.75 + i / 80 };
      return ranked ? lod.selectRankedLabels(ranked, input, n => n).map(n => n.key)
        : lod.selectLabels({ ...input, nodes: labels });
    });
  });
  const keys = nodes.slice(0, 6000).map(n => n.key);
  const chain = { nodes: nodes.slice(0, 2000), edges: seq(1999, i => ({
    source: keys[i], target: keys[i + 1],
  })), deadLinks: [] };
  await measure('graph/communities-chain', () => detectCommunities(chain));
  const star = keys.slice(1).map(target => ({ source: keys[0], target, weight: 1 }));
  await measure('graph/louvain-star', () => louvainCommunities(keys, star));
  const markdown = join(dir, 'markdown');
  mkdirSync(markdown);
  writeFileSync(join(markdown, 'ref.md'), seq(4000, i =>
    '`[[ignore]]` [[page' + (i % 50) + ']]').join('\n'));
  await measure('graph/markdown-links', () => graph.buildGraph(markdown));
  const vault = join(dir, 'vault');
  mkdirSync(vault);
  for (let i = 0; i < 2000; i++) {
    const next = i < 1999 ? '[[页面' + (i + 1) + ']]' : '';
    writeFileSync(join(vault, '页面' + i + '.md'), '# 页面' + i + '\n' + next);
  }
  await measure('graph/scan-and-cluster', () => {
    const data = graph.buildGraph(vault);
    return { ...data, communities: detectCommunities(data) };
  });

  const files = seq(1500, i => {
    const name = '材料档案编号' + String(i).padStart(5, '0') + '.md';
    return { type: 'file', name, path: 'raw/' + name, modifiedAt: 1 };
  });
  mkdirSync(join(dir, 'wiki'));
  writeFileSync(join(dir, 'wiki/log.md'), '# Wiki');
  for (let i = 0; i < 8; i++) writeFileSync(join(dir, 'wiki', i + '.md'),
    '概念说明和引用资料'.repeat(13000) + files[i * 20].name);
  const annotate = async () => {
    await annotateTreeStatus(dir, files);
    return files.map(f => f.ingestStatus);
  };
  await measure('tree/status-cold', () => { invalidateLogCache(dir); return annotate(); });
  await measure('tree/status-warm', annotate);

  // Seed a paired FTS index with real files so stat checks run on every result.
  const state = db.prepare("INSERT INTO vault_files_state(vault_id,file_path,mtime,size) VALUES ('v',?,?,?)");
  const fts = db.prepare("INSERT INTO vault_files_fts(rowid,content,vault_id,file_path) VALUES (?,?,'v',?)");
  db.transaction(() => {
    for (let i = 11999; i >= 0; i--) {
      const path = String(i).padStart(6, '0') + '.md';
      const body = (i % 3 ? '日常笔记' : '知识图谱') + '正文内容'.repeat(50);
      writeFileSync(join(dir, path), body);
      const mtime = Math.floor(statSync(join(dir, path)).mtimeMs);
      const row = state.run(path, mtime, Buffer.byteLength(body));
      fts.run(row.lastInsertRowid, body, path);
    }
  })();
  db.exec('CREATE TEMP TABLE marker(n INTEGER); INSERT INTO marker VALUES(0)');
  const change = db.prepare('UPDATE marker SET n = n+1');
  for (const [name, query] of [['short-common', '知识'], ['short-miss', '无匹'], ['fts-common', '知识图谱']]) {
    const run = () => searchVaultFiles(db, 'v', dir, query);
    await measure('search/' + name + '-cold', run, () => change.run());
    await measure('search/' + name + '-warm', run);
  }
  const results = seq(20, i => ({ filePath: String(i).padStart(6, '0') + '.md', score: 1 }));
  const vec = { search: async () => ({ available: true, results }) };
  await measure('search/20-vec-snippets', () => searchVaultFiles(db, 'v', dir, '知识', 20, { vec }));
  const ids = seq(1000, i => 'tool-' + i);
  await measure('chat/1000-tool-pairs', () => {
    let snapshot;
    const turn = new TurnTextCollector('run', (_, tools) => { snapshot = tools; });
    for (const id of ids) {
      turn.addToolUse({ id, name: 'Read' });
      turn.addToolResult({ toolUseId: id, content: 'ok' });
    }
    turn.flush();
    return snapshot;
  });
  const before = seq(2000, i => '第' + i + '行').join('\n');
  const after = before.replace('第800行', '内容更新');
  await measure('output/2000-line-edit', () => lineDiff(before, after));
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
