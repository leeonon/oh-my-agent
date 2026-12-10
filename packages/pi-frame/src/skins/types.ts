import type { FrameStyle, SegmentId } from "../config.ts";

export interface TurnStatusSnapshot {
	running: boolean;
	elapsedSec: number;
	tokens: number;
	ttftSec?: string;
	tps?: number;
}

export interface FrameMetricsSnapshot {
	cwd: string;
	branch: string | null;
	title: string | undefined;
	model: string | undefined;
	thinking: string | undefined;
	inputTokens: number;
	outputTokens: number;
	cost: number;
	context:
		| {
				tokens: number | null;
				contextWindow: number;
				percent: number | null;
		  }
		| undefined;
	mcpCount: number;
	pluginCount: number;
	turn: TurnStatusSnapshot;
}

export interface EditorRenderContext {
	width: number;
	/** Optional attachment/thumbnail tray rows rendered inside the frame above input. */
	headerLines?: string[];
	/** Content lines from stock Editor (excluding stock top/bottom horizontal rules). */
	contentLines: string[];
	/** Autocomplete dropdown lines (when `/` or `@` menu is open). */
	autocompleteLines: string[];
	/** Optional scroll indicator text from stock top/bottom borders (e.g. `↑ 2 more`). */
	topScrollHint?: string;
	bottomScrollHint?: string;
	metrics: FrameMetricsSnapshot;
	colorize: (token: string, text: string) => string;
}

export interface FrameSkin {
	readonly id: FrameStyle;
	/** Columns reserved by horizontal chrome (so CustomEditor renders at `width - chromeCols`). */
	readonly editorChromeCols: number;
	/** Rows rendered above the editor's top border/cap (e.g. horizon separator + breathing row). */
	readonly topLeadRows: number;
	/** Render the complete editor frame (top chrome + content + autocomplete + bottom chrome). */
	renderEditor(ctx: EditorRenderContext): string[];
	/** Render the footer lines below the editor. */
	renderFooter(
		rows: SegmentId[][],
		width: number,
		metrics: FrameMetricsSnapshot,
		fg: (token: string, text: string) => string,
	): string[];
}
