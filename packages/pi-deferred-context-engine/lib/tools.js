import { Type } from "typebox";
import { isObject, isString } from "./decode.js";
import { descriptionPreview, filterRows, rankCapabilities } from "./catalog.js";
import { deferredRenderer } from "./render.js";
import { effectivePolicy, partitionSkills, readSkill } from "./context.js";
import { SEARCH_KIND_VALUES, SEARCH_LIMIT_HARD_CAP, LIST_CAPABILITY_STATES, parseToolNames, parseSearchToolsParams } from "./params.js";

function result(text, details) { return { content: [{ type: "text", text }], details }; }

function invalidParams(error) { return { ...result(error, { error }), isError: true }; }

function skillRows(skills, config) {
  const { promptSkills } = partitionSkills(skills, effectivePolicy(config));
  const active = new Set(promptSkills.map(skill => skill.name));

  return skills.map((skill) => ({
    kind: "skill",
    name: skill.name,
    state: active.has(skill.name) ? "active" : "deferred",
    description: descriptionPreview(skill.description, 120),
  }));
}

function promotionSection(promotion) {
  if (promotion.rejected?.length) {
    return "Host rejected activation: " + promotion.rejected.join(", ") +
      (promotion.added.length ? " | Promoted: " + promotion.added.join(", ") : "");
  }

  if (promotion.added.length > 0) return "Promoted tools: " + promotion.added.join(", ");

  if (promotion.already.length > 0) return "Matching tools already active: " + promotion.already.join(", ");

  return promotion.blocked?.length
    ? "Matched tools are blocked by deferred-tools.json: " + promotion.blocked.join(", ") + " (human: /deferred unblock " + promotion.blocked.join(" ") + ")"
    : "";
}

function skillSection(skill, maxBytes) {
  if (!skill) return { text: "", loadedSkill: null };
  const { name, filePath } = skill;

  try {
    const content = readSkill(skill, maxBytes);

    return {
      text: "Loaded skill " + name + " from " + filePath + ":\n\n" + content,
      loadedSkill: { name, filePath, bytes: Buffer.byteLength(content) },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return { text: "Matched skill " + name + " but failed to load: " + message, loadedSkill: null };
  }
}

export function registerDeferredTools(pi, controller, getSkills) {
  pi.registerTool({
    name: "list_capabilities",
    ...deferredRenderer("list_capabilities"),
    label: "List capabilities",
    description: "Compact index of registered tools and skills, including active or deferred state.",
    parameters: Type.Object({
      filter: Type.Optional(Type.String({ description: "Optional substring filter on name or description" })),
      state: Type.Optional(Type.Union(
        LIST_CAPABILITY_STATES.map((s) => Type.Literal(s)),
      )),
      kind: Type.Optional(Type.Union(SEARCH_KIND_VALUES.map((k) => Type.Literal(k)))),
    }),
    async execute(_id, params) {
      if (params == null) params = {};
      else if (!isObject(params) || Array.isArray(params)) return invalidParams("list_capabilities params must be an object");

      if (params.filter !== undefined && !isString(params.filter)) return invalidParams("filter must be a string");

      const skills = params.kind === "tool" ? [] : filterRows(skillRows(getSkills(), controller.config), params);
      const rows = params.kind === "skill" ? skills : skills.concat(controller.catalog(params));

      const body = rows.map((row) =>
        row.state.padEnd(10) + " " + row.kind.padEnd(5) + " " + row.name +
        (row.exposure ? " [" + row.exposure + "; nested=" + row.callable + "]" : "") + "  -- " + row.description,
      ).join("\n");

      return result("Capabilities (" + rows.length + ")\n" + (body || "(none)"), { count: rows.length, rows });
    },
  });

  pi.registerTool({
    name: "search_tools",
    ...deferredRenderer("search_tools"),
    exposure: "model-only",
    prepareLoadout: controller.prepareLoadout,
    label: "Search capabilities",
    description: "Search deferred tools or skills by task intent. Promotes matching tools and loads the best matching skill on demand.",
    promptSnippet: "Search deferred tools and skills when the active set cannot perform the task",
    promptGuidelines: [
      "Use search_tools when the task needs a capability or workflow absent from the active tool list.",
      "Describe the needed capability; do not guess tool or skill names.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Capability, workflow, or task keywords" }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: SEARCH_LIMIT_HARD_CAP })),
      kind: Type.Optional(Type.Union(SEARCH_KIND_VALUES.map((k) => Type.Literal(k)))),
    }),
    async execute(_id, params) {
      const parsed = parseSearchToolsParams(params, controller.config);

      if (!parsed.ok) return invalidParams(parsed.error);
      const { query, limit, kind } = parsed.value;
      const searchableTools = kind === "skill" ? [] : controller.searchableTools();
      const searchableSkills = kind === "tool" ? [] : getSkills();
      const matches = rankCapabilities(query, searchableTools, searchableSkills, limit);

      if (matches.length === 0) {
        return result("No deferred capabilities matched: " + query, { matches: [], added: [] });
      }

      const names = matches.flatMap(match => match.kind === "tool" ? [match.name] : []);
      const promotion = await controller.promote(names);
      const skill = skillSection(matches.find(match => match.kind === "skill")?.item, controller.config.maxSkillBytes);
      const sections = [promotionSection(promotion), skill.text].filter(Boolean);
      const publicMatches = matches.map(({ item: _item, ...match }) => match);

      return result(sections.join("\n\n") || "Matched deferred capabilities.", {
        matches: publicMatches,
        loadedSkill: skill.loadedSkill,
        ...promotion,
      });
    },
  });

  function registerChange(name, label, description, apply) {
    pi.registerTool({
      name, label, description,
      ...deferredRenderer(name),
      exposure: "model-only",
      parameters: Type.Object({ names: Type.Array(Type.String(), { minItems: 1 }) }),
      async execute(_id, params) {
        const parsed = parseToolNames(params?.names);

        if (!parsed.ok) return invalidParams(parsed.error);
        const receipt = await apply(parsed.value);

        return result(JSON.stringify(receipt, null, 2), receipt);
      },
    });
  }

  registerChange("promote_tools", "Promote tools", "Activate specific registered tools by exact name.", controller.promote);
  registerChange("demote_tools", "Demote tools", "Deactivate tools by name. Protected spine tools cannot be demoted.", controller.demote);
}
