// Right-aligned user message bubble (Chat UI + Option G3 Diagonal Semantic Gradient):
//   - Shrink-to-fit width capped at min(72% of terminal, 84 cols)
//   - Optional 24-bit TrueColor 2D diagonal gradient (`bubbleGradient: true`):
//       • Normal chat:      deep ocean cyan-blue (#13222e → #182136 → #231d35) + teal rail
//       • Skill / template: dusk mauve-indigo   (#1d1830 → #261c3a → #2d1e36) + mauve rail
//   - When `bubbleGradient: false`, falls back to theme `userMessageBg` solid fill
//   - Automatically extracts YAML frontmatter (`description: ...`) into a clean `✦ Title` header
//   - Displays `HH:MM` timestamp inline (short messages) or in the top/bottom corner
//   - Preserves OSC 133 semantic prompt markers & degrades gracefully when width < 60

import { UserMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getConfig } from "./config.ts";
import { fitLine } from "./fit-line.ts";
import { beginNewTurn } from "./minimal-turn.ts";

const MARK = Symbol.for("pi-ui.user-bubble.marked");
const ORIGINAL_RENDER = Symbol.for("pi-ui.user-bubble.original-render");
const REBUILD_MARK = Symbol.for("pi-ui.user-bubble.rebuild-marked");
const ORIGINAL_REBUILD = Symbol.for("pi-ui.user-bubble.original-rebuild");
const TURN_STARTED = Symbol.for("pi-ui.user-bubble.turn-started");
const TIMESTAMP = Symbol.for("pi-ui.user-bubble.timestamp");
const CACHE = Symbol.for("pi-ui.user-bubble.cache");
const STORE_KEY = Symbol.for("pi-ui.user-bubble.store");

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

const MIN_CHAT_WIDTH = 60;
const MAX_BUBBLE_RATIO = 0.72;
const MAX_BUBBLE_COLS = 84;
const BUBBLE_PAD_X = 2;

type RGB = readonly [number, number, number];

interface GradientPalette {
  stops: readonly [RGB, RGB, RGB];
  rail: RGB;
  titleFg: RGB;
}

const PALETTE_CHAT: GradientPalette = {
  stops: [
    [19, 34, 46], // #13222e
    [24, 33, 54], // #182136
    [35, 29, 53], // #231d35
  ],
  rail: [115, 218, 202], // #73daca
  titleFg: [122, 162, 247], // #7aa2f7
};

const PALETTE_TEMPLATE: GradientPalette = {
  stops: [
    [29, 24, 48], // #1d1830
    [38, 28, 58], // #261c3a
    [45, 30, 54], // #2d1e36
  ],
  rail: [187, 154, 247], // #bb9af7
  titleFg: [187, 154, 247], // #bb9af7
};

interface BubbleStore {
  theme?: Theme;
  /** Recent user message timestamps queued from `message_start` events. */
  pendingTimestamps: Array<{ text: string; timestamp: number }>;
}

interface BubbleCache {
  sig: string;
  lines: string[];
}

type UserMessageHost = {
  text?: string;
  outputPad?: number;
  rebuild?: () => void;
  render(width: number): string[];
  [TURN_STARTED]?: boolean;
  [TIMESTAMP]?: number;
  [CACHE]?: BubbleCache;
};

function store(): BubbleStore {
  const globalAny = globalThis as Record<symbol, unknown>;
  const existing = globalAny[STORE_KEY];
  if (existing && typeof existing === "object") return existing as BubbleStore;
  const created: BubbleStore = { pendingTimestamps: [] };
  globalAny[STORE_KEY] = created;
  return created;
}

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function extractUserText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type?: string; text?: string } => Boolean(b && typeof b === "object"))
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text ?? "")
      .join("\n");
  }
  return "";
}

function resolveTimestamp(host: UserMessageHost): number {
  if (typeof host[TIMESTAMP] === "number") return host[TIMESTAMP];
  const text = (host.text ?? "").trim();
  const queue = store().pendingTimestamps;
  const idx = queue.findIndex((item) => item.text === text);
  if (idx >= 0) {
    const [matched] = queue.splice(idx, 1);
    host[TIMESTAMP] = matched!.timestamp;
    return matched!.timestamp;
  }
  const now = Date.now();
  host[TIMESTAMP] = now;
  return now;
}

/* ------------------------------------------------------------------ */
/* Frontmatter detection (`--- \n description: xxx \n ---`)            */
/* ------------------------------------------------------------------ */

export interface ParsedUserMessage {
  title?: string;
  body: string;
  isTemplate: boolean;
}

export function parseUserFrontmatter(raw: string): ParsedUserMessage {
  const normalized = raw.replace(/\r/g, "");
  const match = normalized.match(/^\s*---\s*\n([\s\S]*?)\n---\s*(?:\n+([\s\S]*))?$/);
  if (match) {
    const header = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    const descMatch = header.match(/^(?:description|title|name)\s*[:：]\s*(.+)$/im);
    const title = descMatch?.[1]?.trim();
    return {
      ...(title ? { title } : {}),
      body: body || normalized.trim(),
      isTemplate: true,
    };
  }
  const trimmed = normalized.trim();
  const isSlashSkill = /^\/[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)?(?:\s|$)/.test(trimmed);
  return {
    body: trimmed,
    isTemplate: isSlashSkill,
  };
}

/* ------------------------------------------------------------------ */
/* 24-bit TrueColor 2D diagonal gradient painter                       */
/* ------------------------------------------------------------------ */

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function samplePalette(palette: GradientPalette, t: number): RGB {
  const clamped = Math.max(0, Math.min(1, t));
  const [c0, c1, c2] = palette.stops;
  if (clamped <= 0.5) {
    const u = clamped * 2;
    return [lerp(c0[0], c1[0], u), lerp(c0[1], c1[1], u), lerp(c0[2], c1[2], u)];
  }
  const u = (clamped - 0.5) * 2;
  return [lerp(c1[0], c2[0], u), lerp(c1[1], c2[1], u), lerp(c1[2], c2[2], u)];
}

function rgbBg(c: RGB): string {
  return `\x1b[48;2;${c[0]};${c[1]};${c[2]}m`;
}

function rgbFg(c: RGB): string {
  return `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;
}

interface RowSegment {
  text: string;
  fg: string;
}

function paintGradientRow(
  segments: readonly RowSegment[],
  bubbleWidth: number,
  rowIndex: number,
  totalRows: number,
  palette: GradientPalette,
): string {
  const rowT = totalRows <= 1 ? 0.5 : rowIndex / (totalRows - 1);
  const colDenom = Math.max(1, bubbleWidth - 1);
  let col = 0;
  let lastBgKey = "";
  let out = "";

  for (const seg of segments) {
    if (!seg.text) continue;
    out += seg.fg;
    for (const ch of Array.from(seg.text)) {
      const t = (col / colDenom) * 0.65 + rowT * 0.35;
      const bg = samplePalette(palette, t);
      const key = `${bg[0]},${bg[1]},${bg[2]}`;
      if (key !== lastBgKey) {
        out += rgbBg(bg);
        lastBgKey = key;
      }
      out += ch;
      col += visibleWidth(ch);
    }
  }
  return `${out}\x1b[49m\x1b[39m`;
}

function paintHalfCapRow(
  bubbleWidth: number,
  isTop: boolean,
  palette: GradientPalette,
  gradientEnabled: boolean,
  theme: Theme | undefined,
): string {
  const glyph = isTop ? "▄" : "▀";
  const railGlyph = isTop ? "╻" : "╹";
  if (!gradientEnabled) {
    const cap = theme ? theme.fg("borderMuted", glyph.repeat(bubbleWidth)) : glyph.repeat(bubbleWidth);
    const rail = theme ? theme.fg("accent", railGlyph) : railGlyph;
    return `${cap}${rail}`;
  }
  const rowT = isTop ? 0 : 1;
  const colDenom = Math.max(1, bubbleWidth - 1);
  let lastFgKey = "";
  let out = "";
  for (let col = 0; col < bubbleWidth; col++) {
    const t = (col / colDenom) * 0.65 + rowT * 0.35;
    const c = samplePalette(palette, t);
    const key = `${c[0]},${c[1]},${c[2]}`;
    if (key !== lastFgKey) {
      out += rgbFg(c);
      lastFgKey = key;
    }
    out += glyph;
  }
  return `${out}${rgbFg(palette.rail)}${railGlyph}\x1b[39m`;
}

function paintSolidRow(
  segments: readonly RowSegment[],
  theme: Theme | undefined,
): string {
  const raw = segments.map((s) => `${s.fg}${s.text}\x1b[39m`).join("");
  return theme ? theme.bg("userMessageBg", raw) : raw;
}

function wrapUserText(text: string, maxInnerWidth: number): string[] {
  const rawLines = text.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  for (const raw of rawLines) {
    if (raw.length === 0) {
      out.push("");
      continue;
    }
    const wrapped = wrapTextWithAnsi(raw, maxInnerWidth);
    if (wrapped.length === 0) {
      out.push("");
    } else {
      for (const line of wrapped) out.push(line.trimEnd());
    }
  }
  return out;
}

export function renderUserBubbleLines(
  text: string,
  width: number,
  theme: Theme | undefined,
  outputPad: number,
  timestampMs: number,
  gradientEnabled = getConfig().bubbleGradient,
): string[] {
  const safeWidth = Math.max(1, Math.floor(width));
  const rightMargin = Math.max(0, Math.min(2, Math.floor(outputPad)));
  // Reserve 1 column for the right accent rail `┃`
  const railCols = 1;
  const maxBubbleWidth = Math.min(
    Math.floor(safeWidth * MAX_BUBBLE_RATIO),
    MAX_BUBBLE_COLS,
    safeWidth - rightMargin - railCols,
  );
  const maxInnerWidth = Math.max(12, maxBubbleWidth - BUBBLE_PAD_X * 2);

  const parsed = parseUserFrontmatter(text);
  const palette = parsed.isTemplate ? PALETTE_TEMPLATE : PALETTE_CHAT;
  const tsText = formatTimestamp(timestampMs);
  const wrapped = wrapUserText(parsed.body, maxInnerWidth);

  const isInlineShort =
    !parsed.title &&
    wrapped.length === 1 &&
    visibleWidth(wrapped[0] ?? "") + 2 + visibleWidth(tsText) <= maxInnerWidth;

  let actualInner = 1;
  if (isInlineShort) {
    actualInner = visibleWidth(wrapped[0] ?? "") + 2 + visibleWidth(tsText);
  } else {
    for (const line of wrapped) {
      const w = visibleWidth(line);
      if (w > actualInner) actualInner = w;
    }
    if (parsed.title) {
      const headMin = visibleWidth(`✦ ${parsed.title}`) + 2 + visibleWidth(tsText);
      if (headMin > actualInner) actualInner = headMin;
    }
  }

  const innerWidth = Math.min(maxInnerWidth, actualInner);
  const bubbleWidth = innerWidth + BUBBLE_PAD_X * 2;
  const leftPad = " ".repeat(Math.max(0, safeWidth - bubbleWidth - railCols - rightMargin));
  const sidePad = " ".repeat(BUBBLE_PAD_X);

  const bodyFg = "\x1b[38;2;230;237;243m"; // crisp #e6edf3 on dark gradient
  const dimFg = "\x1b[38;2;128;138;152m";
  const dividerFg = "\x1b[38;2;74;84;102m";
  const titleFg = `\x1b[1m${rgbFg(palette.titleFg)}`;
  const rail = gradientEnabled
    ? `${rgbFg(palette.rail)}┃\x1b[39m`
    : theme
      ? theme.fg("accent", "┃")
      : "┃";

  const logicalRows: RowSegment[][] = [];

  if (isInlineShort) {
    const bodyText = truncateToWidth(wrapped[0] ?? "", Math.max(1, innerWidth - visibleWidth(tsText) - 2), "…");
    const gap = " ".repeat(Math.max(2, innerWidth - visibleWidth(bodyText) - visibleWidth(tsText)));
    logicalRows.push([
      { text: sidePad, fg: bodyFg },
      { text: bodyText, fg: bodyFg },
      { text: gap, fg: bodyFg },
      { text: tsText, fg: dimFg },
      { text: sidePad, fg: bodyFg },
    ]);
  } else {
    if (parsed.title) {
      const titleBudget = Math.max(4, innerWidth - visibleWidth(tsText) - 2);
      const titleShown = truncateToWidth(`✦ ${parsed.title}`, titleBudget, "…");
      const gap = " ".repeat(Math.max(2, innerWidth - visibleWidth(titleShown) - visibleWidth(tsText)));
      logicalRows.push([
        { text: sidePad, fg: bodyFg },
        { text: titleShown, fg: titleFg },
        { text: gap, fg: bodyFg },
        { text: tsText, fg: dimFg },
        { text: sidePad, fg: bodyFg },
      ]);
      logicalRows.push([
        { text: sidePad, fg: dividerFg },
        { text: "─".repeat(innerWidth), fg: dividerFg },
        { text: sidePad, fg: dividerFg },
      ]);
    }

    for (const line of wrapped) {
      const cut = truncateToWidth(line, innerWidth, "…");
      const padRight = " ".repeat(Math.max(0, innerWidth - visibleWidth(cut)));
      logicalRows.push([
        { text: sidePad, fg: bodyFg },
        { text: cut, fg: bodyFg },
        { text: padRight + sidePad, fg: bodyFg },
      ]);
    }
  }

  const totalRows = logicalRows.length;
  const rows: string[] = [];

  // 0.5-row top breathing cap (lower half-block `▄` + lower half-rail `╻`)
  rows.push(
    fitLine(`${leftPad}${paintHalfCapRow(bubbleWidth, true, palette, gradientEnabled, theme)}`, safeWidth),
  );

  for (let i = 0; i < totalRows; i++) {
    const segs = logicalRows[i]!;
    const painted = gradientEnabled
      ? paintGradientRow(segs, bubbleWidth, i, totalRows, palette)
      : paintSolidRow(segs, theme);
    rows.push(fitLine(`${leftPad}${painted}${rail}`, safeWidth));
  }

  // 0.5-row bottom breathing cap (upper half-block `▀` + upper half-rail `╹`)
  rows.push(
    fitLine(`${leftPad}${paintHalfCapRow(bubbleWidth, false, palette, gradientEnabled, theme)}`, safeWidth),
  );

  // Multi-line without frontmatter header: show right-aligned dim timestamp below
  if (!isInlineShort && !parsed.title) {
    const tsPad = " ".repeat(Math.max(0, safeWidth - visibleWidth(tsText) - rightMargin));
    const tsPainted = theme ? theme.fg("dim", tsText) : tsText;
    rows.push(fitLine(`${tsPad}${tsPainted}`, safeWidth));
  }

  // Preserve OSC 133 semantic prompt markers (terminal jump-to-prompt)
  if (rows.length > 0) {
    rows[0] = OSC133_ZONE_START + rows[0];
    rows[rows.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + rows[rows.length - 1];
  }
  return rows;
}

export function installUserBubble(pi: {
  on(event: string, handler: (event: any, ctx: any) => void): unknown;
}): void {
  pi.on("session_start", (_event: unknown, ctx: unknown) => {
    store().theme = (ctx as { ui?: { theme?: Theme } } | undefined)?.ui?.theme;
    store().pendingTimestamps.length = 0;
  });

  pi.on("message_start", (event: unknown) => {
    const msg = (event as { message?: { role?: string; timestamp?: number } })?.message;
    if (!msg || msg.role !== "user") return;
    const text = extractUserText(msg).trim();
    const timestamp = typeof msg.timestamp === "number" ? msg.timestamp : Date.now();
    const queue = store().pendingTimestamps;
    queue.push({ text, timestamp });
    if (queue.length > 64) queue.shift();
  });

  const proto = UserMessageComponent.prototype as unknown as {
    rebuild?: (this: UserMessageHost) => void;
    render: (this: UserMessageHost, width: number) => string[];
  };

  // Start a fresh MinimalTurn whenever a new UserMessageComponent is built
  // (covers both live turns and resumed historical sessions where message_start
  // does not fire). Unwrap previous generation so /reload updates cleanly.
  const currentRebuild = proto.rebuild as (((this: UserMessageHost) => void) & {
    [REBUILD_MARK]?: boolean;
    [ORIGINAL_REBUILD]?: (this: UserMessageHost) => void;
  }) | undefined;
  const originalRebuild =
    currentRebuild?.[REBUILD_MARK] && typeof currentRebuild[ORIGINAL_REBUILD] === "function"
      ? currentRebuild[ORIGINAL_REBUILD]
      : currentRebuild;
  if (typeof originalRebuild === "function") {
    const wrappedRebuild = function (this: UserMessageHost) {
      if (!this[TURN_STARTED]) {
        this[TURN_STARTED] = true;
        beginNewTurn();
      }
      return originalRebuild.call(this);
    };
    (wrappedRebuild as { [REBUILD_MARK]?: boolean; [ORIGINAL_REBUILD]?: unknown })[REBUILD_MARK] = true;
    (wrappedRebuild as { [REBUILD_MARK]?: boolean; [ORIGINAL_REBUILD]?: unknown })[ORIGINAL_REBUILD] = originalRebuild;
    proto.rebuild = wrappedRebuild;
  }

  const currentRender = proto.render as ((this: UserMessageHost, width: number) => string[]) & {
    [MARK]?: boolean;
    [ORIGINAL_RENDER]?: (this: UserMessageHost, width: number) => string[];
  };
  const originalRender =
    currentRender?.[MARK] && typeof currentRender[ORIGINAL_RENDER] === "function"
      ? currentRender[ORIGINAL_RENDER]
      : currentRender;
  if (typeof originalRender !== "function") {
    return;
  }

  const wrappedRender = function (this: UserMessageHost, width: number): string[] {
    const config = getConfig();
    const rawText = typeof this.text === "string" ? this.text : "";
    if (config.layout !== "chat" || width < MIN_CHAT_WIDTH || rawText.trim().length === 0) {
      return originalRender.call(this, width);
    }

    const ts = resolveTimestamp(this);
    const pad = typeof this.outputPad === "number" ? this.outputPad : 1;
    const sig = `${width}|${config.layout}|${config.bubbleGradient ? 1 : 0}|${pad}|${ts}|${rawText.length}`;
    const cached = this[CACHE];
    if (cached && cached.sig === sig) return cached.lines;

    try {
      const lines = renderUserBubbleLines(rawText, width, store().theme, pad, ts, config.bubbleGradient);
      this[CACHE] = { sig, lines };
      return lines;
    } catch {
      return originalRender.call(this, width);
    }
  };

  (wrappedRender as { [MARK]?: boolean; [ORIGINAL_RENDER]?: unknown })[MARK] = true;
  (wrappedRender as { [MARK]?: boolean; [ORIGINAL_RENDER]?: unknown })[ORIGINAL_RENDER] = originalRender;
  proto.render = wrappedRender;
}
