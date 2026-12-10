// Custom M2 Glass Card Markdown renderer for Pi assistant replies:
// - Code blocks: rounded card (`╭─ ◈ lang ─── ⧉ copy ─╮`), dark glass surface
//   background, optional right-aligned line numbers (`codeLineNumbers`),
//   preserved native syntax highlighting, and clickable `[⧉ copy]` button.
// - Headings: H1 indigo-tinted badge + hairline, H2 cyan bold + dashed underline,
//   H3+ mauve square `▪` (no raw `#` prefixes).
// - Lists: tiered bullets (`•` / `◦` / `▪`), colored ordered numbers, and
//   task checkboxes (`☑` / `☐`).
// - Inline code: subtle indigo pill chip (` NativeRouter.go `).
// - Blockquotes: blue-accented soft rail with subtle card chrome.
// - Only applies to Assistant reply Markdown (never user bubbles or thinking).

import { spawn } from "node:child_process";
import {
  Markdown,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getConfig } from "./config.ts";
import { requestUiRender } from "./welcome/index.ts";

const MARK = Symbol.for("pi-ui.markdown.marked");
const ORIGINAL = Symbol.for("pi-ui.markdown.original");
const STORE_KEY = Symbol.for("pi-ui.markdown.store");
const LAST_SIG = Symbol.for("pi-ui.markdown.last-sig");
const COPY_HITS = Symbol.for("pi-ui.markdown.copy-hits");

type RGB = readonly [number, number, number];

function rgbFg([r, g, b]: RGB): string {
  return `\x1b[38;2;${r};${g};${b}m`;
}

function rgbBg([r, g, b]: RGB): string {
  return `\x1b[48;2;${r};${g};${b}m`;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/g, "");
}

// M2 Glass Card palette (harmonized with pi-frame Aurora Dock)
const CARD_BG = rgbBg([18, 22, 36]); // #121624
const CARD_BORDER = rgbFg([88, 118, 182]);
const CARD_LANG = rgbFg([122, 162, 247]); // #7aa2f7
const CARD_COPY = rgbFg([139, 148, 158]);
const CARD_COPIED = rgbFg([158, 206, 106]); // #9ece6a
const CARD_LN = rgbFg([74, 86, 112]);
const CARD_LN_SEP = rgbFg([44, 54, 78]);

const H1_BG = rgbBg([26, 36, 58]);
const H1_FG = rgbFg([240, 245, 255]);
const H1_ICON = rgbFg([122, 162, 247]);
const H1_RULE = rgbFg([56, 74, 112]);
const H2_FG = rgbFg([125, 207, 255]); // #7dcfff
const H2_RULE = rgbFg([56, 86, 118]);
const H3_FG = rgbFg([187, 154, 247]); // #bb9af7

const BULLET_FG = rgbFg([122, 162, 247]);
const CHK_DONE_FG = rgbFg([158, 206, 106]);
const CHK_TODO_FG = rgbFg([108, 120, 145]);

const IC_BG = rgbBg([32, 29, 53]); // #201d35
const IC_FG = rgbFg([198, 168, 255]); // #c6a8ff

const QUOTE_BORDER = rgbFg([122, 162, 247]);
const QUOTE_BG = rgbBg([17, 21, 33]);
const QUOTE_FG = rgbFg([154, 166, 188]);
const HR_FG = rgbFg([52, 62, 86]);

const RESET_FG = "\x1b[39m";
const RESET_BOTH = "\x1b[39m\x1b[49m";

const COPY_BADGE_IDLE = "⧉ copy";
const COPY_BADGE_DONE = "✓ copied";

interface CopyHitZone {
  row: number;
  startCol: number;
  endCol: number;
  code: string;
  cardKey: string;
}

interface MarkdownStore {
  /** Monotonic revision bumped on copy-flash or config changes so Assistant cache invalidates. */
  revision: number;
  copiedKey?: string;
  copiedTimer?: ReturnType<typeof setTimeout>;
  copiedOwner?: WeakRef<MarkdownHost>;
}

function store(): MarkdownStore {
  const globalAny = globalThis as Record<symbol, unknown>;
  const existing = globalAny[STORE_KEY];
  if (existing && typeof existing === "object") {
    return existing as MarkdownStore;
  }
  const created: MarkdownStore = { revision: 0 };
  globalAny[STORE_KEY] = created;
  return created;
}

export function getMarkdownRenderRevision(): number {
  return store().revision;
}

export function bumpMarkdownRenderRevision(): void {
  store().revision += 1;
}

function hashCode(lang: string, text: string): string {
  let h = 2166136261;
  const s = `${lang}\0${text}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function copyTextToClipboard(text: string): void {
  const platform = process.platform;
  const cmd =
    platform === "darwin"
      ? { bin: "pbcopy", args: [] }
      : platform === "win32"
        ? { bin: "clip", args: [] }
        : process.env.WAYLAND_DISPLAY
          ? { bin: "wl-copy", args: [] }
          : { bin: "xclip", args: ["-selection", "clipboard"] };

  try {
    const child = spawn(cmd.bin, cmd.args, { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {
      // Fallback to OSC 52 if native clipboard binary is unavailable
      emitOsc52(text);
    });
    child.stdin?.end(text);
  } catch {
    emitOsc52(text);
  }
}

function emitOsc52(text: string): void {
  try {
    if (!process.stdout.isTTY) return;
    const b64 = Buffer.from(text, "utf8").toString("base64");
    process.stdout.write(`\x1b]52;c;${b64}\x07`);
  } catch {
    // Non-fatal
  }
}

interface MarkdownToken {
  type?: string;
  raw?: string;
  text?: string;
  lang?: string;
  depth?: number;
  ordered?: boolean;
  start?: number;
  loose?: boolean;
  tokens?: MarkdownToken[];
  items?: Array<{
    raw?: string;
    task?: boolean;
    checked?: boolean;
    tokens?: MarkdownToken[];
  }>;
}

interface InlineStyleContext {
  applyText: (text: string) => string;
  stylePrefix: string;
}

interface MarkdownHost extends Record<symbol, unknown> {
  text?: string;
  paddingX?: number;
  paddingY?: number;
  theme?: {
    bold: (t: string) => string;
    italic: (t: string) => string;
    underline: (t: string) => string;
    codeBlock: (t: string) => string;
    highlightCode?: (code: string, lang?: string) => string[];
    listBullet: (t: string) => string;
  };
  defaultTextStyle?: {
    color?: (t: string) => string;
    bgColor?: (t: string) => string;
    italic?: boolean;
    bold?: boolean;
  };
  options?: {
    preserveOrderedListMarkers?: boolean;
  };
  cachedTokens?: WeakRef<{ source: string; tokens: MarkdownToken[] }>;
  blockHighlightedCode?: Map<string, string[]>;
  invalidate?: () => void;
  render: (width: number) => string[];
  renderToken: (
    token: MarkdownToken,
    width: number,
    nextTokenType?: string,
    styleContext?: InlineStyleContext,
  ) => string[];
  renderInlineTokens: (tokens: MarkdownToken[], styleContext?: InlineStyleContext) => string;
  renderList: (
    token: MarkdownToken,
    depth: number,
    width: number,
    styleContext?: InlineStyleContext,
  ) => string[];
  handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
}

/**
 * Only style assistant-reply Markdown components:
 * - User bubbles pass `defaultTextStyle.bgColor`
 * - Thinking blocks pass `defaultTextStyle.italic` / `defaultTextStyle.color`
 * - Special raw views pass `options.preserveOrderedListMarkers`
 */
function shouldStyleMarkdown(md: MarkdownHost): boolean {
  if (!getConfig().markdownPreview) return false;
  if (md.defaultTextStyle?.bgColor) return false;
  if (md.defaultTextStyle?.italic) return false;
  if (md.options?.preserveOrderedListMarkers) return false;
  return true;
}

function collectCodeTokens(tokens: MarkdownToken[] | undefined, out: Array<{ lang: string; text: string }>): void {
  if (!Array.isArray(tokens)) return;
  for (const token of tokens) {
    if (!token || typeof token !== "object") continue;
    if (token.type === "code") {
      out.push({ lang: String(token.lang ?? ""), text: String(token.text ?? "") });
    } else if (token.type === "list" && Array.isArray(token.items)) {
      for (const item of token.items) {
        collectCodeTokens(item.tokens, out);
      }
    } else if (Array.isArray(token.tokens)) {
      collectCodeTokens(token.tokens, out);
    }
  }
}

function buildCopyHitZones(md: MarkdownHost, lines: string[]): CopyHitZone[] {
  const tokens = md.cachedTokens?.deref()?.tokens;
  if (!tokens) return [];
  const codeTokens: Array<{ lang: string; text: string }> = [];
  collectCodeTokens(tokens, codeTokens);
  if (codeTokens.length === 0) return [];

  const hits: CopyHitZone[] = [];
  let codeIdx = 0;

  for (let row = 0; row < lines.length && codeIdx < codeTokens.length; row++) {
    const plain = stripAnsi(lines[row]!);
    // Match our M2 Glass Card header line (`╭─ ◈ ... ⧉ copy ─╮` or `✓ copied ─╮`)
    if (!plain.includes("╭─") || !plain.includes("─╮")) continue;
    let badge = COPY_BADGE_IDLE;
    let idx = plain.lastIndexOf(COPY_BADGE_IDLE);
    if (idx === -1) {
      badge = COPY_BADGE_DONE;
      idx = plain.lastIndexOf(COPY_BADGE_DONE);
    }
    if (idx === -1) continue;

    const tok = codeTokens[codeIdx++]!;
    const startCol = Math.max(0, visibleWidth(plain.slice(0, idx)) - 1);
    const endCol = startCol + visibleWidth(badge) + 2;
    hits.push({
      row,
      startCol,
      endCol,
      code: tok.text,
      cardKey: hashCode(tok.lang, tok.text),
    });
  }
  return hits;
}

function renderGlassCodeCard(
  md: MarkdownHost,
  token: MarkdownToken,
  width: number,
  nextTokenType?: string,
): string[] {
  // Leave 1 transparent right cell so terminals never bleed dark card bg into right gutter.
  const cardW = Math.max(22, width - 1);
  const rawLang = String(token.lang ?? "").trim();
  const displayLang = rawLang.split(/\s+/)[0] || "code";
  const rawCode = String(token.text ?? "");
  const cardKey = hashCode(rawLang, rawCode);
  const isCopied = store().copiedKey === cardKey;

  const badgeText = isCopied ? COPY_BADGE_DONE : COPY_BADGE_IDLE;
  const badgeStyled = isCopied
    ? `${CARD_COPIED}\x1b[1m${badgeText}\x1b[22m${RESET_FG}`
    : `${CARD_COPY}${badgeText}${RESET_FG}`;

  // Top border: `╭─ ◈ dart ─────────────────── ⧉ copy ─╮`
  const leftLabelPlain = ` ◈ ${displayLang} `;
  const rightLabelPlain = ` ${badgeText} `;
  const maxLangBudget = Math.max(4, cardW - 6 - visibleWidth(rightLabelPlain));
  const clippedLang = truncateToWidth(displayLang, Math.max(2, maxLangBudget - 4), "…");
  const actualLeftPlain = ` ◈ ${clippedLang} `;
  const leftStyled = ` ${CARD_LANG}\x1b[1m◈ ${clippedLang}\x1b[22m${RESET_FG} `;
  const fillCount = Math.max(
    1,
    cardW - 4 - visibleWidth(actualLeftPlain) - visibleWidth(rightLabelPlain),
  );

  const topLine =
    `${CARD_BORDER}╭─${RESET_FG}` +
    leftStyled +
    `${CARD_BORDER}${"─".repeat(fillCount)}${RESET_FG}` +
    ` ${badgeStyled} ` +
    `${CARD_BORDER}─╮${RESET_FG}`;

  // Highlight code lines via Pi's native highlighter (cached per block!)
  let highlighted: string[];
  if (md.theme?.highlightCode) {
    const cacheKey = `${rawLang}\0${rawCode}`;
    const existing = md.blockHighlightedCode?.get(cacheKey);
    if (existing) {
      highlighted = existing;
    } else {
      highlighted = md.theme.highlightCode(rawCode, rawLang || undefined);
      md.blockHighlightedCode?.set(cacheKey, highlighted);
    }
  } else {
    highlighted = rawCode.split("\n").map((l) => md.theme?.codeBlock(l) ?? l);
  }

  const showLineNumbers = getConfig().codeLineNumbers;
  const digitCols = showLineNumbers ? Math.max(2, String(highlighted.length).length) : 0;
  // Gutter: ` 1 │ ` => digitCols + 3 cols (or 1 leading space when line numbers are off)
  const gutterCols = showLineNumbers ? digitCols + 3 : 0;
  // Inner border chrome: `│ ` (2) + ` │` (2) = 4 cols
  const codeInnerW = Math.max(6, cardW - 4 - gutterCols);
  const blankGutter = showLineNumbers
    ? `${" ".repeat(digitCols)} ${CARD_LN_SEP}│${RESET_FG} `
    : "";

  const out: string[] = [topLine];

  for (let idx = 0; idx < highlighted.length; idx++) {
    const rawLine = highlighted[idx] ?? "";
    const wrapped = wrapTextWithAnsi(rawLine, codeInnerW);
    const chunks = wrapped.length > 0 ? wrapped : [""];
    for (let w = 0; w < chunks.length; w++) {
      const chunk = chunks[w]!;
      const gutter = showLineNumbers
        ? w === 0
          ? `${CARD_LN}${String(idx + 1).padStart(digitCols, " ")}${RESET_FG} ${CARD_LN_SEP}│${RESET_FG} `
          : blankGutter
        : "";
      // Re-apply card background after any SGR reset emitted by syntax highlighting
      const safeChunk = chunk.replace(/\x1b\[(?:0|49)m/g, `$&${CARD_BG}`);
      const pad = " ".repeat(Math.max(0, codeInnerW - visibleWidth(chunk)));
      out.push(
        `${CARD_BORDER}│${RESET_FG}${CARD_BG} ${gutter}${safeChunk}${CARD_BG}${pad} ${RESET_BOTH}${CARD_BORDER}│${RESET_FG}`,
      );
    }
  }

  // Bottom border: `╰─────────────────────────────────────╯`
  out.push(`${CARD_BORDER}╰${"─".repeat(Math.max(0, cardW - 2))}╯${RESET_FG}`);

  if (nextTokenType && nextTokenType !== "space") {
    out.push("");
  }
  return out;
}

function renderGlassHeading(
  md: MarkdownHost,
  token: MarkdownToken,
  width: number,
  nextTokenType?: string,
): string[] {
  const depth = token.depth ?? 1;
  const safeW = Math.max(8, width - 1);
  const lines: string[] = [];

  if (depth === 1) {
    const h1Style = (text: string) => `${H1_BG}${H1_FG}\x1b[1m${text}\x1b[22m${RESET_BOTH}`;
    const ctx: InlineStyleContext = {
      applyText: h1Style,
      stylePrefix: `${H1_BG}${H1_FG}\x1b[1m`,
    };
    const inner = md.renderInlineTokens(token.tokens ?? [], ctx);
    const safeInner = inner.replace(/\x1b\[(?:0|49)m/g, `$&${H1_BG}`);
    const badge = `${H1_BG} ${H1_ICON}✦${H1_FG}\x1b[1m ${safeInner}${H1_BG} \x1b[22m${RESET_BOTH}`;
    const badgeW = Math.min(safeW, visibleWidth(badge));
    lines.push(truncateToWidth(badge, safeW, "…"));
    lines.push(`${H1_RULE}${"─".repeat(Math.max(4, badgeW))}${RESET_FG}`);
  } else if (depth === 2) {
    const h2Style = (text: string) => `${H2_FG}\x1b[1m${text}\x1b[22m${RESET_FG}`;
    const ctx: InlineStyleContext = {
      applyText: h2Style,
      stylePrefix: `${H2_FG}\x1b[1m`,
    };
    const inner = md.renderInlineTokens(token.tokens ?? [], ctx);
    const titleLine = `${H2_FG}\x1b[1m${inner}\x1b[22m${RESET_FG}`;
    const ruleW = Math.min(safeW, Math.max(6, visibleWidth(titleLine)));
    lines.push(titleLine);
    lines.push(`${H2_RULE}${"┈".repeat(ruleW)}${RESET_FG}`);
  } else {
    const h3Style = (text: string) => `${H3_FG}\x1b[1m${text}\x1b[22m${RESET_FG}`;
    const ctx: InlineStyleContext = {
      applyText: h3Style,
      stylePrefix: `${H3_FG}\x1b[1m`,
    };
    const inner = md.renderInlineTokens(token.tokens ?? [], ctx);
    lines.push(`${H3_FG}\x1b[1m▪ ${inner}\x1b[22m${RESET_FG}`);
  }

  if (nextTokenType && nextTokenType !== "space") {
    lines.push("");
  }
  return lines;
}

function renderGlassBlockquote(
  md: MarkdownHost,
  token: MarkdownToken,
  width: number,
  nextTokenType?: string,
): string[] {
  const quoteW = Math.max(10, width - 1);
  const innerW = Math.max(4, quoteW - 3);
  const quoteStyle = (text: string) => `${QUOTE_FG}\x1b[3m${text}\x1b[23m${RESET_FG}`;
  const ctx: InlineStyleContext = {
    applyText: quoteStyle,
    stylePrefix: `${QUOTE_FG}\x1b[3m`,
  };

  const rendered: string[] = [];
  const children = token.tokens ?? [];
  for (let i = 0; i < children.length; i++) {
    const childLines = md.renderToken(children[i]!, innerW, children[i + 1]?.type, ctx);
    for (const rawLine of childLines) {
      for (const wrapped of wrapTextWithAnsi(rawLine, innerW)) {
        rendered.push(wrapped);
      }
    }
  }
  while (rendered.length > 1 && stripAnsi(rendered[rendered.length - 1]!).trim() === "") {
    rendered.pop();
  }

  const out: string[] = [];
  for (const line of rendered) {
    const safeLine = line.replace(/\x1b\[(?:0|49)m/g, `$&${QUOTE_BG}`);
    const pad = " ".repeat(Math.max(0, innerW - visibleWidth(line)));
    out.push(`${QUOTE_BORDER}┃${RESET_FG}${QUOTE_BG} ${QUOTE_FG}\x1b[3m${safeLine}${QUOTE_BG}${pad} \x1b[23m${RESET_BOTH}`);
  }
  if (nextTokenType && nextTokenType !== "space") {
    out.push("");
  }
  return out;
}

function unwrap<T>(fn: unknown): T | undefined {
  let cur = fn as { [ORIGINAL]?: unknown } | undefined;
  while (cur && typeof cur === "function" && cur[ORIGINAL]) {
    cur = cur[ORIGINAL] as { [ORIGINAL]?: unknown };
  }
  return typeof cur === "function" ? (cur as T) : undefined;
}

/**
 * Patch `@earendil-works/pi-tui`'s `Markdown.prototype` safely across `/reload`
 * (always unwrapping `[ORIGINAL]`) to render M2 Glass Card Markdown previews
 * with clickable code-block copy and configurable line numbers.
 */
export function patchMarkdownPreview(): void {
  const proto = Markdown.prototype as unknown as Record<string, unknown>;

  // 1. Wrap `render(width)` to invalidate when config/copy-flash changes & build copy hit zones
  const originalRender = unwrap<(this: MarkdownHost, width: number) => string[]>(proto.render);
  if (originalRender) {
    const wrappedRender = function (this: MarkdownHost, width: number): string[] {
      const cfg = getConfig();
      const s = store();
      const sig = `${cfg.markdownPreview ? 1 : 0}|${cfg.codeLineNumbers ? 1 : 0}|${s.copiedKey ?? ""}`;
      if (this[LAST_SIG] !== sig) {
        this[LAST_SIG] = sig;
        this.invalidate?.();
        this[COPY_HITS] = undefined;
      }
      const lines = originalRender.call(this, width);
      if (shouldStyleMarkdown(this)) {
        // Recompute copy hit zones only when lines aren't already mapped for this exact array ref
        const cached = this[COPY_HITS] as { linesRef: string[]; hits: CopyHitZone[] } | undefined;
        if (!cached || cached.linesRef !== lines) {
          this[COPY_HITS] = { linesRef: lines, hits: buildCopyHitZones(this, lines) };
        }
      } else {
        this[COPY_HITS] = undefined;
      }
      return lines;
    };
    (wrappedRender as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
    (wrappedRender as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalRender;
    proto.render = wrappedRender;
  }

  // 2. Wrap `renderToken` for M2 code cards, headings, blockquotes, and hr
  const originalRenderToken = unwrap<MarkdownHost["renderToken"]>(proto.renderToken);
  if (originalRenderToken) {
    const wrappedRenderToken: MarkdownHost["renderToken"] = function (
      this: MarkdownHost,
      token,
      width,
      nextTokenType,
      styleContext,
    ) {
      if (!shouldStyleMarkdown(this)) {
        return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
      }

      if (token.type === "code" && width >= 24) {
        return renderGlassCodeCard(this, token, width, nextTokenType);
      }
      if (token.type === "heading" && width >= 12) {
        return renderGlassHeading(this, token, width, nextTokenType);
      }
      if (token.type === "blockquote" && width >= 14) {
        return renderGlassBlockquote(this, token, width, nextTokenType);
      }
      if (token.type === "hr") {
        const out = [`${HR_FG}${"─".repeat(Math.max(4, Math.min(width - 1, 72)))}${RESET_FG}`];
        if (nextTokenType && nextTokenType !== "space") out.push("");
        return out;
      }
      return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
    };
    (wrappedRenderToken as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
    (wrappedRenderToken as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalRenderToken;
    proto.renderToken = wrappedRenderToken;
  }

  // 3. Wrap `renderInlineTokens` to style inline `codespan` as subtle M2 indigo chips
  const originalInline = unwrap<MarkdownHost["renderInlineTokens"]>(proto.renderInlineTokens);
  if (originalInline) {
    const wrappedInline: MarkdownHost["renderInlineTokens"] = function (
      this: MarkdownHost,
      tokens,
      styleContext,
    ) {
      if (!shouldStyleMarkdown(this) || !Array.isArray(tokens) || !tokens.some((t) => t?.type === "codespan")) {
        return originalInline.call(this, tokens, styleContext);
      }
      const stylePrefix = styleContext?.stylePrefix ?? "";
      let result = "";
      let batch: MarkdownToken[] = [];
      const flush = () => {
        if (batch.length === 0) return;
        result += originalInline.call(this, batch, styleContext);
        batch = [];
      };
      for (const tok of tokens) {
        if (tok?.type === "codespan") {
          flush();
          result += `${IC_BG}${IC_FG} ${tok.text ?? ""} ${RESET_BOTH}${stylePrefix}`;
        } else {
          batch.push(tok);
        }
      }
      flush();
      while (stylePrefix && result.endsWith(stylePrefix)) {
        result = result.slice(0, -stylePrefix.length);
      }
      return result;
    };
    (wrappedInline as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
    (wrappedInline as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalInline;
    proto.renderInlineTokens = wrappedInline;
  }

  // 4. Wrap `renderList` for tiered bullets (`•` / `◦` / `▪`), colored ordered numbers, & `☑`/`☐` tasks
  const originalList = unwrap<MarkdownHost["renderList"]>(proto.renderList);
  if (originalList) {
    const wrappedList: MarkdownHost["renderList"] = function (
      this: MarkdownHost,
      token,
      depth,
      width,
      styleContext,
    ) {
      if (!shouldStyleMarkdown(this) || !Array.isArray(token.items)) {
        return originalList.call(this, token, depth, width, styleContext);
      }

      const lines: string[] = [];
      const indent = "   ".repeat(depth);
      const startNumber = typeof token.start === "number" ? token.start : 1;
      const glyphs = ["• ", "◦ ", "▪ "];

      for (let i = 0; i < token.items.length; i++) {
        const item = token.items[i]!;
        const isLast = i === token.items.length - 1;
        const bulletPlain = item.task
          ? ""
          : token.ordered
            ? `${startNumber + i}. `
            : glyphs[Math.min(depth, glyphs.length - 1)]!;
        const bulletStyled = bulletPlain ? `${BULLET_FG}${bulletPlain}${RESET_FG}` : "";

        const taskPlain = item.task ? (item.checked ? "☑ " : "☐ ") : "";
        const taskStyled = item.task
          ? item.checked
            ? `${CHK_DONE_FG}☑ ${RESET_FG}`
            : `${CHK_TODO_FG}☐ ${RESET_FG}`
          : "";

        const markerWidth = visibleWidth(bulletPlain) + visibleWidth(taskPlain);
        const firstPrefix = indent + bulletStyled + taskStyled + (styleContext?.stylePrefix ?? "");
        const continuationPrefix = indent + " ".repeat(markerWidth);
        const itemWidth = Math.max(4, width - visibleWidth(indent) - markerWidth);

        let renderedAny = false;
        for (const itemTok of item.tokens ?? []) {
          if (itemTok.type === "list") {
            lines.push(...this.renderList(itemTok, depth + 1, width, styleContext));
            renderedAny = true;
            continue;
          }
          const itemLines = this.renderToken(itemTok, itemWidth, undefined, styleContext);
          for (const line of itemLines) {
            for (const wrapped of wrapTextWithAnsi(line, itemWidth)) {
              const prefix = renderedAny ? continuationPrefix : firstPrefix;
              lines.push(prefix + wrapped);
              renderedAny = true;
            }
          }
        }
        if (!renderedAny) lines.push(firstPrefix);
        if (token.loose && !isLast) lines.push("");
      }
      return lines;
    };
    (wrappedList as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
    (wrappedList as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalList;
    proto.renderList = wrappedList;
  }

  // 5. Add `handleMouse` on `Markdown.prototype` for one-click `[⧉ copy]` on code cards
  const originalMouse = unwrap<NonNullable<MarkdownHost["handleMouse"]>>(proto.handleMouse);
  const wrappedMouse = function (
    this: MarkdownHost,
    event: TuiMouseEvent,
  ): TuiMouseEventResult | undefined {
    if (event?.type === "click" && (event.button === undefined || event.button === "left")) {
      const cached = this[COPY_HITS] as { linesRef: string[]; hits: CopyHitZone[] } | undefined;
      if (cached && cached.hits.length > 0) {
        const hit = cached.hits.find(
          (h) => h.row === event.y && event.x >= h.startCol && event.x < h.endCol,
        );
        if (hit) {
          copyTextToClipboard(hit.code);
          const s = store();
          if (s.copiedTimer) clearTimeout(s.copiedTimer);
          s.copiedKey = hit.cardKey;
          s.copiedOwner = new WeakRef(this);
          s.revision += 1;
          this.invalidate?.();
          requestUiRender();
          s.copiedTimer = setTimeout(() => {
            const cur = store();
            if (cur.copiedKey === hit.cardKey) {
              cur.copiedKey = undefined;
              cur.revision += 1;
              cur.copiedOwner?.deref()?.invalidate?.();
              requestUiRender();
            }
          }, 1600);
          if (typeof s.copiedTimer === "object" && s.copiedTimer && "unref" in s.copiedTimer) {
            (s.copiedTimer as { unref: () => void }).unref();
          }
          return { handled: true, render: true };
        }
      }
    }
    return originalMouse ? originalMouse.call(this, event) : undefined;
  };
  (wrappedMouse as { [MARK]?: boolean; [ORIGINAL]?: unknown })[MARK] = true;
  (wrappedMouse as { [MARK]?: boolean; [ORIGINAL]?: unknown })[ORIGINAL] = originalMouse;
  proto.handleMouse = wrappedMouse;
}
