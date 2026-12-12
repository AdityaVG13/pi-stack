import { isObject, isFunction } from "./lib/decode.js";
import { registerDeferredTools } from "./lib/tools.js";
import { addAlwaysActive, blockedToolsCautionWarnings, loadConfig } from "./lib/config.js";
import { visibleSkills, isNativePromptOptions, projectPromptResources, optimizeSystemPrompt, normalizeSystemPromptText, projectSystemPrompt } from "./lib/context.js";
import { prioritizeContext, prioritizePayload, toolPriorityText, toolPriorityGuidance } from "./lib/routing.js";
import { createDeferredController } from "./lib/engine.js";
import { createDeferredCommand, deferredCommandCompletions } from "./lib/commands.js";

export { parseToolNames, parseSearchToolsParams, parseDeferredCommand } from "./lib/params.js";

function resolveSystemPromptOptions(event, ctx) {
  if (isObject(event?.systemPromptOptions)) return event.systemPromptOptions;

  try {
    const options = ctx?.getSystemPromptOptions?.();

    return isObject(options) ? options : {};
  } catch { return {}; } // Older hosts may not expose prompt resources this turn.
}

// Stable bytes for Anthropic tools/system cache: do NOT embed a changing
// deferred-tool count (MCP connect would rewrite the system prefix).
const DEFERRED_TOOLS_TEXT =
  "Some registered tools are deferred (schemas hidden). " +
  "Call search_tools with the capability you need; matching tools are promoted for this run. " +
  "Use promote_tools / list_capabilities only when those tools are in the active set.";

const DEFERRED_TOOLS_BLURB = "<deferred_tools>\n" + DEFERRED_TOOLS_TEXT + "\n</deferred_tools>";

export default function piDeferredContextEngine(pi) {
  const controller = createDeferredController(pi, loadConfig());
  let skills = [];
  let revision = 0;
  const asked = new Set();

  registerDeferredTools(pi, controller, () => skills);
  pi.registerCommand("deferred", {
    description: "Deferred context: status | audit | apply | reload | config | blocked | unblock",
    getArgumentCompletions: prefix => deferredCommandCompletions(prefix, controller),
    handler: createDeferredCommand(pi, controller),
  });

  pi.on("session_shutdown", () => {
    revision++;

    return controller.restoreCompaction();
  });
  pi.on("session_start", async (_event, ctx) => {
    revision++;
    asked.clear();
    await controller.clearSessionUnblocks();
    await controller.synchronize({ resetPromotions: true });

    for (const warning of blockedToolsCautionWarnings(controller.config)) ctx?.ui?.notify?.(warning, "warning");
  });
  pi.on("before_agent_start", async (event, ctx) => {
    const options = resolveSystemPromptOptions(event, ctx);

    if (!controller.config.enabled) {
      skills = visibleSkills(options.skills ?? []);

      return {};
    }

    // Pi owns the options and renders after hooks. OMP rolls back activation on
    // each attempt, so wait for its request boundary rather than retriggering it.
    if (isNativePromptOptions(event.systemPromptOptions)) {
      await controller.synchronize();
      const resources = projectPromptResources(options, controller.config);
      const sections = { ...options.sections };
      const priority = toolPriorityText(controller.config.toolPriority);
      delete sections.deferred_tools;
      delete sections.dce_tool_priority;

      if (controller.hasDeferred()) sections.deferred_tools = DEFERRED_TOOLS_TEXT;

      if (priority) sections.dce_tool_priority = priority;
      skills = resources.skills;
      Object.assign(options, { contextFiles: resources.contextFiles, skills: resources.promptSkills, sections });

      return {};
    }

    const prompt = normalizeSystemPromptText(event.systemPrompt);
    const optimized = optimizeSystemPrompt(prompt, options, controller.config);
    skills = optimized.skills;

    const blurb = [controller.hasDeferred() ? DEFERRED_TOOLS_BLURB : "", toolPriorityGuidance(controller.config.toolPriority)]
      .filter(Boolean).join("\n\n");

    return projectSystemPrompt(event.systemPrompt, prompt, optimized.systemPrompt, blurb);
  });

  function project(field, apply) {
    return async event => {
      if (!controller.config.enabled) return;
      const { priority, excludes } = await controller.prepareRequest();
      const value = apply(event[field], priority, excludes);

      if (value === event[field]) return;

      return field === "payload" ? value : { messages: value };
    };
  }

  const context = project("messages", prioritizeContext);
  pi.on("context", context);
  pi.on("context_with_system", context);
  pi.on("before_provider_request", project("payload", prioritizePayload));
  pi.on("tool_call", ({ toolName }) => {
    if (!controller.isNameBlocked(toolName)) return;

    return { block: true, reason: "DCE blocks this tool: " + toolName + ". Use /deferred unblock to change the policy." };
  });

  async function onAgentSettled(_event, ctx) {
    if (!controller.config.enabled) return;

    if (controller.config.promotionLifetime === "run") {
      await controller.synchronize({ resetPromotions: true });

      return;
    }

    if (ctx?.hasUI === false || !isFunction(ctx?.ui?.confirm)) return;
    const session = revision;
    await controller.synchronize();

    if (revision !== session || !controller.config.enabled) return;
    const candidates = controller.pinnable().filter(name => !asked.has(name));

    if (!candidates.length) return;

    for (const name of candidates) asked.add(name);

    try {
      const keep = await ctx.ui.confirm("Keep promoted tools?",
        "Promoted this session: " + candidates.join(", ") + ". Add to alwaysActive so future sessions start with them?");

      // The owner session, registry and block list can all change during the dialog.
      if (!keep || revision !== session || !controller.config.enabled) return;
      await controller.synchronize();

      if (revision !== session || !controller.config.enabled) return;
      const live = new Set(controller.pinnable());
      const names = candidates.filter(name => live.has(name));

      if (!names.length) return;
      const added = addAlwaysActive(names);
      await controller.setConfig(loadConfig(undefined, { strict: true }), { resetPromotions: false, clearSessionUnblocks: false });

      if (revision !== session) return;
      ctx.ui.notify(added.length ? "pinned alwaysActive: " + added.join(", ") : "already pinned: " + names.join(", "), "info");
    } catch (error) {
      if (revision === session) ctx.ui.notify("deferred keep-promotion failed: " + (error instanceof Error ? error.message : String(error)), "error");
    }
  }

  pi.on("agent_settled", onAgentSettled);
  pi.on("agent_end", (event, ctx) => {
    // OMP reports continuations explicitly. Pi can still be busy retrying at agent_end.
    if (event && Object.hasOwn(event, "willContinue") ? event.willContinue === true : isFunction(ctx?.isIdle) && !ctx.isIdle()) return;

    return onAgentSettled(event, ctx);
  });
}
