/**
 * 知识图谱构建（纯磁盘扫描 + 解析，不碰数据库）。
 *
 * 从 `routes/graph.ts` 拆出来是为了能**在 worker 线程里跑**：路由模块 import 了
 * `core/db.ts`（better-sqlite3 原生模块），worker 不该为了扫一遍 vault 把整个
 * 数据库层也拉进去。这里只依赖文件系统与纯文本解析。
 *
 * 构建是同步整库扫描（实测移动盘大库 5.2s），调用方负责把它放到请求线程之外
 * （见 core/vault-worker.ts）。
 */

import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { scanTree, resolveFilePath } from './knowledge.js';
import { codeIntervals } from './wikilink-text.js';
import type { ExternalRootRef } from './external-roots.js';
import type { GraphNode, GraphEdge, GraphData, DeadLinkInfo, GraphScope } from '@molio/contracts';

/**
 * 从知识图谱中剔除的文件名：index/log 这类文件只是导航/索引页，不代表知识点，
 * 无论作为节点还是连线目标都没有意义，一律从图谱中剔除（大小写不敏感）。
 */
const GRAPH_EXCLUDED_BASENAMES = new Set(['index', 'log']);

/** 判断某个 .md 文件名（大小写不敏感）是否为图谱剔除的 index/log 类文件。 */
export function isGraphExcludedFile(fileName: string): boolean {
  return GRAPH_EXCLUDED_BASENAMES.has(fileName.replace(/\.md$/i, '').toLowerCase());
}

/** 文档顶部的 frontmatter 块（无 → null）。换行先归一：Windows 产出的 wiki 是 CRLF，
 *  逐行 `$` 锚定的解析在 CRLF 下整段失配（同 Windows runner CRLF 打断多行钉串的教训）。 */
function frontmatterBlock(content: string): string | null {
  const m = content.match(/^---\s*\n([\s\S]*?)\n---/);
  return m ? (m[1] ?? '').replace(/\r\n?/g, '\n') : null;
}

/**
 * Infer node type from frontmatter or directory path.
 */
function inferNodeType(filePath: string, fm: string | null): string | undefined {
  // 1. Parse frontmatter for `type:` field
  if (fm) {
    const typeMatch = fm.match(/^type:\s*(.+)$/m);
    if (typeMatch) {
      const t = typeMatch[1]!.trim().replace(/^["']|["']$/g, '');
      if (t) return t;
    }
  }

  // 2. Infer from wiki directory structure
  if (filePath.startsWith('wiki/sources/')) return 'source';
  if (filePath.startsWith('wiki/entities/')) return 'entity';
  if (filePath.startsWith('wiki/concepts/')) return 'concept';
  if (filePath.startsWith('wiki/comparisons/')) return 'comparison';
  if (filePath.startsWith('wiki/questions/')) return 'question';
  if (filePath.startsWith('wiki/')) return 'wiki';

  // 3. Default
  return 'document';
}

/** 每页最多收的标签数（簇命名的众数用不了这么多；防病态页面把图数据撑大）。 */
const GRAPH_NODE_MAX_TAGS = 32;

/** 标签项清洗：去首尾引号、去 `#` 前缀、`[[wiki 链接]]` 取显示名（`|` 前段）。 */
function cleanTag(raw: string): string {
  let t = raw.trim().replace(/^["']|["']$/g, '').replace(/^#/, '').trim();
  const link = /^\[\[([^\]|]+?)(?:\|[^\]]+)?\]\]$/.exec(t);
  if (link) t = (link[1] ?? '').trim();
  return t;
}

// 普通标签走轻量路径，兼容裸 #标签、逗号分隔和 [[链接]]。
// 含引号时只解析该值，交给 YAML 区分引号内的逗号、# 与行尾注释。
function tagValues(raw: string, inline: boolean): string[] {
  const value = raw.trim();
  if (!value || /^#(?:\s|$)/.test(value)) return [];
  if (value.startsWith('[[')) return [value.replace(/\s+#.*$/, '')];
  if (/^["']|[\[,]\s*["']/.test(value)) {
    try {
      const csv = inline && !value.startsWith('[') && /["']\s*,|,\s*["']/.test(value);
      const parsed: unknown = parseYaml(csv ? `[${value}]` : value, {
        schema: 'failsafe', maxAliasCount: 0, logLevel: 'error',
      });
      return (Array.isArray(parsed) ? parsed : [parsed]).filter((v): v is string => typeof v === 'string');
    } catch {
      // 单个笔记的标签不合规不应阻断正文链接和其他文件的建图。
      return [];
    }
  }
  if (!inline) return [value.replace(/\s+#.*$/, '')];
  const flow = /^\[([^\]]*)\](?:\s+#.*)?$/.exec(value);
  if (value.startsWith('[') && !flow) return [];
  const parts = (flow?.[1] ?? value).split(',');
  const tags: string[] = [];
  for (const part of parts) {
    const [tag, comment] = part.trim().split(/\s+#/, 2);
    if (tag) tags.push(tag);
    if (comment !== undefined) break;
  }
  return tags;
}

function parseTagBlock(fm: string | null): string[] {
  if (!fm) return [];
  const lines = fm.split('\n');
  const start = lines.findIndex(line => /^tags:/.test(line));
  if (start < 0) return [];
  const inline = lines[start]!.slice('tags:'.length).trim();
  const out: string[] = [];
  const add = (values: string[]) => {
    for (const raw of values) {
      const tag = cleanTag(raw);
      if (tag) out.push(tag);
      if (out.length >= GRAPH_NODE_MAX_TAGS) break;
    }
  };
  if (inline && inline !== '|' && inline !== '>' && !/^#(?:\s|$)/.test(inline)) {
    add(tagValues(inline, true));
  } else {
    for (let j = start + 1; j < lines.length && out.length < GRAPH_NODE_MAX_TAGS; j++) {
      const line = lines[j]!;
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      const item = line.match(/^\s*-\s+(.+)$/);
      if (!item) break;
      add(tagValues(item[1]!, false));
    }
  }
  return out;
}

export function parseTags(content: string): string[] {
  return parseTagBlock(frontmatterBlock(content));
}

/** 读文件的注入点（测试用来证明「每个 md 只读一次」）。 */
export interface GraphBuildDeps {
  /** 绝对路径 → 文件内容。默认 `fs.readFileSync(abs, 'utf-8')`；抛错视为不可读。 */
  readFile?: (absPath: string) => string;
  /**
   * 登记的外部素材根（#255）：挂载进来的 md 也算图谱节点——图谱必须与文件树
   * 看到同一份内容。原 routes/graph.ts 的内联实现直接吃这个参数，重构进
   * core 时随迁（rebase 到含 #255 的 main，2026-11-14）。
   */
  externalRoots?: ExternalRootRef[];
}

/**
 * Scan all .md files in a vault, parse [[wikilinks]], and build a graph.
 */
export function buildGraph(vaultPath: string, deps: GraphBuildDeps = {}): GraphData {
  const readFile = deps.readFile ?? ((absPath: string) => readFileSync(absPath, 'utf-8'));
  const tree = scanTree(vaultPath, '', { externalRoots: deps.externalRoots ?? [] });

  // Collect all .md files (nodes)
  const mdFiles: { name: string; path: string }[] = [];
  collectMdFiles(tree, '', mdFiles);

  // Build map: file basename (no ext) → list of relative paths (for link resolution)
  const nameIndex = new Map<string, string[]>();
  // 模糊匹配索引：normalizeName(basename) → 同名路径表（只记首次出现的那个 basename，
  // 与「按 nameIndex 插入序遍历、命中即停」完全等价）。死链很多的大库里，逐个死链
  // 线性扫全库文件名是整库构建的主要耗时（3000 文件 + 3000 死链实测 665ms，改成
  // 查表后回到百毫秒级）。
  const fuzzyIndex = new Map<string, string[]>();
  // Build map: relative path → node key (for edge dedup)
  const pathToKey = new Map<string, string>();
  // Counter for link counts
  const linkCounts = new Map<string, number>();
  // Map for node types
  const nodeTypes = new Map<string, string | undefined>();
  // frontmatter tags（簇命名「类别 · 代表篇」的类别来源）。与 nodeTypes 同一生命周期：
  // 同一次读取里解析，只存非空——绝大多数节点字段保持缺省，契约不膨胀。
  const nodeTags = new Map<string, string[]>();
  // Dead links list
  const deadLinksList: DeadLinkInfo[] = [];

  // 先建索引（只用目录树里的名字/路径，不读内容）：链接解析需要整库的文件名表，
  // 所以这一步必须全部完成才能开始解析内容的 wikilink。
  for (const f of mdFiles) {
    const relPath = f.path;
    const key = relPath; // Use relative path as unique key
    pathToKey.set(relPath, key);

    // index by basename (no .md extension)
    const basename = f.name.replace(/\.md$/i, '').toLowerCase();
    if (!nameIndex.has(basename)) {
      nameIndex.set(basename, []);
    }
    const sameNamePaths = nameIndex.get(basename)!;
    sameNamePaths.push(relPath);
    const fuzzyKey = normalizeName(basename);
    if (!fuzzyIndex.has(fuzzyKey)) {
      fuzzyIndex.set(fuzzyKey, sameNamePaths);
    }

    linkCounts.set(key, 0);
  }

  // Parse wikilinks from each file —— 每个文件**只读一次**：同一次读到的内容同时
  // 用于判节点类型（frontmatter）和提取链接。旧实现读两遍（第一遍读了全文却只看
  // 开头那段 frontmatter），大库白付一倍 IO。索引只用目录树里的名字/路径构建，
  // 不依赖内容，所以合并不改变链接解析的结果。
  const edges = new Set<string>(); // "source→target" strings for dedup
  const deadLinks = new Set<string>(); // Track dead links to avoid repeating warnings (lowercase name)
  // 死链目标节点（Obsidian 行为：未解析的 [[名字]] 也作为节点参与图）：
  // lowercase name → 首次出现的展示名 / 被引用次数
  const deadLabels = new Map<string, string>();
  const deadLinkCounts = new Map<string, number>();

  for (const f of mdFiles) {
    const absPath = resolveFilePath(vaultPath, f.path);
    const sourceKey = pathToKey.get(f.path)!;

    // 单个文件读不了不该让整张图 500。读之前不再 existsSync（那是 TOCTOU：检查
    // 完文件仍可能被删；Windows 上还可能被别的进程占着 EBUSY/EPERM，同步盘、
    // 编辑器、杀软实时扫描，移动盘休眠/掉线同理）——读失败就跳过它的链接，节点
    // 本身仍留在图里，类型回落到按路径推断。
    let content = '';
    try {
      content = readFile(absPath);
    } catch { /* unreadable / vanished / locked — node stays, links dropped */ }

    const fm = frontmatterBlock(content);
    nodeTypes.set(sourceKey, inferNodeType(f.path, fm));
    // tags 必须在下面的「不含 [[ 提前退出」之前解析：无链接页面也带标签，
    // 漏掉会静默改变簇命名的通用标签门槛分母（设计 docs/2026-12-11 §4.2）。
    const tags = parseTagBlock(fm);
    if (tags.length > 0) nodeTags.set(sourceKey, tags);
    if (!content.includes('[[')) continue;

    // 代码块/行内代码里的 [[...]] 是字面文本，不渲染成链接 —— 不进图、不算死链。
    // 与 deadcheck.mjs 的链接扫描同口径：检查员放行的东西，图谱里也不该冒出假节点。
    // 围栏和行内区间各自有序，但两组可以交叠。按起点合并顺序后随正则单向推进。
    const code = codeIntervals(content).sort((a, b) => a[0] - b[0]);
    let cursor = 0;

    // Match [[Page Name]] and [[Page Name|display]]
    const linkRegex = /\[\[([^\]|#]+?)(?:\|[^\]]+)?\]\]/g;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(content)) !== null) {
      while (cursor < code.length && code[cursor]![1] <= match.index) cursor++;
      if (cursor < code.length && code[cursor]![0] < linkRegex.lastIndex) continue;
      const rawName = (match[1] ?? '').trim();
      if (!rawName) continue;

      // 指向被剔除文件（index/log）的链接直接忽略，也不记为死链
      const linkBase = (rawName.replace(/\.md$/i, '').split('/').pop() ?? '').toLowerCase();
      if (GRAPH_EXCLUDED_BASENAMES.has(linkBase)) continue;

      // Try to resolve the link target
      const targetKey = resolveLink(rawName, f.path, nameIndex, fuzzyIndex, pathToKey);
      if (!targetKey) {
        // 死链：目标名作为节点并入图，与引用页建立连线（Obsidian 同款）。
        // key 用 lowercase 规范化去重（[[Foo]] 与 [[foo]] 指向同一节点）
        const lowerName = rawName.toLowerCase();
        if (!deadLinks.has(lowerName)) {
          deadLinks.add(lowerName);
          deadLabels.set(lowerName, rawName);
          deadLinkCounts.set(lowerName, 0);
          deadLinksList.push({ sourceFile: f.path, targetName: rawName });
        }
        const deadKey = `__dead__${lowerName}`;
        const edgeKey = sourceKey < deadKey
          ? `${sourceKey}→${deadKey}`
          : `${deadKey}→${sourceKey}`;
        if (!edges.has(edgeKey)) {
          edges.add(edgeKey);
          deadLinkCounts.set(lowerName, (deadLinkCounts.get(lowerName) ?? 0) + 1);
          linkCounts.set(sourceKey, (linkCounts.get(sourceKey) ?? 0) + 1);
        }
        continue;
      }
      if (targetKey === sourceKey) continue;

      const edgeKey = sourceKey < targetKey
        ? `${sourceKey}→${targetKey}`
        : `${targetKey}→${sourceKey}`;

      if (!edges.has(edgeKey)) {
        edges.add(edgeKey);
        linkCounts.set(sourceKey, (linkCounts.get(sourceKey) ?? 0) + 1);
        linkCounts.set(targetKey, (linkCounts.get(targetKey) ?? 0) + 1);
      }
    }
  }

  // Build node list（tags 仅在有值时挂——`tags: undefined` 会让 `'tags' in node` 为真，
  // 且 JSON 序列化口径也应与「无标签节点不带该字段」一致）
  const nodes: GraphNode[] = mdFiles.map((f) => {
    const tags = nodeTags.get(pathToKey.get(f.path)!);
    return {
      key: pathToKey.get(f.path)!,
      label: f.name.replace(/\.md$/i, ''),
      path: f.path,
      linkCount: linkCounts.get(pathToKey.get(f.path)!) ?? 0,
      nodeType: nodeTypes.get(pathToKey.get(f.path)!),
      ...(tags ? { tags } : {}),
    };
  });

  // 死链节点：path 为空，deadLink 标记供前端区分样式与「点击新建空白页」
  for (const [lowerName, count] of deadLinkCounts) {
    nodes.push({
      key: `__dead__${lowerName}`,
      label: deadLabels.get(lowerName) ?? lowerName,
      path: '',
      linkCount: count,
      nodeType: undefined,
      deadLink: true,
    });
  }

  // Build edge list
  const edgeList: GraphEdge[] = Array.from(edges).map((ek) => {
    const parts = ek.split('→');
    return { source: parts[0] ?? '', target: parts[1] ?? '' };
  });

  return { nodes, edges: edgeList, deadLinks: deadLinksList };
}

/**
 * 从**已算好的**全量图里裁出 scope 子图（纯函数、不读盘；设计 docs/2026-09-04-local-graph-scope-design.md §3）.
 *
 * - file scope：圆心（path 精确匹配）+ 1 跳闭邻域 + 诱导边；圆心不存在/被剔除/孤立（linkCount===0）→ 空图
 * - dir scope：目录前缀下全部 .md 节点 + 它们之间的边；目录内节点引用的目录外死链目标并入；跨目录真实文件边界不含
 * 返回必含 focusNodes：file=圆心单点；dir=子图全部节点；空图=[]（全量图接口不回填该字段）。
 */
// 返回类型收窄：局部图必含 focusNodes（GraphData 里是可选字段，全量图接口才不回填）
export function filterLocalGraph(full: GraphData, scope: GraphScope): GraphData & { focusNodes: string[] } {
  const inSet = new Set<string>();
  let focus: string[] = [];

  if (scope.type === 'file') {
    const center = full.nodes.find((n) => !n.deadLink && n.path === scope.path);
    if (!center || center.linkCount === 0) {
      return { nodes: [], edges: [], deadLinks: [], focusNodes: [] };
    }
    inSet.add(center.key);
    for (const e of full.edges) {
      if (e.source === center.key) inSet.add(e.target);
      else if (e.target === center.key) inSet.add(e.source);
    }
    focus = [center.key];
  } else {
    const prefix = `${scope.path.replace(/\/+$/, '')}/`;
    const deadKeys = new Set<string>();
    for (const n of full.nodes) {
      if (n.deadLink) deadKeys.add(n.key);
      else if (n.path.startsWith(prefix)) inSet.add(n.key);
    }
    if (inSet.size === 0) {
      return { nodes: [], edges: [], deadLinks: [], focusNodes: [] };
    }
    // 目录内节点链到目录外死链目标 → 死链节点并入（点它可新建页面）；
    // 真实文件的跨目录边界不含（后续增强）。死链节点无出边，不会级联扩散。
    for (const e of full.edges) {
      const sIn = inSet.has(e.source);
      const tIn = inSet.has(e.target);
      if (sIn === tIn) continue;
      const otherKey = sIn ? e.target : e.source;
      if (deadKeys.has(otherKey)) inSet.add(otherKey);
    }
    focus = Array.from(inSet);
  }

  const nodes = full.nodes.filter((n) => inSet.has(n.key));
  const keys = new Set(nodes.map((n) => n.key));
  const edges = full.edges.filter((e) => keys.has(e.source) && keys.has(e.target));
  // deadLinks 元数据按「死链节点在子图内」过滤（不按 sourceFile——首见 source 可能不在子图）
  const deadLinks = full.deadLinks.filter((d) => keys.has(`__dead__${d.targetName.toLowerCase()}`));
  return { nodes, edges, deadLinks, focusNodes: focus };
}

// GraphCache 的全量结果是只读快照。首次单文件查询仍走线性扫描，第二次切换才建索引。
// 快照失效时索引随对象一同释放。一次性调用和可变图仍走上面的纯函数。
function indexSnapshot(full: GraphData) {
  const byKey = new Map<string, { order: number; incident: number[] }>();
  const aliases = new Map<string, string>();
  full.nodes.forEach((n, i) => {
    if (!n.deadLink && n.path !== n.key) aliases.set(n.path, n.key);
    byKey.set(n.key, { order: i, incident: [] });
  });
  full.edges.forEach((edge, i) => {
    byKey.get(edge.source)?.incident.push(i);
    if (edge.target !== edge.source) byKey.get(edge.target)?.incident.push(i);
  });
  const deadOrder = new Map(full.deadLinks.map((d, i) => [`__dead__${d.targetName.toLowerCase()}`, i]));
  return { byKey, aliases, deadOrder };
}

const snapshots = new WeakMap<GraphData, ReturnType<typeof indexSnapshot> | null>();
const ascending = (a: number, b: number) => a - b;

export function filterCachedLocalGraph(full: GraphData, scope: GraphScope): ReturnType<typeof filterLocalGraph> {
  if (scope.type !== 'file') return filterLocalGraph(full, scope);
  let index = snapshots.get(full);
  if (index === undefined) {
    snapshots.set(full, null);
    return filterLocalGraph(full, scope);
  }
  if (index === null) {
    index = indexSnapshot(full);
    snapshots.set(full, index);
  }
  const { byKey, aliases, deadOrder } = index;
  const entry = byKey.get(aliases.get(scope.path) ?? scope.path);
  const center = entry && full.nodes[entry.order];
  if (!entry || !center || center.deadLink || center.path !== scope.path || !center.linkCount) {
    return { nodes: [], edges: [], deadLinks: [], focusNodes: [] };
  }
  const keys = new Set([center.key]);
  for (const i of entry.incident) {
    const e = full.edges[i]!;
    const other = e.source === center.key ? e.target : e.source;
    if (byKey.has(other)) keys.add(other);
  }
  // 高度数中心可能覆盖几乎整图，直接扫描避免排序。小邻域只取起点在集合中的边，
  // 包括邻居之间的边；按原序号还原顺序，以免切换时改变布局或首见死链。
  if (keys.size * 4 > full.nodes.length) return filterLocalGraph(full, scope);
  const nodeIds: number[] = [];
  const edgeIds: number[] = [];
  const deadIds: number[] = [];
  for (const key of keys) {
    const node = byKey.get(key)!;
    nodeIds.push(node.order);
    const dead = deadOrder.get(key);
    if (dead !== undefined) deadIds.push(dead);
    for (const i of node.incident) {
      const e = full.edges[i]!;
      if (e.source === key && keys.has(e.target)) edgeIds.push(i);
    }
  }
  return {
    nodes: nodeIds.sort(ascending).map(i => full.nodes[i]!),
    edges: edgeIds.sort(ascending).map(i => full.edges[i]!),
    deadLinks: deadIds.sort(ascending).map(i => full.deadLinks[i]!),
    focusNodes: [center.key],
  };
}

/**
 * 便利包装：自建全量图再裁剪。
 *
 * 路由**不走这里**——它拿缓存里的全量图直接过滤（切 scope 才不必重扫整库）。
 * 保留给测试与一次性调用。
 */
export function buildLocalGraph(vaultPath: string, scope: GraphScope): GraphData & { focusNodes: string[] } {
  return filterLocalGraph(buildGraph(vaultPath), scope);
}

/**
 * Collect all .md file entries from the tree recursively.
 */
function collectMdFiles(
  nodes: { name: string; path: string; type: string; children?: unknown[] }[],
  prefix: string,
  result: { name: string; path: string }[],
) {
  for (const node of nodes) {
    if (node.type === 'file' && node.name.endsWith('.md') && !isGraphExcludedFile(node.name)) {
      result.push({ name: node.name, path: node.path });
    } else if (node.type === 'directory' && Array.isArray(node.children)) {
      collectMdFiles(node.children as typeof nodes, node.path, result);
    }
  }
}

/**
 * Resolve a wikilink target name to a node key (relative file path).
 *
 * Resolution strategy:
 * 1. Exact relative path match (already includes directory prefix)
 * 2. Basename match in the nameIndex
 * 3. If multiple matches with same basename, prefer same-directory one
 */
/** Strip spaces/dashes/underscores for fuzzy name matching. */
function normalizeName(name: string): string {
  return name.replace(/[\s_\-]+/g, '').toLowerCase();
}

function resolveLink(
  rawName: string,
  sourcePath: string,
  nameIndex: Map<string, string[]>,
  fuzzyIndex: Map<string, string[]>,
  pathToKey: Map<string, string>,
): string | null {
  // Strip any .md extension from the link text
  let cleanName = rawName.replace(/\.md$/i, '').trim().toLowerCase();

  // Skip non-.md files (images, etc.)
  if (rawName.match(/\.(png|jpg|jpeg|gif|svg|webp|pdf|docx?|xlsx?)$/i)) {
    return null;
  }

  // Case 1: Look up by exact name in the index
  let candidates = nameIndex.get(cleanName);
  if (!candidates || candidates.length === 0) {
    // Case 2: The link text may include a directory path like [[开发/概念/知识库五范式]].
    // Extract just the basename (last segment) for matching.
    if (cleanName.includes('/')) {
      const baseOnly = cleanName.split('/').pop() ?? cleanName;
      if (baseOnly !== cleanName) {
        candidates = nameIndex.get(baseOnly);
      }
    }
  }
  if (!candidates || candidates.length === 0) {
    // Case 3: Fuzzy match — strip spaces/dashes/underscores for comparison.
    // AI-generated wikilinks like [[AI Safety]] may not match filename
    // ai-safety.md with exact string comparison.
    // 查预建索引而不是线性扫全库：死链在大库里可能上百条，每条扫一遍 6.5k 文件名
    // 会把整库构建从百毫秒拖到秒级。索引只收每个 basename 的首次归一化结果，
    // 与原来的「按插入序命中即停」等价（cleanName 含 '/' 时归一化后带 '/'，
    // 与 basename 永不相等，同样落到 null）。
    candidates = fuzzyIndex.get(normalizeName(cleanName));
  }
  if (!candidates || candidates.length === 0) return null;

  if (candidates.length === 1) {
    const first = candidates[0];
    return first ? (pathToKey.get(first) ?? null) : null;
  }

  // Multiple candidates — prefer same directory as source
  const sourceDir = sourcePath.includes('/')
    ? sourcePath.slice(0, sourcePath.lastIndexOf('/'))
    : '';

  for (const c of candidates) {
    const candDir = c.includes('/') ? c.slice(0, c.lastIndexOf('/')) : '';
    if (candDir === sourceDir) {
      return pathToKey.get(c) ?? null;
    }
  }

  // Fallback: return first candidate
  const fallback = candidates[0];
  return fallback ? (pathToKey.get(fallback) ?? null) : null;
}
