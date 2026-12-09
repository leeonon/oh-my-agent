// Image attachment manager for FrameEditor (Hybrid I1 + I3):
// - Detects dragged/pasted local image file paths (handling shell escapes,
//   quotes, file:// URLs, and multi-file drops).
// - Stores the original path in Pi Editor's native `pastes` map so `[paste #N]`
//   remains 100% atomic for cursor movement, single-Backspace deletion, and
//   in-place path expansion on submit.
// - Visually styles `[paste #N]` inline as a width-preserving mauve chip
//   (`[◈ Img #N]`) so hardware cursor alignment stays pixel-exact.
// - Renders a horizontal side-by-side thumbnail card tray INSIDE the editor
//   frame (matching Fig 3 prototype):
//     [thumb 6×2]  #1 CleanShot…14.png     [thumb 6×2]  #2 banner.png
//                  1920×1080 · 453KB                    1440×900 · 164KB

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	allocateImageId,
	getCapabilities,
	getImageDimensions,
	renderImage,
	truncateToWidth,
	visibleWidth,
	type ImageDimensions,
} from "@earendil-works/pi-tui";
import { rgbBg, rgbFg } from "./ansi.ts";

const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

const MAX_THUMB_BYTES = 10 * 1024 * 1024;
const THUMB_COLS = 6;
const THUMB_ROWS = 2;
const CARD_MIN_WIDTH = 28;
const CARD_GAP = 2;

export interface ParsedImageToken {
	rawToken: string;
	fsPath: string;
	mimeType: string;
}

export interface ImageAttachment {
	id: number;
	rawToken: string;
	fsPath: string;
	shortName: string;
	sizeLabel: string;
	dimLabel: string;
	mimeType: string;
	base64?: string;
	dimensions?: ImageDimensions;
	kittyId?: number;
	kittySeq?: string;
}

export function expandHomePath(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

export function unescapeShellPath(token: string): string {
	const trimmed = token.trim();
	if (
		(trimmed.startsWith("'") && trimmed.endsWith("'")) ||
		(trimmed.startsWith('"') && trimmed.endsWith('"'))
	) {
		return trimmed.slice(1, -1);
	}
	if (trimmed.startsWith("file://")) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			return trimmed;
		}
	}
	return trimmed.replace(/\\(.)/g, "$1");
}

export function splitPathTokens(input: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (quote) {
			cur += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			cur += ch + input[i + 1]!;
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (cur.length > 0) {
				tokens.push(cur);
				cur = "";
			}
			continue;
		}
		cur += ch;
	}
	if (cur.length > 0) tokens.push(cur);
	return tokens;
}

export function parseSingleImagePath(rawToken: string, resolvedPath?: string): ParsedImageToken | null {
	const fsPath = expandHomePath(resolvedPath ?? unescapeShellPath(rawToken));
	const ext = extname(fsPath).toLowerCase();
	const mimeType = IMAGE_MIME[ext];
	if (!mimeType) return null;
	try {
		if (!existsSync(fsPath)) return null;
		const stat = statSync(fsPath);
		if (!stat.isFile()) return null;
	} catch {
		return null;
	}
	return { rawToken, fsPath, mimeType };
}

export function extractDroppedImagePaths(pastedText: string): ParsedImageToken[] {
	const trimmed = pastedText.trim();
	if (!trimmed) return [];
	const tokens = splitPathTokens(trimmed);
	if (tokens.length === 0 || tokens.length > 12) return [];

	const parsed: ParsedImageToken[] = [];
	for (const rawToken of tokens) {
		const rawPath = unescapeShellPath(rawToken);
		if (!rawPath.startsWith("/") && !rawPath.startsWith("~/")) return [];
		const img = parseSingleImagePath(rawToken, rawPath);
		if (!img) return [];
		parsed.push(img);
	}
	return parsed;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function shortenFileName(name: string, max = 18): string {
	if (name.length <= max) return name;
	const ext = extname(name);
	const stem = name.slice(0, name.length - ext.length);
	const keepHead = Math.max(3, Math.floor((max - ext.length - 1) * 0.45));
	const keepTail = Math.max(3, max - ext.length - 1 - keepHead);
	return `${stem.slice(0, keepHead)}…${stem.slice(-keepTail)}${ext}`;
}

export class ImageAttachmentStore {
	private readonly items = new Map<number, ImageAttachment>();

	add(id: number, token: ParsedImageToken): ImageAttachment {
		let sizeLabel = "";
		let dimLabel = "";
		let base64: string | undefined;
		let dimensions: ImageDimensions | undefined;
		let kittyId: number | undefined;
		let kittySeq: string | undefined;

		try {
			const stat = statSync(token.fsPath);
			sizeLabel = formatBytes(stat.size);
			if (stat.size > 0 && stat.size <= MAX_THUMB_BYTES) {
				base64 = readFileSync(token.fsPath).toString("base64");
				dimensions = getImageDimensions(base64, token.mimeType) ?? undefined;
				if (dimensions) {
					dimLabel = `${dimensions.widthPx}×${dimensions.heightPx}`;
				}
				const caps = getCapabilities();
				// Kitty C=1 draws inline at current cursor column without moving cursor,
				// enabling true horizontal side-by-side thumbnail cards!
				if (caps.images === "kitty" && token.mimeType === "image/png") {
					kittyId = allocateImageId();
					const rendered = renderImage(
						base64,
						dimensions ?? { widthPx: 800, heightPx: 600 },
						{
							maxWidthCells: THUMB_COLS,
							maxHeightCells: THUMB_ROWS,
							imageId: kittyId,
							moveCursor: false,
						},
					);
					if (rendered?.sequence) {
						kittySeq = rendered.sequence;
					}
				}
			}
		} catch {
			// Non-fatal; falls back cleanly to metadata chip
		}

		const attachment: ImageAttachment = {
			id,
			rawToken: token.rawToken,
			fsPath: token.fsPath,
			shortName: shortenFileName(basename(token.fsPath)),
			sizeLabel,
			dimLabel,
			mimeType: token.mimeType,
			base64,
			dimensions,
			kittyId,
			kittySeq,
		};
		this.items.set(id, attachment);
		return attachment;
	}

	has(id: number): boolean {
		return this.items.has(id);
	}

	clear(): void {
		this.items.clear();
	}

	/** Reconcile IDs with Editor's `pastes` map after Backspace renumbers earlier markers. */
	reconcileWithPastes(pastes: Map<number, string>): void {
		if (this.items.size === 0 || pastes.size === 0) return;
		let needsSync = false;
		for (const [id, item] of this.items) {
			if (pastes.get(id) !== item.rawToken) {
				needsSync = true;
				break;
			}
		}
		if (!needsSync) return;

		const pool = new Map<string, ImageAttachment[]>();
		for (const item of this.items.values()) {
			const arr = pool.get(item.rawToken) ?? [];
			arr.push(item);
			pool.set(item.rawToken, arr);
		}
		const next = new Map<number, ImageAttachment>();
		for (const id of [...pastes.keys()].sort((a, b) => a - b)) {
			const raw = pastes.get(id);
			if (!raw) continue;
			const item = pool.get(raw)?.shift();
			if (!item) continue;
			item.id = id;
			next.set(id, item);
		}
		this.items.clear();
		for (const [id, item] of next) this.items.set(id, item);
	}

	activeInText(editorText: string): ImageAttachment[] {
		if (this.items.size === 0 || !editorText.includes("[paste #")) return [];
		const seen = new Set<number>();
		const active: ImageAttachment[] = [];
		for (const match of editorText.matchAll(/\[paste #(\d+)\]/g)) {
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
	 * Visually style `[paste #N]` tokens that belong to image attachments while
	 * preserving exact visible column width (`[paste #N]` → `[◈ Img #N]`).
	 */
	styleInlineMarkers(line: string): string {
		if (this.items.size === 0 || !line.includes("[paste #")) return line;
		const chipBg = rgbBg([38, 28, 58]);
		const chipFg = rgbFg([187, 154, 247]);
		const focusBg = rgbBg([187, 154, 247]);
		const focusFg = rgbFg([11, 14, 20]);
		return line.replace(
			/(\x1b\[7m)?\[paste #(\d+)\](\x1b\[0m)?/g,
			(full, revOn: string | undefined, idStr: string) => {
				const id = Number(idStr);
				if (!this.items.has(id)) return full;
				if (revOn) {
					return `${focusBg}${focusFg}\x1b[1m[◈ Img #${idStr}]\x1b[22m\x1b[39m\x1b[49m`;
				}
				return `${chipBg}${chipFg}[◈ Img #${idStr}]\x1b[39m\x1b[49m`;
			},
		);
	}

	/**
	 * Render horizontal side-by-side image thumbnail cards intended to live
	 * INSIDE the editor frame above the input divider.
	 */
	renderTrayLines(editorText: string, innerWidth: number): string[] {
		const active = this.activeInText(editorText);
		if (active.length === 0) return [];

		const safeW = Math.max(20, innerWidth);
		const accent = rgbFg([122, 162, 247]);
		const mauve = rgbFg([187, 154, 247]);
		const textFg = rgbFg([230, 237, 243]);
		const dim = rgbFg([115, 126, 145]);
		const reset = "\x1b[39m";

		const hasAnyKitty = active.some((a) => Boolean(a.kittySeq));
		if (!hasAnyKitty) {
			// Fallback when Kitty graphics are unavailable: compact horizontal chip bar
			const chips = active.map((item) => {
				const meta = [item.dimLabel, item.sizeLabel].filter(Boolean).join(" · ");
				return `${mauve}◈ ${accent}#${item.id} ${textFg}${item.shortName}${meta ? ` ${dim}${meta}` : ""}${reset}`;
			});
			return [truncateToWidth(chips.join("   "), safeW, "…")];
		}

		// True horizontal side-by-side 2-row cards with inline Kitty thumbnails!
		const colsPerRow = Math.max(1, Math.floor((safeW + CARD_GAP) / (CARD_MIN_WIDTH + CARD_GAP)));
		const cardWidth = Math.min(
			34,
			Math.floor((safeW - CARD_GAP * (colsPerRow - 1)) / colsPerRow),
		);
		const labelWidth = Math.max(8, cardWidth - THUMB_COLS - 1);
		const out: string[] = [];

		for (let offset = 0; offset < active.length; offset += colsPerRow) {
			const batch = active.slice(offset, offset + colsPerRow);
			let row0 = "";
			let row1 = "";

			for (let j = 0; j < batch.length; j++) {
				const item = batch[j]!;
				const sep = j > 0 ? " ".repeat(CARD_GAP) : "";

				const titleText = truncateToWidth(`#${item.id} ${item.shortName}`, labelWidth, "…");
				const titleStyled = `${accent}#${item.id}${reset} ${textFg}${truncateToWidth(item.shortName, Math.max(4, labelWidth - String(item.id).length - 2), "…")}${reset}`;
				const titlePad = " ".repeat(Math.max(0, labelWidth - visibleWidth(titleText)));

				const metaRaw = [item.dimLabel, item.sizeLabel].filter(Boolean).join(" · ") || "image";
				const metaCut = truncateToWidth(metaRaw, labelWidth, "…");
				const metaStyled = `${dim}${metaCut}${reset}`;
				const metaPad = " ".repeat(Math.max(0, labelWidth - visibleWidth(metaCut)));

				// Row 0: Kitty C=1 sequence draws 6×2 thumbnail at this exact column without moving cursor,
				// then 6 spaces advance past the thumbnail to the right-side title text.
				const thumbTop = item.kittySeq
					? `${item.kittySeq}${" ".repeat(THUMB_COLS)}`
					: `${mauve}  ◈   ${reset}`;
				const thumbBot = " ".repeat(THUMB_COLS);

				row0 += `${sep}${thumbTop} ${titleStyled}${titlePad}`;
				row1 += `${sep}${thumbBot} ${metaStyled}${metaPad}`;
			}

			out.push(row0, row1);
		}
		return out;
	}
}
