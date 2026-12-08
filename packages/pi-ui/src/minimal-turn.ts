// Minimal-density Turn Capsule (Option B2):
// Collapses an entire turn's thinking + tool calls into a single live line:
//   - Thinking: `✻ thinking... <latest rolling single-line text>`
//   - Working:  `⟳ Working... · <Tool> <arg> (done/total) ▸`
//   - Settled:  `▸ Worked for Ns · thought Ms · N tools · +A -D`
//
// Supports 3-level click-to-expand:
//   L0: single-line summary capsule
//   L1: click header → expands thinking node + tool list
//   L2: click thinking node → full thinking text; click any tool row → full tool detail

import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fitLine } from "./fit-line.ts";
import { formatMcpToolName, isMcpToolName, isReservedAgentTool } from "./mcp-name.ts";
import { countDiffStats } from "./mutation-box.ts";
import { formatThoughtDuration } from "./thinking-block.ts";
import { requestUiRender } from "./welcome/index.ts";

const STORE_KEY = Symbol.for("pi-ui.minimal-turn.store");
const SWEEP_FRAME_MS = 90;

export interface TurnToolEntry {
  toolCallId: string;
  toolName: string;
  summary: string;
  status: "running" | "done" | "error";
  startedAt: number;
  elapsedMs?: number;
  additions: number;
  removals: number;
  expanded: boolean;
  /** Renders the full tool detail when expanded (Level 2). */
  renderDetail?: (width: number) => string[];
}

type HitTarget =
  | { kind: "toggle-turn" }
  | { kind: "toggle-thinking" }
  | { kind: "toggle-tool"; toolCallId: string };

export interface MinimalTurn {
  id: number;
  startedAt: number;
  completedAt?: number;
  leader?: object;
  isThinking: boolean;
  thinkingStartedAt?: number;
  thinkingMs: number;
  thinkingLatestLine: string;
  thinkingRuns: Map<string, string>;
  tools: TurnToolEntry[];
  toolsById: Map<string, TurnToolEntry>;
  turnExpanded: boolean;
  thinkingExpanded: boolean;
  hitMap: Array<HitTarget | undefined>;
  /** Monotonic revision bumped on every state/expand change to drive O(1) render cache. */
  version: number;
  cachedSig?: string;
  cachedLines?: string[];
}

interface TurnStore {
  nextId: number;
  activeTurn?: MinimalTurn;
  turnByComponent: WeakMap<object, MinimalTurn>;
  /** Assistant components that already emitted visible text and sealed their phase. */
  closedAfterComponent: WeakSet<object>;
  theme?: Theme;
}

function store(): TurnStore {
  const globalAny = globalThis as Record<symbol, unknown>;
  const existing = globalAny[STORE_KEY];
  if (existing && typeof existing === "object") {
    const s = existing as TurnStore;
    if (!s.closedAfterComponent) s.closedAfterComponent = new WeakSet();
    return s;
  }
  const created: TurnStore = {
    nextId: 1,
    turnByComponent: new WeakMap(),
    closedAfterComponent: new WeakSet(),
  };
  globalAny[STORE_KEY] = created;
  return created;
}

function createTurn(): MinimalTurn {
  const s = store();
  const turn: MinimalTurn = {
    id: s.nextId++,
    startedAt: Date.now(),
    isThinking: false,
    thinkingMs: 0,
    thinkingLatestLine: "",
    thinkingRuns: new Map(),
    tools: [],
    toolsById: new Map(),
    turnExpanded: false,
    thinkingExpanded: false,
    hitMap: [],
    version: 0,
  };
  s.activeTurn = turn;
  return turn;
}

export function beginNewTurn(): MinimalTurn {
  const prev = store().activeTurn;
  // If the current active turn hasn't recorded any thinking or tools yet
  // (e.g. message_start fired right before UserMessageComponent.rebuild), reuse it.
  if (prev && !prev.leader && prev.thinkingRuns.size === 0 && prev.tools.length === 0) {
    return prev;
  }
  if (prev && prev.completedAt === undefined) {
    prev.isThinking = false;
    prev.completedAt = Date.now();
    prev.version += 1;
  }
  return createTurn();
}

export function getOrCreateActiveTurn(): MinimalTurn {
  return store().activeTurn ?? createTurn();
}

export function resetActiveTurn(): void {
  store().activeTurn = undefined;
}

/** Clear every turn and component binding before a full-tree rebuild (e.g. density switch). */
export function resetAllTurns(): void {
  const s = store();
  s.activeTurn = undefined;
  s.turnByComponent = new WeakMap();
  s.closedAfterComponent = new WeakSet();
}

/**
 * Seal the current minimal phase once an AssistantMessageComponent emits
 * visible text, so any subsequent tool calls or thinking start a fresh capsule
 * below the reply in exact chronological order. Idempotent per component.
 */
export function closePhaseAfterComponent(component: object): void {
  const s = store();
  if (s.closedAfterComponent.has(component)) return;
  s.closedAfterComponent.add(component);
  beginNewTurn();
}

export function setMinimalTurnTheme(theme: Theme | undefined): void {
  store().theme = theme;
}

export function getMinimalTurnTheme(): Theme | undefined {
  return store().theme;
}

/** Bind a component (AssistantMessageComponent or ToolExecutionComponent) to
 *  the active turn (or return the historical turn it already belongs to). */
export function bindComponentToTurn(component: object, canBeLeader: boolean): MinimalTurn {
  const s = store();
  let turn = s.turnByComponent.get(component);
  if (!turn) {
    turn = getOrCreateActiveTurn();
    s.turnByComponent.set(component, turn);
  }
  if (canBeLeader && !turn.leader) {
    turn.leader = component;
  }
  return turn;
}

export function getTurnForComponent(component: object): MinimalTurn | undefined {
  return store().turnByComponent.get(component);
}

export function isTurnLeader(component: object): boolean {
  const turn = store().turnByComponent.get(component);
  return turn !== undefined && turn.leader === component;
}

/** Record thinking progress into a turn. */
export function updateTurnThinking(
  turn: MinimalTurn,
  runKey: string,
  fullText: string,
  isActive: boolean,
  doneDurationMs?: number,
): void {
  const cleaned = fullText.trim();
  if (cleaned) {
    turn.thinkingRuns.set(runKey, cleaned);
    const lines = cleaned
      .split("\n")
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const latest = lines[lines.length - 1] ?? "";
    if (latest) turn.thinkingLatestLine = latest;
  }
  if (isActive) {
    turn.isThinking = true;
    if (turn.thinkingStartedAt === undefined) turn.thinkingStartedAt = Date.now();
    turn.completedAt = undefined;
  } else {
    turn.isThinking = false;
    if (doneDurationMs !== undefined) {
      turn.thinkingMs = Math.max(turn.thinkingMs, doneDurationMs);
    } else if (turn.thinkingStartedAt !== undefined) {
      turn.thinkingMs = Math.max(turn.thinkingMs, Date.now() - turn.thinkingStartedAt);
    }
    maybeSettleTurn(turn);
  }
  turn.version += 1;
}

const TOOL_TITLES: Record<string, string> = {
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  read: "Read",
  grep: "Grep",
  ls: "Ls",
  find: "Find",
};

function displayToolName(rawName: string): string {
  return TOOL_TITLES[rawName] ?? (isMcpToolName(rawName) ? formatMcpToolName(rawName) : rawName);
}

function summarizeToolArgs(args: Record<string, unknown>): string {
  const preferred = ["command", "file_path", "path", "pattern", "query", "url", "skill", "name"];
  for (const key of preferred) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      const line = value.replace(/\s+/g, " ").trim();
      return line.length > 56 ? `${line.slice(0, 56)}…` : line;
    }
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim()) {
      const line = value.replace(/\s+/g, " ").trim();
      return line.length > 56 ? `${line.slice(0, 56)}…` : line;
    }
  }
  return "";
}

/** Register or update a ToolExecutionComponent inside its turn. */
export function upsertTurnTool(
  component: object,
  rawName: string,
  toolCallId: string,
  args: Record<string, unknown>,
  result: { isError?: boolean; details?: unknown; content?: unknown } | undefined,
  isPartial: boolean,
  renderDetail: (width: number) => string[],
): MinimalTurn | undefined {
  if (isReservedAgentTool(rawName)) return undefined;
  const turn = bindComponentToTurn(component, true);
  let entry = turn.toolsById.get(toolCallId);
  if (!entry) {
    entry = {
      toolCallId,
      toolName: rawName,
      summary: summarizeToolArgs(args),
      status: "running",
      startedAt: Date.now(),
      additions: 0,
      removals: 0,
      expanded: false,
      renderDetail,
    };
    turn.tools.push(entry);
    turn.toolsById.set(toolCallId, entry);
  } else {
    const nextSummary = summarizeToolArgs(args);
    if (nextSummary) entry.summary = nextSummary;
    entry.renderDetail = renderDetail;
  }

  const running = !result || isPartial;
  if (running) {
    entry.status = "running";
    turn.completedAt = undefined;
  } else {
    entry.status = result.isError ? "error" : "done";
    if (entry.elapsedMs === undefined) {
      entry.elapsedMs = Math.max(1, Date.now() - entry.startedAt);
    }
    if (!result.isError) {
      if (rawName === "edit") {
        const diff = (result.details as { diff?: unknown } | undefined)?.diff;
        if (typeof diff === "string") {
          const stats = countDiffStats(diff);
          entry.additions = stats.additions;
          entry.removals = stats.removals;
        }
      } else if (rawName === "write") {
        const content = args.content;
        if (typeof content === "string" && content.length > 0) {
          entry.additions = content.split("\n").length;
        }
      }
    }
    maybeSettleTurn(turn);
  }
  turn.version += 1;
  return turn;
}

function maybeSettleTurn(turn: MinimalTurn): void {
  const anyRunning = turn.tools.some((t) => t.status === "running");
  if (!turn.isThinking && !anyRunning && turn.completedAt === undefined) {
    turn.completedAt = Date.now();
  }
}

export function settleActiveTurn(): void {
  const turn = store().activeTurn;
  if (!turn) return;
  turn.isThinking = false;
  if (turn.completedAt === undefined) turn.completedAt = Date.now();
  turn.version += 1;
}

function safeFg(theme: Theme | undefined, token: string, text: string): string {
  if (!theme) return text;
  try {
    return theme.fg(token as never, text);
  } catch {
    return text;
  }
}

function sweepLabel(theme: Theme | undefined, label: string): string {
  const chars = Array.from(label);
  if (chars.length === 0) return "";
  const band = Math.max(1, Math.min(4, Math.ceil(chars.length * 0.28)));
  const frame = Math.floor(Date.now() / SWEEP_FRAME_MS);
  const start = (frame % (chars.length + band)) - band;
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    const active = i >= start && i < start + band;
    if (!theme) {
      out += ch;
    } else if (active) {
      out += theme.italic(theme.bold(safeFg(theme, "text", ch)));
    } else {
      out += theme.italic(safeFg(theme, "thinkingText", ch));
    }
  }
  return out;
}

function formatElapsedShort(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function renderHeaderLine(turn: MinimalTurn, theme: Theme | undefined, width: number, pad: string): string {
  const runningTool = [...turn.tools].reverse().find((t) => t.status === "running");
  const doneCount = turn.tools.filter((t) => t.status !== "running").length;
  const failedCount = turn.tools.filter((t) => t.status === "error").length;
  const totalCount = turn.tools.length;
  const chevron = turn.turnExpanded ? "▾" : "▸";

  // 1. Active tool execution takes precedence: `⟳ Working... · Edit src/config.ts (2/3) ▸`
  if (runningTool) {
    const name = displayToolName(runningTool.toolName);
    const countPart = totalCount > 1 ? ` (${doneCount}/${totalCount})` : "";
    const summaryPart = runningTool.summary ? ` ${safeFg(theme, "muted", runningTool.summary)}` : "";
    const line =
      `${pad}${safeFg(theme, "warning", "⟳ Working...")} ` +
      `${safeFg(theme, "dim", "·")} ${safeFg(theme, "accent", name)}${summaryPart}` +
      `${safeFg(theme, "dim", `${countPart} ${chevron}`)}`;
    return fitLine(line, width);
  }

  // 2. Actively thinking (no running tool): `✻ thinking... <latest rolling single-line text>`
  if (turn.isThinking) {
    const head = `${pad}${sweepLabel(theme, "✻ thinking...")}`;
    const snippet = turn.thinkingLatestLine;
    if (!snippet) return fitLine(head, width);
    const budget = Math.max(0, width - visibleWidth(head) - 1);
    if (budget <= 4) return fitLine(head, width);
    const clipped = truncateToWidth(snippet, budget, "…");
    const styledSnippet = theme ? theme.italic(safeFg(theme, "muted", clipped)) : clipped;
    return fitLine(`${head} ${styledSnippet}`, width);
  }

  // 3. Settled turn: `▸ Worked for 11s · thought 4s · 3 tools · +42 -24`
  const rawElapsedMs = Math.max(0, (turn.completedAt ?? Date.now()) - turn.startedAt);
  const hasRealElapsed = rawElapsedMs >= 500;
  const parts: string[] = [];

  if (totalCount === 0 && turn.thinkingRuns.size > 0) {
    const labelText =
      turn.thinkingMs >= 500
        ? `Thought for ${formatThoughtDuration(turn.thinkingMs)}`
        : hasRealElapsed
          ? `Thought for ${formatThoughtDuration(rawElapsedMs)}`
          : "Thought";
    const label = theme
      ? theme.italic(safeFg(theme, "thinkingText", labelText))
      : labelText;
    return fitLine(`${pad}${safeFg(theme, "dim", chevron)} ${label}`, width);
  }

  parts.push(
    safeFg(
      theme,
      "muted",
      hasRealElapsed ? `Worked for ${formatThoughtDuration(rawElapsedMs)}` : "Worked",
    ),
  );
  if (turn.thinkingRuns.size > 0) {
    const label =
      turn.thinkingMs >= 500 ? `thought ${formatThoughtDuration(turn.thinkingMs)}` : "thought";
    parts.push(safeFg(theme, "dim", label));
  }
  if (totalCount > 0) {
    const noun = totalCount === 1 ? "tool" : "tools";
    parts.push(safeFg(theme, "dim", `${totalCount} ${noun}`));
  }
  if (failedCount > 0) {
    parts.push(safeFg(theme, "error", `✘ ${failedCount} failed`));
  }

  let adds = 0;
  let dels = 0;
  for (const t of turn.tools) {
    adds += t.additions;
    dels += t.removals;
  }
  if (adds > 0 || dels > 0) {
    const plus = adds > 0 ? safeFg(theme, "toolDiffAdded", `+${adds}`) : "";
    const minus = dels > 0 ? safeFg(theme, "toolDiffRemoved", `-${dels}`) : "";
    parts.push([plus, minus].filter(Boolean).join(" "));
  }

  const sep = safeFg(theme, "dim", " · ");
  return fitLine(`${pad}${safeFg(theme, "dim", chevron)} ${parts.join(sep)}`, width);
}

/** Render the Turn Capsule (L0, L1, L2) and populate `turn.hitMap` for click handling. */
export function renderMinimalTurnCapsule(
  turn: MinimalTurn,
  theme: Theme | undefined,
  width: number,
  outputPad: number,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const safePad = Math.max(0, Math.min(4, Math.floor(outputPad)));
  const live = turn.isThinking || turn.tools.some((t) => t.status === "running");
  const sig = `${safeWidth}|${safePad}|${turn.version}`;
  if (!live && turn.cachedSig === sig && turn.cachedLines) {
    return turn.cachedLines;
  }

  const pad = " ".repeat(safePad);
  const rows: string[] = [];
  const hits: Array<HitTarget | undefined> = [];

  rows.push(renderHeaderLine(turn, theme, safeWidth, pad));
  hits.push({ kind: "toggle-turn" });

  if (!turn.turnExpanded) {
    turn.hitMap = hits;
    return rows;
  }

  // Level 1: Thinking node + Tool list
  const hasThinking = turn.thinkingRuns.size > 0;
  const totalTools = turn.tools.length;
  const indent = `${pad}  `;

  if (hasThinking) {
    const isLast = totalTools === 0;
    const branch = isLast ? "└─" : "├─";
    const chev = turn.thinkingExpanded ? "▾" : "▸";
    const dur = turn.thinkingMs > 0 ? `Thought for ${formatThoughtDuration(turn.thinkingMs)}` : "Thinking";
    rows.push(
      fitLine(
        `${indent}${safeFg(theme, "dim", branch)} ${safeFg(theme, "accent", "\u{f02b9}")} ${safeFg(theme, "muted", dur)} ${safeFg(theme, "dim", chev)}`,
        safeWidth,
      ),
    );
    hits.push({ kind: "toggle-thinking" });

    if (turn.thinkingExpanded) {
      const fullThinking = [...turn.thinkingRuns.values()].join("\n\n");
      const cont = isLast ? "   " : `${safeFg(theme, "dim", "│")}  `;
      const prefix = `${indent}${cont}`;
      const innerW = Math.max(8, safeWidth - visibleWidth(prefix));
      const wrapped = wrapTextWithAnsi(fullThinking, innerW);
      for (const wline of wrapped) {
        const styled = theme ? theme.italic(safeFg(theme, "thinkingText", wline)) : wline;
        rows.push(fitLine(`${prefix}${styled}`, safeWidth));
        // Body rows are non-toggling so clicking/selecting text never collapses the block.
        hits.push(undefined);
      }
    }
  }

  for (let i = 0; i < totalTools; i++) {
    const tool = turn.tools[i]!;
    const isLast = i === totalTools - 1;
    const branch = isLast ? "└─" : "├─";
    const glyph =
      tool.status === "error"
        ? safeFg(theme, "error", "✘")
        : tool.status === "running"
          ? safeFg(theme, "warning", "⟳")
          : safeFg(theme, "success", "✓");
    const name = safeFg(theme, "muted", displayToolName(tool.toolName));
    const summary = tool.summary
      ? ` ${safeFg(theme, tool.status === "error" ? "error" : "accent", tool.summary)}`
      : "";
    const metaParts: string[] = [];
    if (tool.additions > 0 || tool.removals > 0) {
      const p = tool.additions > 0 ? safeFg(theme, "toolDiffAdded", `+${tool.additions}`) : "";
      const m = tool.removals > 0 ? safeFg(theme, "toolDiffRemoved", `-${tool.removals}`) : "";
      metaParts.push([p, m].filter(Boolean).join(" "));
    }
    if (tool.elapsedMs !== undefined) {
      metaParts.push(safeFg(theme, "dim", formatElapsedShort(tool.elapsedMs)));
    }
    const metaStr = metaParts.length > 0 ? ` ${safeFg(theme, "dim", "·")} ${metaParts.join(safeFg(theme, "dim", " · "))}` : "";
    const chev = safeFg(theme, "dim", tool.expanded ? " ▾" : " ▸");

    rows.push(fitLine(`${indent}${safeFg(theme, "dim", branch)} ${glyph} ${name}${summary}${metaStr}${chev}`, safeWidth));
    hits.push({ kind: "toggle-tool", toolCallId: tool.toolCallId });

    // Level 2: Expanded tool detail inline
    if (tool.expanded && tool.renderDetail) {
      const detailIndent = `${indent}${isLast ? "   " : "│  "}`;
      const detailIndentWidth = visibleWidth(detailIndent);
      const detailWidth = Math.max(16, safeWidth - detailIndentWidth);
      let detailLines: string[] = [];
      try {
        detailLines = tool.renderDetail(detailWidth);
      } catch {
        detailLines = [];
      }
      const styledIndent = isLast ? `${indent}   ` : `${indent}${safeFg(theme, "dim", "│")}  `;
      for (const dline of detailLines) {
        rows.push(fitLine(`${styledIndent}${dline}`, safeWidth));
        // Detail body rows are non-toggling; click the tool title row to collapse.
        hits.push(undefined);
      }
    }
  }

  turn.hitMap = hits;
  if (!live) {
    turn.cachedSig = sig;
    turn.cachedLines = rows;
  } else {
    turn.cachedSig = undefined;
    turn.cachedLines = undefined;
  }
  return rows;
}

/** Handle a left-click at row `y` (0-based) on the Turn Capsule.
 *  Returns true only when a clickable header/title row was hit. */
export function handleMinimalTurnClick(turn: MinimalTurn, y: number | undefined): boolean {
  const idx = typeof y === "number" && y >= 0 && y < turn.hitMap.length ? y : 0;
  const hit = turn.hitMap[idx];
  if (!hit) return false;
  if (hit.kind === "toggle-turn") {
    turn.turnExpanded = !turn.turnExpanded;
  } else if (hit.kind === "toggle-thinking") {
    turn.thinkingExpanded = !turn.thinkingExpanded;
  } else if (hit.kind === "toggle-tool") {
    const tool = turn.toolsById.get(hit.toolCallId);
    if (tool) tool.expanded = !tool.expanded;
  }
  turn.version += 1;
  requestUiRender();
  return true;
}
