import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StatsPlacement } from "./box.ts";

export type { StatsPlacement };

export type Density = "minimal" | "standard" | "detailed";
export type ChatLayout = "chat" | "classic";
export type MinimalStyle = "anchor" | "name";

export interface PiUiColors {
  /** Body colour of thinking text (theme token). Default: thinkingText. */
  thinking?: string;
  /** Colour of the thinking guide glyph (theme token). Default: accent. */
  thinkingGuide?: string;
  /** Per-tool name colours (theme tokens), keyed by tool name, `*` = fallback. */
  tools?: Record<string, string>;
}

export interface PiUiConfig {
  /** Information density tier: minimal (default), standard, or detailed. */
  density: Density;
  /** Conversation layout: chat (right user bubbles) or classic (top-down). */
  layout: ChatLayout;
  /** Enable 24-bit diagonal semantic gradient background (G3) on user bubbles. */
  bubbleGradient: boolean;
  /** Enable M2 Glass Card rich Markdown rendering for assistant replies. */
  markdownPreview: boolean;
  /** Show line numbers inside Markdown code block cards. */
  codeLineNumbers: boolean;
  /** Custom colours for thinking / tool names (theme tokens). */
  colors?: PiUiColors;

  // Internal per-tier budgets (still overridable in JSON for power users).
  minimalStyle: MinimalStyle;
  collapsedResultLines: number;
  statsPlacement: StatsPlacement;
  boxPadding: number;
  grepFileLimit: number;
  readLineLimit: number;
  thinkingLines: number;
}

export const DENSITY_PRESETS: Record<
  Density,
  Partial<
    Omit<
      PiUiConfig,
      "density" | "layout" | "bubbleGradient" | "markdownPreview" | "codeLineNumbers" | "colors"
    >
  >
> = {
  minimal: {
    collapsedResultLines: 0,
    thinkingLines: 1,
    grepFileLimit: 4,
    readLineLimit: 30,
    boxPadding: 0,
    statsPlacement: "bottom-left",
  },
  standard: {
    collapsedResultLines: 0,
    thinkingLines: 2,
    grepFileLimit: 5,
    readLineLimit: 50,
    boxPadding: 0,
    statsPlacement: "bottom-left",
  },
  detailed: {
    collapsedResultLines: 50,
    thinkingLines: 5,
    grepFileLimit: 20,
    readLineLimit: 200,
    boxPadding: 0,
    statsPlacement: "bottom-left",
  },
};

const DENSITIES = new Set<Density>(["minimal", "standard", "detailed"]);
const LAYOUTS = new Set<ChatLayout>(["chat", "classic"]);
const MINIMAL_STYLES = new Set<MinimalStyle>(["anchor", "name"]);
const PLACEMENTS = new Set<StatsPlacement>(["bottom-left", "bottom-right", "top-right"]);

const DEFAULT_CONFIG: PiUiConfig = {
  density: "minimal",
  layout: "chat",
  bubbleGradient: true,
  markdownPreview: true,
  codeLineNumbers: true,
  minimalStyle: "name",
  collapsedResultLines: 0,
  statsPlacement: "bottom-left",
  boxPadding: 0,
  grepFileLimit: 5,
  readLineLimit: 50,
  thinkingLines: 2,
};

/**
 * Config state lives on globalThis so every extension generation shares it.
 * Without this, a /reload leaves prototype patches reading the stale module.
 */
const STORE_KEY = Symbol.for("pi-ui.config.store");

interface ConfigStore {
  current?: PiUiConfig;
}

function store(): ConfigStore {
  const globalAny = globalThis as Record<symbol, unknown>;
  const existing = globalAny[STORE_KEY];
  if (existing && typeof existing === "object") return existing as ConfigStore;
  const created: ConfigStore = {};
  globalAny[STORE_KEY] = created;
  return created;
}

function configPath(): string {
  return join(getAgentDir(), "pi-ui.json");
}

function persist(): void {
  const current = getConfig();
  // Persist the clean, simplified user-facing keys (plus colors if set).
  const out: Record<string, unknown> = {
    density: current.density,
    layout: current.layout,
    bubbleGradient: current.bubbleGradient,
    markdownPreview: current.markdownPreview,
    codeLineNumbers: current.codeLineNumbers,
  };
  if (current.colors) out.colors = current.colors;
  writeFileSync(configPath(), `${JSON.stringify(out, null, 2)}\n`);
}

export function getConfig(): PiUiConfig {
  const current = store().current;
  if (current) return current;
  const fresh = { ...DEFAULT_CONFIG };
  store().current = fresh;
  return fresh;
}

export function normalizeDensity(raw: string): Density | undefined {
  const key = raw.trim().toLowerCase();
  if (key === "minimal" || key === "极简") return "minimal";
  if (key === "standard" || key === "default" || key === "标准") return "standard";
  if (key === "detailed" || key === "详细") return "detailed";
  return undefined;
}

export function normalizeLayout(raw: string): ChatLayout | undefined {
  const key = raw.trim().toLowerCase();
  if (key === "chat" || key === "气泡") return "chat";
  if (key === "classic" || key === "经典") return "classic";
  return undefined;
}

export function loadConfig(): void {
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath(), "utf8"));
    if (typeof raw !== "object" || raw === null) return;
    const record = raw as Record<string, unknown>;

    const density =
      typeof record.density === "string"
        ? normalizeDensity(record.density) ?? DEFAULT_CONFIG.density
        : DEFAULT_CONFIG.density;
    const next: PiUiConfig = {
      ...DEFAULT_CONFIG,
      ...DENSITY_PRESETS[density],
      density,
    };

    if (typeof record.layout === "string" && LAYOUTS.has(record.layout as ChatLayout)) {
      next.layout = record.layout as ChatLayout;
    }
    if (typeof record.bubbleGradient === "boolean") {
      next.bubbleGradient = record.bubbleGradient;
    }
    if (typeof record.markdownPreview === "boolean") {
      next.markdownPreview = record.markdownPreview;
    }
    if (typeof record.codeLineNumbers === "boolean") {
      next.codeLineNumbers = record.codeLineNumbers;
    }

    const colors = record.colors as Record<string, unknown> | undefined;
    if (colors && typeof colors === "object") {
      const parsed: PiUiColors = {};
      if (typeof colors.thinking === "string") parsed.thinking = colors.thinking;
      if (typeof colors.thinkingGuide === "string") parsed.thinkingGuide = colors.thinkingGuide;
      if (colors.tools && typeof colors.tools === "object" && !Array.isArray(colors.tools)) {
        const tools: Record<string, string> = {};
        for (const [key, value] of Object.entries(colors.tools as Record<string, unknown>)) {
          if (typeof value === "string") tools[key] = value;
        }
        if (Object.keys(tools).length > 0) parsed.tools = tools;
      }
      if (Object.keys(parsed).length > 0) next.colors = parsed;
    }

    // Backwards-compatible JSON overrides for power users.
    if (typeof record.minimalStyle === "string" && MINIMAL_STYLES.has(record.minimalStyle as MinimalStyle)) {
      next.minimalStyle = record.minimalStyle as MinimalStyle;
    }
    if (typeof record.collapsedResultLines === "number" && Number.isFinite(record.collapsedResultLines)) {
      next.collapsedResultLines = Math.max(0, Math.floor(record.collapsedResultLines));
    }
    if (typeof record.statsPlacement === "string" && PLACEMENTS.has(record.statsPlacement as StatsPlacement)) {
      next.statsPlacement = record.statsPlacement as StatsPlacement;
    }
    if (typeof record.boxPadding === "number" && Number.isFinite(record.boxPadding)) {
      next.boxPadding = Math.max(0, Math.min(2, Math.floor(record.boxPadding)));
    }
    if (typeof record.grepFileLimit === "number" && Number.isFinite(record.grepFileLimit)) {
      next.grepFileLimit = Math.max(1, Math.min(20, Math.floor(record.grepFileLimit)));
    }
    if (typeof record.readLineLimit === "number" && Number.isFinite(record.readLineLimit)) {
      next.readLineLimit = Math.max(1, Math.min(200, Math.floor(record.readLineLimit)));
    }
    if (typeof record.thinkingLines === "number" && Number.isFinite(record.thinkingLines)) {
      next.thinkingLines = Math.max(0, Math.min(5, Math.floor(record.thinkingLines)));
    }

    if (!DENSITIES.has(next.density)) next.density = DEFAULT_CONFIG.density;
    store().current = next;
  } catch {
    store().current = { ...DEFAULT_CONFIG, ...DENSITY_PRESETS[DEFAULT_CONFIG.density] };
  }
}

export function applyDensity(density: Density): void {
  store().current = { ...getConfig(), ...DENSITY_PRESETS[density], density };
  persist();
}

export function setLayout(layout: ChatLayout): void {
  store().current = { ...getConfig(), layout };
  persist();
}

export function setBubbleGradient(enabled: boolean): void {
  store().current = { ...getConfig(), bubbleGradient: enabled };
  persist();
}

export function setMarkdownPreview(enabled: boolean): void {
  store().current = { ...getConfig(), markdownPreview: enabled };
  persist();
}

export function setCodeLineNumbers(enabled: boolean): void {
  store().current = { ...getConfig(), codeLineNumbers: enabled };
  persist();
}
