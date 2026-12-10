# pi-frame

Pi coding agent 的输入框与底部状态栏美化包。

## 能力

### 双皮肤解耦架构（`/frame style rail | dock`）

输入框与底部状态栏已解耦为独立皮肤模块（`src/skins/`），可通过命令原地实时切换：

- **`rail`（默认 · 左光轨极简输入台）**：顶部 24-bit 渐隐光地平线隔离对话区；无 4 边外框，左侧 1 列强调色光轨 `┃`（空闲青色 / 运行暮紫）+ 深暗表面底色 + 上下 0.5 行半高块留白（`╻▄` / `╹▀`），与 `pi-ui` 的右侧 G3 气泡形成镜像对称美学；底部配单行微底色药丸状态条。
- **`dock`（一体化极光悬浮底座）**：顶部 24-bit 渐隐光地平线 + 呼吸留白隔离对话流；24-bit 靛蓝→暮紫极光渐变圆角闭合框（运行中流光脉冲），顶框嵌工作目录/分支（或 Working 实时统计）+ 模型/思考等级，底框直接融合 `▰▱` 上下文进度条、Token/费用与 MCP/插件数。

### 图片拖入 / 粘贴混合预览（行内原子芯片 + 框内横向缩略图托盘，`/frame image on | off`）

- 拖入或粘贴本地图片路径（支持空格转义、引号、`file://` 与一次多图）时，自动复用 `pi-tui` 原生原子粘贴标记 `[paste #N]`，行内渲染为等宽紫色芯片 `[◈ Img #1]`：
  - 支持在句子中自然图文混排（如「把 `[◈ Img #1]` 改成 `[◈ Img #2]` 的配色」），提交时原地还原真实路径；
  - 左右方向键整块跳过、一次 Backspace 整块删除，硬件光标位置 100% 精确。
- 输入框内部上方同步渲染**横向并排缩略图卡片托盘**（下方以细分割线 `────` 与输入区隔开）：在支持 Kitty 图形协议的终端中利用 `C=1` 直接并排绘制 `6×2` 真图缩略图 + 文件名/分辨率/体积（不支持图形协议时自动降级为紧凑芯片栏）；删除行内芯片时托盘卡片同步消失。

### 文件 / 文件夹引用胶囊与 1 行上下文检查条（`/frame file on | off`）

- 覆盖 **`@` 补全选中**与**拖入 / 粘贴本地文件或文件夹路径**（支持与图片混合拖入；`@` 选中目录时不打断继续钻取子目录，按空格确认后自动收拢）。
- 利用 `pi-tui` 原生原子标记构建 1:1 精确等宽胶囊：行内直接显示短文件名（冰蓝 `◇ editor-frame.ts`）或目录名（暖金 `≡ skins/`），同名文件自动补全父目录消歧；提交时原地 100% 还原为原始 `@path` 或绝对路径。
- 输入框顶部浮现极薄 **1 行上下文检查条**（仅在存在文件/目录引用时出现，纯 UI 预览不影响消息内容）：
  - 常规态汇总文件/目录数量与路径列表；
  - 鼠标 **Hover** 悬停在任意胶囊上或方向键光标落到胶囊时，胶囊高亮反显，顶部立刻切换为完整路径 + 代码行数 / 体积 / 目录条目数。

### 模块化双行 footer

通过 `ctx.ui.setFooter` 接管底部状态栏，双行分组布局：

```
~/code/api-server  main  「重构 pi-ui」                gpt-5.6-sol  think high
↑12.4k ↓3.2k  $0.42  ctx 34% (68.0k/200k)                mcp 8  plugins 12
```

可用模块：`cwd` `git` `title` `turn` `model` `thinking` `tokens` `cost` `context` `mcp` `plugins` `spacer`（弹性空隙，平分剩余宽度，多个可放）。`context` 的展示为 `◔ 34% ███░░░░░ 68k/200k`——8 格方块进度条，随用量绿→黄（≥70%）→红（≥90%）。

`turn` 是整轮统计（默认第一行右侧）：`TTFT 1.8s · 42 tok/s`。边界为 `before_agent_start → agent_settled`（一条消息发出到任务完成，**不随工具调用重置**——pi 的 `agent_start/end` 每次内部 LLM 请求都会重发，不能用作整轮时钟）。运行中每秒刷新，TTFT 跟随最近一次流式请求，TPS 按已完成步累计（usage 在每步流结束时上报）；完成定格，下一轮开始清零。窄终端（<90 列）先隐藏 `mcp`/`plugins`，计量段永不丢。

- token/成本统计带缓存：会话是 append-only，按（条目数 + 末条目引用）判定，未变化时 O(1)
- 上下文用量 ≥80% 时自动变红
- git 分支变化由 `FooterDataProvider.onBranchChange` 推送重绘

## 配置

`~/.config/pi/pi-frame.json`（不存在时用默认值）：

```json
{
  "editor": { "frame": true, "style": "rail", "imagePreview": true, "fileRef": true, "paddingX": 0 },
  "footer": {
    "enabled": true,
    "rows": [
      ["cwd", "git", "title", "spacer", "turn", "thinking"],
      ["tokens", "cost", "context", "spacer", "mcp", "plugins"]
    ]
  }
}
```

## 命令（支持 `/frame ` 空格补全提示）

- `/frame` — 查看当前状态
- `/frame style rail|dock` — 实时切换皮肤（左光轨极简输入台 / 一体化极光悬浮底座）
- `/frame image on|off` — 开关图片行内芯片 + 顶部缩略图预览
- `/frame file on|off` — 开关文件/文件夹行内胶囊 + 顶部 1 行上下文检查条
- `/frame stats` — 轮次统计面板（本轮 + 会话累计：轮/步/总耗时/模型耗时/工具耗时/TTFT 均值/TPS/累计输出 tokens）
- `/frame reload` — 重读配置文件
- `/frame editor on|off` — 开关自定义输入框（即时恢复/启用，写回配置）
- `/frame footer on|off` — 开关自定义 footer（即时恢复/启用，写回配置）
- `/frame rows <json>` — 改模块布局，如 `/frame rows [["cwd","git","spacer","model"]]`

## 单槽说明

`setEditorComponent` / `setFooter` 都是单槽 API，后设置者生效。与 starship 类 statusline 包二选一（本包开发时 starship 已是 `autoload: false`）。

## 开发

```bash
pnpm install --filter pi-frame
pnpm --filter pi-frame typecheck
pnpm --filter pi-frame preview:editor   # 圆角框渲染 + 宽度断言
pnpm --filter pi-frame preview:footer   # footer 双行布局（mock 数据）
```

预览脚本用 jiti 别名到宿主（`~/.npm-global`）的 pi 副本，避免依赖版本漂移。
