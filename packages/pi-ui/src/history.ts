// Render-path integration for density tiers + settled-component render caching:
// - `density === "minimal"` (Option B2): aggregates all tools in a turn into
//   the single Turn Capsule rendered by the turn leader (3-level click expand).
// - `density === "standard"`: one clean line per tool (`➔ Bash ✓ cmd — tail`),
//   click to expand into full box, click again to collapse back to one line.
// - `density === "detailed"` (Option C2): forces tools expanded so Pi renders
//   them in full native mode.
// - Settled-component render cache: caches rendered `string[]` for settled
//   ToolExecutionComponent & AssistantMessageComponent instances so historical
//   re-renders on every keystroke are O(1) pointer returns with zero allocations.

import {
  AssistantMessageComponent,
  ToolExecutionComponent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { getConfig } from "./config.ts";
import { fitLine } from "./fit-line.ts";
import { formatMcpToolName, isMcpToolName, isReservedAgentTool } from "./mcp-name.ts";
import {
  beginNewTurn,
  getTurnForComponent,
  handleMinimalTurnClick,
  isTurnLeader,
  renderMinimalTurnCapsule,
  resetAllTurns,
  setMinimalTurnTheme,
  upsertTurnTool,
} from "./minimal-turn.ts";
import { getActiveTui, setActiveTui } from "./welcome/index.ts";
import { bumpMarkdownRenderRevision, getMarkdownRenderRevision } from "./markdown-preview.ts";
import type { TUI } from "@earendil-works/pi-tui";

const MARK = Symbol.for("pi-ui.history.marked");
const ORIGINAL = Symbol.for("pi-ui.history.original");
const STORE_KEY = Symbol.for("pi-ui.history.registry");
const EXPANDED_BUILT = Symbol.for("pi-ui.minimal.expanded-built");
const AUTO_EXPANDED = Symbol.for("pi-ui.detailed.auto-expanded");
const RENDER_VER = Symbol.for("pi-ui.render.ver");
const RENDER_CACHE = Symbol.for("pi-ui.render.cache");
const TOOL_ID_FALLBACK = Symbol.for("pi-ui.tool.fallback-id");

interface RenderCacheEntry {
  sig: string;
  lines: string[];
}

interface Registry {
  theme?: Theme;
  nextFallbackId: number;
}

function registry(): Registry {
  const globalAny = globalThis as Record<symbol, unknown>;
  const existing = globalAny[STORE_KEY];
  if (existing && typeof existing === "object") return existing as Registry;
  const created: Registry = { nextFallbackId: 1 };
  globalAny[STORE_KEY] = created;
  return created;
}

type ToolLike = Record<symbol, unknown> & {
  ui?: TUI;
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: { isError?: boolean; details?: unknown; content?: unknown };
  isPartial?: boolean;
  expanded?: boolean;
  outputPad?: number;
  isStreaming?: boolean;
  lastMessage?: { stopReason?: string };
  setExpanded?: (v: boolean) => void;
};

/* ------------------------------------------------------------------ */
/* Standard-mode one-line tool summary (click to expand / collapse)    */
/* ------------------------------------------------------------------ */

const TOOL_META: Record<string, { title: string; token: string }> = {
  bash: { title: "Bash", token: "warning" },
  edit: { title: "Edit", token: "success" },
  write: { title: "Write", token: "success" },
  read: { title: "Read", token: "accent" },
  grep: { title: "Grep", token: "accent" },
  ls: { title: "Ls", token: "accent" },
  find: { title: "Find", token: "accent" },
};

const TOOL_ANCHORS: Record<string, string> = {
  bash: "$",
  read: "●",
  write: "+",
  edit: "±",
  grep: "○",
  ls: "≡",
  find: "○",
};

function keepTail(text: string, max: number): string {
  const line = (text.split("\n", 1)[0] ?? "").trim();
  return line.length > max ? `…${line.slice(-max)}` : line;
}

function firstLine(text: string, max: number): string {
  const line = text.replace(/\\/g, "/").split("\n", 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function summarizeArgs(args: Record<string, unknown>): string {
  const preferred = ["command", "file_path", "path", "pattern", "query", "url", "skill", "name"];
  for (const key of preferred) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return firstLine(value, 64);
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim()) return firstLine(value, 64);
  }
  return "";
}

function resultTail(result: unknown, max = 28): string | undefined {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)
    ?.content;
  const text = Array.isArray(content)
    ? content
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
        .join(" ")
        .trim()
    : "";
  if (!text) return undefined;
  return keepTail(text, max);
}

export function standardToolLine(
  tool: ToolLike,
  theme: Theme | undefined,
  width: number,
): string {
  const fg = (token: string, text: string) => {
    if (!theme) return text;
    try {
      return theme.fg(token as never, text);
    } catch {
      return text;
    }
  };
  const rawName = String(tool.toolName ?? "?");
  const result = tool.result as
    | { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
    | undefined;
  const running = !result || Boolean(tool.isPartial);
  const isError = !running && Boolean(result?.isError);
  const args = (tool.args ?? {}) as Record<string, unknown>;
  const summary = summarizeArgs(args);
  const tail = running ? undefined : resultTail(result);
  const pad = " ".repeat(Math.max(0, Math.floor(Number(tool.outputPad ?? 1)) || 0));

  if (getConfig().minimalStyle === "anchor") {
    const anchor = TOOL_ANCHORS[rawName] ?? "*";
    const stateToken = isError ? "error" : running ? "warning" : "dim";
    const line = fg(stateToken, `${anchor} ${summary}`);
    const tailPart = tail ? ` ${fg(isError ? "error" : "dim", `→ ${tail}`)}` : "";
    return fitLine(`${pad}${line}${tailPart}`, Math.max(1, width));
  }

  const meta = TOOL_META[rawName];
  const toolName = meta?.title ?? (isMcpToolName(rawName) ? formatMcpToolName(rawName) : rawName);
  const custom = getConfig().colors?.tools ?? {};
  const nameToken = custom[rawName] ?? custom["*"] ?? meta?.token ?? "muted";
  const mark = running ? "⟳" : isError ? "✘" : "✓";
  const markToken = isError ? "error" : running ? "warning" : "success";
  const tailPart = tail ? ` ${fg("dim", `— ${tail}`)}` : "";
  const line = `${fg(nameToken, `➔ ${toolName}`)} ${fg(markToken, mark)}${summary ? ` ${fg("dim", summary)}` : ""}${tailPart}`;
  return fitLine(pad + line, Math.max(1, width));
}

/* ------------------------------------------------------------------ */
/* Prototype patches (unwrap [ORIGINAL] so /reload updates cleanly)    */
/* ------------------------------------------------------------------ */

function bumpVersion(component: ToolLike): void {
  component[RENDER_VER] = ((component[RENDER_VER] as number | undefined) ?? 0) + 1;
  component[RENDER_CACHE] = undefined;
}

function fallbackToolId(component: ToolLike): string {
  const existing = component[TOOL_ID_FALLBACK];
  if (typeof existing === "string") return existing;
  const id = `tool-${registry().nextFallbackId++}`;
  component[TOOL_ID_FALLBACK] = id;
  return id;
}

function makeDetailRenderer(
  tool: ToolLike,
  originalUpdate: ((this: ToolLike, ...a: unknown[]) => unknown) | undefined,
  originalRender: ((this: ToolLike, ...a: unknown[]) => string[]) | undefined,
): (width: number) => string[] {
  return (detailWidth: number): string[] => {
    if (!originalRender) return [];
    const prevExpanded = tool.expanded;
    if (tool.expanded !== true || !tool[EXPANDED_BUILT]) {
      tool.expanded = true;
      tool[EXPANDED_BUILT] = true;
      try {
        originalUpdate?.call(tool);
      } catch {
        // display-only
      }
    }
    try {
      return originalRender.call(tool, detailWidth);
    } finally {
      if (prevExpanded !== undefined) tool.expanded = prevExpanded;
    }
  };
}

function syncMinimalTool(
  tool: ToolLike,
  originalUpdate: ((this: ToolLike, ...a: unknown[]) => unknown) | undefined,
  originalRender: ((this: ToolLike, ...a: unknown[]) => string[]) | undefined,
) {
  const rawName = String(tool.toolName ?? "");
  if (isReservedAgentTool(rawName)) return undefined;
  const toolCallId = String(tool.toolCallId ?? fallbackToolId(tool));
  return upsertTurnTool(
    tool,
    rawName,
    toolCallId,
    (tool.args ?? {}) as Record<string, unknown>,
    tool.result,
    Boolean(tool.isPartial),
    makeDetailRenderer(tool, originalUpdate, originalRender),
  );
}

function unwrap<T extends (...a: any[]) => any>(fn: unknown): T | undefined {
  if (typeof fn !== "function") return undefined;
  const wrapped = fn as T & { [MARK]?: boolean; [ORIGINAL]?: T };
  return wrapped[MARK] && typeof wrapped[ORIGINAL] === "function" ? wrapped[ORIGINAL] : wrapped;
}

function installHistoryPatches(): void {
  const toolProto = ToolExecutionComponent.prototype as unknown as Record<string, unknown>;
  const originalToolUpdate = unwrap<(this: ToolLike, ...a: unknown[]) => unknown>(toolProto.updateDisplay);
  const originalToolRender = unwrap<(this: ToolLike, ...a: unknown[]) => string[]>(toolProto.render);

  for (const cls of [ToolExecutionComponent, AssistantMessageComponent]) {
    const proto = cls.prototype as unknown as Record<string, unknown>;

    // 1. Update hooks: bump render cache version & sync minimal-turn tool state.
    const updateProp = cls === AssistantMessageComponent ? "updateContent" : "updateDisplay";
    const originalUpdate = unwrap<(this: ToolLike, ...a: unknown[]) => unknown>(proto[updateProp]);
    if (originalUpdate) {
      const wrappedUpdate = function (this: ToolLike, ...args: unknown[]) {
        bumpVersion(this);
        if (cls === ToolExecutionComponent) {
          if (this.ui) setActiveTui(this.ui);
          const density = getConfig().density;
          if (density === "detailed" && this.expanded !== true) {
            this.expanded = true;
            this[AUTO_EXPANDED] = true;
          } else if (density !== "detailed" && this[AUTO_EXPANDED]) {
            this.expanded = false;
            this[AUTO_EXPANDED] = false;
          }
          if (density === "minimal") {
            syncMinimalTool(this, originalToolUpdate, originalToolRender);
          }
        }
        return originalUpdate.apply(this, args);
      };
      (wrappedUpdate as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
      (wrappedUpdate as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalUpdate;
      proto[updateProp] = wrappedUpdate;
    }

    // 2. Invalidate hook: clear cached lines when Pi invalidates the component.
    const originalInvalidate = unwrap<(this: ToolLike, ...a: unknown[]) => unknown>(proto.invalidate);
    if (originalInvalidate) {
      const wrappedInvalidate = function (this: ToolLike, ...args: unknown[]) {
        bumpVersion(this);
        return originalInvalidate.apply(this, args);
      };
      (wrappedInvalidate as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
      (wrappedInvalidate as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalInvalidate;
      proto.invalidate = wrappedInvalidate;
    }

    // 3. Render hook: minimal Turn Capsule / standard 1-line tool / O(1) cache.
    const originalRender = unwrap<(this: ToolLike, ...a: unknown[]) => string[]>(proto.render);
    if (originalRender) {
      const wrappedRender = function (this: ToolLike, ...args: unknown[]) {
        const isTool = cls === ToolExecutionComponent;
        const config = getConfig();
        const width = typeof args[0] === "number" ? args[0] : 120;

        // If switching out of detailed mode, release auto-expanded flag.
        if (isTool && config.density !== "detailed" && this[AUTO_EXPANDED]) {
          this.expanded = false;
          this[AUTO_EXPANDED] = false;
        }

        // Minimal mode (Option B2): aggregate tools into the Turn Capsule.
        if (config.density === "minimal" && isTool) {
          const rawName = String(this.toolName ?? "");
          if (!isReservedAgentTool(rawName)) {
            const turn =
              getTurnForComponent(this) ??
              syncMinimalTool(this, originalToolUpdate, originalToolRender);
            if (turn) {
              if (isTurnLeader(this)) {
                const pad = typeof this.outputPad === "number" ? this.outputPad : 1;
                return ["", ...renderMinimalTurnCapsule(turn, registry().theme, width, pad)];
              }
              return [];
            }
          }
        }

        // Standard mode: 1 clean line per tool when collapsed; click expands to full box.
        if (config.density === "standard" && isTool && this.expanded !== true) {
          const rawName = String(this.toolName ?? "");
          if (!isReservedAgentTool(rawName)) {
            const isSettledTool = !this.isPartial && Boolean(this.result);
            if (isSettledTool) {
              const ver = (this[RENDER_VER] as number | undefined) ?? 0;
              const sig = `std|${width}|${config.minimalStyle}|${this.outputPad ?? 1}|${ver}`;
              const cached = this[RENDER_CACHE] as RenderCacheEntry | undefined;
              if (cached && cached.sig === sig) return cached.lines;
              const lines = [standardToolLine(this, registry().theme, width)];
              this[RENDER_CACHE] = { sig, lines } satisfies RenderCacheEntry;
              return lines;
            }
            return [standardToolLine(this, registry().theme, width)];
          }
        }

        // Settled-component O(1) render cache (zero allocations per keystroke).
        const isSettledTool = isTool && !this.isPartial && Boolean(this.result);
        const isSettledAssistant =
          !isTool &&
          !this.isStreaming &&
          this.lastMessage?.stopReason !== undefined &&
          this.lastMessage?.stopReason !== "pending";

        if (isSettledTool || isSettledAssistant) {
          const turnVer =
            !isTool && config.density === "minimal" ? (getTurnForComponent(this)?.version ?? 0) : 0;
          const ver = (this[RENDER_VER] as number | undefined) ?? 0;
          const mdVer = !isTool
            ? `${config.markdownPreview ? 1 : 0}:${config.codeLineNumbers ? 1 : 0}:${getMarkdownRenderRevision()}`
            : "";
          const sig = `${width}|${config.density}|${this.expanded ? 1 : 0}|${this.outputPad ?? 1}|${ver}|${turnVer}|${mdVer}`;
          const cached = this[RENDER_CACHE] as RenderCacheEntry | undefined;
          if (cached && cached.sig === sig) {
            return cached.lines;
          }
          const lines = originalRender.apply(this, args);
          this[RENDER_CACHE] = { sig, lines } satisfies RenderCacheEntry;
          return lines;
        }

        return originalRender.apply(this, args);
      };
      (wrappedRender as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
      (wrappedRender as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalRender;
      proto.render = wrappedRender;
    }

    // 4. Mouse hook for ToolExecutionComponent (minimal Turn Capsule & standard 1-line expand).
    if (cls === ToolExecutionComponent) {
      const originalMouse = unwrap<(this: ToolLike, event: { type?: string; button?: string; y?: number }) => unknown>(proto.handleMouse);
      if (originalMouse) {
        const wrappedMouse = function (
          this: ToolLike,
          event: { type?: string; button?: string; y?: number },
        ) {
          const isClick =
            event?.type === "click" && (event.button === undefined || event.button === "left");
          if (isClick) {
            const density = getConfig().density;
            if (density === "minimal" && isTurnLeader(this)) {
              const turn = getTurnForComponent(this);
              if (turn) {
                // Account for the 1-row leading spacer prepended in render().
                const row = typeof event.y === "number" ? event.y - 1 : 0;
                if (row < 0) return undefined;
                return handleMinimalTurnClick(turn, row) ? { handled: true } : undefined;
              }
            }
            if (density === "standard" && !isReservedAgentTool(String(this.toolName ?? ""))) {
              if (this.expanded !== true) {
                this[AUTO_EXPANDED] = false;
                this.setExpanded?.(true);
                return { handled: true };
              }
            }
          }
          return originalMouse.apply(this, [event]);
        };
        (wrappedMouse as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
        (wrappedMouse as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalMouse;
        proto.handleMouse = wrappedMouse;
      }
    }
  }
}

interface HistoryEventsApi {
  on(event: string, handler: (event: unknown, ctx: unknown) => void): unknown;
}

export function installHistory(pi: HistoryEventsApi): void {
  installHistoryPatches();
  pi.on("session_start", (_event: unknown, ctx: unknown) => {
    const theme = (ctx as { ui?: { theme?: Theme } } | undefined)?.ui?.theme;
    registry().theme = theme;
    setMinimalTurnTheme(theme);
  });
}

/**
 * Walk the live TUI tree in document order and rebuild every user / assistant /
 * tool component under the current density & layout config, then force a full
 * repaint. Makes `/pi-ui minimal|standard|detailed|layout` take effect instantly
 * without needing `/reload` or restarting Pi.
 */
export function refreshAllComponents(): void {
  const tui = getActiveTui();
  if (!tui) return;

  resetAllTurns();
  bumpMarkdownRenderRevision();
  const visited = new Set<object>();

  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== "object" || depth > 16) return;
    if (visited.has(node)) return;
    visited.add(node);

    const candidate = node as {
      constructor?: { name?: string };
      children?: unknown[];
      layoutRoot?: unknown;
      implicitScrollView?: unknown;
      child?: unknown;
      content?: unknown;
      lastMessage?: unknown;
      toolName?: unknown;
      updateDisplay?: () => void;
      invalidate?: () => void;
    };
    const ctorName = candidate.constructor?.name;

    if (ctorName === "UserMessageComponent") {
      beginNewTurn();
      try {
        candidate.invalidate?.();
      } catch {}
      return;
    }

    if (ctorName === "AssistantMessageComponent" && candidate.lastMessage) {
      try {
        candidate.invalidate?.();
      } catch {}
      return;
    }

    if (ctorName === "ToolExecutionComponent" && typeof candidate.toolName === "string") {
      try {
        candidate.updateDisplay?.();
      } catch {}
      return;
    }

    if (candidate.layoutRoot) walk(candidate.layoutRoot, depth + 1);
    if (candidate.implicitScrollView) walk(candidate.implicitScrollView, depth + 1);
    if (candidate.child) walk(candidate.child, depth + 1);
    if (candidate.content && typeof candidate.content === "object" && !Array.isArray(candidate.content)) {
      walk(candidate.content, depth + 1);
    }
    if (Array.isArray(candidate.children)) {
      for (const child of candidate.children) {
        walk(child, depth + 1);
      }
    }
  };

  walk(tui, 0);
  tui.requestRender(true);
}
