// Skin 1: Unified Aurora Dock (`dock`)
// - 24-bit TrueColor horizontal gradient rounded frame (indigo → mauve; animated pulse when running)
// - Top border embeds cwd/git (idle) or live Working stats (running) + model/thinking on right
// - Bottom border embeds 8-slot `▰▱` context gauge + tokens/cost + mcp/plugins
// - Footer collapses to a single clean sub-row: session title + TTFT/TPS

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { gradientFg, renderHorizonLine, rgbFg, type RGB } from "../ansi.ts";
import type { EditorRenderContext, FrameMetricsSnapshot, FrameSkin } from "./types.ts";

const SPIN = ["◐", "◓", "◑", "◒"] as const;
const IDLE_STOPS: readonly [RGB, RGB, RGB] = [
	[60, 77, 122], // #3c4d7a
	[122, 162, 247], // #7aa2f7
	[187, 154, 247], // #bb9af7
];
const RUN_STOPS: readonly [RGB, RGB, RGB] = [
	[60, 77, 122], // #3c4d7a
	[115, 218, 202], // #73daca
	[187, 154, 247], // #bb9af7
];

function stressRgb(p: number): RGB {
	if (p >= 90) return [247, 118, 142]; // #f7768e
	if (p >= 70) return [224, 175, 104]; // #e0af68
	return [115, 218, 202]; // #73daca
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

function labeledGradientRule(
	width: number,
	leftCorner: string,
	rightCorner: string,
	leftLabel: string,
	rightLabel: string,
	stops: readonly [RGB, RGB, RGB],
	phase: number,
): string {
	const w = Math.max(4, width);
	const leftW = leftLabel ? visibleWidth(leftLabel) : 0;
	const rightW = rightLabel ? visibleWidth(rightLabel) : 0;
	// Reserve: leftCorner(1) + "─ "(2) + left + " "(1) + fill(>=1) + " "(1) + right + " ─"(2) + rightCorner(1)
	const bothOverhead = (leftW ? 3 + leftW : 0) + (rightW ? 3 + rightW : 0) + 2;
	let showLeft = leftLabel;
	let showRight = rightLabel;
	if (bothOverhead + 1 > w) {
		showRight = "";
	}
	const leftOnlyOverhead = (showLeft ? 3 + visibleWidth(showLeft) : 0) + 2;
	if (leftOnlyOverhead + 1 > w) {
		showLeft = "";
	}

	const lPart = showLeft ? ` ${showLeft} ` : "";
	const rPart = showRight ? ` ${showRight} ` : "";
	const lCap = showLeft ? `${leftCorner}─` : leftCorner;
	const rCap = showRight ? `─${rightCorner}` : rightCorner;
	const fillLen = Math.max(
		0,
		w - visibleWidth(lCap) - visibleWidth(lPart) - visibleWidth(rPart) - visibleWidth(rCap),
	);

	let col = 0;
	let out = gradientFg(lCap, stops, col, w, phase);
	col += visibleWidth(lCap);
	if (lPart) {
		out += lPart;
		col += visibleWidth(lPart);
	}
	if (fillLen > 0) {
		out += gradientFg("─".repeat(fillLen), stops, col, w, phase);
		col += fillLen;
	}
	if (rPart) {
		out += rPart;
		col += visibleWidth(rPart);
	}
	out += gradientFg(rCap, stops, col, w, phase);
	return truncateToWidth(out, w, "");
}

function buildContextChip(m: FrameMetricsSnapshot): string {
	if (!m.context) return "";
	const pct = m.context.percent === null ? null : Math.max(0, Math.min(100, m.context.percent));
	const p = pct ?? 0;
	const color = rgbFg(stressRgb(p));
	const dim = rgbFg([92, 102, 117]);
	const filled = Math.max(pct && pct > 0 ? 1 : 0, Math.min(8, Math.round((p / 100) * 8)));
	const bar = `${color}${"▰".repeat(filled)}${dim}${"▱".repeat(8 - filled)}\x1b[39m`;
	return `${color}◔ ${fmtPct(pct)}\x1b[39m ${bar} ${dim}${fmtCount(m.context.tokens)}/${fmtCount(m.context.contextWindow)}\x1b[39m`;
}

export const auroraDockSkin: FrameSkin = {
	id: "dock",
	// 2 border cols + 2 prompt/margin cols (`❯ `)
	editorChromeCols: 4,
	// 1 fade-out horizon glow line + 1 breathing row above `╭─`
	topLeadRows: 2,

	renderEditor(ctx: EditorRenderContext): string[] {
		const { width, headerLines, contentLines, autocompleteLines, metrics, topScrollHint } = ctx;
		if (width < 8) return contentLines;

		const running = metrics.turn.running;
		const stops = running ? RUN_STOPS : IDLE_STOPS;
		const phase = running ? (Date.now() / 1600) % 2 : 0;
		const dim = rgbFg([92, 102, 117]);
		const muted = rgbFg([139, 148, 158]);
		const text = rgbFg([230, 237, 243]);
		const accent = rgbFg([122, 162, 247]);
		const mauve = rgbFg([187, 154, 247]);
		const teal = rgbFg([115, 218, 202]);
		const reset = "\x1b[39m";

		// Top border: left = working or cwd/git; right = model · thinking
		let topLeft = "";
		if (running) {
			const spin = SPIN[Math.floor(Date.now() / 250) % SPIN.length]!;
			topLeft = `${teal}${spin}${reset} ${text}Working…${reset} ${muted}↓${fmtCount(metrics.turn.tokens)} tok · ${metrics.turn.elapsedSec}s${reset}`;
		} else {
			const git = metrics.branch ? ` ${dim}·${reset} ${teal}⎇ ${metrics.branch}${reset}` : "";
			const scroll = topScrollHint ? ` ${dim}${topScrollHint}${reset}` : "";
			topLeft = `${accent}✦${reset} ${text}${metrics.cwd}${reset}${git}${scroll}`;
		}

		let topRight = "";
		if (metrics.model) {
			const think =
				metrics.thinking && metrics.thinking !== "off"
					? ` ${dim}·${reset} ${muted}${metrics.thinking}${reset}`
					: "";
			topRight = `${mauve}${metrics.model}${reset}${think}`;
		}

		const topBorder = labeledGradientRule(width, "╭", "╮", topLeft, topRight, stops, phase);

		// Bottom border: left = context gauge + tokens/cost; right = mcp/plugins
		const bottomLeftParts: string[] = [];
		const ctxChip = buildContextChip(metrics);
		if (ctxChip) bottomLeftParts.push(ctxChip);
		if (metrics.inputTokens > 0 || metrics.outputTokens > 0) {
			bottomLeftParts.push(`${dim}↑${fmtCount(metrics.inputTokens)} ↓${fmtCount(metrics.outputTokens)}${reset}`);
		}
		if (metrics.cost > 0) {
			bottomLeftParts.push(`${dim}$${metrics.cost.toFixed(2)}${reset}`);
		}
		const bottomLeft = bottomLeftParts.join(` ${dim}·${reset} `);

		const envParts: string[] = [];
		if (width >= 90) {
			if (metrics.mcpCount > 0) envParts.push(`${dim}mcp ${metrics.mcpCount}${reset}`);
			if (metrics.pluginCount > 0) envParts.push(`${dim}ext ${metrics.pluginCount}${reset}`);
		}
		const bottomRight = envParts.join(` ${dim}·${reset} `);
		const bottomBorder = labeledGradientRule(width, "╰", "╯", bottomLeft, bottomRight, stops, phase);

		const leftBar = gradientFg("│", stops, 0, width, phase);
		const rightBar = gradientFg("│", stops, width - 1, width, phase);
		const innerMax = Math.max(1, width - 2);

		const out: string[] = [renderHorizonLine(width, running), "", topBorder];

		if (headerLines && headerLines.length > 0) {
			const divFg = rgbFg([56, 68, 92]);
			for (const hline of headerLines) {
				const bodyMax = Math.max(1, innerMax - 2);
				const clipped = truncateToWidth(hline, bodyMax, "");
				const pad = " ".repeat(Math.max(0, bodyMax - visibleWidth(clipped)));
				out.push(`${leftBar} ${clipped}${pad} ${rightBar}`);
			}
			const divLen = Math.max(2, innerMax - 2);
			out.push(`${leftBar} ${divFg}${"─".repeat(divLen)}${reset} ${rightBar}`);
		}

		const lines = contentLines.length > 0 ? contentLines : [""];
		for (let i = 0; i < lines.length; i++) {
			const prefix = i === 0 ? ` ${accent}\x1b[1m❯\x1b[22m${reset} ` : "   ";
			const bodyMax = Math.max(1, innerMax - 3);
			const clipped = truncateToWidth(lines[i]!, bodyMax, "");
			const pad = " ".repeat(Math.max(0, bodyMax - visibleWidth(clipped)));
			out.push(`${leftBar}${prefix}${clipped}${pad}${rightBar}`);
		}

		// Autocomplete dropdown rows inside the frame
		for (const acLine of autocompleteLines) {
			const clipped = truncateToWidth(acLine, innerMax, "");
			const pad = " ".repeat(Math.max(0, innerMax - visibleWidth(clipped)));
			out.push(`${leftBar}${clipped}${pad}${rightBar}`);
		}

		out.push(bottomBorder);
		return out;
	},

	renderFooter(_rows, width, metrics, _fg): string[] {
		const dim = rgbFg([92, 102, 117]);
		const reset = "\x1b[39m";
		const left = metrics.title ? `  ${dim}「${metrics.title}」${reset}` : "";
		const rightParts: string[] = [];
		if (metrics.turn.ttftSec) rightParts.push(`${dim}TTFT ${metrics.turn.ttftSec}s${reset}`);
		else if (metrics.turn.running) rightParts.push(`${dim}TTFT …${reset}`);
		if (metrics.turn.tps !== undefined) rightParts.push(`${dim}${Math.round(metrics.turn.tps)} tok/s${reset}`);
		const right = rightParts.length > 0 ? `${rightParts.join(` ${dim}·${reset} `)}  ` : "";

		if (!left && !right) return [];
		const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
		return [truncateToWidth(`${left}${" ".repeat(gap)}${right}`, width, "…")];
	},
};
