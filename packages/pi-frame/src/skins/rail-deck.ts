// Skin 2: Editorial Rail Deck (`rail`)
// Mirror-symmetric with pi-ui's right-aligned G3 user bubble:
// - Left 1-col accent rail `┃` (teal idle / mauve running)
// - 24-bit horizontal dark gradient input surface (#13212e → #171e32 → #201a31)
// - 0.5-row half-block breathing caps (`╻▄…` top, `╹▀…` bottom)
// - Clean single-row pill footer below

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { renderHorizonLine, rgbBg, rgbFg, type RGB } from "../ansi.ts";
import type { EditorRenderContext, FrameMetricsSnapshot, FrameSkin } from "./types.ts";

const SPIN = ["◐", "◓", "◑", "◒"] as const;

const IDLE_BG: RGB = [23, 30, 50]; // #171e32
const RUN_BG: RGB = [35, 27, 54]; // #231b36

const IDLE_RAIL: RGB = [115, 218, 202]; // #73daca
const RUN_RAIL: RGB = [187, 154, 247]; // #bb9af7

function stressRgb(p: number): RGB {
	if (p >= 90) return [247, 118, 142];
	if (p >= 70) return [224, 175, 104];
	return [115, 218, 202];
}

function fmtCount(n: number | null | undefined): string {
	if (n === null || n === undefined) return "?";
	const v = Math.max(0, Math.round(n));
	const trim = (s: string) => (s.endsWith(".0") ? s.slice(0, -2) : s);
	if (v < 1000) return String(v);
	if (v < 10_000) return `${trim((v / 1000).toFixed(1))}k`;
	if (v < 1_000_000) return `${Math.round(v / 1000)}k`;
	if (v < 10_000_000) return `${trim((v / 1_000_000).toFixed(1))}M`;
	return `${Math.round(v / 1_000_000)}M`;
}

function fmtPct(p: number | null): string {
	if (p === null) return "?";
	return p >= 10 || p === 0 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`;
}

function paintHalfCap(width: number, isTop: boolean, bg: RGB, rail: RGB): string {
	// Leave 1 transparent right-margin cell so Ghostty/Kitty's sub-cell right
	// gutter stays terminal-black on every row (no background-bleed tab).
	const w = Math.max(3, width - 1);
	const glyph = isTop ? "▄" : "▀";
	const railGlyph = isTop ? "╻" : "╹";
	return `${rgbFg(rail)}${railGlyph}${rgbFg(bg)}${glyph.repeat(w - 1)}\x1b[39m `;
}

/** Paint a rail row with 1 transparent right-margin cell matching `paintHalfCap`. */
function paintRailRow(
	content: string,
	width: number,
	bg: RGB,
	rail: RGB,
	rightBadge?: string,
): string {
	const innerW = Math.max(1, width - 2);
	const bgSeq = rgbBg(bg);
	const railStr = `${rgbFg(rail)}┃\x1b[39m`;
	const badgeW = rightBadge ? visibleWidth(rightBadge) : 0;

	if (rightBadge && badgeW + 6 < innerW) {
		const leftBudget = Math.max(1, innerW - badgeW - 2);
		const clipped = truncateToWidth(content, leftBudget, "");
		const clippedW = visibleWidth(clipped);
		const gapW = Math.max(1, innerW - clippedW - badgeW - 1);
		const safeContent = clipped.replace(/\x1b\[(?:0|49)m/g, `$&${bgSeq}`);
		const safeBadge = rightBadge.replace(/\x1b\[(?:0|49)m/g, `$&${bgSeq}`);
		return `${railStr}${bgSeq}${safeContent}${bgSeq}${" ".repeat(gapW)}${safeBadge} \x1b[49m\x1b[39m `;
	}

	const clipped = truncateToWidth(content, innerW, "");
	const pad = " ".repeat(Math.max(0, innerW - visibleWidth(clipped)));
	const safeContent = clipped.replace(/\x1b\[(?:0|49)m/g, `$&${bgSeq}`);
	return `${railStr}${bgSeq}${safeContent}${bgSeq}${pad}\x1b[49m\x1b[39m `;
}

export const railDeckSkin: FrameSkin = {
	id: "rail",
	// 1 rail col + 3 prompt cols (`  ❯ `) + 1 right margin
	editorChromeCols: 5,
	// 1 fade-out horizon glow line + 1 breathing row above `╻▄…`
	topLeadRows: 2,

	renderEditor(ctx: EditorRenderContext): string[] {
		const { width, headerLines, contentLines, autocompleteLines, metrics, topScrollHint } = ctx;
		if (width < 8) return contentLines;

		const running = metrics.turn.running;
		const rowBg = running ? RUN_BG : IDLE_BG;
		const rail = running ? RUN_RAIL : IDLE_RAIL;

		const dim = rgbFg([92, 102, 117]);
		const muted = rgbFg([139, 148, 158]);
		const mauve = rgbFg([187, 154, 247]);
		const teal = rgbFg([115, 218, 202]);
		const dividerFg = rgbFg([46, 56, 74]);
		const reset = "\x1b[39m";

		const modelBadge = metrics.model
			? `${mauve}${metrics.model}${reset}${
					metrics.thinking && metrics.thinking !== "off"
						? ` ${dim}· ${muted}${metrics.thinking}${reset}`
						: ""
				}`
			: undefined;

		const out: string[] = [
			renderHorizonLine(width, running),
			"",
			paintHalfCap(width, true, rowBg, rail),
		];

		// Optional horizontal image thumbnail tray INSIDE the frame (matching Fig 3 prototype)
		if (headerLines && headerLines.length > 0) {
			for (const hline of headerLines) {
				out.push(paintRailRow(`  ${hline}`, width, rowBg, rail));
			}
			const divLen = Math.max(4, width - 5);
			out.push(paintRailRow(`  ${dividerFg}${"─".repeat(divLen)}${reset}`, width, rowBg, rail));
		}

		// When running, show a sleek status header row inside the rail deck above input
		if (running) {
			const spin = SPIN[Math.floor(Date.now() / 250) % SPIN.length]!;
			const ttft = metrics.turn.ttftSec ? ` · TTFT ${metrics.turn.ttftSec}s` : "";
			const statusText = `  ${mauve}${spin} Working…${reset} ${muted}↓${fmtCount(metrics.turn.tokens)} tok · ${metrics.turn.elapsedSec}s${ttft}${reset}`;
			out.push(paintRailRow(statusText, width, rowBg, rail, modelBadge));
		}

		const lines = contentLines.length > 0 ? contentLines : [""];
		for (let i = 0; i < lines.length; i++) {
			const promptGlyph = running ? `${dim}❯${reset}` : `${teal}\x1b[1m❯\x1b[22m${reset}`;
			const prefix = i === 0 ? `  ${promptGlyph} ` : "    ";
			const scrollSuffix = i === 0 && topScrollHint ? ` ${dim}${topScrollHint}${reset}` : "";
			const badge = !running && i === 0 ? modelBadge : undefined;
			out.push(paintRailRow(`${prefix}${lines[i]!}${scrollSuffix}`, width, rowBg, rail, badge));
		}

		for (const acLine of autocompleteLines) {
			out.push(paintRailRow(`  ${acLine}`, width, rowBg, rail));
		}

		out.push(paintHalfCap(width, false, rowBg, rail));
		return out;
	},

	renderFooter(_rows, width, metrics, _fg): string[] {
		const chipBg = rgbBg([22, 27, 37]);
		const ctxBg = rgbBg([20, 28, 40]);
		const accent = rgbFg([122, 162, 247]);
		const teal = rgbFg([115, 218, 202]);
		const dim = rgbFg([92, 102, 117]);
		const reset = "\x1b[39m\x1b[49m";

		// Left chips: [ ~/.agents ⎇ main ] + 「title」
		const gitPart = metrics.branch ? ` ${teal}⎇ ${metrics.branch}` : "";
		const envChip = `${chipBg} ${accent}${metrics.cwd}${gitPart} ${reset}`;
		const titlePart = metrics.title ? ` ${dim}「${metrics.title}」\x1b[39m` : "";
		const left = `${envChip}${titlePart}`;

		// Right chips: [ ◔ 4.6% ━─────── 46k/1M ] + tokens · cost · mcp
		const rightParts: string[] = [];
		if (metrics.context) {
			const pct =
				metrics.context.percent === null
					? null
					: Math.max(0, Math.min(100, metrics.context.percent));
			const p = pct ?? 0;
			const sc = rgbFg(stressRgb(p));
			const filled = Math.max(pct && pct > 0 ? 1 : 0, Math.min(8, Math.round((p / 100) * 8)));
			const bar = `${sc}${"━".repeat(filled)}${dim}${"─".repeat(8 - filled)}`;
			rightParts.push(
				`${ctxBg} ${sc}◔ ${fmtPct(pct)} ${bar} ${dim}${fmtCount(metrics.context.tokens)}/${fmtCount(metrics.context.contextWindow)} ${reset}`,
			);
		}
		const statItems: string[] = [];
		if (metrics.inputTokens > 0 || metrics.outputTokens > 0) {
			statItems.push(`↑${fmtCount(metrics.inputTokens)} ↓${fmtCount(metrics.outputTokens)}`);
		}
		if (metrics.cost > 0) statItems.push(`$${metrics.cost.toFixed(2)}`);
		if (width >= 90 && metrics.mcpCount > 0) statItems.push(`mcp ${metrics.mcpCount}`);
		if (width >= 108 && metrics.pluginCount > 0) statItems.push(`ext ${metrics.pluginCount}`);
		if (statItems.length > 0) {
			rightParts.push(`${dim}${statItems.join(" · ")}\x1b[39m`);
		}
		const right = rightParts.join("  ");

		const leftW = visibleWidth(left);
		const rightW = visibleWidth(right);
		if (leftW + rightW + 2 <= width) {
			return [truncateToWidth(`${left}${" ".repeat(width - leftW - rightW)}${right}`, width, "…")];
		}
		// Narrow fallback: drop title first so metrics never disappear
		const compactLeft = envChip;
		const gap = Math.max(1, width - visibleWidth(compactLeft) - rightW);
		return [truncateToWidth(`${compactLeft}${" ".repeat(gap)}${right}`, width, "…")];
	},
};
