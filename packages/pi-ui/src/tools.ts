import {
  closeActiveBatches,
  isBatchableTool,
  resetBatchRegistry,
} from "./batch.ts";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { renderBashCall, renderBashResult } from "./bash-box.ts";
import {
  renderEditBoxCall,
  renderEditBoxResult,
  renderWriteBoxCall,
  renderWriteBoxResult,
} from "./mutation-box.ts";
import { getConfig, loadConfig } from "./config.ts";
import { registerPiUiToolRenderer } from "./decorate.ts";
import { installProfiler } from "./profile.ts";
import { installThinking, registerThinkingEvents } from "./thinking.ts";
import { installHistory } from "./history.ts";
import { patchMarkdownPreview } from "./markdown-preview.ts";
import { installUserBubble } from "./user-bubble.ts";
import { renderGrepCall, renderGrepResult } from "./grep-view.ts";
import {
  renderFindCall,
  renderLsCall,
  renderReadCall,
} from "./tool-call.ts";
import { batchAwareResult } from "./tool-result.ts";

/** In `detailed` mode (Option C2), delegate straight to Pi's native tool
 *  renderers with `expanded: true`. */
function withDetailedCall<TDef extends ToolDefinition<any, any, any>>(
  nativeDef: TDef,
  piUiCall: NonNullable<TDef["renderCall"]>,
): NonNullable<TDef["renderCall"]> {
  return ((args: any, theme: any, context: any) => {
    if (getConfig().density === "detailed" && nativeDef.renderCall) {
      return nativeDef.renderCall(args, theme, { ...context, expanded: true });
    }
    return piUiCall(args, theme, context);
  }) as NonNullable<TDef["renderCall"]>;
}

function withDetailedResult<TDef extends ToolDefinition<any, any, any>>(
  nativeDef: TDef,
  piUiResult: NonNullable<TDef["renderResult"]>,
): NonNullable<TDef["renderResult"]> {
  return ((result: any, options: any, theme: any, context: any) => {
    if (getConfig().density === "detailed" && nativeDef.renderResult) {
      return nativeDef.renderResult(
        result,
        { ...options, expanded: true },
        theme,
        { ...context, expanded: true },
      );
    }
    return piUiResult(result, options, theme, context);
  }) as NonNullable<TDef["renderResult"]>;
}

export function registerToolRender(pi: ExtensionAPI): void {
  loadConfig();
  registerPiUiToolRenderer(pi);
  installUserBubble(pi);
  patchMarkdownPreview();
  installThinking();
  registerThinkingEvents(pi);
  installHistory(pi);
  installProfiler();

  pi.on("session_start", (_event: unknown, ctx: unknown) => {
    resetBatchRegistry();
  });
  pi.on("session_shutdown", () => resetBatchRegistry());
  pi.on("message_start", (event: { message?: { role?: string } }) => {
    const role = event.message?.role;
    if (role === "user" || role === "assistant") closeActiveBatches();
  });
  pi.on("tool_execution_start", (event: { toolName?: string }) => {
    if (!isBatchableTool(event.toolName ?? "")) closeActiveBatches();
  });

  const read = createReadToolDefinition(process.cwd());
  pi.registerTool({
    ...read,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return createReadToolDefinition(ctx.cwd).execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderShell: "self",
    renderCall: withDetailedCall(read, renderReadCall),
    renderResult: withDetailedResult(read, batchAwareResult("read")),
  });

  const ls = createLsToolDefinition(process.cwd());
  pi.registerTool({
    ...ls,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return createLsToolDefinition(ctx.cwd).execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderCall: withDetailedCall(ls, renderLsCall),
    renderResult: withDetailedResult(ls, batchAwareResult("ls")),
  });

  const find = createFindToolDefinition(process.cwd());
  pi.registerTool({
    ...find,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return createFindToolDefinition(ctx.cwd).execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderCall: withDetailedCall(find, renderFindCall),
    renderResult: withDetailedResult(find, batchAwareResult("find")),
  });

  const bash = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...bash,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return createBashToolDefinition(ctx.cwd).execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderShell: "self",
    renderCall: withDetailedCall(bash, renderBashCall),
    renderResult: withDetailedResult(bash, renderBashResult),
  });

  const edit = createEditToolDefinition(process.cwd());
  pi.registerTool({
    ...edit,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return createEditToolDefinition(ctx.cwd).execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderShell: "self",
    renderCall: withDetailedCall(edit, renderEditBoxCall),
    renderResult: withDetailedResult(edit, renderEditBoxResult),
  });

  const write = createWriteToolDefinition(process.cwd());
  pi.registerTool({
    ...write,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return createWriteToolDefinition(ctx.cwd).execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderShell: "self",
    renderCall: withDetailedCall(write, renderWriteBoxCall),
    renderResult: withDetailedResult(write, renderWriteBoxResult),
  });

  const grep = createGrepToolDefinition(process.cwd());
  pi.registerTool({
    ...grep,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return createGrepToolDefinition(ctx.cwd).execute(
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderShell: "self",
    renderCall: withDetailedCall(grep, renderGrepCall),
    renderResult: withDetailedResult(grep, renderGrepResult),
  });
}
