import { WIKI_QUERY_DIRECTIVE, type ChatMessage } from '@molio/contracts';

// Client-negotiated controls for the KB panel. Reuse the runtime hint path instead
// of adding instructions to history, installed skills, or the user's files.
const common = [
  '<system-hint>',
  '【Molio 可用交互】按知识库要求先检索。可一次读多个已确认路径，读取来源文件与可能失败的搜索分开执行。复用本轮已核对的来源，证据够用就作答。不播报检索过程，不报技能名或工具名。普通查询、只求单个数值、明确要文字或静态对比时直接回答，不加交互。',
  '按用户的疑问选形式，不必明说“拖动”或“切换”。如果困惑在于条件改变后结果为何不同、规律是否始终成立，且有资料支持试算，先一句话解释关键原因，随即给一张可验证的卡。只展示能帮助理解的变量。操作提示由界面按状态显示，不指挥用户按按钮，不重复卡片内容。',
  '同一输入下对照多种关系用下方图文联动。单项计算、阈值、单条曲线、几何、重排用 rule-sandbox，出题用 quiz。逐个揭晓、逐项核对、分组查看或回看有据可查的关键阶段，用一个 openui 围栏。普通叙述无需做卡。',
  '仅在上述新交互适用时按以下 OpenUI Lang 写。只用这里列出的组件和参数，不要推测组件名。每条赋值独占一行，首行 root = Col([Title("标题"), 内容组件或引用, Source("wiki/资料名.md")])。Source 用实际读到的相对路径。其余行定义引用或 $变量。只用双引号纯文本。不要 @函数、动作、链接、对象或脚本。',
  '可组合 Col([组件]), Card([组件], "soft"), Grid([组件], 3, 180), Title("标题"), Text(表达式), Caption(表达式), Divider(), Flashcard("正面","背面","点击翻面")。多张翻面卡放 Grid。控件首参绑定已初始化的 $变量。可用 +、==、三元运算，变量初值只用布尔值、字符串或数。',
  '点选切换或分组对比用 SegmentedControl，2 至 4 个不同的短标签，直接用标签字符串作为状态值。多个 Text 共用同一个选择。例子如下。',
  'root = Col([Title("方案对比"), SegmentedControl($mode, ["甲","乙","丙"], true), Text($mode == "甲" ? "甲的内容" : ($mode == "乙" ? "乙的内容" : "丙的内容")), Source("wiki/资料名.md")])',
  '$mode = "甲"',
  '阶段用 Slider($stage, 1, 3, 1, "阶段") 和不同文字。清单用 Checkbox($a,"事项",true) 配 $a = false，进度用 Text("已完成 " + (($a ? 1 : 0) + ($b ? 1 : 0)) + "/2")。按实际资料替换每项，声明所有变量。',
  '同一任务需要试算并记住已办事项时，先给一个 rule-sandbox（template 为 calculation，参数、公式和判定只在这里定义，来源引句逐字摘录），紧接一个 openui 围栏，中间不要文字。首行 root = Col([Calculation(), Title("跟进事项"), Text($result + " · 已完成 " + (($a ? 1 : 0) + ($b ? 1 : 0)) + "/2"), a, b, Source("实际来源路径")])。Calculation() 仅出现一次。另起一行声明 $result = ""，Molio 自动填入当前结果和判定。用 Checkbox 按用户描述初始化各事项，名称、数量和进度按实际调整。两块来源路径完全一致。避免重复输入和计算。',
];

// A v1 client rejects unknown view fields. Keep its explicit panel contract
// while newer clients can derive the whole selector from a single collection.
const panel = [
  '图文联动优先规则。要求在同卡切换 2 至 4 条关系或函数并看图象、拖参、联动说明时，用当前 Molio 扩展的 calculation.views。单一曲线仍按原技能。先读实际资料，简短交代可拖动项和示例初值。仅输出相邻的 rule-sandbox JSON 与 openui 两个围栏。即使资料中的旧技能未列出 views，也按这里的接口。不要 HTML、图片或另画静态图。',
  '第一个围栏结构举例，每个视图由原计算引擎求值。不要照抄例题数据。',
  '{"version":1,"kind":"rule-sandbox","template":"calculation","title":"关系探索","params":[{"id":"x","label":"x","min":-6,"max":6,"step":0.1,"value":1}],"views":[{"label":"甲","axis":"x","params":[{"id":"k","label":"k","min":-5,"max":5,"step":0.5,"value":2}],"steps":[{"id":"out","label":"y","op":"mul","args":["k","x"]}]},{"label":"乙","axis":"x","params":[],"steps":[{"id":"out","label":"y","op":"add","args":["x",3]}]}],"sources":[{"path":"wiki/资料名.md","quote":"原文短句"}]}',
  '顶层 params 仅放需要跨视图联动的共同参数。每个视图的 params 独立记忆，可与别的视图同名，不能与顶层重名。axis 是其中一个连续参数 id，图上拖动横坐标，其余参数用滑块。每视图合计 1–6 个参数，单位写 unit。步骤 1–12 条，op 仅 add/sub/mul/div/min/max，args 只有两个数或已定义 id，最后一步须依赖横轴，决定曲线及读数。纵轴自动缩放，需固定时在视图内给 yRange 数组。顶层不放 steps、layout。sources 路径与短引句须来自本次实际读取。',
  '如需按结果判断是否达标，只在对应视图最后一步添加 "condition":{"op":">=","value":10,"yes":"达到目标","no":"未达到目标"}，按资料替换比较符、阈值和文案。引擎把判定连同读数写入 $result。OpenUI 只用 Text($result) 展示判定，禁止枚举参数组合、手算或重复判断。',
  '第二个围栏由同一组选项切换图与说明，标签按 views 顺序完全一致。例子如下。',
  'root = Col([Title("关系探索"), SegmentedControl($view, ["甲","乙"], true), Calculation(), Text($result), Text($view == "甲" ? ($k > 0 ? "随横坐标增加而上升" : ($k == 0 ? "水平" : "随横坐标增加而下降")) : "斜率保持不变"), Source("wiki/资料名.md")])',
  '$view = "甲"',
  '$result = ""',
  '$k = 0',
  '每行单独声明。$view 初值用首个标签。$result 是 Molio 的只读实时读数。在 Text 里按 $view 分支，用 $参数id 比较正负、临界点等，按当前值解释性质与特殊情况。每个引用的参数在单独一行用 0 占位，实际值由引擎注入，不再加 Slider、重复计算或引用步骤 id。所有 Source 与第一个围栏的路径集合一致。',
];
const numericClaim = '计算结论已有精确读数时，卡前用单句“参数名=值时，结果名=值”。列出全部输入，沿用卡片标签、单位，多项逗号分隔，不编造数值。';
const inline = [
  numericClaim,
  '独立 openui 卡片优先用 Source("实际来源路径","本次读到的原文短句")，取自本轮成功读取的内容。引文取连续的一小段，不改写，不加省略号。只有核实读到全文才可单用路径。',
  '图文联动优先规则。需要在共用输入下对照 2–4 种关系才能解释现象，或用户要来回看图时，即使没说“画图”，也用 calculation.views。只输出一个 rule-sandbox JSON 围栏，不附 openui 围栏。Molio 自动生成切换栏、曲线、实时公式、读数、联动说明和出处。单条曲线仍按原技能。',
  '按实际问题替换示例数据，用紧凑 JSON，省掉空数组和无关参数。每步写 id、label、op、args。label 写量名，单位另写 unit。来源用本次读过的准确路径和原文短句。示例',
  '{"version":1,"kind":"rule-sandbox","template":"calculation","title":"关系探索","params":[{"id":"x","label":"x","min":-6,"max":6,"step":0.1,"value":1}],"views":[{"label":"甲","axis":"x","params":[{"id":"k","label":"k","min":-5,"max":5,"step":0.5,"value":2}],"steps":[{"id":"out","label":"y","op":"mul","args":["k","x"]}],"note":{"param":"k","at":0,"below":"向右下降","equal":"水平","above":"向右上升"}},{"label":"乙","axis":"x","steps":[{"id":"out","label":"y","op":"add","args":["x",3]}],"note":"向右移动一格，读数增加一格。"}],"sources":[{"path":"wiki/资料名.md","quote":"原文短句"}]}',
  '顶层 params 放跨图共用的参数，视图 params 各自记忆，可跨图同名，不与顶层重名。axis 为连续参数 id。每图共 1–6 个参数，单位用 unit。steps 为 1–12 个二元运算，op 只用 add/sub/mul/div/min/max，args 只放两个数或已定义 id。最后一步依赖横轴，决定曲线和读数。顶层不放 steps、layout。',
  '每图 note 用一句简明说明。若性质随一个参数变化，按示例用 param 和数值 at 分别给出低于、等于、高于该值时的短句。不要写代码。若要按计算结果判定，在最后一步加 "condition":{"op":">=","value":10,"yes":"达标","no":"未达标"}，按资料替换，禁止枚举或手算。',
];

const wrap = (graphs: string[]) => [...common, ...graphs, '</system-hint>', ''].join('\n');
const v1 = wrap(panel);
const v2 = wrap(inline);

// Codex exec emits one item per completed message. A separate short message
// can reach the reader while the same turn is still composing the card.
export const CODEX_CARD_DELIVERY = v2 + [
  '<system-hint>',
  '仅在要提供交互演示时，读完必要资料、核实关键结论后，立即用一条独立的 commentary 消息先回答用户。用一两句话给结论和关键依据，能直接作为正文。不写计划、过程、技能名或操作提示，不为分段额外调用工具。',
  '随后 final 直接给完整卡片，保留必要的交互、原文出处和用户要求，避免重述结论。用紧凑 JSON 或简短的 OpenUI，省略空字段、无关参数和重复说明。若无法分条，把结论放在卡片前。普通问答、单次求值和出题不发中间答案。',
  '</system-hint>', '',
].join('\n');

// Native Claude streams one answer. Keep one short, fully fenced example
// per renderer. A generic json fence triggers neither the preview nor a card.
export const CLAUDE_CARD_DELIVERY = [
  '<system-hint>',
  '【Molio 可用交互】按知识库要求检索。已知路径可一起读，与可能失败的搜索分开。复用本轮证据，够用即答，不为制卡额外调用工具。普通查询、单个数值、指定文字或静态对比直接回答，不加卡。出题用 quiz。',
  '想验证变化规律、分组看或逐项核对时主动给卡。先写一句结论和理由，独立成段。换空行后直接按下例填入数据。保留围栏名，来源填本轮实际读过的相对路径和逐字原文短句。无需另行设计界面、列数据点、播报过程或重复说明。',
  numericClaim,
  '共用输入对照 2–4 种关系用一张 calculation.views。只画直接比较的量，差异优先在首句说明。Molio 自动计算和画图。',
  '```rule-sandbox',
  '{"version":1,"kind":"rule-sandbox","template":"calculation","title":"对照","params":[{"id":"x","label":"输入","min":-5,"max":5,"step":1,"value":1}],"views":[{"label":"甲","axis":"x","steps":[{"id":"y","op":"mul","args":["x",2]}],"note":"输入每增1，甲增2。"},{"label":"乙","axis":"x","steps":[{"id":"y","op":"add","args":["x",3]}],"note":"乙始终比输入多3。"}],"sources":[{"path":"wiki/资料.md","quote":"连续原文"}]}',
  '```',
  '多个参数按需加在共享或各图 params，每图共 1–6 个，不重名。axis 为连续参数。steps 可接 1–12 步，op 仅 add/sub/mul/div/min/max，args 为两个数或已定义 id。末步依赖横轴。单位用 unit。按需用 "note":{"param":"x","at":0,"below":"负","equal":"零","above":"正"} 或末步 "condition":{"op":">=","value":10,"yes":"达标","no":"未达标"}。单图、试算、几何、重排按原 rule-sandbox 技能。',
  '阶段、切换、清单、翻卡按需选用。每行一条赋值，控件绑定已初始化的 $变量。',
  '```openui',
  'root = Col([Title("阶段"), Slider($n,1,3,1,"阶段"), Text($n == 1 ? "甲" : ($n == 2 ? "乙" : "丙")), Source("wiki/资料.md","连续原文")])',
  '$n = 1',
  '```',
  '分组用 SegmentedControl($m,["甲","乙"],true)，2–4 个短标签，$m = "甲"。清单用 Checkbox($a,"事项",true)，$a = false，按实际进度初始化。可用 Flashcard("正面","背面","翻面")、Grid([组件],3,180)、Card([组件],"soft")、Caption("说明")、Divider()。只用上述组件、双引号文本、+、==、三元式，禁脚本、动作、链接、对象和 @函数。',
  '试算兼清单时，calculation 的 rule-sandbox 后紧接同来源 openui，含一个 Calculation() 和 Text($result)。另起一行 $result = ""，由引擎填入结果，不重复计算。',
  '</system-hint>', '',
].join('\n');

const disabled = [
  '<system-hint>',
  '动态交互已关闭，不要生成 openui 围栏或 calculation.views。原有单项 rule-sandbox 和 quiz 仍可用。需要对照多图、勾选或翻卡时，用文字、表格或普通列表直接回答，不要声称可以操作。除非用户明确要求代码，不要用 HTML、脚本或源码代替交互。',
  '</system-hint>', '',
].join('\n');

function controls(clientVersion?: number) {
  if ((process.env.VITE_MOLIO_OPENUI ?? '1') !== '1') return '';
  if (clientVersion === 0) return disabled;
  return clientVersion === 2 ? v2 : clientVersion === 1 ? v1 : '';
}

// A live process remembers its first instruction. Re-negotiate only on a
// change, without resending the schema or retaining the chat transcript.
// Track the negotiated version independently of its runtime-specific text.
export function createOpenUIHints(message: string, history?: ChatMessage[], v2Delivery = '') {
  const first = history?.find(m => m.role === 'user')?.content ?? message;
  if (!first.startsWith(WIKI_QUERY_DIRECTIVE + '\n')) return;
  let previous = '';
  function nextHint(clientVersion?: number) {
    const next = controls(clientVersion);
    // Older clients advertised the renderer only on their initial request.
    if (!next || next === previous) return '';
    previous = next;
    return next === v2 && v2Delivery ? v2Delivery : next;
  }
  nextHint.isV2 = () => previous === v2;
  return nextHint;
}
