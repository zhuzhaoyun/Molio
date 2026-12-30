---
name: rule-sandbox
description: "从当前知识库内容生成可交互的多参数试算、阈值演示、函数图像或平面几何图。拖动直角三角形验证勾股定理，或拖动普通三角形顶点、圆心或半径端点观察变化。拖动参数看直线、抛物线的开口、顶点和交点变化，或越过阈值查看判定。适用于任何领域的边界规则（负载与警戒线、时效与期限、资格与条件、温压与安全区间），不绑定学科或考试。Triggers on: 多方案对比, 方案差异, 试算, 多参数, 情景分析, 假设变化, 勾股定理演示, 直角三角形拖拽, 滑块, 调参, 画函数图, 抛物线, 演示, 可视化, 解释给我看, 拖动, 沙盘, 如果…会怎样, 会发生什么, interactive demo, visualize, simulate."
version: 1.5.0
---

# rule-sandbox: 从知识库生成可交互演示

从**当前知识库**生成一个可拖动的演示。根据材料选择多参数试算、平面几何图、函数图或阈值判定。内容必须来自库，不得凭训练记忆生成。

## 触发

用户说「多方案对比 / 演示 / 可视化 / 解释给我看 / 拖动 / 沙盘 / 如果…会怎样 / interactive demo / visualize / simulate」，或点名 `/rule-sandbox` 时使用。

与 `quiz-generate` 分工：用户要**做题** → 用 `quiz-generate`；用户要**观察参数如何影响图形或判定** → 用本 skill。

## 流程（必须按顺序）

### 1. 先检索

按 `wiki-query` 的路径定位材料：

1. 读 `wiki/hot.md`（存在时）
2. 读根 `wiki/INDEX.md`
3. 按需读相关目录的 `INDEX.md`
4. 读 2–5 个最相关的 wiki 页面
5. wiki 不足时回溯源文件（`raw/`、`notes/`、`docs/` 等）

禁止凭训练记忆生成。材料里没有明确的边界规则、几何或函数关系时，不要硬凑。

### 2. 判断是否适合交互

先看材料的**知识形态**，再决定要不要生成：

| 知识形态 | 适合？ | 例子 |
|---|---|---|
| 勾股定理、直角三角形 | 选 `plane-geometry` 的 `right-triangle` | 保持直角，验证两直角边的平方和等于斜边的平方 |
| 三角形、圆的度量 | 选 `plane-geometry` | 拖顶点看内角、底和高，拖半径看周长和面积 |
| 直线、二次函数随参数变化 | 选 `geometry-2d` | 拖动 a 看开口、拖 c 看交点、斜率与截距 |
| 由多个输入计算结果或比较条件 | 选 `calculation`，复用同一个计算模板 | 数量、用量、时间、成本、容量等 |
| 单参数阈值 / 边界规则 | 选 `threshold-axis` | 负载警戒线、诉讼时效、及格线、安全温压区间 |

| 叙事 / 概念综述 | **不适合** | 人物生平、概念定义、背景介绍 |
| 操作步骤清单 | **不适合** | 部署流程、排查步骤 |

不适合时**退回普通文字讲解**，直接说明「这个主题不适合用参数演示，我用文字讲」，不要输出围栏。判断依据是材料形态，不是学科。

### 对比同一规则下的多组输入

只有用户明确要对比，且给出了或从材料中查到了两三组可核对的输入时，才在**同一个**围栏的顶层加 `alternatives`。A 用题设初始值，数组只列 B、C，按用户指定的顺序。只提供输入，界面统一计算结果、判定和差值。不同规则不能混在一张卡里。缺少条件时先说明，不擅自补造方案。用户已经在追问方案差异时，直接结合原文解释变化原因，不重复出卡。

- 试算和阈值的每个备选项仅有 `values`，按参数 id 填全所有数值，离散选项用对应的数值。函数用 `values` 填全实际系数 a、b、c，均须在可调范围内。
- 平面几何每个备选项仅有 `points`，遵循原图形坐标约束。不要输出字母编号、结果或代码。
- 用户可以直接在卡片里调参数，点击「加入对比」保留当前值。只有点击「保存实验」才写入知识库。

### 多参数试算（calculation）

用户要试算多个输入对数值结果的影响时，优先用这个模板。先查原文确认公式、单位和边界含不含等号。区分原文条件和用户假设，明确缺失条件，不能擅自补规则。原文或用户没有给定可用的数值时先询问。只输出一句说明和一个 rule-sandbox 围栏，来源用实际检索到的相对路径，禁止代码。

假设原文给出长度和宽度范围，面积等于长乘宽，且面积至少为 20 平方米才满足要求。用户要求对比长 5 米，宽分别为 3、4、5 米的三组方案。

```rule-sandbox
{
  "version":1,"kind":"rule-sandbox","template":"calculation","title":"面积与要求",
  "layout":{"order":["controls","result","plot","formula"],"axis":"width"},
  "params":[
    {"id":"length","label":"长","min":1,"max":20,"step":1,"value":5,"unit":"米"},
    {"id":"width","label":"宽","min":1,"max":10,"step":1,"value":3,"unit":"米"}
  ],
  "alternatives":[{"values":{"length":5,"width":4}},{"values":{"length":5,"width":5}}],
  "steps":[
    {"id":"area","label":"面积","op":"mul","args":["length","width"],"unit":"平方米",
     "condition":{"op":">=","value":20,"yes":"满足要求","no":"未满足要求"}}
  ],
  "sources":[{"path":"wiki/面积要求.md","quote":"面积至少为 20 平方米"}]
}
```

- params 1–6 个。均有 id、label、min、max、value，建议正数 step。单位可省略。离散选项或开关可加 `"options":[{"label":"关","value":0},{"label":"开","value":1}]`，仍需 min、max 和匹配的 value。
- steps 是按依赖顺序排列的 1–12 步，最后一步为主要结果。每一步都显示。id 用英文字母开头的英文、数字或下划线，全局唯一。unit 可省略。
- 每步 op 仅限 add 加、sub 减、mul 乘、div 除、min 取小、max 取大。args 必须恰好两个元素，只能是数字常量或已定义的输入、前序步骤 id。复合计算拆为多步。百分值显式除以 100。除数避免为 0。
- 可选 condition 比较该步结果与 value（数字或前序 id），op 仅限 >、>=、<、<=、==、!=，yes 和 no 都必须是简短文字。没有规则不要生成 condition。不要把表达式写成字符串。
- 试算只说明假设的结果，不代表执行。超出可表达范围时用文字说明，禁止生成任意脚本。

### 为本次问题选择展示顺序（所有模板）

输出交互卡时，优先在围栏顶层给出 `layout`。只安排现有组件，所有数值、判定、出处、保存和追问由 Molio 处理。普通文字、做题和缺少依据的情况仍按前面的分工处理。

- `order` 按阅读顺序排列，每项最多一次。用户要先看结论就把 `result` 放第一，想动手先放 `controls`，想看走势或形状先放 `plot`，要比较几个值可先放 `compare`。多参数的主控件靠前放在 `params` 中。
- 试算必含 `controls`、`result`，可加 `formula` 展开步骤、`plot` 拖动查看最终结果的变化、`compare` 一键试值。阈值必含 `controls`、`result`，可加 `compare`。函数必含 `plot`、`controls`、`result`，可加 `compare`。平面几何只有 `plot`、`result`。
- 只有试算的 `plot` 或任意 `compare` 需要 `axis`，填写要改变的一个参数 id，其他输入保留当前值。试算图只用连续数值轴，离散选项只做试值。函数图本身不需要 axis。
- 只有 `compare` 需要 `values`，给 2–4 个范围内不同的数字，优先使用用户给出的对照值或依据规则能验证的临界点及两侧值。离散选项只能用已有选项的数值。只提供假设输入，不生成计算结果。同一组条件已用多方案表并排对比时不重复加试值按钮。
- 例如用户要先看交期对结果的影响，可写 `"layout":{"order":["plot","compare","controls","result","formula"],"axis":"days","values":[4,5,6]}`，前提是已有对应参数和规则。不能添加代码、样式、链接或动作。无合适顺序可以省略 layout。

### 3. 拖动三角形或圆（plane-geometry）

用户要拖动几何图形时，输出一句观察提示和一个对应的围栏。用教材原文支撑几何关系，替换示例路径。原文没有指定尺寸时可自选示意坐标，明确这是示意图。坐标单位为一格，向右、向上为正。只填数值，最多一位小数，x 在 [-8,8]、y 在 [-5,5] 内，点间距至少 1 格。界面本地计算所有度量，不写公式、代码、SVG 或 params。

**勾股定理、保持直角或拖动直角边**必须用 `shape: "right-triangle"`。按 A、B、C 排列，C 为直角顶点。AC 水平（A、C 的 y 相同），BC 竖直（B、C 的 x 相同）。拖动 A 改变 b = AC，拖动 B 改变 a = BC，拖动 C 平移。界面联动三边的长度、正方形面积和 a² + b² = c²，其中 c = AB。数值实验用于验证，不能代替证明。

试着拖动 A 或 B，观察两个小正方形的面积之和与大正方形的面积有什么关系。

```rule-sandbox
{
  "version": 1, "kind": "rule-sandbox", "template": "plane-geometry",
  "layout": { "order": ["plot", "result"] },
  "title": "拖动直角边，验证勾股定理", "shape": "right-triangle",
  "points": [[2,-1.5],[-2,1.5],[-2,-1.5]], "sources": [{"path":"wiki/concepts/勾股定理.md"}]
}
```

上例直角边为 3 和 4。指定其他尺寸时可将较长的直角边水平放置，例如 5 和 12 用 `[[6,-2.5],[-6,2.5],[-6,-2.5]]`。若要求自由拖动来判断是否成直角，选普通三角形，不要预设结论。

普通三角形按 A、B、C 顺序给三个不共线的点。可拖动任意顶点，观察三条边、三个角、以 AB 为底的高和面积。

```rule-sandbox
{
  "version": 1, "kind": "rule-sandbox", "template": "plane-geometry",
  "title": "三角形的底、高与面积", "shape": "triangle",
  "points": [[-4,-2],[4,-2],[-1,3]], "sources": [{"path":"wiki/三角形.md"}]
}
```

圆按圆心 O、圆周上一点 P 的顺序给两个点。圆必须完全落在上述范围内。拖 O 平移，拖 P 调半径，观察直径、周长和面积。

```rule-sandbox
{
  "version": 1, "kind": "rule-sandbox", "template": "plane-geometry",
  "title": "半径与圆的周长、面积", "shape": "circle",
  "points": [[0,0],[3,0]], "sources": [{"path":"wiki/圆.md"}]
}
```

只有 `right-triangle` 锁定直角，暂不支持锁定等腰等其他几何约束。不能准确表示题意时请用文字解释。不要把未检索到的示例路径当作出处。

### 4. 函数演示（geometry-2d）

用户想看函数图像如何变化时，优先选这个模板。仅支持 `y = ax² + bx + c`（直线设 a 为 0）。只输出一句观察提示和一个围栏。不要再输出阈值模板或建议标记。示例中的文件名与系数均需按检索结果替换。

试着把 c 从 8 调到 9，再调到 10，观察曲线与 x 轴相交的地方。

```rule-sandbox
{
  "version": 1, "kind": "rule-sandbox", "template": "geometry-2d",
  "layout": { "order": ["plot", "controls", "compare", "result"], "axis": "c", "values": [8, 9, 10] },
  "title": "常数项 c 如何改变抛物线与 x 轴的交点？",
  "params": [
    { "id": "c", "label": "常数项 c", "min": 5, "max": 13, "step": 0.5, "value": 8 }
  ],
  "vars": { "a": 1, "b": -6, "c": "c" },
  "xRange": [-1, 7], "yRange": [-5, 12],
  "sources": [{ "path": "wiki/二次函数.md" }]
}
```

- `vars` 的 a、b、c 都要写。每项填数字常量或可调参数的 id。不能填表达式、函数代码、HTML 或 SVG。不要自己生成交点、顶点和判定，界面会实时计算。
- `params` 有 1 到 3 个参数，id 互异且都被 vars 引用。只开放用户关心的参数。每项都要有 id、label、min、max、value、step。让正步长能落在关键值上，初值在范围内。例如观察开口可设 a 从 −3 到 3，初值 1，步长 0.1，b 和 c 固定为 0。
- 坐标范围按 [小, 大] 填写，跨度至少 0.001。让关键变化全程可见，观察交点时包含 x 轴。坐标、系数及参数端点的绝对值不超过 10000，非零值至少 0.00000001。取 0.00000001 至参数跨度之间的步长。
- 顶层 `sources` 必须包含至少一条真实的库内相对路径，可附 quote。检查 JSON 能被 JSON.parse 解析。遇到超出模板的函数，用文字解释，不用别的曲线冒充。

### 5. 阈值演示（threshold-axis）

#### 确认参数与刻度

- `params` **恰好 1 个**（P1 是单轴模板：一条轨道 = 一个可拖参数）。其余参照值写成 `fixed` 刻度。
- param 的 `min < max`，`value`（初值）落在区间内。
- `fixed` 的 `value` 也必须落在同一区间内——它是画在轨道上的刻度，越界画不出来。
- `fixed` 用来放阈值/参照值（警戒线、时限线、上限值）。

#### 生成判定

每条判定必须满足：

- `when` 恰有 `all` 或 `any` 之一（单层，不嵌套）
- 条件里的 `op` 只能是 `> >= < <= == !=`
- 条件里的 `value`：**数字裸写不加引号**（`"value": 80`），或引用 param/fixed 的 id（`"value": "threshold"`）。
  **绝不能写 `"value": "55"` 这种字符串数字**——协议按严格类型校验，字符串数字既不是数字也不是已知 id，会被直接丢弃。
- `param` 必须引用可拖动参数的 id，固定刻度只能出现在比较右侧
- `tone` 只能是 `ok` / `warn` / `error` / `neutral`
- `title` / `detail` 非空；`detail` 说清「越过边界后会发生什么」
- `sources` 至少 1 条，`path` 是库内相对路径；能找到原文时填 `quote`
- `defaultVerdict` 必填，且**同样要有 `sources`**（出处是硬门槛）
- 同一个参数区间内，最多 3–4 条判定就够；多了用户读不过来
- 多条判定同时命中时，引擎自动取覆盖区间**最窄**（最具体）的一条——**判定的先后顺序无关紧要**，按你自然的思路写即可

找不到依据就不生成这条判定。

#### 输出

只输出**一个**引导句 + **一个** `rule-sandbox` 围栏。围栏外不得出现判定结论。

```rule-sandbox
{
  "version": 1,
  "kind": "rule-sandbox",
  "title": "服务器负载预警",
  "template": "threshold-axis",
  "layout": { "order": ["result", "controls", "compare"], "axis": "load", "values": [75, 80, 85] },
  "params": [
    { "id": "load", "label": "当前负载", "min": 0, "max": 100, "value": 60, "unit": "%", "step": 5 }
  ],
  "fixed": [
    { "id": "threshold", "label": "警戒线", "value": 80 }
  ],
  "verdicts": [
    {
      "when": { "all": [{ "param": "load", "op": ">", "value": "threshold" }] },
      "tone": "error",
      "title": "负载过高",
      "detail": "超过 80% 警戒线，应先限流再扩容，否则请求会开始超时。",
      "sources": [
        { "path": "wiki/运维手册.md", "quote": "负载持续高于 80% 需人工介入" }
      ]
    }
  ],
  "defaultVerdict": {
    "tone": "ok",
    "title": "负载正常",
    "detail": "未超过警戒线，系统可自行消化。",
    "sources": [{ "path": "wiki/运维手册.md" }]
  }
}
```

格式要求：

- 合法 JSON：双引号、无注释、无尾逗号
- 字符串内换行写成 `\n`；**字符串里不得出现 ``` （三个反引号）**——它会提前截断围栏，让整块降级成代码块
- `version` 固定 `1`，`kind` 固定 `rule-sandbox`，`template` 固定 `threshold-axis`
- `title` 简洁，不带学科预设

#### 自检

输出前逐项检查：

- [ ] `params` 恰好 1 个，`min < max`，初值在区间内
- [ ] 每个 `fixed` 的值都在 param 的区间内
- [ ] 每条判定的 `op` 在白名单内，没有嵌套的 `all`/`any`
- [ ] 条件里的数字是裸数字，不是 `"55"` 这样的字符串
- [ ] 条件引用的 id 都存在
- [ ] 每条判定和 `defaultVerdict` 都有非空 `sources`
- [ ] 围栏外没有判定结论
- [ ] JSON 能被 `JSON.parse` 解析
