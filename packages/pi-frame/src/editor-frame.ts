import { CustomEditor, type CustomEditorOptions } from "@earendil-works/pi-coding-agent";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	TuiMouseEvent,
	TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { FrameStyle } from "./config.ts";
import { stripAnsi } from "./ansi.ts";
import {
	ImageAttachmentStore,
	parseSingleImagePath,
	splitPathTokens,
	unescapeShellPath,
	type ParsedImageToken,
} from "./image-attachments.ts";
import {
	FileAttachmentStore,
	parseSingleFilePath,
	type ParsedFileToken,
} from "./file-attachments.ts";
import { getFrameSkin, type FrameMetricsSnapshot } from "./skins/index.ts";
import { turnLive } from "./footer.ts";

/** Internal shape of pi-tui's Editor paste & buffer state (inherited by CustomEditor). */
interface EditorInternals {
	state: {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
	};
	pastes: Map<number, string>;
	pasteCounter: number;
	handlePaste(pastedText: string): void;
	handleBackspace?: () => void;
	insertTextAtCursor(text: string): void;
	setCursorCol(col: number): void;
	cancelAutocomplete?: () => void;
	pushUndoSnapshot?: () => void;
	onChange?: (text: string) => void;
	getText(): string;
}

const SCROLL_HINT_RE = /([↑↓]\s+\d+\s+more)/;
/** Matches a trailing `@path` or `@"path with spaces"` right before a Space keystroke. */
const TRAILING_AT_TOKEN_RE = /(?:^|[\s(`"'\[])(@(?:"[^"]+"|[^\s"'`)\]]+)) $/;

type ClassifiedToken =
	| { kind: "image"; image: ParsedImageToken }
	| { kind: "file"; file: ParsedFileToken };

/**
 * Skinnable framed input editor with hybrid image + file/folder attachment UX:
 * - Delegates all visual framing to a decoupled `FrameSkin` (`dock` or `rail`).
 * - Intercepts dragged/pasted local image paths into atomic `[paste #N]`
 *   inline chips (`[◈ Img #N]`) + horizontal Kitty thumbnail cards.
 * - Intercepts `@` file/folder completions and dragged/pasted file/folder paths
 *   into width-matched atomic inline pills (` ◇ editor-frame.ts `, ` ≡ skins/ `)
 *   + a 1-line Micro Inspector strip (Proposal 3) that displays the full path
 *   and metadata when the cursor rests on a pill.
 * - On submit, Pi Editor's native `expandPasteMarkers` expands every marker
 *   verbatim back to the original `@path` or filesystem path.
 */
export class FrameEditor extends CustomEditor {
	/** Active skin provider (`"rail"` or `"dock"`). */
	styleProvider: (() => FrameStyle) | undefined;

	/** Whether dropped/pasted image path collapsing + thumbnail preview is enabled. */
	imagePreviewProvider: (() => boolean) | undefined;

	/** Whether file/folder reference pills + 1-line Micro Inspector are enabled. */
	fileRefProvider: (() => boolean) | undefined;

	/** Working directory provider for resolving relative `@path` references. */
	cwdProvider: (() => string) | undefined;

	/** Live metrics provider (cwd, branch, model, thinking, tokens, context, turn). */
	metricsProvider: (() => FrameMetricsSnapshot) | undefined;

	/** Legacy model fallback when `metricsProvider` is not injected (preview scripts). */
	modelProvider: (() => string | undefined) | undefined;

	/** Theme-aware colorization; injected by the extension. */
	colorProvider: ((token: string, text: string) => string) | undefined;

	private readonly imageStore = new ImageAttachmentStore();
	private readonly fileStore = new FileAttachmentStore();

	/** Currently mouse-hovered file/dir pill ID (takes live inspector precedence until cursor moves). */
	private hoveredFileId: number | undefined;
	/** Rendered screen-local hit boxes for inline file/dir pills (rebuilt on each render). */
	private pillHitZones: Array<{ row: number; startCol: number; endCol: number; id: number }> = [];
	/** Last rendered frame geometry for accurate mouse click & hover coordinate mapping. */
	private lastContentStartY = 1;
	private lastContentStartX = 5;
	private lastContentRows = 1;
	private lastAutocompleteStartY = 2;
	private lastAutocompleteRows = 0;
	private lastAcStartX = 3;
	private lastInnerWidth = 80;

	constructor(
		tui: ConstructorParameters<typeof CustomEditor>[0],
		theme: ConstructorParameters<typeof CustomEditor>[1],
		keybindings: ConstructorParameters<typeof CustomEditor>[2],
		options?: CustomEditorOptions,
	) {
		super(tui, theme, keybindings, options);
		// Wrap Editor's private `handlePaste` on the instance so multi-chunk
		// bracketed paste buffering in Editor stays intact while dropped/pasted
		// local images, files, and folders become atomic inline markers.
		const internals = this as unknown as EditorInternals;
		const baseHandlePaste = internals.handlePaste.bind(this);
		internals.handlePaste = (pastedText: string) => {
			if (!this.tryHandleDroppedPaths(pastedText, internals)) {
				baseHandlePaste(pastedText);
			}
		};
		// Guard against pi-tui's upstream bug in Editor.handleBackspace where
		// renumbering bare `[paste #2]` without a suffix writes `[paste #1undefined]`.
		if (typeof internals.handleBackspace === "function") {
			const baseHandleBackspace = internals.handleBackspace.bind(this);
			internals.handleBackspace = () => {
				baseHandleBackspace();
				for (let i = 0; i < internals.state.lines.length; i++) {
					const cur = internals.state.lines[i]!;
					if (cur.includes("undefined]")) {
						const fixed = cur.replace(/\[paste #(\d+)undefined\]/g, "[paste #$1]");
						if (fixed !== cur) {
							internals.state.lines[i] = fixed;
							if (i === internals.state.cursorLine) {
								internals.setCursorCol(Math.min(internals.state.cursorCol, fixed.length));
							}
						}
					}
				}
			};
		}
	}

	private currentCwd(): string {
		return this.cwdProvider?.() || process.cwd();
	}

	private registerImage(token: ParsedImageToken, internals: EditorInternals): string {
		internals.pasteCounter += 1;
		const id = internals.pasteCounter;
		internals.pastes.set(id, token.rawToken);
		this.imageStore.add(id, token);
		return `[paste #${id}]`;
	}

	private registerFileRef(token: ParsedFileToken, internals: EditorInternals): string {
		internals.pasteCounter += 1;
		const id = internals.pasteCounter;
		internals.pastes.set(id, token.rawToken);
		const attachment = this.fileStore.add(id, token);
		return attachment.marker;
	}

	/**
	 * Classify and register a single `@path` token (from `@` completion or Space commit).
	 * Returns the atomic marker to substitute, or `null` if the token should stay verbatim.
	 */
	private tryCollapseAtToken(rawToken: string, internals: EditorInternals): string | null {
		const imageEnabled = this.imagePreviewProvider?.() !== false;
		const fileEnabled = this.fileRefProvider?.() !== false;
		if (!imageEnabled && !fileEnabled) return null;

		const cwd = this.currentCwd();
		const parsed = parseSingleFilePath(rawToken, cwd, false);
		if (!parsed) return null;

		if (parsed.kind === "file" && imageEnabled) {
			const img = parseSingleImagePath(rawToken, parsed.fsPath);
			if (img) return this.registerImage(img, internals);
		}
		if (fileEnabled) {
			return this.registerFileRef(parsed, internals);
		}
		return null;
	}

	/**
	 * Handle dragged/pasted local paths (images, regular files, directories, or a mix).
	 * Only intercepts when EVERY token in the paste resolves to an existing local path
	 * so pasted code, URLs, or prose are never altered.
	 */
	private tryHandleDroppedPaths(pastedText: string, internals: EditorInternals): boolean {
		const imageEnabled = this.imagePreviewProvider?.() !== false;
		const fileEnabled = this.fileRefProvider?.() !== false;
		if (!imageEnabled && !fileEnabled) return false;

		const trimmed = pastedText.trim();
		if (!trimmed) return false;
		const tokens = splitPathTokens(trimmed);
		if (tokens.length === 0 || tokens.length > 12) return false;

		const cwd = this.currentCwd();
		const classified: ClassifiedToken[] = [];
		let anyEnabled = false;

		for (const rawToken of tokens) {
			const rawPath = unescapeShellPath(rawToken);
			const looksLocalPath =
				rawPath.startsWith("/") || rawPath.startsWith("~/") || rawToken.startsWith("@");
			if (!looksLocalPath) return false;

			const img = rawPath.startsWith("/") || rawPath.startsWith("~/")
				? parseSingleImagePath(rawToken, rawPath)
				: null;
			if (img) {
				classified.push({ kind: "image", image: img });
				if (imageEnabled) anyEnabled = true;
				continue;
			}

			const file = parseSingleFilePath(rawToken, cwd, !rawToken.startsWith("@"));
			if (file) {
				// Also check if `@image.png` was pasted directly
				if (file.kind === "file") {
					const atImg = parseSingleImagePath(rawToken, file.fsPath);
					if (atImg) {
						classified.push({ kind: "image", image: atImg });
						if (imageEnabled) anyEnabled = true;
						continue;
					}
				}
				classified.push({ kind: "file", file });
				if (fileEnabled) anyEnabled = true;
				continue;
			}

			return false;
		}

		if (!anyEnabled) return false;

		const output: string[] = [];
		for (const entry of classified) {
			if (entry.kind === "image") {
				output.push(
					imageEnabled ? this.registerImage(entry.image, internals) : entry.image.rawToken,
				);
			} else {
				output.push(
					fileEnabled ? this.registerFileRef(entry.file, internals) : entry.file.rawToken,
				);
			}
		}
		internals.insertTextAtCursor(output.join(" "));
		return true;
	}

	override setAutocompleteProvider(provider: AutocompleteProvider): void {
		const editor = this;
		const wrapped = new Proxy(provider, {
			get(target, prop, receiver) {
				if (prop === "applyCompletion") {
					return (
						lines: string[],
						cursorLine: number,
						cursorCol: number,
						item: AutocompleteItem,
						prefix: string,
					) => {
						const base = target.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
						// Only collapse completed `@` files; leave directories expanded while
						// autocompleting so the user can keep drilling down into subdirectories.
						if (!prefix.startsWith("@") || item.label.endsWith("/")) {
							return base;
						}
						const internals = editor as unknown as EditorInternals;
						const startCol = cursorCol - prefix.length;
						const targetLine = base.lines[base.cursorLine] ?? "";
						if (
							startCol < 0 ||
							targetLine.slice(startCol, startCol + item.value.length) !== item.value
						) {
							return base;
						}
						const marker = editor.tryCollapseAtToken(item.value, internals);
						if (!marker) return base;

						const nextLines = [...base.lines];
						nextLines[base.cursorLine] =
							targetLine.slice(0, startCol) +
							marker +
							targetLine.slice(startCol + item.value.length);
						return {
							lines: nextLines,
							cursorLine: base.cursorLine,
							cursorCol: base.cursorCol + (marker.length - item.value.length),
						};
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		super.setAutocompleteProvider(wrapped);
	}

	override handleInput(data: string): void {
		// Keyboard navigation/typing takes over cleanly from any stationary mouse hover.
		this.hoveredFileId = undefined;
		super.handleInput(data);
		// When the user presses Space after a directory completion (e.g. `@src/skins/ `)
		// or a manually typed `@file `, commit it into an atomic inline pill.
		// (Quoted `@"my file"` only matches once the closing quote precedes the space.)
		if (data !== " ") return;

		const internals = this as unknown as EditorInternals;
		const line = internals.state.lines[internals.state.cursorLine] ?? "";
		const beforeCursor = line.slice(0, internals.state.cursorCol);
		const match = TRAILING_AT_TOKEN_RE.exec(beforeCursor);
		if (!match?.[1]) return;

		const rawToken = match[1];
		const tokenEnd = internals.state.cursorCol - 1; // right before the trailing space
		const tokenStart = tokenEnd - rawToken.length;
		if (tokenStart < 0 || line.slice(tokenStart, tokenEnd) !== rawToken) return;

		const marker = this.tryCollapseAtToken(rawToken, internals);
		if (!marker) return;

		internals.cancelAutocomplete?.();
		internals.pushUndoSnapshot?.();
		internals.state.lines[internals.state.cursorLine] =
			line.slice(0, tokenStart) + marker + line.slice(tokenEnd);
		internals.setCursorCol(internals.state.cursorCol + (marker.length - rawToken.length));
		internals.onChange?.(internals.getText());
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// 1. Live hover over inline file/folder pills -> highlight pill & show full path in inspector strip
		if (event.type === "move") {
			if (this.fileRefProvider?.() === false || this.pillHitZones.length === 0) {
				if (this.hoveredFileId !== undefined) {
					this.hoveredFileId = undefined;
					return { handled: true, render: true };
				}
				return undefined;
			}
			const hit = this.pillHitZones.find(
				(z) => z.row === event.y && event.x >= z.startCol && event.x < z.endCol,
			);
			const nextHover = hit?.id;
			if (nextHover !== this.hoveredFileId) {
				this.hoveredFileId = nextHover;
				return { handled: true, render: true };
			}
			return undefined;
		}

		// 2. Autocomplete dropdown mouse events (translated from frame coordinates to stock Editor coordinates)
		if (
			this.lastAutocompleteRows > 0 &&
			event.y >= this.lastAutocompleteStartY &&
			event.y < this.lastAutocompleteStartY + this.lastAutocompleteRows
		) {
			return super.handleMouse({
				...event,
				x: Math.max(0, event.x - this.lastAcStartX),
				y: event.y - this.lastAutocompleteStartY + this.lastContentRows + 2,
				width: this.lastInnerWidth,
			});
		}

		// 3. Click inside framed content rows -> translate past top border, headerLines, divider, and prompt prefix
		if (event.type === "click" && event.button === "left") {
			if (
				event.y >= this.lastContentStartY &&
				event.y < this.lastContentStartY + this.lastContentRows
			) {
				this.hoveredFileId = undefined;
				return super.handleMouse({
					...event,
					x: Math.max(0, event.x - this.lastContentStartX),
					y: event.y - this.lastContentStartY + 1,
					width: this.lastInnerWidth,
				});
			}
			return { handled: true, focus: true };
		}

		return undefined;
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
		const fileEnabled = this.fileRefProvider?.() !== false;

		const internals = this as unknown as EditorInternals;
		const editorText = internals.getText?.() ?? "";
		if (internals.pastes) {
			if (imageEnabled) this.imageStore.reconcileWithPastes(internals.pastes);
			if (fileEnabled) this.fileStore.reconcileWithPastes(internals.pastes, editorText);
		}

		const trayWidth = Math.max(20, style === "dock" ? width - 4 : width - 5);
		const imageTrayLines = imageEnabled
			? this.imageStore.renderTrayLines(editorText, trayWidth)
			: [];
		const activeFiles = fileEnabled ? this.fileStore.activeInText(editorText) : [];
		if (
			this.hoveredFileId !== undefined &&
			!activeFiles.some((item) => item.id === this.hoveredFileId)
		) {
			this.hoveredFileId = undefined;
		}

		// Detect keyboard/click focused pill directly from logical cursor state
		// (works even when Pi uses a hardware bar cursor without `\x1b[7m`).
		const stateCursorFileId =
			fileEnabled && internals.state
				? this.fileStore.findCursorAttachmentId(
						internals.state.lines,
						internals.state.cursorLine,
						internals.state.cursorCol,
					)
				: undefined;

		const metrics = this.metricsProvider?.() ?? this.fallbackMetrics();
		const headerRowCount = imageTrayLines.length + (activeFiles.length > 0 ? 1 : 0);
		const dividerRows = headerRowCount > 0 ? 1 : 0;
		const railRunningRows = style === "rail" && metrics.turn.running ? 1 : 0;
		const contentStartY = skin.topLeadRows + 1 + headerRowCount + dividerRows + railRunningRows;
		const contentStartX = style === "dock" ? 4 : 5;

		const activePillId = this.hoveredFileId ?? stateCursorFileId;
		let renderCursorFileId: number | undefined;
		const hitZones: Array<{ row: number; startCol: number; endCol: number; id: number }> = [];

		for (let i = 0; i < inner.length; i++) {
			if (i === topIndex || i === bottomIndex) continue;
			let line = inner[i]!;
			if (bottomIndex !== -1 && i > bottomIndex) {
				autocompleteLines.push(line);
			} else {
				const contentRowIdx = contentLines.length;
				if (imageEnabled) {
					line = this.imageStore.styleInlineMarkers(line);
				}
				if (fileEnabled) {
					const styled = this.fileStore.styleInlineMarkers(line, activePillId);
					line = styled.line;
					if (styled.focusedId !== undefined) renderCursorFileId = styled.focusedId;
					for (const span of styled.spans) {
						hitZones.push({
							row: contentStartY + contentRowIdx,
							startCol: contentStartX + span.startCol,
							endCol: contentStartX + span.endCol,
							id: span.id,
						});
					}
				}
				contentLines.push(line);
			}
		}

		// Record frame geometry for exact mouse hover & click translation
		this.pillHitZones = hitZones;
		this.lastContentStartY = contentStartY;
		this.lastContentStartX = contentStartX;
		this.lastContentRows = Math.max(1, contentLines.length);
		this.lastAutocompleteStartY = contentStartY + this.lastContentRows;
		this.lastAutocompleteRows = autocompleteLines.length;
		this.lastAcStartX = style === "dock" ? 1 : 3;
		this.lastInnerWidth = innerWidth;

		const inspectId = this.hoveredFileId ?? stateCursorFileId ?? renderCursorFileId;
		const headerLines: string[] = [...imageTrayLines];
		if (fileEnabled && activeFiles.length > 0) {
			const inspector = this.fileStore.renderInspectorLine(editorText, trayWidth, inspectId);
			if (inspector) headerLines.push(inspector);
		}

		return skin.renderEditor({
			width,
			headerLines: headerLines.length > 0 ? headerLines : undefined,
			contentLines,
			autocompleteLines,
			topScrollHint,
			bottomScrollHint,
			metrics,
			colorize: (t, s) => this.colorize(t, s),
		});
	}
}
