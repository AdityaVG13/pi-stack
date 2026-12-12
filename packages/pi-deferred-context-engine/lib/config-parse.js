import { isString, isObject } from "./decode.js";

const flag = value => value === true || value === false ? null : " must be a boolean";

const positive = value => Number.isInteger(value) && value > 0 ? null : " must be a positive integer";

const lifetime = value => value === "run" || value === "session" ? null : " must be run|session";

function names(value, strict) {
  if (!Array.isArray(value)) return " must be an array of strings";

  return strict && !value.every(isString) ? " must contain only strings" : null;
}

const compact = {
  enabled: flag,
  maxParamDescriptionChars: positive,
  keepFull: value => Array.isArray(value) && value.every(name => isString(name) && name.length)
    ? null : " must be an array of non-empty strings",
};

// This order defines the first strict-mode diagnostic. Unknown keys never enter runtime policy.
const fields = {
  enabled: flag, deferByDefault: flag, deferSkills: flag, deduplicateContext: flag,
  replaceAlwaysActive: flag, replaceNeverDefer: flag, replaceBlockedTools: flag,
  promotionLifetime: lifetime, maxSearchResults: positive, maxSkillBytes: positive,
  alwaysActive: names, neverDefer: names, deferredNames: names, deferredPrefixes: names,
  blockedTools: names, blockedPrefixes: names, activeSkills: names, toolPriority: names,
  compactSchemas: compact,
};

export const KNOWN_CONFIG_KEYS = Object.freeze(Object.keys(fields));

/** @returns {{ok:true, value:"run"|"session"} | {ok:false, error:string}} */
export function parsePromotionLifetime(value) {
  return lifetime(value) ? { ok: false, error: "promotionLifetime must be run|session" } : { ok: true, value };
}

function decode(raw, rules, strict, path = "") {
  const label = path ? "compactSchemas" : "config";

  if (!isObject(raw)) return { ok: false, error: label + " must be a JSON object" };

  if (strict) {
    const unknown = Object.keys(raw).filter(name => !Object.hasOwn(rules, name));

    if (unknown.length) return { ok: false, error: "unknown " + label + " key(s): " + unknown.join(", ") };
  }

  const value = {};

  for (const [key, validate] of Object.entries(rules)) {
    if (!Object.hasOwn(raw, key)) continue;
    const field = raw[key];

    if (validate === compact) {
      const nested = decode(field, compact, strict, "compactSchemas.");

      if (nested.ok) value[key] = nested.value;
      else if (strict) return nested;
      continue;
    }

    // Plain top-level overrides also accept an absent value from JS callers.
    if (field === undefined && rules === fields && validate !== lifetime) continue;
    const problem = validate(field, strict);

    if (!problem) value[key] = key === "keepFull" ? [...field] : field;
    else if (strict) return { ok: false, error: path + key + problem };
  }

  return { ok: true, value };
}

/** @returns {{ok:true, value:Partial<Record<keyof typeof fields, unknown>>} | {ok:false, error:string}} */
export function parseUserConfig(raw, { strict = false } = {}) {
  return decode(raw, fields, strict);
}
