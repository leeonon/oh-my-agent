import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * /copy-session — copy the current session's file path and ID to the clipboard:
 *
 *   File:
 *   /Users/…/sessions/<dir>/<timestamp>_<uuid>.jsonl
 *   ID: <uuid>
 *
 * A fresh session has no file until its first message lands.
 */
export default function (pi: ExtensionAPI): void {
	pi.registerCommand("copy-session", {
		description: "Copy current session file path + ID to clipboard",
		handler: async (_args, ctx) => {
			const file = ctx.sessionManager.getSessionFile();
			const id = ctx.sessionManager.getSessionId();
			const text = `File:\n${file ?? "(no session file yet — appears after the first message)"}\nID: ${id}`;

			const copiers: Array<[string, ...string[]]> =
				process.platform === "darwin"
					? [["pbcopy"]]
					: process.platform === "win32"
						? [["clip"]]
						: [["wl-copy"], ["xclip", "-selection", "clipboard"]];
			let ok = false;
			for (const [cmd, ...args] of copiers) {
				const result = spawnSync(cmd, args, { input: text });
				if (result.status === 0) {
					ok = true;
					break;
				}
			}
			if (!ok) {
				ctx.ui.notify("copy-session: no clipboard tool found (pbcopy/clip/wl-copy/xclip)", "error");
				return;
			}
			ctx.ui.notify(`Copied session info${file ? "" : " (file pending first message)"}`, "info");
		},
	});
}
