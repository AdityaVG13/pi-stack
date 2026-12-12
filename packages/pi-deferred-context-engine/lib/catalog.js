import { isString } from "./decode.js";

const STOP_TERMS = new Set([
  "a", "an", "and", "for", "from", "in", "of", "on", "or", "the", "to", "with",
  "capability", "task", "tool", "tools", "use", "using",
]);

function terms(value) {
  return String(value)
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}_]+/u)
    .filter((term) => term && !STOP_TERMS.has(term));
}

/** Catalog character caps must not turn valid tool/skill prose into lone surrogates. */
export function descriptionPreview(value, limit) {
  const text = String(value || "").replace(/\s+/g, " ").trim();

  if (text.length <= limit) return text;
  const end = (text.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;

  return text.slice(0, end);
}

export function catalogState(tool, name, deferred, active, blocked) {
  if (tool.exposure === "hidden") return "hidden";

  if (active.has(name)) return "active";

  if (blocked(name)) return "blocked";

  return deferred.has(name) ? "deferred" : "registered";
}

function callable(tool, name, active, blocked) {
  return !blocked(name) && (tool.exposure === "codemode" || tool.exposure === "deferred" ||
    (tool.exposure === "direct" && active.has(name)));
}

/** @param {{ filter?:string, state?:string, kind?:string }} [options] */
export function filterRows(rows, options = {}) {
  const { filter, state, kind } = options;
  const needle = filter?.toLowerCase();

  return rows.filter(row => (!state || state === "all" || row.state === state) &&
    (!kind || kind === "all" || row.kind === kind) &&
    (!needle || lower(row.name).includes(needle) || lower(row.description).includes(needle)))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/** @param {(name:string) => boolean} [blocked] */
export function formatCatalog(tools, deferred, active, blocked = () => false) {
  return tools.map(tool => {
    const name = tool.name ?? "";
    const state = catalogState(tool, name, deferred, active, blocked);
    const row = { kind: "tool", name, state, description: descriptionPreview(tool.description, 120) };

    // Reachability under host exposure and DCE policy, not a permission grant.
    if (tool.exposure) {
      row.exposure = tool.exposure;
      row.callable = callable(tool, name, active, blocked);
    }

    return row;
  });
}

function lower(value) {
  return String(value || "").toLowerCase();
}

// Owner metadata is mutable. Compare guideline values, not just the array identity.
const indexed = new WeakMap();

function searchIndex(tool) {
  const { name: source, label, description, promptSnippet } = tool;
  const guidelines = tool.promptGuidelines || [];
  const last = indexed.get(tool);

  if (last && last.source === source && last.label === label && last.description === description && last.promptSnippet === promptSnippet &&
    last.guidelines.length === guidelines.length && last.guidelines.every((text, i) => text === guidelines[i])) return last;
  const name = lower(source);
  const normalizedName = name.replace(/[_-]+/g, " ");

  const index = { source, label, description, promptSnippet, guidelines: [...guidelines], name, normalizedName,
    nameTerms: terms(normalizedName), title: lower(label), body: lower(description),
    prompt: lower([promptSnippet, ...guidelines].filter(Boolean).join(" ")) };

  indexed.set(tool, index);

  return index;
}

function score({ raw, tokens, normalized }, tool) {
  const { name, normalizedName, nameTerms, title: label, body: description, prompt } = searchIndex(tool);
  let points = name === raw ? 64 : normalizedName === normalized ? 32 : 0;

  for (const term of tokens) {
    points += nameTerms.includes(term) ? 10 : name.includes(term) ? 6 : 0;

    if (label.includes(term)) points += 3;

    if (description.includes(term)) points += 2;

    if (prompt.includes(term)) points++;
  }

  if (tokens.length > 1 && description.includes(normalized)) points += 6;

  return points;
}

function requirePositiveLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("rankCapabilities requires positive integer limit (from config.maxSearchResults / parseSearchToolsParams)");
  }

  return limit;
}

function compareMatches(left, right) {
  return right.score - left.score || left.kind.localeCompare(right.kind) || left.item.name.localeCompare(right.item.name);
}

/** Bounded top-k: no full sort, no intermediate match array. */
function insertBounded(top, match, limit) {
  if (top.length === limit && compareMatches(match, top[limit - 1]) > 0) return;
  let at = top.length;

  while (at > 0 && compareMatches(match, top[at - 1]) < 0) at--;
  top.splice(at, 0, match);

  if (top.length > limit) top.pop();
}

export function rankCapabilities(query, tools, skills, limit) {
  limit = requirePositiveLimit(limit);
  const raw = String(query).trim().toLowerCase();
  const tokens = terms(raw.replace(/[_-]+/g, " "));

  if (!tokens.length) return [];
  const prepared = { raw, tokens, normalized: tokens.join(" ") };
  const top = [];

  for (const [kind, items] of [["tool", tools], ["skill", skills]]) {
    for (const item of items) {
      if (!isString(item.name) || item.name.length === 0) continue;
      const points = score(prepared, item);

      if (points > 0) insertBounded(top, { kind, item, score: points }, limit);
    }
  }

  return top.map((match) => ({
    kind: match.kind,
    name: match.item.name,
    description: descriptionPreview(match.item.description, 160),
    score: match.score,
    item: match.item,
  }));
}
