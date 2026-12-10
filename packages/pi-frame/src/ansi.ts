/**
 * Minimal ANSI + 24-bit TrueColor helpers shared by all pi-frame skins.
 */

const ANSI_SEQ = /\x1b(?:\[[0-9;:?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** Remove all ANSI escape sequences (CSI, OSC, and pi-tui's APC cursor marker). */
export function stripAnsi(s: string): string {
	return s.replace(ANSI_SEQ, "");
}

/* ------------------------------------------------------------------ */
/* 24-bit TrueColor RGB interpolation                                  */
/* ------------------------------------------------------------------ */

export type RGB = readonly [number, number, number];

function lerp(a: number, b: number, t: number): number {
	return Math.round(a + (b - a) * t);
}

export function sample3Stop(stops: readonly [RGB, RGB, RGB], t: number): RGB {
	const clamped = Math.max(0, Math.min(1, t));
	const [c0, c1, c2] = stops;
	if (clamped <= 0.5) {
		const u = clamped * 2;
		return [lerp(c0[0], c1[0], u), lerp(c0[1], c1[1], u), lerp(c0[2], c1[2], u)];
	}
	const u = (clamped - 0.5) * 2;
	return [lerp(c1[0], c2[0], u), lerp(c1[1], c2[1], u), lerp(c1[2], c2[2], u)];
}

export function rgbFg(c: RGB): string {
	return `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;
}

export function rgbBg(c: RGB): string {
	return `\x1b[48;2;${c[0]};${c[1]};${c[2]}m`;
}

/** Paint a horizontal plain string with a 3-stop foreground gradient. */
export function gradientFg(
	text: string,
	stops: readonly [RGB, RGB, RGB],
	offset = 0,
	totalSpan?: number,
	phase = 0,
): string {
	const chars = Array.from(text);
	if (chars.length === 0) return "";
	const denom = Math.max(1, (totalSpan ?? chars.length) - 1);
	let lastKey = "";
	let out = "";
	for (let i = 0; i < chars.length; i++) {
		const rawT = (offset + i) / denom + phase;
		// Ping-pong wrap for smooth animated flow when phase > 0
		const mod = ((rawT % 2) + 2) % 2;
		const t = mod <= 1 ? mod : 2 - mod;
		const c = sample3Stop(stops, t);
		const key = `${c[0]},${c[1]},${c[2]}`;
		if (key !== lastKey) {
			out += rgbFg(c);
			lastKey = key;
		}
		out += chars[i];
	}
	return `${out}\x1b[39m`;
}

const HORIZON_EDGE: RGB = [15, 19, 30];
const HORIZON_IDLE_PEAK: readonly [RGB, RGB, RGB] = [
	[68, 96, 152],
	[112, 188, 232],
	[128, 102, 186],
];
const HORIZON_RUN_PEAK: readonly [RGB, RGB, RGB] = [
	[76, 88, 156],
	[115, 210, 198],
	[178, 144, 240],
];

/**
 * Render a 1-row 24-bit fade-in/fade-out horizon line (`─`) that cleanly separates
 * scrollable chat messages above from the pinned composer dock below.
 */
export function renderHorizonLine(width: number, running = false): string {
	if (width < 6) return "";
	const margin = width >= 24 ? 2 : 1;
	const span = Math.max(2, width - margin * 2);
	const stops = running ? HORIZON_RUN_PEAK : HORIZON_IDLE_PEAK;
	const denom = Math.max(1, span - 1);

	let lastKey = "";
	let line = " ".repeat(margin);
	for (let i = 0; i < span; i++) {
		const t = i / denom;
		// Smooth bell envelope: fades softly into terminal dark at both ends
		const fade = Math.pow(Math.sin(Math.PI * t), 1.35);
		const peak = sample3Stop(stops, t);
		const c: RGB = [
			lerp(HORIZON_EDGE[0], peak[0], fade),
			lerp(HORIZON_EDGE[1], peak[1], fade),
			lerp(HORIZON_EDGE[2], peak[2], fade),
		];
		const key = `${c[0]},${c[1]},${c[2]}`;
		if (key !== lastKey) {
			line += rgbFg(c);
			lastKey = key;
		}
		line += "─";
	}
	return `${line}\x1b[39m`;
}
