/**
 * Render the FrameEditor top border in the "Working" state against turnLive
 * statistics. Usage: node --experimental-strip-types scripts/preview-working.ts
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const jiti = require("/Users/ly/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti")(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": "/Users/ly/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
		"@earendil-works/pi-tui": "/Users/ly/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js",
	},
});

const { FrameEditor } = await jiti.import("../src/editor-frame.ts");
const { turnLive } = await jiti.import("../src/footer.ts");
const { visibleWidth } = await jiti.import("@earendil-works/pi-tui");

const accent = (s) => `\x1b[36m${s}\x1b[0m`;
const muted = (s) => `\x1b[2m${s}\x1b[0m`;
const borderColor = (s) => `\x1b[90m${s}\x1b[0m`;
const theme = { borderColor, selectList: {} };
const tui = { terminal: { rows: 30 }, requestRender() {} };

function renderState(label, width, model) {
	const editor = new FrameEditor(tui, theme, {}, { paddingX: 1, embedWorkingStatus: true });
	editor.modelProvider = () => model;
	editor.colorProvider = (token, text) => (token === "accent" ? accent(text) : token === "muted" ? muted(text) : text);
	const border = editor.renderTopBorder(width, 0);
	const plain = border.replace(/\x1b\[[0-9;]*m/g, "");
	const ok = visibleWidth(border) === width;
	console.log(`${ok ? "OK  " : "FAIL"} ${label} w=${width} → |${border}|`);
	if (!ok) console.log(`     plain=|${plain}| visible=${visibleWidth(border)} expect=${width}`);
	return ok;
}

let failures = 0;

// 1. Running with live tokens + model (target look from the screenshot).
turnLive.startedAt = Date.now() - 16_000;
turnLive.outputTokens = 100;
turnLive.liveTokens = 13;
failures += renderState("running+model", 60, "gpt-5.6-sol") ? 0 : 1;

// 2. Narrow: model dropped first.
failures += renderState("narrow-36 no-model", 36, "very-long-model-name") ? 0 : 1;
// 3. Ultra narrow: bare head only.
failures += renderState("narrow-16 bare", 16, "m") ? 0 : 1;
// 4. Extremely narrow: plain border fallback.
failures += renderState("narrow-8 plain", 8, "m") ? 0 : 1;
// 5. No model at all.
failures += renderState("running no-model", 60, undefined) ? 0 : 1;

// 6. Settled turn → stock border (no Working…).
turnLive.settledMs = 12_345;
const settledEditor = new FrameEditor(tui, theme, {}, { paddingX: 1, embedWorkingStatus: true });
const settledBorder = settledEditor.renderTopBorder(60, 0);
const settledPlain = settledBorder.replace(/\x1b\[[0-9;]*m/g, "");
const settledOk = !settledPlain.includes("Working") && visibleWidth(settledBorder) === 60;
console.log(`${settledOk ? "OK  " : "FAIL"} settled → stock border |${settledBorder}|`);
failures += settledOk ? 0 : 1;

// 7. Spinner advances across calls.
turnLive.settledMs = undefined;
const spinEditor = new FrameEditor(tui, theme, {}, { paddingX: 1, embedWorkingStatus: true });
const s1 = spinEditor.renderTopBorder(60, 0).replace(/\x1b\[[0-9;]*m/g, "");
const s2 = spinEditor.renderTopBorder(60, 0).replace(/\x1b\[[0-9;]*m/g, "");
const spinOk = s1 !== s2 && s1.includes("Working…") && s2.includes("Working…");
console.log(`${spinOk ? "OK  " : "FAIL"} spinner animates |${s1}| → |${s2}|`);
failures += spinOk ? 0 : 1;

// 8. Width assertion across many widths.
for (const w of [20, 24, 30, 40, 50, 70, 100]) {
	failures += renderState(`sweep-${w}`, w, "glm-5.3") ? 0 : 1;
}

console.log(failures === 0 ? "ALL-CHECKS-OK" : `FAILED: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
