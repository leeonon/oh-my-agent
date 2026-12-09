// File & folder reference attachment manager for FrameEditor (Proposal 3):
// - Turns `@` file/folder completions and dragged/pasted local paths into
//   width-matched atomic `[paste #N ...]` markers (zero cursor drift, single
//   Backspace deletion, 100% verbatim path restoration on submit).
// - Renders inline semantic pills (` ◇ editor-frame.ts `, ` ≡ skins/ `) with
//   exact 1:1 visible column width matching the underlying paste marker.
// - Renders a sleek 1-line Micro Inspector strip inside the editor frame above
//   the divider: quiet summary when idle, full path + line/size metadata when
//   the cursor lands on a pill.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { rgbBg, rgbFg } from "./ansi.ts";
import { expandHomePath, unescapeShellPath } from "./image-attachments.ts";

const MAX_LINE_SCAN_BYTES = 512 * 1024; // 512KB cap to avoid UI stalls on huge files
const MAX_PILL_WIDTH = 30;

export type FileRefKind = "file" | "dir";

export interface ParsedFileToken {
	/** Verbatim text stored in Editor's `pastes` map (expanded on submit). */
	rawToken: string;
	/** Resolved absolute filesystem path. */
	fsPath: string;
	/** File or directory. */
	kind: FileRefKind;
	/** Human-friendly display path (cwd-relative when inside cwd, else ~-shortened). */
	displayPath: string;
}

export interface FileAttachment {
	id: number;
	rawToken: string;
	fsPath: string;
	kind: FileRefKind;
	displayPath: string;
	baseName: string;
	parentName: string;
	metaLabel: string;
	/** Underlying atomic marker string stored in Editor buffer. */
	marker: string;
	/** Exact visible column width of both `marker` and rendered inline pill. */
	markerWidth: number;
	/** Visual pill text parts whose concatenated visibleWidth === markerWidth. */
	pillLeftPad: string;
	pillMain: string;
	pillSub: string;
	pillRightPad: string;
}

export interface InlinePillSpan {
	id: number;
	startCol: number;
	endCol: number;
}

export interface StyleInlineResult {
	line: string;
	focusedId?: number;
	spans: InlinePillSpan[];
}
const PASTE_MARKER_SCAN_RE = /\[paste #(\d+)(?: (?:\+\d+ lines|\d+ chars))?\]/g;
const INLINE_MARKER_STYLE_RE =
	/(\x1b\[7m)?(\[paste #(\d+)(?: (?:\+\d+ lines|\d+ chars))?\])(\x1b\[0m)?/g;

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) {
		const kb = bytes / 1024;
		return kb < 10 ? `${kb.toFixed(1)}KB` : `${Math.round(kb)}KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function shortenDisplayPath(fsPath: string, cwd: string, isDir: boolean): string {
	let out = fsPath;
	if (cwd) {
		const rel = relative(cwd, fsPath);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
			out = rel;
		} else if (rel === "") {
			out = ".";
		}
	}
	const home = homedir();
	if (out === home) out = "~";
	else if (out.startsWith(`${home}/`)) out = `~/${out.slice(home.length + 1)}`;
	if (isDir && !out.endsWith("/")) out += "/";
	return out;
}

function shortenMiddle(text: string, maxCols: number): string {
	if (visibleWidth(text) <= maxCols) return text;
	if (maxCols <= 3) return truncateToWidth(text, maxCols, "");
	const isDir = text.endsWith("/");
	const core = isDir ? text.slice(0, -1) : text;
	const ext = isDir ? "/" : extname(core);
	const stem = ext && !isDir ? core.slice(0, core.length - ext.length) : core;
	const extW = visibleWidth(ext);
	const budget = maxCols - extW - 1; // 1 col for "…"
	if (budget <= 2) return truncateToWidth(text, maxCols, "…");

	const headBudget = Math.max(1, Math.ceil(budget * 0.55));
	const tailBudget = Math.max(1, budget - headBudget);
	const chars = [...stem];
	let head = "";
	for (const ch of chars) {
		if (visibleWidth(head + ch) > headBudget) break;
		head += ch;
	}
	let tail = "";
	for (let i = chars.length - 1; i >= 0; i--) {
		const next = chars[i]! + tail;
		if (visibleWidth(next) > tailBudget) break;
		tail = next;
	}
	const candidate = `${head}…${tail}${ext}`;
	return visibleWidth(candidate) <= maxCols ? candidate : truncateToWidth(candidate, maxCols, "…");
}

function truncateLeft(text: string, maxCols: number): string {
	if (visibleWidth(text) <= maxCols) return text;
	if (maxCols <= 1) return "…";
	const chars = [...text];
	let kept = "";
	for (let i = chars.length - 1; i >= 0; i--) {
		const next = chars[i]! + kept;
		if (visibleWidth(next) + 1 > maxCols) break;
		kept = next;
	}
	return `…${kept}`;
}

/**
 * Construct a pi-tui `PASTE_MARKER_REGEX`-compliant atomic marker of exact width:
 * - `[paste #N]` has width `9 + digits(N)` (10 cols for N < 10)
 * - `[paste #N 100... chars]` has any exact width `>= 17 + digits(N)` (18+ cols for N < 10)
 */
export function buildAtomicMarker(id: number, targetWidth: number): { marker: string; width: number } {
	const idStr = String(id);
	const bareWidth = 9 + idStr.length;
	const minExtWidth = 17 + idStr.length;
	if (targetWidth <= bareWidth) {
		return { marker: `[paste #${idStr}]`, width: bareWidth };
	}
	const width = Math.max(minExtWidth, targetWidth);
	const digitCount = width - 16 - idStr.length;
	const digits = "1" + "0".repeat(Math.max(0, digitCount - 1));
	const marker = `[paste #${idStr} ${digits} chars]`;
	return { marker, width };
}

/**
 * Parse a single `@path` token or dragged/pasted local path token.
 * When `requireAbsolute` is true (drag/paste), only `/...`, `~/...`, or `file://...`
 * tokens are considered so ordinary pasted prose is never misclassified.
 */
export function parseSingleFilePath(
	rawToken: string,
	cwd: string,
	requireAbsolute: boolean,
): ParsedFileToken | null {
	const trimmed = rawToken.trim();
	if (!trimmed) return null;

	let inner = trimmed;
	let isAtRef = false;
	if (inner.startsWith("@")) {
		isAtRef = true;
		inner = inner.slice(1);
	}

	const unescaped = unescapeShellPath(inner);
	if (!unescaped) return null;

	if (requireAbsolute && !isAtRef) {
		if (!unescaped.startsWith("/") && !unescaped.startsWith("~/") && unescaped !== "~") {
			return null;
		}
	}

	const expanded = expandHomePath(unescaped);
	const fsPath = isAbsolute(expanded) ? expanded : resolve(cwd || process.cwd(), expanded);

	try {
		if (!existsSync(fsPath)) return null;
		const stat = statSync(fsPath);
		if (!stat.isFile() && !stat.isDirectory()) return null;
		const kind: FileRefKind = stat.isDirectory() ? "dir" : "file";
		return {
			rawToken: trimmed,
			fsPath,
			kind,
			displayPath: shortenDisplayPath(fsPath, cwd, kind === "dir"),
		};
	} catch {
		return null;
	}
}

function inspectMetadata(fsPath: string, kind: FileRefKind): string {
	try {
		if (kind === "dir") {
			const entries = readdirSync(fsPath, { withFileTypes: true });
			const visible = entries.filter((e) => !e.name.startsWith("."));
			const list = visible.length > 0 ? visible : entries;
			let files = 0;
			let dirs = 0;
			for (const entry of list) {
				if (entry.isDirectory()) dirs += 1;
				else files += 1;
			}
			const parts: string[] = [];
			if (files > 0) parts.push(`${files} ${files === 1 ? "file" : "files"}`);
			if (dirs > 0) parts.push(`${dirs} ${dirs === 1 ? "dir" : "dirs"}`);
			return parts.length > 0 ? parts.join(" · ") : "empty dir";
		}

		const stat = statSync(fsPath);
		const sizeLabel = formatBytes(stat.size);
		if (stat.size > 0 && stat.size <= MAX_LINE_SCAN_BYTES) {
			const buf = readFileSync(fsPath);
			// Skip binary files (NUL byte in first 4KB)
			const probeLen = Math.min(buf.length, 4096);
			let isBinary = false;
			for (let i = 0; i < probeLen; i++) {
				if (buf[i] === 0) {
					isBinary = true;
					break;
				}
			}
			if (!isBinary) {
				let lines = 1;
				for (let i = 0; i < buf.length; i++) {
					if (buf[i] === 10) lines += 1;
				}
				if (buf[buf.length - 1] === 10) lines = Math.max(1, lines - 1);
				return `${lines} ${lines === 1 ? "line" : "lines"} · ${sizeLabel}`;
			}
		}
		return sizeLabel;
	} catch {
		return kind === "dir" ? "dir" : "file";
	}
}

export class FileAttachmentStore {
	private readonly items = new Map<number, FileAttachment>();

	add(id: number, token: ParsedFileToken): FileAttachment {
		const idLen = String(id).length;
		const bareWidth = 9 + idLen;
		const minExtWidth = 17 + idLen;

		const rawBase = basename(token.fsPath) || token.displayPath;
		const baseName = token.kind === "dir" ? `${rawBase}/` : rawBase;
		const parentDir = dirname(token.fsPath);
		const parentBase = parentDir && parentDir !== token.fsPath ? basename(parentDir) : "";
		const grandDir = parentDir ? dirname(parentDir) : "";
		const grandBase = grandDir && grandDir !== parentDir ? basename(grandDir) : "";

		// Disambiguate when another active attachment shares the same basename
		const hasDupBase = [...this.items.values()].some(
			(other) => other.baseName === baseName && other.fsPath !== token.fsPath,
		);
		const hasDupParent =
			hasDupBase &&
			[...this.items.values()].some(
				(other) =>
					other.baseName === baseName &&
					other.parentName === parentBase &&
					other.fsPath !== token.fsPath,
			);

		const icon = token.kind === "dir" ? "≡" : "◇";
		let mainLabel = baseName;
		let subLabel = "";

		if (hasDupParent && grandBase && parentBase) {
			mainLabel = `${grandBase}/${parentBase}/${baseName}`;
		} else if (hasDupBase && parentBase) {
			mainLabel = `${parentBase}/${baseName}`;
		}

		// Check natural width: ` ◇ ${mainLabel} ` => visibleWidth(mainLabel) + 4
		const naturalW = visibleWidth(mainLabel) + 4;
		if (!hasDupBase && naturalW <= bareWidth) {
			// Fits compactly inside `[paste #N]` (10 cols for id < 10), e.g. ` ≡ skins/ `
		} else if (naturalW > bareWidth && naturalW < minExtWidth && parentBase) {
			// Falls in the 11..17 column gap: enrich with subtle ` · parent` context
			// instead of blank padding!
			const maxSubBudget = Math.max(0, MAX_PILL_WIDTH - naturalW - 3);
			if (maxSubBudget >= 2) {
				const shortParent = shortenMiddle(parentBase, Math.min(maxSubBudget, 10));
				subLabel = ` · ${shortParent}`;
			}
		}

		// Clamp overall label width to MAX_PILL_WIDTH
		const subW = visibleWidth(subLabel);
		const maxMainCols = Math.max(4, MAX_PILL_WIDTH - 4 - subW);
		if (visibleWidth(mainLabel) > maxMainCols) {
			mainLabel = shortenMiddle(mainLabel, maxMainCols);
		}

		const contentW = 2 + visibleWidth(mainLabel) + visibleWidth(subLabel); // `${icon} ` + main + sub
		const desiredPillW = contentW + 2; // 1 space padding left & right
		const { marker, width: markerWidth } = buildAtomicMarker(id, desiredPillW);

		// Distribute exact padding so visibleWidth(pill) === markerWidth (0 cursor drift!)
		const totalPad = Math.max(0, markerWidth - contentW);
		const leftSpaces = Math.floor(totalPad / 2);
		const rightSpaces = totalPad - leftSpaces;

		const attachment: FileAttachment = {
			id,
			rawToken: token.rawToken,
			fsPath: token.fsPath,
			kind: token.kind,
			displayPath: token.displayPath,
			baseName,
			parentName: parentBase,
			metaLabel: inspectMetadata(token.fsPath, token.kind),
			marker,
			markerWidth,
			pillLeftPad: " ".repeat(leftSpaces),
			pillMain: `${icon} ${mainLabel}`,
			pillSub: subLabel,
			pillRightPad: " ".repeat(rightSpaces),
		};
		this.items.set(id, attachment);
		return attachment;
	}

	has(id: number): boolean {
		return this.items.has(id);
	}

	get(id: number): FileAttachment | undefined {
		return this.items.get(id);
	}

	clear(): void {
		this.items.clear();
	}

	activeInText(editorText: string): FileAttachment[] {
		if (this.items.size === 0 || !editorText.includes("[paste #")) return [];
		const seen = new Set<number>();
		const active: FileAttachment[] = [];
		for (const match of editorText.matchAll(PASTE_MARKER_SCAN_RE)) {
			const id = Number(match[1]);
			if (seen.has(id)) continue;
			const item = this.items.get(id);
			if (item) {
				seen.add(id);
				active.push(item);
			}
		}
		for (const id of this.items.keys()) {
			if (!seen.has(id)) this.items.delete(id);
		}
		return active;
	}

	/**
	 * Reconcile attachment IDs with Editor's `pastes` map after Backspace
	 * deletes an earlier paste marker and Pi renumbers higher IDs down by 1.
	 */
	reconcileWithPastes(pastes: Map<number, string>, editorText: string): void {
		if (this.items.size === 0 || pastes.size === 0) return;

		// Quick check: do all current items still match pastes[id] === item.rawToken?
		let needsSync = false;
		for (const [id, item] of this.items) {
			if (pastes.get(id) !== item.rawToken) {
				needsSync = true;
				break;
			}
		}
		if (!needsSync) return;

		// Map actual marker lengths currently in editorText by ID
		const markerLenById = new Map<number, number>();
		for (const match of editorText.matchAll(PASTE_MARKER_SCAN_RE)) {
			const id = Number(match[1]);
			if (!markerLenById.has(id)) markerLenById.set(id, match[0].length);
		}

		// Re-pair existing attachments by rawToken in ascending ID order
		const pool = new Map<string, FileAttachment[]>();
		for (const item of this.items.values()) {
			const arr = pool.get(item.rawToken) ?? [];
			arr.push(item);
			pool.set(item.rawToken, arr);
		}

		const next = new Map<number, FileAttachment>();
		const sortedIds = [...pastes.keys()].sort((a, b) => a - b);
		for (const id of sortedIds) {
			const raw = pastes.get(id);
			if (!raw) continue;
			const candidates = pool.get(raw);
			const item = candidates?.shift();
			if (!item) continue;

			const actualLen = markerLenById.get(id) ?? item.markerWidth;
			if (actualLen !== item.markerWidth) {
				// Adjust padding cleanly if ID crossed a digit boundary (e.g. #10 -> #9)
				const contentW = visibleWidth(item.pillMain) + visibleWidth(item.pillSub);
				const totalPad = Math.max(0, actualLen - contentW);
				const leftSpaces = Math.floor(totalPad / 2);
				const rightSpaces = totalPad - leftSpaces;
				item.markerWidth = actualLen;
				item.pillLeftPad = " ".repeat(leftSpaces);
				item.pillRightPad = " ".repeat(rightSpaces);
			}
			item.id = id;
			next.set(id, item);
		}

		this.items.clear();
		for (const [id, item] of next) {
			this.items.set(id, item);
		}
	}

	/**
	 * Detect which file/folder pill the editor cursor is currently on (or directly
	 * adjacent to at its trailing edge, ready for single-Backspace deletion).
	 * Reads directly from Editor's logical buffer state so it works identically
	 * with hardware bar cursors, block cursors, and reverse-video cursors.
	 */
	findCursorAttachmentId(lines: string[], cursorLine: number, cursorCol: number): number | undefined {
		if (this.items.size === 0) return undefined;
		const line = lines[cursorLine];
		if (!line || !line.includes("[paste #")) return undefined;

		let trailingEdgeId: number | undefined;
		for (const match of line.matchAll(PASTE_MARKER_SCAN_RE)) {
			const id = Number(match[1]);
			if (!this.items.has(id)) continue;
			const start = match.index ?? 0;
			const end = start + match[0].length;
			if (cursorCol >= start && cursorCol < end) {
				return id;
			}
			if (cursorCol === end) {
				trailingEdgeId = id;
			}
		}
		return trailingEdgeId;
	}

	/**
	 * Visually style file/dir `[paste #N ...]` markers into width-preserving
	 * semantic inline pills, highlighting `activeId` (whether focused via
	 * mouse hover, mouse click, or keyboard cursor), and returning exact column
	 * spans for mouse hit-testing.
	 */
	styleInlineMarkers(line: string, activeId?: number): StyleInlineResult {
		if (this.items.size === 0 || !line.includes("[paste #")) {
			return { line, spans: [] };
		}

		const fileBg = rgbBg([23, 39, 60]);
		const fileFg = rgbFg([130, 212, 255]);
		const fileSubFg = rgbFg([91, 130, 168]);
		const fileFocusBg = rgbBg([125, 207, 255]);

		const dirBg = rgbBg([43, 33, 22]);
		const dirFg = rgbFg([240, 190, 116]);
		const dirSubFg = rgbFg([158, 127, 82]);
		const dirFocusBg = rgbBg([224, 175, 104]);

		const focusFg = rgbFg([11, 14, 20]);
		const focusSubFg = rgbFg([28, 57, 82]);
		const reset = "\x1b[39m\x1b[49m";

		let focusedId: number | undefined;
		const spans: InlinePillSpan[] = [];
		const styled = line.replace(
			INLINE_MARKER_STYLE_RE,
			(
				full,
				revOn: string | undefined,
				rawMarker: string,
				idStr: string,
				_revOff: string | undefined,
				offset: number,
			) => {
				const id = Number(idStr);
				const item = this.items.get(id);
				if (!item || rawMarker.length !== item.markerWidth) return full;

				const startCol = visibleWidth(line.slice(0, offset));
				spans.push({ id, startCol, endCol: startCol + item.markerWidth });

				const cursorFocused = Boolean(revOn);
				if (cursorFocused) focusedId = id;
				const highlighted = cursorFocused || activeId === id;

				const isDir = item.kind === "dir";
				if (highlighted) {
					const bg = isDir ? dirFocusBg : fileFocusBg;
					const sub = item.pillSub ? `${focusSubFg}${item.pillSub}${focusFg}` : "";
					return `${bg}${focusFg}\x1b[1m${item.pillLeftPad}${item.pillMain}${sub}${item.pillRightPad}\x1b[22m${reset}`;
				}

				const bg = isDir ? dirBg : fileBg;
				const fg = isDir ? dirFg : fileFg;
				const subFg = isDir ? dirSubFg : fileSubFg;
				const sub = item.pillSub ? `${subFg}${item.pillSub}${fg}` : "";
				return `${bg}${fg}${item.pillLeftPad}${item.pillMain}${sub}${item.pillRightPad}${reset}`;
			},
		);

		return { line: styled, focusedId, spans };
	}

	/**
	 * Render the 1-line Micro Inspector strip for Proposal 3:
	 * - Focused mode (cursor on pill): full path + lines/size + delete hint
	 * - Summary mode (idle): compact count + path list
	 * Returns `null` when no file/folder references are active in the editor.
	 */
	renderInspectorLine(
		editorText: string,
		innerWidth: number,
		focusedId?: number,
	): string | null {
		const active = this.activeInText(editorText);
		if (active.length === 0) return null;

		const safeW = Math.max(20, innerWidth);
		const cyan = rgbFg([125, 207, 255]);
		const amber = rgbFg([224, 175, 104]);
		const teal = rgbFg([115, 218, 202]);
		const textFg = rgbFg([230, 237, 243]);
		const muted = rgbFg([139, 148, 158]);
		const dim = rgbFg([92, 102, 117]);
		const reset = "\x1b[39m";

		const focused = focusedId !== undefined ? this.items.get(focusedId) : undefined;
		if (focused) {
			const isDir = focused.kind === "dir";
			const accent = isDir ? amber : cyan;
			const icon = isDir ? "≡" : "◇";
			const rightRaw = focused.metaLabel;
			const rightStyled = `${muted}${focused.metaLabel}${reset}`;
			const rightW = visibleWidth(rightRaw);

			const prefixPlain = `▸ ${icon} `;
			const prefixStyled = `${accent}▸ ${icon}${reset} `;
			const pathBudget = Math.max(8, safeW - visibleWidth(prefixPlain) - rightW - 2);
			const clippedPath = truncateLeft(focused.displayPath, pathBudget);
			const leftStyled = `${prefixStyled}${textFg}${clippedPath}${reset}`;
			const leftW = visibleWidth(prefixPlain) + visibleWidth(clippedPath);
			const gap = Math.max(1, safeW - leftW - rightW);
			return truncateToWidth(`${leftStyled}${" ".repeat(gap)}${rightStyled}`, safeW, "…");
		}

		// Quiet summary mode — give full row width to the referenced paths
		const fileCount = active.filter((a) => a.kind === "file").length;
		const dirCount = active.filter((a) => a.kind === "dir").length;
		const counts: string[] = [];
		if (fileCount > 0) counts.push(`◇ ${fileCount} ${fileCount === 1 ? "file" : "files"}`);
		if (dirCount > 0) counts.push(`≡ ${dirCount} ${dirCount === 1 ? "dir" : "dirs"}`);
		const countStr = counts.join(" · ");

		const listBudget = Math.max(6, safeW - visibleWidth(countStr) - 3);
		const pathItems = active.map((a) => {
			const color = a.kind === "dir" ? amber : muted;
			return `${color}${a.displayPath}${reset}`;
		});
		const pathJoined = truncateToWidth(pathItems.join(` ${dim}·${reset} `), listBudget, "…");
		const leftStyled = `${teal}${countStr}${reset} ${dim}│${reset} ${pathJoined}`;
		return truncateToWidth(leftStyled, safeW, "…");
	}
}
