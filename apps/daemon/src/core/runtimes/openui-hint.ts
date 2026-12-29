import { WIKI_QUERY_DIRECTIVE, type ChatMessage } from '@molio/contracts';

// Local, opt-in trial for the KB panel. Reuse the runtime hint path instead
// of adding instructions to history, installed skills, or the user's files.
const hint = [
  '<system-hint>',
  '【Molio 可用交互】用户明确希望在消息内翻卡、逐项勾选、点选切换内容、拖动浏览固定阶段时，在一句简短提示后直接给一个 openui 代码围栏。交互在本地完成。先按知识库要求读取资料。不要重复列出答案。普通查询不加交互。多图切换按下面的图文联动规则，单项计算、阈值、函数曲线、几何、重排仍用 rule-sandbox，出题仍用 quiz，追问解释只用文字。',
  '仅在上述新交互适用时按以下 OpenUI Lang 写。只用这里列出的组件和参数，不要推测组件名。每条赋值独占一行，首行 root = Col([Title("标题"), 内容组件或引用, Source("wiki/资料名.md")])。Source 用实际读到的相对路径。其余行定义引用或 $变量。只用双引号纯文本。不要 @函数、动作、链接、对象或脚本。',
  '可组合 Col([组件]), Card([组件], "soft"), Grid([组件], 3, 180), Title("标题"), Text(表达式), Caption(表达式), Divider(), Flashcard("正面","背面","点击翻面")。多张翻面卡放 Grid。控件首参绑定已初始化的 $变量。可用 +、==、三元运算，变量初值只用布尔值、字符串或数。',
  '点选切换或分组对比用 SegmentedControl，2 至 4 个不同的短标签，直接用标签字符串作为状态值。多个 Text 共用同一个选择。例子如下。',
  'root = Col([Title("方案对比"), SegmentedControl($mode, ["甲","乙","丙"], true), Text($mode == "甲" ? "甲的内容" : ($mode == "乙" ? "乙的内容" : "丙的内容")), Source("wiki/资料名.md")])',
  '$mode = "甲"',
  '阶段用 Slider($stage, 1, 3, 1, "阶段") 和不同文字。清单用 Checkbox($a,"事项",true) 配 $a = false，进度用 Text("已完成 " + (($a ? 1 : 0) + ($b ? 1 : 0)) + "/2")。按实际资料替换每项，声明所有变量。',
  '同一任务需要试算并记住已办事项时，先给一个 rule-sandbox（template 为 calculation，参数、公式和判定只在这里定义，来源引句逐字摘录），紧接一个 openui 围栏，中间不要文字。首行 root = Col([Calculation(), Title("跟进事项"), Text($result + " · 已完成 " + (($a ? 1 : 0) + ($b ? 1 : 0)) + "/2"), a, b, Source("实际来源路径")])。Calculation() 仅出现一次。另起一行声明 $result = ""，Molio 自动填入当前结果和判定。用 Checkbox 按用户描述初始化各事项，名称、数量和进度按实际调整。两块来源路径完全一致。避免重复输入和计算。',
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
  '</system-hint>',
  '',
].join('\n');

export function openUIHint(message: string, history?: ChatMessage[], clientVersion?: number) {
  if (clientVersion !== 1 || process.env.VITE_MOLIO_OPENUI !== '1') return '';
  const first = history?.find(m => m.role === 'user')?.content ?? message;
  return first.startsWith(WIKI_QUERY_DIRECTIVE + '\n') ? hint : '';
}
