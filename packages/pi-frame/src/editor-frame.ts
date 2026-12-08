import { CustomEditor, type CustomEditorOptions } from "@earendil-works/pi-coding-agent";
import type { FrameStyle } from "./config.ts";
import { stripAnsi } from "./ansi.ts";
import { extractDroppedImagePaths, ImageAttachmentStore } from "./image-attachments.ts";
import { getFrameSkin, type FrameMetricsSnapshot } from "./skins/index.ts";
import { turnLive } from "./footer.ts";

/** Internal shape of pi-tui's Editor paste tracking (inherited by CustomEditor). */
interface EditorPasteInternals {
	pastes: Map<number, string>;
	pasteCounter: number;
	handlePaste(pastedText: string): void;
	insertTextAtCursor(text: string): void;
	getText(): string;
}

const SCROLL_HINT_RE = /([↑↓]\s+\d+\s+more)/;

/**
 * Skinnable framed input editor with hybrid image attachment support:
 * - Delegates all visual framing to a decoupled `FrameSkin` (`dock` or `rail`).
 * - Intercepts dragged/pasted local image paths into atomic `[paste #N]`
 *   inline markers (styled as `[◈ Img #N]`) + synced Kitty/iTerm2 thumbnail
 *   preview strip above the editor.
 */
export class FrameEditor extends CustomEditor {
	/** Active skin provider (`"rail"` or `"dock"`). */
	styleProvider: (() => FrameStyle) | undefined;

	/** Whether dropped/pasted image path collapsing + thumbnail preview is enabled. */
	imagePreviewProvider: (() => boolean) | undefined;

	/** Live metrics provider (cwd, branch, model, thinking, tokens, context, turn). */
	metricsProvider: (() => FrameMetricsSnapshot) | undefined;

	/** Legacy model fallback when `metricsProvider` is not injected (preview scripts). */
	modelProvider: (() => string | undefined) | undefined;

	/** Theme-aware colorization; injected by the extension. */
	colorProvider: ((token: string, text: string) => string) | undefined;

	private readonly imageStore = new ImageAttachmentStore();

	constructor(
		tui: ConstructorParameters<typeof CustomEditor>[0],
		theme: ConstructorParameters<typeof CustomEditor>[1],
		keybindings: ConstructorParameters<typeof CustomEditor>[2],
		options?: CustomEditorOptions,
	) {
		super(tui, theme, keybindings, options);
		// Wrap Editor's private `handlePaste` on the instance so multi-chunk
		// bracketed paste buffering in Editor stays intact while dropped/pasted
		// local image paths become atomic `[paste #N]` chips + thumbnail strip.
		const internals = this as unknown as EditorPasteInternals;
		const baseHandlePaste = internals.handlePaste.bind(this);
		internals.handlePaste = (pastedText: string) => {
			if (this.imagePreviewProvider?.() === false) {
				baseHandlePaste(pastedText);
				return;
			}
			const images = extractDroppedImagePaths(pastedText);
			if (images.length === 0) {
				baseHandlePaste(pastedText);
				return;
			}
			const markers: string[] = [];
			for (const token of images) {
				internals.pasteCounter += 1;
				const id = internals.pasteCounter;
				internals.pastes.set(id, token.rawToken);
				this.imageStore.add(id, token);
				markers.push(`[paste #${id}]`);
			}
			internals.insertTextAtCursor(markers.join(" "));
		};
	}

	private colorize(token: string, text: string): string {
		try {
			return this.colorProvider?.(token, text) ?? text;
		} catch {
			return text;
		}
	}

	private isBorderRow(line: string): boolean {
		const plain = stripAnsi(line);
		return plain.length >= 2 && plain.startsWith("─") && plain.endsWith("─");
	}

	private fallbackMetrics(): FrameMetricsSnapshot {
		const t = turnLive;
		const running = t.startedAt !== undefined && t.settledMs === undefined;
		return {
			cwd: "",
			branch: null,
			title: undefined,
			model: this.modelProvider?.(),
			thinking: undefined,
			inputTokens: 0,
			outputTokens: t.outputTokens,
			cost: 0,
			context: undefined,
			mcpCount: 0,
			pluginCount: 0,
			turn: {
				running,
				elapsedSec: running && t.startedAt ? Math.max(1, Math.round((Date.now() - t.startedAt) / 1000)) : 0,
				tokens: t.outputTokens + t.liveTokens,
				ttftSec: t.ttftLastMs !== undefined ? (t.ttftLastMs / 1000).toFixed(1) : undefined,
			},
		};
	}

	override render(width: number): string[] {
		if (width < 8) return super.render(width);

		const style = this.styleProvider?.() ?? "rail";
		const skin = getFrameSkin(style);
		const innerWidth = Math.max(4, width - skin.editorChromeCols);
		const inner = super.render(innerWidth);
		if (inner.length === 0) return inner;

		// Locate stock top & bottom horizontal rules so we can separate editor
		// content rows from autocomplete dropdown rows cleanly.
		let topIndex = -1;
		let bottomIndex = -1;
		for (let i = 0; i < inner.length; i++) {
			if (!this.isBorderRow(inner[i]!)) continue;
			if (topIndex === -1) {
				topIndex = i;
			} else {
				bottomIndex = i;
				break;
			}
		}

		const topScrollHint =
			topIndex !== -1 ? SCROLL_HINT_RE.exec(stripAnsi(inner[topIndex]!))?.[1] : undefined;
		const bottomScrollHint =
			bottomIndex !== -1 ? SCROLL_HINT_RE.exec(stripAnsi(inner[bottomIndex]!))?.[1] : undefined;

		const contentLines: string[] = [];
		const autocompleteLines: string[] = [];
		const imageEnabled = this.imagePreviewProvider?.() !== false;

		for (let i = 0; i < inner.length; i++) {
			if (i === topIndex || i === bottomIndex) continue;
			const line = inner[i]!;
			if (bottomIndex !== -1 && i > bottomIndex) {
				autocompleteLines.push(line);
			} else {
				contentLines.push(imageEnabled ? this.imageStore.styleInlineMarkers(line) : line);
			}
		}

		const editorText = (this as unknown as EditorPasteInternals).getText?.() ?? "";
		const headerLines = imageEnabled
			? this.imageStore.renderTrayLines(editorText, Math.max(20, width - 5))
			: undefined;

		const metrics = this.metricsProvider?.() ?? this.fallbackMetrics();
		return skin.renderEditor({
			width,
			headerLines,
			contentLines,
			autocompleteLines,
			topScrollHint,
			bottomScrollHint,
			metrics,
			colorize: (t, s) => this.colorize(t, s),
		});
	}
}
