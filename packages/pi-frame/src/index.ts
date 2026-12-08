import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FrameEditor } from "./editor-frame.ts";
import {
	loadPiFrameConfig,
	normalizeRows,
	normalizeStyle,
	savePiFrameConfig,
	DEFAULT_CONFIG,
	type PiFrameConfig,
} from "./config.ts";
import {
	buildMetricsSnapshot,
	renderFooterRows,
	turnLive,
	sessionTotals,
	resetSessionTotals,
	invalidatePluginCount,
	freshTurn,
	statsPanel,
	type FooterCtx,
	type FooterData,
} from "./footer.ts";

function readConfiguredMcpNames(filePath: string): string[] {
	try {
		if (!existsSync(filePath)) return [];
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as { mcpServers?: unknown };
		if (!raw.mcpServers || typeof raw.mcpServers !== "object" || Array.isArray(raw.mcpServers)) {
			return [];
		}
		return Object.entries(raw.mcpServers as Record<string, { disabled?: boolean }>)
			.filter(([, cfg]) => !cfg?.disabled)
			.map(([name]) => name);
	} catch {
		return [];
	}
}

let cachedMcp: { cwd: string; checkedAt: number; count: number } | undefined;

function invalidateMcpCount(): void {
	cachedMcp = undefined;
}

function getMcpServerCount(pi: ExtensionAPI, cwd: string): number {
	const now = Date.now();
	if (cachedMcp && cachedMcp.cwd === cwd && now - cachedMcp.checkedAt < 5000) {
		return cachedMcp.count;
	}
	const names = new Set<string>();
	try {
		for (const server of pi.getMcpServers?.() ?? []) {
			if (server?.name) names.add(server.name);
		}
	} catch {}
	for (const name of readConfiguredMcpNames(join(homedir(), ".pi", "agent", "mcp.json"))) {
		names.add(name);
	}
	if (cwd) {
		for (const name of readConfiguredMcpNames(join(cwd, ".pi", "mcp.json"))) {
			names.add(name);
		}
	}
	try {
		for (const tool of pi.getAllTools?.() ?? []) {
			const match = /^mcp__([^_]+)__/.exec(tool.name);
			if (match?.[1]) names.add(match[1]);
		}
	} catch {}
	cachedMcp = { cwd, checkedAt: now, count: names.size };
	return names.size;
}

function toFooterCtx(ctx: ExtensionContext, pi: ExtensionAPI): FooterCtx {
	return {
		get cwd() {
			return ctx.cwd;
		},
		get model() {
			return ctx.model as FooterCtx["model"];
		},
		sessionManager: ctx.sessionManager as FooterCtx["sessionManager"],
		getContextUsage: () => ctx.getContextUsage(),
		getThinkingLevel: () => ctx.thinkingLevel ?? "off",
		getMcpCount: () => getMcpServerCount(pi, ctx.cwd),
	};
}

function installEditor(ctx: ExtensionContext, config: PiFrameConfig, pi: ExtensionAPI): void {
	const frameCtx = toFooterCtx(ctx, pi);
	ctx.ui.setEditorComponent((tui, theme, keybindings) => {
		footerTui = tui;
		const editor = new FrameEditor(tui, theme, keybindings, {
			paddingX: config.editor.paddingX,
			embedWorkingStatus: true,
		});
		editor.styleProvider = () => config.editor.style;
		editor.imagePreviewProvider = () => config.editor.imagePreview;
		editor.modelProvider = () => ctx.model?.id;
		editor.metricsProvider = () => buildMetricsSnapshot(frameCtx, lastFooterData);
		editor.colorProvider = (token, text) => {
			const activeTheme = (ctx.ui.theme ?? frameTheme) as FooterTheme | undefined;
			if (!activeTheme) return text;
			try {
				return activeTheme.fg(token, text);
			} catch {
				return text;
			}
		};
		return editor;
	});
}

function uninstallEditor(ctx: ExtensionContext): void {
	ctx.ui.setEditorComponent(undefined);
}

/** Minimal structural view of the full theme handed to footer factories. */
type FooterTheme = { fg: (token: string, text: string) => string };
/** Captured when the footer factory first renders; fallback for editor colorProvider. */
let frameTheme: FooterTheme | undefined;

let footerTui: { requestRender(force?: boolean): void } | undefined;
let lastFooterData: FooterData | undefined;

function installFooter(ctx: ExtensionContext, config: PiFrameConfig, pi: ExtensionAPI): void {
	const frameCtx = toFooterCtx(ctx, pi);
	ctx.ui.setFooter((tui, theme, footerData) => {
		footerTui = tui;
		lastFooterData = footerData;
		const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
		frameTheme = theme as unknown as FooterTheme;
		const fg = (token: string, text: string) =>
			theme.fg(token as Parameters<typeof theme.fg>[0], text);
		return {
			dispose: unsubscribe,
			invalidate() {},
			render(width: number): string[] {
				return renderFooterRows(
					config.footer.rows,
					width,
					frameCtx,
					footerData,
					fg,
					config.editor.style,
				);
			},
		};
	});
}

function uninstallFooter(ctx: ExtensionContext): void {
	ctx.ui.setFooter(undefined);
	lastFooterData = undefined;
}

function parseOnOff(arg: string | undefined): boolean | null {
	if (arg === "on" || arg === "true" || arg === "1") return true;
	if (arg === "off" || arg === "false" || arg === "0") return false;
	return null;
}

export default function (pi: ExtensionAPI) {
	let config: PiFrameConfig = loadPiFrameConfig();

	pi.registerCommand("frame", {
		description: "pi-frame: style rail|dock | image on|off | stats | reload | editor on|off | footer on|off",
		getArgumentCompletions(argumentPrefix) {
			const mark = (active: boolean) => (active ? " [当前]" : "");
			const all = [
				{
					value: "style rail",
					label: `style rail${mark(config.editor.style === "rail")}`,
					description: "方案二：左光轨极简输入台（与 pi-ui G3 气泡镜像对称）",
				},
				{
					value: "style dock",
					label: `style dock${mark(config.editor.style === "dock")}`,
					description: "方案一：一体化极光悬浮底座（24-bit 渐变圆角框）",
				},
				{
					value: "image on",
					label: `image on${mark(config.editor.imagePreview)}`,
					description: "开启图片行内芯片 + 顶部缩略图预览",
				},
				{
					value: "image off",
					label: `image off${mark(!config.editor.imagePreview)}`,
					description: "关闭图片芯片，保留原始路径文本",
				},
				{ value: "stats", label: "stats", description: "查看本轮与会话累计耗时/TTFT/TPS 统计" },
				{ value: "reload", label: "reload", description: "重新读取 ~/.config/pi/pi-frame.json" },
				{
					value: "editor on",
					label: `editor on${mark(config.editor.frame)}`,
					description: "开启自定义输入框皮肤",
				},
				{
					value: "editor off",
					label: `editor off${mark(!config.editor.frame)}`,
					description: "关闭自定义皮肤，恢复 Pi 原生输入框",
				},
				{
					value: "footer on",
					label: `footer on${mark(config.footer.enabled)}`,
					description: "开启自定义底部状态栏",
				},
				{
					value: "footer off",
					label: `footer off${mark(!config.footer.enabled)}`,
					description: "关闭自定义状态栏，恢复 Pi 原生 footer",
				},
				{ value: "rows ", label: "rows <json>", description: "修改 footer 模块布局 JSON" },
			];
			const prefix = argumentPrefix.trim().toLowerCase();
			if (!prefix) return all;
			const matched = all.filter(
				(item) =>
					item.value.toLowerCase().includes(prefix) ||
					item.description.toLowerCase().includes(prefix),
			);
			return matched.length > 0 ? matched : null;
		},
		handler: async (args, ctx) => {
			const [verb, ...rest] = args.trim().split(/\s+/);

			switch (verb) {
				case undefined:
				case "": {
					ctx.ui.notify(
						`pi-frame style:${config.editor.style} image:${config.editor.imagePreview ? "on" : "off"} editor:${
							config.editor.frame ? "on" : "off"
						} footer:${config.footer.enabled ? "on" : "off"} config:~/.config/pi/pi-frame.json`,
						"info",
					);
					return;
				}
				case "style": {
					const next = normalizeStyle(rest[0]);
					if (!next) {
						ctx.ui.notify("usage: /frame style rail|dock", "warning");
						return;
					}
					config.editor.style = next;
					savePiFrameConfig(config);
					footerTui?.requestRender(true);
					ctx.ui.notify(`pi-frame style: ${next} (saved)`, "info");
					return;
				}
				case "image": {
					const value = parseOnOff(rest[0]);
					if (value === null) {
						ctx.ui.notify("usage: /frame image on|off", "warning");
						return;
					}
					config.editor.imagePreview = value;
					savePiFrameConfig(config);
					footerTui?.requestRender(true);
					ctx.ui.notify(`pi-frame image preview: ${value ? "on" : "off"} (saved)`, "info");
					return;
				}
				case "reload": {
					config = loadPiFrameConfig();
					invalidatePluginCount();
					invalidateMcpCount();
					if (config.editor.frame) installEditor(ctx, config, pi);
					else uninstallEditor(ctx);
					if (config.footer.enabled) installFooter(ctx, config, pi);
					else uninstallFooter(ctx);
					footerTui?.requestRender(true);
					ctx.ui.notify("pi-frame config reloaded", "info");
					return;
				}
				case "editor": {
					const value = parseOnOff(rest[0]);
					if (value === null) {
						ctx.ui.notify("usage: /frame editor on|off", "warning");
						return;
					}
					config.editor.frame = value;
					savePiFrameConfig(config);
					if (value) installEditor(ctx, config, pi);
					else uninstallEditor(ctx);
					ctx.ui.notify(`pi-frame editor ${value ? "enabled" : "disabled"} (saved)`, "info");
					return;
				}
				case "footer": {
					const value = parseOnOff(rest[0]);
					if (value === null) {
						ctx.ui.notify("usage: /frame footer on|off", "warning");
						return;
					}
					config.footer.enabled = value;
					savePiFrameConfig(config);
					if (value) installFooter(ctx, config, pi);
					else uninstallFooter(ctx);
					ctx.ui.notify(`pi-frame footer ${value ? "enabled" : "disabled"} (saved)`, "info");
					return;
				}
				case "stats": {
					const fg = (token: string, text: string) => {
						try {
							return ctx.ui.theme.fg(token as Parameters<typeof ctx.ui.theme.fg>[0], text);
						} catch {
							return text;
						}
					};
					ctx.ui.notify(statsPanel(fg), "info");
					return;
				}
				case "rows": {
					const json = args.trim().slice("rows".length).trim();
					try {
						const rows = normalizeRows(JSON.parse(json));
						if (!rows) throw new Error("no valid rows");
						config.footer.rows = rows;
						savePiFrameConfig(config);
						footerTui?.requestRender();
						ctx.ui.notify(`pi-frame rows: ${JSON.stringify(rows)}`, "info");
					} catch (error) {
						ctx.ui.notify(
							`invalid rows: ${error instanceof Error ? error.message : String(error)}`,
							"error",
						);
					}
					return;
				}
				default:
					ctx.ui.notify(
						"usage: /frame [style rail|dock | image on|off | stats | reload | editor on|off | footer on|off | rows <json>]",
						"warning",
					);
			}
		},
	});

	pi.on("session_start", (_event, ctx) => {
		stopTick();
		invalidatePluginCount();
		invalidateMcpCount();
		if (config.editor.frame) installEditor(ctx, config, pi);
		if (config.footer.enabled) installFooter(ctx, config, pi);
		// Module-level singletons must not leak across /new or session switches.
		resetSessionTotals();
		Object.assign(turnLive, freshTurn());
		turnStartedAt = 0;
	});

	// _prepareRun failures never emit agent_settled: without this the tick
	// interval would leak and the footer would stay "running" forever.
	pi.on("session_shutdown", () => {
		stopTick();
		turnStartedAt = 0;
	});

	// ⏱ current-turn stats. ONE turn = before_agent_start → agent_settled
	// (agent_start/end re-fire per internal LLM request — using them would
	// reset the clock on every tool call). Tick 1000ms while running.
	let tick: ReturnType<typeof setInterval> | undefined;
	let turnStartedAt = 0;
	let stepStartedAt = 0;
	let firstDeltaAt = 0;

	const stopTick = () => {
		if (tick) {
			clearInterval(tick);
			tick = undefined;
		}
	};

	pi.on("before_agent_start", () => {
		turnStartedAt = Date.now();
		Object.assign(turnLive, freshTurn(), { startedAt: turnStartedAt });
		stepStartedAt = 0;
		firstDeltaAt = 0;
		stopTick();
		// 1s tick: the footer row is redrawn as a whole on every change, so a
		// faster tick reads as flicker. Whole-second display needs no more.
		tick = setInterval(() => footerTui?.requestRender(), 1000);
		if (typeof tick === "object" && tick && "unref" in tick) {
			(tick as { unref: () => void }).unref();
		}
	});

	// TTFT / model-time origin = turn_start (fired per LLM request, BEFORE the
	// request goes out). message_start is not a TTFT origin: pi-ai emits the
	// stream "start" as soon as response headers arrive, near-simultaneous
	// with the first delta on fast providers. turn_start also includes local
	// per-step prep (context assembly) — reported TTFT is user-perceived.
	pi.on("turn_start", () => {
		stepStartedAt = Date.now();
		firstDeltaAt = 0;
		// Waiting for this step's first token: drop the stale reading so the
		// footer shows "TTFT …". Semantics = LAST step's TTFT: a step aborted
		// before its first token leaves no reading (we do NOT backfill the
		// previous step's value; per-turn averages are unaffected).
		turnLive.ttftLastMs = undefined;
		turnLive.liveTokens = 0;
	});

	pi.on("message_update", (event) => {
		if (!stepStartedAt) return;
		const type = String((event.assistantMessageEvent as { type?: string })?.type ?? "");
		if (type.endsWith("_delta") && !firstDeltaAt) {
			firstDeltaAt = Date.now();
			const ttft = firstDeltaAt - stepStartedAt;
			turnLive.ttftLastMs = ttft;
			turnLive.ttftSumMs += ttft;
			turnLive.ttftSamples += 1;
		}
		// Live token count for the Working indicator. Anthropic reports
		// cumulative output_tokens on message_delta (real-time); OpenAI-style
		// providers only report usage at the end, so it steps up per message_end.
		const message = event.message as { role?: string; usage?: { output?: number } };
		if (message.role === "assistant" && typeof message.usage?.output === "number") {
			turnLive.liveTokens = message.usage.output;
		}
	});

	pi.on("message_end", (event) => {
		const message = event.message as { role?: string; usage?: { output?: number } };
		if (message.role !== "assistant") return;
		if (stepStartedAt) {
			turnLive.modelMs += Date.now() - stepStartedAt;
			if (firstDeltaAt) {
				turnLive.streamMs += Math.max(0, Date.now() - firstDeltaAt);
			}
			stepStartedAt = 0;
		}
		turnLive.outputTokens += message.usage?.output ?? 0;
		turnLive.liveTokens = 0;
	});

	pi.on("tool_execution_end", (event) => {
		// Nested calls (codemode ctx.executeTool) are already included in the
		// parent tool's durationMs — counting both would inflate toolMs.
		if (event.parentToolCallId) return;
		turnLive.toolMs += event.durationMs ?? 0;
	});

	pi.on("turn_end", () => {
		turnLive.steps += 1;
	});

	pi.on("agent_settled", (event) => {
		stopTick();
		if (!turnStartedAt) return;
		const wallMs = Math.max(0, Date.now() - turnStartedAt);
		turnStartedAt = 0;

		// Freeze the live turn, roll it into session totals. Clearing
		// startedAt matters: segmentText treats startedAt!==undefined as
		// "running" and would keep recomputing Date.now()-startedAt forever.
		turnLive.startedAt = undefined;
		turnLive.settledMs = wallMs;
		turnLive.aborted = Boolean((event as { aborted?: boolean }).aborted);
		const totals = sessionTotals;
		totals.turns += 1;
		totals.steps += turnLive.steps;
		totals.wallMs += wallMs;
		totals.modelMs += turnLive.modelMs;
		totals.toolMs += turnLive.toolMs;
		totals.streamMs += turnLive.streamMs;
		totals.ttftSumMs += turnLive.ttftSumMs;
		totals.ttftSamples += turnLive.ttftSamples;
		totals.outputTokens += turnLive.outputTokens;
		footerTui?.requestRender();
	});
}

export { DEFAULT_CONFIG };
