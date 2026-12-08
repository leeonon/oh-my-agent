import type { FrameStyle } from "../config.ts";
import { auroraDockSkin } from "./aurora-dock.ts";
import { railDeckSkin } from "./rail-deck.ts";
import type { FrameSkin } from "./types.ts";

const REGISTRY: Record<FrameStyle, FrameSkin> = {
	rail: railDeckSkin,
	dock: auroraDockSkin,
};

export function getFrameSkin(style: FrameStyle): FrameSkin {
	return REGISTRY[style] ?? railDeckSkin;
}

export type { EditorRenderContext, FrameMetricsSnapshot, FrameSkin, TurnStatusSnapshot } from "./types.ts";
