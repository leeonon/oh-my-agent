import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  applyDensity,
  getConfig,
  normalizeDensity,
  normalizeLayout,
  setBubbleGradient,
  setCodeLineNumbers,
  setLayout,
  setMarkdownPreview,
} from "./config.ts";
import { profileSnapshot, resetProfile } from "./profile.ts";
import { registerFooter } from "./footer.ts";
import { registerHeader } from "./header.ts";
import { registerToolRender } from "./tools.ts";
import { refreshAllComponents } from "./history.ts";
import { registerWorking } from "./working.ts";

const USAGE =
  "Usage: /pi-ui [minimal|standard|detailed | layout chat|classic | gradient on|off | markdown on|off | linenumbers on|off | profile [reset]]";

export default function (pi: ExtensionAPI): void {
  registerHeader(pi);
  registerFooter(pi);
  registerWorking(pi);
  registerToolRender(pi);

  pi.registerCommand("pi-ui", {
    description: "pi-ui config (minimal | standard | detailed | layout | profile)",
    getArgumentCompletions(argumentPrefix) {
      const config = getConfig();
      const mark = (active: boolean) => (active ? " [当前]" : "");
      const all = [
        {
          value: "minimal",
          label: `minimal${mark(config.density === "minimal")}`,
          description: "极简：Working/Worked + 真实时间线（最新 6 步滑动窗口，可展开全部）",
        },
        {
          value: "standard",
          label: `standard${mark(config.density === "standard")}`,
          description: "标准：每条工具占一行，点击展开/折叠",
        },
        {
          value: "detailed",
          label: `detailed${mark(config.density === "detailed")}`,
          description: "详细：纯 Pi 原生全量展开",
        },
        {
          value: "layout chat",
          label: `layout chat${mark(config.layout === "chat")}`,
          description: "Chat 布局：右侧用户纯色块气泡 + 时间戳",
        },
        {
          value: "layout classic",
          label: `layout classic${mark(config.layout === "classic")}`,
          description: "经典布局：Pi 原生上下排列",
        },
        {
          value: "gradient on",
          label: `gradient on${mark(config.bubbleGradient)}`,
          description: "开启用户气泡 G3 对角流光渐变 + 语义色",
        },
        {
          value: "gradient off",
          label: `gradient off${mark(!config.bubbleGradient)}`,
          description: "关闭渐变，使用主题纯色气泡",
        },
        {
          value: "markdown on",
          label: `markdown on${mark(config.markdownPreview)}`,
          description: "开启 M2 精密圆角卡片风 Markdown 渲染（含一键复制）",
        },
        {
          value: "markdown off",
          label: `markdown off${mark(!config.markdownPreview)}`,
          description: "关闭 Markdown 美化，恢复 Pi 原生渲染",
        },
        {
          value: "linenumbers on",
          label: `linenumbers on${mark(config.codeLineNumbers)}`,
          description: "开启代码块卡片行号显示",
        },
        {
          value: "linenumbers off",
          label: `linenumbers off${mark(!config.codeLineNumbers)}`,
          description: "隐藏代码块卡片行号",
        },
        {
          value: "profile",
          label: "profile",
          description: "查看渲染性能剖析快照",
        },
        {
          value: "profile reset",
          label: "profile reset",
          description: "重置渲染性能剖析数据",
        },
      ];
      const prefix = argumentPrefix.trim().toLowerCase();
      if (!prefix) return all;
      const matched = all.filter(
        (item) =>
          item.value.toLowerCase().includes(prefix) ||
          item.description.toLowerCase().includes(prefix),
      );
      return matched.length > 0 ? matched : null;
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const summary = () => {
        const config = getConfig();
        return `density=${config.density} layout=${config.layout} gradient=${config.bubbleGradient ? "on" : "off"} markdown=${config.markdownPreview ? "on" : "off"} linenumbers=${config.codeLineNumbers ? "on" : "off"}`;
      };

      if (!trimmed) {
        ctx.ui.notify(`${summary()}  (${USAGE})`, "info");
        return;
      }

      // Direct shorthand: /pi-ui minimal | standard | detailed
      const directDensity = normalizeDensity(trimmed);
      if (directDensity) {
        applyDensity(directDensity);
        refreshAllComponents();
        ctx.ui.notify(summary(), "info");
        return;
      }

      // Backwards-compatible: /pi-ui density <tier>
      const densityMatch = trimmed.match(/^density(?:\s+(\S+))?$/i);
      if (densityMatch) {
        const raw = densityMatch[1];
        if (!raw) {
          ctx.ui.notify(`${summary()} (minimal | standard | detailed)`, "info");
          return;
        }
        const parsed = normalizeDensity(raw);
        if (!parsed) {
          ctx.ui.notify("Usage: /pi-ui minimal|standard|detailed", "warning");
          return;
        }
        applyDensity(parsed);
        refreshAllComponents();
        ctx.ui.notify(summary(), "info");
        return;
      }

      // Layout: /pi-ui layout chat | classic
      const layoutMatch = trimmed.match(/^layout(?:\s+(\S+))?$/i);
      if (layoutMatch) {
        const raw = layoutMatch[1];
        if (!raw) {
          ctx.ui.notify(`${summary()} (chat | classic)`, "info");
          return;
        }
        const parsed = normalizeLayout(raw);
        if (!parsed) {
          ctx.ui.notify("Usage: /pi-ui layout chat|classic", "warning");
          return;
        }
        setLayout(parsed);
        refreshAllComponents();
        ctx.ui.notify(summary(), "info");
        return;
      }

      // Gradient: /pi-ui gradient on | off
      const gradientMatch = trimmed.match(/^gradient(?:\s+(\S+))?$/i);
      if (gradientMatch) {
        const raw = gradientMatch[1]?.trim().toLowerCase();
        if (!raw) {
          ctx.ui.notify(`${summary()} (on | off)`, "info");
          return;
        }
        if (raw === "on" || raw === "true" || raw === "1" || raw === "开") {
          setBubbleGradient(true);
          refreshAllComponents();
          ctx.ui.notify(summary(), "info");
          return;
        }
        if (raw === "off" || raw === "false" || raw === "0" || raw === "关") {
          setBubbleGradient(false);
          refreshAllComponents();
          ctx.ui.notify(summary(), "info");
          return;
        }
        ctx.ui.notify("Usage: /pi-ui gradient on|off", "warning");
        return;
      }

      // Markdown preview: /pi-ui markdown on | off
      const mdMatch = trimmed.match(/^(?:markdown|md)(?:\s+(\S+))?$/i);
      if (mdMatch) {
        const raw = mdMatch[1]?.trim().toLowerCase();
        if (!raw) {
          ctx.ui.notify(`${summary()} (on | off)`, "info");
          return;
        }
        if (raw === "on" || raw === "true" || raw === "1" || raw === "开") {
          setMarkdownPreview(true);
          refreshAllComponents();
          ctx.ui.notify(summary(), "info");
          return;
        }
        if (raw === "off" || raw === "false" || raw === "0" || raw === "关") {
          setMarkdownPreview(false);
          refreshAllComponents();
          ctx.ui.notify(summary(), "info");
          return;
        }
        ctx.ui.notify("Usage: /pi-ui markdown on|off", "warning");
        return;
      }

      // Code block line numbers: /pi-ui linenumbers on | off (alias: ln)
      const lnMatch = trimmed.match(/^(?:linenumbers|line-numbers|ln)(?:\s+(\S+))?$/i);
      if (lnMatch) {
        const raw = lnMatch[1]?.trim().toLowerCase();
        if (!raw) {
          ctx.ui.notify(`${summary()} (on | off)`, "info");
          return;
        }
        if (raw === "on" || raw === "true" || raw === "1" || raw === "开") {
          setCodeLineNumbers(true);
          refreshAllComponents();
          ctx.ui.notify(summary(), "info");
          return;
        }
        if (raw === "off" || raw === "false" || raw === "0" || raw === "关") {
          setCodeLineNumbers(false);
          refreshAllComponents();
          ctx.ui.notify(summary(), "info");
          return;
        }
        ctx.ui.notify("Usage: /pi-ui linenumbers on|off", "warning");
        return;
      }

      // Profiler: /pi-ui profile [reset]
      const profileMatch = trimmed.match(/^profile(?:\s+(reset))?$/i);
      if (profileMatch) {
        if (profileMatch[1]) {
          resetProfile();
          ctx.ui.notify("profile reset", "info");
          return;
        }
        ctx.ui.notify(profileSnapshot(), "info");
        return;
      }

      ctx.ui.notify(USAGE, "warning");
    },
  });
}
