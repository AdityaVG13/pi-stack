import fs from "node:fs";
import { isString, uniqueNames as uniqueStrings } from "./decode.js";
import { parseUserConfig, parsePromotionLifetime } from "./config-parse.js";
import { readConfigText, userConfigPath } from "./config-paths.js";

export { KNOWN_CONFIG_KEYS, parseUserConfig, parsePromotionLifetime } from "./config-parse.js";

export { standardConfigPaths, inferKindFromInstallPath, detectAgentConfigKind, userConfigPath } from "./config-paths.js";

export const SPINE_NAMES = new Set(["search_tools"]);

function limit(defaults, user, key) {
  const fallback = defaults[key];

  if (!Number.isInteger(fallback) || fallback <= 0) throw new Error("defaults." + key + " must be a positive integer (config.default.json sole source)");

  return Number.isInteger(user[key]) && user[key] > 0 ? user[key] : fallback;
}

function stripNames(names, denied, warning, warnings) {
  const kept = [];

  for (const name of names || []) {
    if (denied.has(name)) warnings.push(warning(name));
    else kept.push(name);
  }

  return kept;
}

/** Protected role wins over explicit deferral; warnings keep input order. */
export function stripDeferredProtectedConflicts(alwaysActive, neverDefer, deferredNames) {
  const protectedNames = new Set([...(alwaysActive || []), ...(neverDefer || [])]);
  const warnings = [];

  const kept = stripNames(deferredNames, protectedNames,
    name => "deferredNames contains protected tool '" + name + "' (alwaysActive pin and/or neverDefer guard) -- stripped from deferredNames", warnings);

  return { deferredNames: kept, warnings };
}

/** Spine cannot be blocked. Exact blocks win over pin/guard/defer; prefixes remain runtime policy. */
export function stripBlockedConflicts(blockedTools, alwaysActive, neverDefer, deferredNames) {
  const warnings = [];

  const blockedKept = stripNames(blockedTools, SPINE_NAMES,
    name => "blockedTools contains spine tool '" + name + "' -- cannot be blocked; stripped from blockedTools", warnings);

  const blocked = new Set(blockedKept);

  const strip = (names, label) => stripNames(names, blocked,
    name => "blockedTools wins over " + label + " for '" + name + "' -- stripped from " + label, warnings);

  return { blockedTools: blockedKept, alwaysActive: strip(alwaysActive, "alwaysActive"),
    neverDefer: strip(neverDefer, "neverDefer"), deferredNames: strip(deferredNames, "deferredNames"), warnings };
}

// Pin and guard lists merge unless explicitly replaced. A priority order replaces wholesale.
export function mergeConfig(defaults, user = {}) {
  const lists = (key, replace = false) => uniqueStrings([
    ...(replace ? [] : defaults[key] ?? []), ...(user[key] ?? []),
  ]);

  const replaceAlwaysActive = user.replaceAlwaysActive === true;
  const replaceNeverDefer = user.replaceNeverDefer === true;
  const replaceBlockedTools = user.replaceBlockedTools === true;
  const pins = lists("alwaysActive", replaceAlwaysActive);
  const guards = lists("neverDefer", replaceNeverDefer);
  const deferred = stripDeferredProtectedConflicts(pins, guards, lists("deferredNames"));
  const roles = stripBlockedConflicts(lists("blockedTools", replaceBlockedTools), pins, guards, deferred.deferredNames);
  const selected = parsePromotionLifetime(user.promotionLifetime);
  const lifetime = selected.ok ? selected : parsePromotionLifetime(defaults.promotionLifetime);

  if (!lifetime.ok) throw new Error("defaults.promotionLifetime must be run|session (config.default.json)");

  return {
    enabled: user.enabled ?? defaults.enabled,
    deferByDefault: user.deferByDefault ?? defaults.deferByDefault,
    deferSkills: user.deferSkills ?? defaults.deferSkills,
    deduplicateContext: user.deduplicateContext ?? defaults.deduplicateContext,
    replaceAlwaysActive, replaceNeverDefer, replaceBlockedTools,
    promotionLifetime: lifetime.value,
    maxSearchResults: limit(defaults, user, "maxSearchResults"),
    maxSkillBytes: limit(defaults, user, "maxSkillBytes"),
    alwaysActive: roles.alwaysActive, neverDefer: roles.neverDefer, deferredNames: roles.deferredNames,
    deferredPrefixes: lists("deferredPrefixes"), blockedTools: roles.blockedTools,
    blockedPrefixes: lists("blockedPrefixes"), activeSkills: lists("activeSkills"),
    compactSchemas: { ...defaults.compactSchemas, ...user.compactSchemas },
    toolPriority: uniqueStrings(user.toolPriority ?? defaults.toolPriority ?? []),
  };
}

let defaults;

export function packageDefaults() {
  return defaults ??= mergeConfig(JSON.parse(fs.readFileSync(new URL("./config.default.json", import.meta.url), "utf8")));
}

export function loadConfig(configPath = userConfigPath(), { strict = false } = {}) {
  const defaults = packageDefaults();

  try {
    if (!fs.lstatSync(configPath, { throwIfNoEntry: false })) return defaults;
    const raw = JSON.parse(readConfigText(configPath));
    const parsed = parseUserConfig(raw, { strict });

    if (!parsed.ok) throw new Error(parsed.error);

    return mergeConfig(defaults, parsed.value);
  } catch (error) {
    if (strict) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error("Invalid deferred-tools config at " + configPath + ": " + message);
    }

    return defaults;
  }
}

// Index once per operation: config arrays can be edited in place between host calls.
export function compileToolPolicy(config, exemptions = new Set()) {
  const pins = new Set([...SPINE_NAMES, ...(config.alwaysActive ?? [])]);
  const guards = new Set([...SPINE_NAMES, ...(config.neverDefer ?? [])]);
  const deferred = new Set(config.deferredNames);
  const blocked = new Set(config.blockedTools);
  const prefixes = (config.blockedPrefixes ?? []).filter(prefix => isString(prefix) && prefix.length);
  const eligible = name => config.enabled && isString(name) && name.length > 0;

  function configuredBlock(name) {
    return Boolean(eligible(name) && !SPINE_NAMES.has(name) &&
      (blocked.has(name) || prefixes.some(prefix => name.startsWith(prefix))));
  }

  function defers(name) {
    return Boolean(eligible(name) && !guards.has(name) && (config.deferByDefault || deferred.has(name) ||
      config.deferredPrefixes?.some(prefix => name.startsWith(prefix))));
  }

  return { pins, guards, defers, configuredBlock, blocks: name => !exemptions.has(name) && configuredBlock(name) };
}

/** True when any block list/prefix is configured (triggers CAUTION UX). */
export function hasBlockedConfig(config) {
  return (config.blockedTools || []).length > 0 || (config.blockedPrefixes || []).length > 0;
}

/**
 * Soft warnings for replace* with empty lists (strict reload surfaces these; does not refuse).
 * Empty replaceAlwaysActive soft-locks pins to search_tools only.
 * @returns {string[]}
 */
export function emptyPinReplaceWarnings(config) {
  const warnings = [];

  if (config.replaceAlwaysActive === true && (config.alwaysActive || []).length === 0) {
    warnings.push(
      "replaceAlwaysActive:true with empty alwaysActive -- only search_tools is forced active on synchronize; pin critical stock tools",
    );
  }

  if (config.replaceNeverDefer === true && (config.neverDefer || []).length === 0) {
    warnings.push(
      "replaceNeverDefer:true with empty neverDefer -- only search_tools is demote-guarded",
    );
  }

  return warnings;
}

/**
 * CAUTION copy when block lists are non-empty. Promote/search cannot recover blocked tools.
 * @returns {string[]}
 */
export function blockedToolsCautionWarnings(config) {
  if (config.enabled === false || !hasBlockedConfig(config)) return [];
  const names = (config.blockedTools || []).slice().sort();
  const prefixes = (config.blockedPrefixes || []).slice().sort();
  const parts = [];

  if (names.length > 0) parts.push("tools=[" + names.join(", ") + "]");

  if (prefixes.length > 0) parts.push("prefixes=[" + prefixes.join(", ") + "]");

  return [
    "CAUTION: blocked " +
      parts.join(" ") +
      " -- not searchable, promote refused. Escape: /deferred unblock <name> (session) or /deferred unblock <name> --persist. List copy-paste names: /deferred blocked",
  ];
}

export { removeBlockedTools, addAlwaysActive } from "./config-store.js";
