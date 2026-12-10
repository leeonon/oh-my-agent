// Minimal-density Turn Timeline (unified chronological steps + sliding window):
//   - Row 0: ALWAYS `Working` (live) or `Worked` (settled) + duration & stats.
//     Never morphs into `Thinking...`. Click toggles between latest 6 steps and full timeline.
//   - Body: True chronological sequence of interleaved `ThinkingStep` and `ToolStep`
//     items (`Thought #1 → tool → tool → Thought #2 → tool → ...`).
//   - Sliding window: Minimum state keeps the latest 6 steps visible (new steps
//     append at bottom, pushing older ones out the top with a clickable
//     `… N earlier steps` row). Cannot collapse smaller than this minimum state.
//   - Live bottom node: When running (`before_agent_start → agent_settled`) and
//     no step is currently streaming/executing (i.e. genuine LLM API TTFT wait),
//     appends `└─ ◐ Waiting for model…` at the bottom until the next step arrives.

import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fitLine } from "./fit-line.ts";
import { formatMcpToolName, isMcpToolName, isReservedAgentTool } from "./mcp-name.ts";
import { countDiffStats } from "./mutation-box.ts";
import { formatThoughtDuration } from "./thinking-block.ts";
import { requestUiRender } from "./welcome/index.ts";

const STORE_KEY = Symbol.for("pi-ui.minimal-turn.store");
const STORE_SCHEMA_VERSION = 2;
const SWEEP_FRAME_MS = 90;
const WAIT_SPIN = ["◐", "◓", "◑", "◒"] as const;
const LIVE_TICK_MS = 500;
/** Number of most recent chronological steps (thinking + tools) kept visible in minimum state. */
const MINIMAL_VISIBLE_STEPS = 6;

export interface ThinkingStep {
  kind: "thinking";
  key: string;
  text: string;
  latestLine: string;
  isActive: boolean;
  startedAt: number;
  durationMs?: number;
  expanded: boolean;
}

export interface ToolStep {
  kind: "tool";
  toolCallId: string;
  toolName: string;
  summary: string;
  status: "running" | "done" | "error";
  startedAt: number;
  elapsedMs?: number;
  additions: number;
  removals: number;
  expanded: boolean;
  /** Renders the full tool detail when expanded. */
  renderDetail?: (width: number) => string[];
}

export type TurnStep = ThinkingStep | ToolStep;

type HitTarget =
  | { kind: "toggle-turn" }
  | { kind: "toggle-thinking"; key: string }
  | { kind: "toggle-tool"; toolCallId: string };

export interface MinimalTurn {
  id: number;
  startedAt: number;
  completedAt?: number;
  leader?: object;
  steps: TurnStep[];
  thinkingByKey: Map<string, ThinkingStep>;
  toolsById: Map<string, ToolStep>;
  turnExpanded: boolean;
  hitMap: Array<HitTarget | undefined>;
  /** Monotonic revision bumped on every state/expand change to drive O(1) render cache. */
  version: number;
  cachedSig?: string;
  cachedLines?: string[];
}

interface TurnStore {
  schemaVersion: number;
  nextId: number;
  activeTurn?: MinimalTurn;
  /** True between `before_agent_start` and `agent_settled`: prevents false
   *  "Worked" flashes during LLM TTFT gaps between completed tools and the
   *  next streaming step. */
  agentRunning: boolean;
  liveTimer?: ReturnType<typeof setInterval>;
  turnByComponent: WeakMap<object, MinimalTurn>;
  /** Assistant components that already emitted visible text and sealed their phase. */
  closedAfterComponent: WeakSet<object>;
  theme?: Theme;
}

function store(): TurnStore {
  const globalAny = globalThis as Record<symbol, unknown>;
  const existing = globalAny[STORE_KEY];
  if (
    existing &&
    typeof existing === "object" &&
    (existing as Partial<TurnStore>).schemaVersion === STORE_SCHEMA_VERSION
  ) {
    const s = existing as TurnStore;
    if (!s.closedAfterComponent) s.closedAfterComponent = new WeakSet();
    if (typeof s.agentRunning !== "boolean") s.agentRunning = false;
    return s;
  }
  // Tear down any stale live timer from a previous schema version before `/reload`.
  if (existing && typeof existing === "object") {
    const oldTimer = (existing as { liveTimer?: ReturnType<typeof setInterval> }).liveTimer;
    if (oldTimer) clearInterval(oldTimer);
  }
  const created: TurnStore = {
    schemaVersion: STORE_SCHEMA_VERSION,
    nextId: 1,
    agentRunning: false,
    turnByComponent: new WeakMap(),
    closedAfterComponent: new WeakSet(),
  };
  globalAny[STORE_KEY] = created;
  return created;
}

function stopLiveTimer(): void {
  const s = store();
  if (s.liveTimer) {
    clearInterval(s.liveTimer);
    s.liveTimer = undefined;
  }
}

function startLiveTimer(): void {
  const s = store();
  if (s.liveTimer) return;
  s.liveTimer = setInterval(() => {
    if (!store().agentRunning) {
      stopLiveTimer();
      return;
    }
    requestUiRender();
  }, LIVE_TICK_MS);
  if (typeof s.liveTimer === "object" && s.liveTimer && "unref" in s.liveTimer) {
    (s.liveTimer as { unref: () => void }).unref();
  }
}

function createTurn(): MinimalTurn {
  const s = store();
  const turn: MinimalTurn = {
    id: s.nextId++,
    startedAt: Date.now(),
    steps: [],
    thinkingByKey: new Map(),
    toolsById: new Map(),
    turnExpanded: false,
    hitMap: [],
    version: 0,
  };
  s.activeTurn = turn;
  return turn;
}

function freezeThinkingSteps(turn: MinimalTurn): void {
  for (const step of turn.thinkingByKey.values()) {
    if (step.isActive) {
      step.isActive = false;
      if (step.durationMs === undefined) {
        step.durationMs = Math.max(1, Date.now() - step.startedAt);
      }
    }
  }
}

export function beginNewTurn(): MinimalTurn {
  const prev = store().activeTurn;
  if (prev && !prev.leader && prev.steps.length === 0) {
    return prev;
  }
  if (prev && prev.completedAt === undefined) {
    freezeThinkingSteps(prev);
    prev.completedAt = Date.now();
    prev.version += 1;
  }
  return createTurn();
}

export function getOrCreateActiveTurn(): MinimalTurn {
  return store().activeTurn ?? createTurn();
}

export function resetActiveTurn(): void {
  const s = store();
  s.agentRunning = false;
  stopLiveTimer();
  s.activeTurn = undefined;
}

/** Clear every turn and component binding before a full-tree rebuild (e.g. density switch). */
export function resetAllTurns(): void {
  const s = store();
  s.activeTurn = undefined;
  s.turnByComponent = new WeakMap();
  s.closedAfterComponent = new WeakSet();
}

export function setAgentRunning(running: boolean): void {
  const s = store();
  s.agentRunning = running;
  if (running) {
    startLiveTimer();
  } else {
    stopLiveTimer();
  }
  const active = s.activeTurn;
  if (!active) return;
  if (running) {
    active.completedAt = undefined;
    active.version += 1;
  } else {
    freezeThinkingSteps(active);
    if (active.completedAt === undefined) active.completedAt = Date.now();
    active.version += 1;
  }
  requestUiRender();
}

/**
 * Seal the current minimal phase once an AssistantMessageComponent emits
 * visible text, so any subsequent tool calls or thinking start a fresh panel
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

function latestNonEmptyLine(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

/** Record or update a chronological thinking step inside a turn. */
export function updateTurnThinking(
  turn: MinimalTurn,
  runKey: string,
  fullText: string,
  isActive: boolean,
  doneDurationMs?: number,
): void {
  const cleaned = fullText.trim();
  let step = turn.thinkingByKey.get(runKey);
  if (!step) {
    step = {
      kind: "thinking",
      key: runKey,
      text: cleaned,
      latestLine: cleaned ? latestNonEmptyLine(cleaned) : "",
      isActive,
      startedAt: Date.now(),
      ...(doneDurationMs !== undefined ? { durationMs: doneDurationMs } : {}),
      expanded: false,
    };
    turn.thinkingByKey.set(runKey, step);
    turn.steps.push(step);
  } else {
    if (cleaned) {
      step.text = cleaned;
      const latest = latestNonEmptyLine(cleaned);
      if (latest) step.latestLine = latest;
    }
    step.isActive = isActive;
    if (!isActive) {
      if (doneDurationMs !== undefined) {
        step.durationMs = doneDurationMs;
      } else if (step.durationMs === undefined) {
        step.durationMs = Math.max(1, Date.now() - step.startedAt);
      }
    }
  }

  if (isActive) {
    turn.completedAt = undefined;
  } else {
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

/** Register or update a chronological ToolStep inside its turn. */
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
      kind: "tool",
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
    turn.toolsById.set(toolCallId, entry);
    turn.steps.push(entry);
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

function anyStepActive(turn: MinimalTurn): boolean {
  if (!Array.isArray(turn.steps)) return false;
  for (const step of turn.steps) {
    if (step.kind === "thinking" && step.isActive) return true;
    if (step.kind === "tool" && step.status === "running") return true;
  }
  return false;
}

function isTurnLive(turn: MinimalTurn): boolean {
  const s = store();
  if (s.agentRunning && s.activeTurn === turn) return true;
  return anyStepActive(turn);
}

function maybeSettleTurn(turn: MinimalTurn): void {
  const s = store();
  if (s.agentRunning && s.activeTurn === turn) return;
  if (!anyStepActive(turn) && turn.completedAt === undefined) {
    turn.completedAt = Date.now();
  }
}

export function settleActiveTurn(): void {
  const turn = store().activeTurn;
  if (!turn) return;
  freezeThinkingSteps(turn);
  if (turn.completedAt === undefined) turn.completedAt = Date.now();
  turn.version += 1;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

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

function stepThinkingMs(step: ThinkingStep): number {
  if (step.isActive) return Math.max(step.durationMs ?? 0, Date.now() - step.startedAt);
  return step.durationMs ?? 0;
}

function renderHeaderLine(turn: MinimalTurn, theme: Theme | undefined, width: number, pad: string): string {
  const live = isTurnLive(turn);
  const expandable = turn.steps.length > MINIMAL_VISIBLE_STEPS;

  let totalThinkingMs = 0;
  let thinkingCount = 0;
  let toolCount = 0;
  let failedCount = 0;
  let adds = 0;
  let dels = 0;

  for (const step of turn.steps) {
    if (step.kind === "thinking") {
      thinkingCount += 1;
      totalThinkingMs += stepThinkingMs(step);
    } else {
      toolCount += 1;
      if (step.status === "error") failedCount += 1;
      adds += step.additions;
      dels += step.removals;
    }
  }

  const rawElapsedMs = Math.max(0, (live ? Date.now() : (turn.completedAt ?? Date.now())) - turn.startedAt);
  const hasRealElapsed = rawElapsedMs >= 500;
  const parts: string[] = [];

  if (live) {
    const label = hasRealElapsed
      ? `Working · ${formatThoughtDuration(rawElapsedMs)}`
      : "Working";
    parts.push(safeFg(theme, "warning", label));
  } else {
    parts.push(
      safeFg(
        theme,
        "muted",
        hasRealElapsed ? `Worked for ${formatThoughtDuration(rawElapsedMs)}` : "Worked",
      ),
    );
  }

  if (thinkingCount > 0) {
    const label =
      totalThinkingMs >= 500 ? `thought ${formatThoughtDuration(totalThinkingMs)}` : "thought";
    parts.push(safeFg(theme, "dim", label));
  }
  if (toolCount > 0) {
    const noun = toolCount === 1 ? "tool" : "tools";
    parts.push(safeFg(theme, "dim", `${toolCount} ${noun}`));
  }
  if (failedCount > 0) {
    parts.push(safeFg(theme, "error", `✘ ${failedCount} failed`));
  }
  if (adds > 0 || dels > 0) {
    const plus = adds > 0 ? safeFg(theme, "toolDiffAdded", `+${adds}`) : "";
    const minus = dels > 0 ? safeFg(theme, "toolDiffRemoved", `-${dels}`) : "";
    parts.push([plus, minus].filter(Boolean).join(" "));
  }

  let lead: string;
  if (expandable) {
    const chev = safeFg(theme, "dim", turn.turnExpanded ? "▾" : "▸");
    lead = live ? `${chev} ${safeFg(theme, "warning", "⟳")}` : chev;
  } else if (live) {
    lead = safeFg(theme, "warning", "⟳");
  } else {
    lead = safeFg(theme, failedCount > 0 ? "error" : "dim", "●");
  }

  const sep = safeFg(theme, "dim", " · ");
  return fitLine(`${pad}${lead} ${parts.join(sep)}`, width);
}

/** Render the chronological Turn Timeline (minimum state: latest 6 steps)
 *  and populate `turn.hitMap` for click handling. */
export function renderMinimalTurnCapsule(
  turn: MinimalTurn,
  theme: Theme | undefined,
  width: number,
  outputPad: number,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const safePad = Math.max(0, Math.min(4, Math.floor(outputPad)));
  const live = isTurnLive(turn);
  const sig = `${safeWidth}|${safePad}|${turn.version}`;
  if (!live && turn.cachedSig === sig && turn.cachedLines) {
    return turn.cachedLines;
  }

  const pad = " ".repeat(safePad);
  const indent = `${pad}  `;
  const rows: string[] = [];
  const hits: Array<HitTarget | undefined> = [];

  const totalSteps = turn.steps.length;
  const expandable = totalSteps > MINIMAL_VISIBLE_STEPS;

  // Row 0: Working / Worked status header
  rows.push(renderHeaderLine(turn, theme, safeWidth, pad));
  hits.push(expandable ? { kind: "toggle-turn" } : undefined);

  // Genuine LLM API wait tail (only when live and no thinking/tool step is active)
  const showWaitingTail = live && !anyStepActive(turn);

  // Sliding window of latest MINIMAL_VISIBLE_STEPS items: when the waiting tail
  // is shown in collapsed mode, it occupies 1 slot of the window so transitions
  // between `Waiting for model…` and the next incoming step stay height-locked
  // with zero vertical jitter.
  const stepBudget =
    !turn.turnExpanded && showWaitingTail ? MINIMAL_VISIBLE_STEPS - 1 : MINIMAL_VISIBLE_STEPS;
  const hiddenCount = turn.turnExpanded ? 0 : Math.max(0, totalSteps - stepBudget);
  const visibleSteps = hiddenCount > 0 ? turn.steps.slice(-stepBudget) : turn.steps;

  if (hiddenCount > 0) {
    const noun = hiddenCount === 1 ? "step" : "steps";
    rows.push(
      fitLine(
        `${indent}${safeFg(theme, "dim", "├─")} ${safeFg(theme, "dim", `… ${hiddenCount} earlier ${noun} (click to expand)`)}`,
        safeWidth,
      ),
    );
    hits.push({ kind: "toggle-turn" });
  }

  for (let i = 0; i < visibleSteps.length; i++) {
    const step = visibleSteps[i]!;
    const isLast = i === visibleSteps.length - 1 && !showWaitingTail;
    const branch = isLast ? "└─" : "├─";

    if (step.kind === "thinking") {
      const chev = safeFg(theme, "dim", step.expanded ? "▾" : "▸");
      if (step.isActive) {
        const head = `${indent}${safeFg(theme, "dim", branch)} ${sweepLabel(theme, "✻ thinking...")}`;
        const tailChev = ` ${chev}`;
        const budget = Math.max(0, safeWidth - visibleWidth(head) - visibleWidth(tailChev) - 1);
        if (step.latestLine && budget > 4) {
          const clipped = truncateToWidth(step.latestLine, budget, "…");
          const styledSnippet = theme ? theme.italic(safeFg(theme, "muted", clipped)) : clipped;
          rows.push(fitLine(`${head} ${styledSnippet}${tailChev}`, safeWidth));
        } else {
          rows.push(fitLine(`${head}${tailChev}`, safeWidth));
        }
      } else {
        const ms = stepThinkingMs(step);
        const dur = ms >= 500 ? `Thought for ${formatThoughtDuration(ms)}` : "Thought";
        rows.push(
          fitLine(
            `${indent}${safeFg(theme, "dim", branch)} ${safeFg(theme, "accent", "\u{f02b9}")} ${safeFg(theme, "muted", dur)} ${chev}`,
            safeWidth,
          ),
        );
      }
      hits.push({ kind: "toggle-thinking", key: step.key });

      if (step.expanded && step.text) {
        const cont = isLast ? "   " : `${safeFg(theme, "dim", "│")}  `;
        const prefix = `${indent}${cont}`;
        const innerW = Math.max(8, safeWidth - visibleWidth(prefix));
        const wrapped = wrapTextWithAnsi(step.text, innerW);
        for (const wline of wrapped) {
          const styled = theme ? theme.italic(safeFg(theme, "thinkingText", wline)) : wline;
          rows.push(fitLine(`${prefix}${styled}`, safeWidth));
          hits.push(undefined);
        }
      }
      continue;
    }

    // Tool step
    const glyph =
      step.status === "error"
        ? safeFg(theme, "error", "✘")
        : step.status === "running"
          ? safeFg(theme, "warning", "⟳")
          : safeFg(theme, "success", "✓");
    const name = safeFg(theme, "muted", displayToolName(step.toolName));
    const summary = step.summary
      ? ` ${safeFg(theme, step.status === "error" ? "error" : "accent", step.summary)}`
      : "";
    const metaParts: string[] = [];
    if (step.additions > 0 || step.removals > 0) {
      const p = step.additions > 0 ? safeFg(theme, "toolDiffAdded", `+${step.additions}`) : "";
      const m = step.removals > 0 ? safeFg(theme, "toolDiffRemoved", `-${step.removals}`) : "";
      metaParts.push([p, m].filter(Boolean).join(" "));
    }
    if (step.elapsedMs !== undefined) {
      metaParts.push(safeFg(theme, "dim", formatElapsedShort(step.elapsedMs)));
    }
    const metaStr = metaParts.length > 0 ? ` ${safeFg(theme, "dim", "·")} ${metaParts.join(safeFg(theme, "dim", " · "))}` : "";
    const chev = safeFg(theme, "dim", step.expanded ? " ▾" : " ▸");

    rows.push(fitLine(`${indent}${safeFg(theme, "dim", branch)} ${glyph} ${name}${summary}${metaStr}${chev}`, safeWidth));
    hits.push({ kind: "toggle-tool", toolCallId: step.toolCallId });

    if (step.expanded && step.renderDetail) {
      const detailIndent = `${indent}${isLast ? "   " : "│  "}`;
      const detailIndentWidth = visibleWidth(detailIndent);
      const detailWidth = Math.max(16, safeWidth - detailIndentWidth);
      let detailLines: string[] = [];
      try {
        detailLines = step.renderDetail(detailWidth);
      } catch {
        detailLines = [];
      }
      const styledIndent = isLast ? `${indent}   ` : `${indent}${safeFg(theme, "dim", "│")}  `;
      for (const dline of detailLines) {
        rows.push(fitLine(`${styledIndent}${dline}`, safeWidth));
        hits.push(undefined);
      }
    }
  }

  if (showWaitingTail) {
    const spin = WAIT_SPIN[Math.floor(Date.now() / 250) % WAIT_SPIN.length]!;
    rows.push(
      fitLine(
        `${indent}${safeFg(theme, "dim", "└─")} ${safeFg(theme, "accent", spin)} ${safeFg(theme, "dim", "Waiting for model…")}`,
        safeWidth,
      ),
    );
    hits.push(undefined);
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

/** Handle a left-click at row `y` (0-based) on the Turn Timeline.
 *  Returns true only when a clickable header/title row was hit. */
export function handleMinimalTurnClick(turn: MinimalTurn, y: number | undefined): boolean {
  const idx = typeof y === "number" && y >= 0 && y < turn.hitMap.length ? y : 0;
  const hit = turn.hitMap[idx];
  if (!hit) return false;
  if (hit.kind === "toggle-turn") {
    if (turn.steps.length <= MINIMAL_VISIBLE_STEPS) return false;
    turn.turnExpanded = !turn.turnExpanded;
  } else if (hit.kind === "toggle-thinking") {
    const step = turn.thinkingByKey.get(hit.key);
    if (step) step.expanded = !step.expanded;
  } else if (hit.kind === "toggle-tool") {
    const tool = turn.toolsById.get(hit.toolCallId);
    if (tool) tool.expanded = !tool.expanded;
  }
  turn.version += 1;
  requestUiRender();
  return true;
}
