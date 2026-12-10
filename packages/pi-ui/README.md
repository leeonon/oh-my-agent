# pi-ui

Pi coding agent 的 UI 增强扩展包：启动页、Chat 左右布局气泡、三档信息密度、思考块与工具卡片、静息 O(1) 渲染缓存、性能剖析，全部在一个包里，源码进 monorepo（`~/.agents/packages/pi-ui`），运行时由 settings.json 以本地路径加载。

```bash
# 开发期本地加载（settings.json packages 数组）
{ "source": "../../.agents/packages/pi-ui", "autoload": true }
```

改完代码执行 `/reload` 生效。

---

## 功能总览

### 1. 启动页（welcome / header）

`setHeader` 接管 pi 的启动 header，渲染为双栏卡片：

- 圆角边框卡片，标题 `π pi v1.1.0` 嵌在顶边框线上，与 pi-frame 的圆角输入框风格呼应
- 左栏：彩色 π logo（12×8 像素矩阵经半块合并渲染成 4 行，四行异色渐变）+ "ready when you are" 标语
- 右栏信息：`模型 · 思考等级`、`~/路径 · git 分支`、`N skills · N prompts · N extensions` 资源计数、dim 分隔线、快捷键提示
- **响应式键位提示**：优先读取用户自定义键位（`keyText("app.model.select")` 等），两列对齐布局，窄宽度自动降为单列前 3 条
- **compact 降级**：终端宽度 < 56 列时整个卡片换成两行单行式
- **原生资源列表移除**：pi 原生会在 header 下方渲染 `[Context]/[Skills]/[Prompts]/[Extensions]/[Extension issues]` 详细列表（扩展多时占满一屏）。pi-ui 会定位并摘除这个容器（幂等，pi 重建就再摘），资源信息以数量形式收进卡片。诊断日志写入 `/tmp/pi-ui-welcome-debug.log`
- 资源计数数据源：`ctx.getCommands()` 按 source 统计 skills/prompts（轮询刷新，命令注册完成后自动出现）；extensions 数取 settings.json 的 packages 长度

### 2. Chat 左右布局与用户气泡（user-bubble）

`layout: "chat"`（默认）将用户消息渲染为右侧自适应气泡，助手回复与工具保持左侧全宽：

- **自适应宽度**：贴合内容收缩，上限 `min(72%, 84 列)`；终端宽度 `< 60` 列自动降级为原生全宽
- **G3 对角流光渐变 + 语义色**（`bubbleGradient: true`，默认开启）：
  - 24-bit TrueColor 2D 对角渐变 + 右侧强调色光轨 `┃` + 上下 0.5 行半高块呼吸留白（`▄`/`▀` 与半轨 `╻`/`╹`）
  - **普通对话**：深海青蓝渐变 + 青色光轨；**Skill / Prompt 模板**（含 frontmatter 或 `/command`）：暮紫极光渐变 + 暮紫光轨
  - 关闭渐变（`/pi-ui gradient off`）时回退为主题纯色 `userMessageBg`
- **Frontmatter 自动提炼**：自动识别 `--- description: ... ---`，渲染为气泡顶部 `✦ 标题` + 右上角时间戳 `HH:MM` + 细分割线；短消息直接单行内联时间
- **终端特性保留**：完整保留首末行 OSC 133 语义跳转标记，并做实例级渲染缓存

### 3. 三档信息密度（minimal / standard / detailed）

- **`minimal`（极简，默认）**：按真实时间线展示交错的思考与工具步骤（不可再缩成 1 行）：
  - 第 1 行固定显示状态与统计：`Working`（运行中，全轮持续直至 `agent_settled`）/ `Worked`（已完成）+ 时长、思考时长、工具数与增删行数
  - 列表严格按真实发生顺序排列（`Thought #1 → tool → tool → Thought #2 → tool → …`），最小态保留**最新 6 个步骤**的滑动窗口（新步骤从底部出现、旧步骤从顶部顶出，超过 6 步时顶部显示可点击的 `… N earlier steps`）
  - 最底部永远呈现当前真实活动：思考中显示 `✻ thinking... <最新单行思考>`、工具执行中显示 `⟳ <工具与摘要>`、工具间隙等待模型首字（TTFT）时显示 `◐ Waiting for model…`（结束后自动消失）
  - 点击任意一段 `Thought` 只展开该步思考，点击任意工具标题展开完整详情，点击第 1 行或提示行在「最新 6 步」与「全部时间线」间切换
- **`standard`（标准）**：每个工具折叠展示为单行摘要（如 `➔ Bash ✓ npm test — passed`），点击展开为完整工具详情盒（展开即完整输出，无 50 行截断），再点折叠回单行；思考块显示标题 + 2 行尾部预览
- **`detailed`（详细）**：纯 Pi 原生全量展开（思考块与所有工具调用直接透传 Pi 原生渲染器且强制 `expanded: true`）
- **原地实时切换**：执行 `/pi-ui minimal|standard|detailed`、`/pi-ui layout`、`/pi-ui gradient` 会按文档顺序重建屏幕上的会话组件并强制重绘，无需 `/reload` 或重启 Pi

### 4. 思考块与工具卡片（thinking / tools）

通过 `pi.registerTool`（内置工具定义级覆盖）+ `pi.registerToolRenderer`（未知工具链式 resolver）双层接管：

- **Bash / Edit / Write**：`renderShell: "self"` 开口盒——顶边框标题 + 状态（耗时 · 文件数 · +/− 行数），Edit/Write 内嵌自适应 diff（语法高亮、加/删行底色、超长折叠），Bash 显示终端输出尾部 + 状态行
- **Read**：单文件渲染（`readLineLimit` 控制行数）
- **Grep**：树状结果面板（`grepFileLimit` 控制文件数，`… N more` 折叠，ctrl+o 展开 24 行）
- **Ls / Find**：紧凑列表面板
- **未知工具（MCP / 扩展 / 未注册）**：`registerToolRenderer` 链式 resolver 兜底为统一开口盒（`➔ 工具名` 标题 + 参数行 + 输出预览 + 耗时统计），`pi-thinking-steps` 之类的旧式原型补丁扩展已无需存在
- **MCP 工具名可读化**：`mcp__server__tool` → `Server: Tool` 展示
- **Agent 工具让位**：`Agent`/`Agents`/`get_subagent_result`/`steer_subagent` 不做装饰，保持子代理扩展自己的渲染
- **批组合并（batching）**：连续的 quiet 工具（read/ls/find）调用合并为单个无框树面板（首个调用渲染整板，其余零行），新消息/非批组工具/会话重置自动断组
- **fitLine 兜底**：所有自绘行强制截断到终端宽度，超宽不崩

### 5. M2 精密圆角卡片风 Markdown 渲染（markdown-preview.ts）

仅作用于 Assistant 回复正文（不动用户气泡与思考块），流式输出零抖动且兼容 O(1) 渲染缓存：

- **圆角代码块卡片**：去掉生硬的 ```` ``` ```` 围栏，渲染为 `╭─ ◈ lang ─── ⧉ copy ─╮` 圆角玻璃卡片 + 深暗底色 + 官方语法高亮 + 自动行内折行对齐
- **可配行号列**（`codeLineNumbers`，默认开启）：右侧对齐行号 ` 1 │ `，可通过 `/pi-ui linenumbers on|off`（简写 `/pi-ui ln on|off`）原地实时切换
- **一键复制代码**：点击卡片右上角 `⧉ copy` 直接将纯代码源码（不含边框与行号）写入剪贴板（macOS `pbcopy` + OSC 52 兜底），右上角绿色闪烁 `✓ copied` 1.6 秒
- **标题 / 列表 / 行内代码 / 引用**：H1 靛蓝底色徽章 `✦` + 细底线，H2 青色粗体 + 虚底线 `┈`，H3+ 暮紫 `▪`（去 `#`）；列表分级圆点 `• / ◦ / ▪` 与任务勾选 `☑ / ☐`；行内代码暗紫胶囊；引用块蓝光轨微底色

### 6. 静息组件 O(1) 渲染缓存（history.ts）

Pi 的 TUI 每次键击都会遍历整个会话树调用每个历史组件的 `render(width)`。`pi-ui` 不隐藏历史消息，而是为已完成的 `UserMessageComponent`、`AssistantMessageComponent`、`ToolExecutionComponent` 与极简 `MinimalTurn` 胶囊全部建立组件级 `string[]` 渲染缓存，历史消息重绘降为 O(1) 指针返回（零分配、零 ANSI 重算），兼顾完整可滚历史与流畅打字手感。

### 7. 渲染剖析器（profiler）

包裹 pi 热点组件的原型方法，累计调用次数与耗时（跨 reload 存活，globalThis 存储），用于定位失效风暴来源。`/pi-ui profile` 查看、`/pi-ui profile reset` 重置。

---

## 配置项

配置文件：`~/.pi/agent/pi-ui.json`（JSON，启动读取；命令修改即时写回）。

| 配置键 | 命令 | 默认 | 可选值 | 说明 |
|---|---|---|---|---|
| `density` | `/pi-ui minimal\|standard\|detailed` | `minimal` | `minimal` / `standard` / `detailed` | 三档信息密度：<br>• **minimal（极简，默认）**：`Working/Worked` 状态头 + 真实交错时间线（最新 6 步滑动窗口，可展开全部）<br>• **standard（标准）**：每条工具占一行，点击展开完整详情盒、再点折叠回单行<br>• **detailed（详细）**：纯 Pi 原生全量展开 |
| `layout` | `/pi-ui layout chat\|classic` | `chat` | `chat` / `classic` | 会话布局：`chat` 为右侧气泡 + 时间戳（宽度 `< 60` 自动降级）；`classic` 为 Pi 原生上下布局 |
| `bubbleGradient` | `/pi-ui gradient on\|off` | `true` | `true` / `false` | 用户气泡背景：开启为 G3 24-bit 对角流光渐变 + 语义色（普通对话深海青蓝 / Skill 模板暮紫极光），关闭回退主题纯色 |
| `markdownPreview` | `/pi-ui markdown on\|off` | `true` | `true` / `false` | Assistant 回复的 M2 精密圆角卡片风 Markdown 渲染（含代码卡片一键复制、标题/列表/行内代码/引用美化） |
| `codeLineNumbers` | `/pi-ui linenumbers on\|off` | `true` | `true` / `false` | 是否在 Markdown 代码块卡片内显示行号列（简写命令 `/pi-ui ln on\|off`） |

配置文件示例：

```json
{
  "density": "minimal",
  "layout": "chat",
  "bubbleGradient": true,
  "markdownPreview": true,
  "codeLineNumbers": true
}
```

## 命令

```
/pi-ui                                  # 查看当前配置（输入 /pi-ui 空格弹出补全提示）
/pi-ui minimal                          # 极简模式（默认：单行 Turn 胶囊 + 3 级点击展开）
/pi-ui standard                         # 标准模式（每条工具单行摘要，点击展开/折叠）
/pi-ui detailed                         # 详细模式（纯 Pi 原生全量展开）
/pi-ui layout chat                      # Chat 左右布局（右侧用户气泡 + 时间戳）
/pi-ui layout classic                   # Pi 原生上下布局
/pi-ui gradient on|off                  # 开启/关闭用户气泡 G3 对角流光渐变
/pi-ui markdown on|off                  # 开启/关闭 M2 精密圆角卡片风 Markdown 渲染
/pi-ui linenumbers on|off               # 开启/关闭代码块卡片行号（简写 /pi-ui ln on|off）
/pi-ui profile                          # 渲染剖析快照
/pi-ui profile reset                    # 重置剖析数据
```

### 自定义颜色（colors）

`pi-ui.json` 可用 `colors` 段覆盖思考/工具名的主题色（值为**当前主题的 token 名**，不是任意 CSS 色；无效 token 自动回退默认，不会崩）：

```json
{
  "colors": {
    "thinking": "mauve",         // 思考正文（默认 thinkingText）
    "thinkingGuide": "accent",   // 思考引导 brain 图标（默认 accent）
    "tools": {
      "bash": "warning",         // 按工具名覆盖极简行颜色
      "edit": "success",
      "*": "mdLink"              // 其余工具的兜底色
    }
  }
}
```

可用 token（默认主题）：`accent` `success` `warning` `error` `muted` `dim` `text` `thinkingText` `mdHeading` `mdLink` `mdCode` `toolTitle` 等；catppuccin 主题另含 `mauve` `teal` `peach` 等。

限制：assistant 回答正文的颜色由主题的 `text` token 控制（pi 原生 Markdown 渲染），pi-ui 不越权重染（会破坏语法高亮）——要改正文色请改主题文件的 `text`。

## 推荐的宿主 settings.json 配合项

```json
{ "quietStartup": "header" }
```

pi 官方开关：header 保留（被 pi-ui 卡片接管）、原生 `[Context]/[Skills]...` 资源列表**不再渲染**（治本）。pi-ui 的 `hideStartupListings` 兜底继续摘除 quiet 模式下仍会出现的 `[Extension issues]`/`[Skill conflicts]` 诊断段。

## 兼容性说明

- pi-ui 用**官方扩展 API**（`registerTool` / `registerToolRenderer` / `setHeader` / `registerEntryRenderer`）+ 极少量原型补丁（思考块 `updateContent`，带标记防重装）。与同样原型补丁 `AssistantMessageComponent` / `ToolExecutionComponent` 的扩展互斥（如 `pi-cc-extensions`、`pi-thinking-steps`——后者已验证覆盖 pi-ui 的思考渲染，二者二选一）。
- 已适配 pi 1.1.0：`registerToolRenderer` 链式 resolver、`durationMs`/`outputPad` 渲染上下文、ExpandableText 资源面板兼容读取。

## 开发

```bash
cd packages/pi-ui
../../node_modules/.bin/tsc --noEmit -p tsconfig.json   # 类型检查
node scripts/bench-frame.ts                              # 渲染性能基准（300 帧）
node scripts/repro-stack.mjs oscillate alt               # alt-screen 摘除复现装置
node scripts/preview-tool-call.ts                        # 工具卡渲染预览
```
