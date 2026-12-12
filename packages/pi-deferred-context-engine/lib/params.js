import { isString, isObject } from "./decode.js";
import { packageDefaults } from "./config.js";

export const SEARCH_KIND_VALUES = /** @type {const} */ (["tool", "skill", "all"]);

export const SEARCH_LIMIT_HARD_CAP = 20;

export const LIST_CAPABILITY_STATES = ["active", "deferred", "registered", "blocked", "hidden", "all"];

export const DEFERRED_SUBCOMMANDS = /** @type {const} */ (["status", "audit", "apply", "reload", "config", "blocked", "unblock"]);

export const UNBLOCK_PERSIST_FLAG = "--persist";

export const isUnblockFlag = token => token.startsWith("-");

/**
 * @template T
 * @typedef {{ok:true, value:T} | {ok:false, error:string}} Parsed
 */
/** @typedef {{query:string, limit:number, kind:typeof SEARCH_KIND_VALUES[number]}} Search */
/** @typedef {Parsed<Exclude<typeof DEFERRED_SUBCOMMANDS[number], "unblock">> | {ok:true, value:"unblock", names:string[], persist:boolean}} Command */

/** @returns {Parsed<string[]>} */
export function parseToolNames(names) {
  const cleaned = Array.isArray(names) ? [...names] : [];

  return cleaned.length && cleaned.every(name => isString(name) && name.length > 0)
    ? { ok: true, value: cleaned }
    : { ok: false, error: "names must be a non-empty array of non-empty strings" };
}

/** @returns {Parsed<Search>} */
export function parseSearchToolsParams(params, opts = {}) {
  if (!isObject(params)) return { ok: false, error: "search_tools params must be an object" };
  const { query, kind = "all", limit } = params;

  if (!isString(query)) return { ok: false, error: "query must be a string" };

  if (!SEARCH_KIND_VALUES.includes(kind)) return { ok: false, error: "kind must be tool|skill|all" };

  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) return { ok: false, error: "limit must be an integer >= 1" };
  const configured = opts.maxSearchResults;
  const max = Number.isInteger(configured) && configured > 0 ? configured : packageDefaults().maxSearchResults;

  return { ok: true, value: { query, kind, limit: Math.min(limit ?? max, max, SEARCH_LIMIT_HARD_CAP) } };
}

/** @returns {Command} */
export function parseDeferredCommand(args) {
  const invalid = { ok: /** @type {const} */ (false), error: "usage: /deferred status | audit | apply | reload | config | blocked | unblock <tool>… [--persist]" };

  if (args != null && !isString(args)) return invalid;
  const [head, ...tokens] = (args?.trim() || "status").split(/\s+/);
  const command = head.toLowerCase();
  const value = DEFERRED_SUBCOMMANDS.find(name => name === command);

  if (value !== "unblock") return value && !tokens.length ? { ok: true, value } : invalid;
  const names = tokens.filter(token => token !== UNBLOCK_PERSIST_FLAG);

  return names.some(isUnblockFlag) ? invalid : { ok: true, value, names, persist: names.length !== tokens.length };
}
