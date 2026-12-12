import { isString, isObject } from "./decode.js";

/**
 * Tiered schema disclosure preserves schema structure and JSON literal data.
 * Undo retains descriptors/order and the value we wrote; newer owner edits win.
 * Pruning frozen/nonconfigurable nodes rejects the whole transaction.
 */
const DROP_KEYS = new Set(["examples", "$comment"]);

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);

const SCHEMA_CHILDREN = new Set([
  "allOf", "anyOf", "oneOf", "prefixItems", "items", "additionalItems",
  "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "propertyNames",
  "contains", "not", "if", "then", "else", "contentSchema",
]);

/** The cap includes the suffix; well-formed input never acquires a lone surrogate. */
export function truncateProse(text, maxChars) {
  if (!isString(text)) return text;

  if (!Number.isInteger(maxChars) || maxChars < 0) throw new RangeError("maxChars must be a nonnegative integer");

  if (text.length <= maxChars) return text;

  if (maxChars < 2) return "…".slice(0, maxChars);
  const sentence = text.slice(0, maxChars).lastIndexOf(". ");

  if (sentence >= Math.floor(maxChars / 2)) return text.slice(0, sentence + 1);
  let end = maxChars - 2;

  if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
  const slice = text.slice(0, end);
  const wordEnd = slice.lastIndexOf(" ");

  return (wordEnd > 0 ? slice.slice(0, wordEnd) : slice).trimEnd() + " …";
}

function isReversible(target, descriptors) {
  return Object.isExtensible(target) && Object.values(descriptors).every((d) => d.configurable && "value" in d && d.writable);
}

// Follow data descriptors only. A second path may be JSON literal data or an
// unpruned tool. An accessor also makes measuring the owner via JSON unsafe.
function sharedSchemaNodes(schemas, unmeasurable = new Set()) {
  const seen = new Set(), shared = new Set();

  for (const root of schemas) {
    const scanned = new Set(), pending = [root];

    while (pending.length) {
      const value = pending.pop();

      if (!Array.isArray(value) && !isObject(value)) continue;

      if (seen.has(value)) shared.add(value);

      if (scanned.has(value)) continue;
      scanned.add(value);
      seen.add(value);

      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);

        if (descriptor?.get) unmeasurable.add(root);
        else if (descriptor?.value != null) pending.push(descriptor.value);
      }
    }
  }

  return shared;
}

function editAnnotations(schema, maxChars, undo) {
  const descriptors = Object.getOwnPropertyDescriptors(schema);
  const order = Object.keys(schema);

  const edits = order.filter((key) => DROP_KEYS.has(key)
    || (key === "description" && isString(descriptors[key].value) && descriptors[key].value.length > maxChars));

  if (edits.length > 0 && !isReversible(schema, descriptors)) {
    throw new TypeError("schema annotations must have reversible plain-data properties");
  }

  for (const key of edits) {
    const dropped = DROP_KEYS.has(key);
    const writtenValue = dropped ? undefined : truncateProse(descriptors[key].value, maxChars);

    const changed = dropped ? Reflect.deleteProperty(schema, key)
      : Reflect.set(schema, key, writtenValue);

    if (!changed) throw new TypeError("schema annotation mutation was rejected");
    undo.push({ target: schema, key, descriptor: descriptors[key], dropped, order, writtenValue });
  }

  return { descriptors, order };
}

// Traverse data descriptors only. Maps contain named schemas, not annotations.
function pruneNode(schema, maxChars, undo, seen, protectedNodes) {
  const visit = child => pruneNode(child, maxChars, undo, seen, protectedNodes);

  if (!schema || seen.has(schema) || protectedNodes.has(schema)) return;
  seen.add(schema);

  if (Array.isArray(schema)) {
    for (let i = 0; i < schema.length; i++) visit(Object.getOwnPropertyDescriptor(schema, i)?.value);

    return;
  }

  if (!isObject(schema)) return;
  const { descriptors, order } = editAnnotations(schema, maxChars, undo);

  for (const key of order) {
    const child = descriptors[key].value;

    if (protectedNodes.has(child)) continue;

    if (SCHEMA_MAPS.has(key) && isObject(child)) {
      for (const name of Object.keys(child)) visit(Object.getOwnPropertyDescriptor(child, name)?.value);
    } else if (SCHEMA_CHILDREN.has(key)) visit(child);
  }
}

/** Return an opaque undo log. Failed pruning rolls back only this invocation. */
export function pruneSchemaInPlace(schema, { maxChars = 160, protectedNodes = sharedSchemaNodes([schema]) } = {}, undo = [], seen = new Set()) {
  const start = undo.length;

  try {
    pruneNode(schema, maxChars, undo, seen, protectedNodes);

    return undo;
  } catch (error) {
    restorePrunedSchema(undo.splice(start));
    throw error;
  }
}

export function restorePrunedSchema(undo) {
  const orders = new Map();

  for (let i = undo.length - 1; i >= 0; i--) {
    const { target, key, descriptor, dropped, order, writtenValue } = undo[i];
    const current = Object.getOwnPropertyDescriptor(target, key);

    const owned = dropped
      ? !current && Object.isExtensible(target)
      : current && current.value === writtenValue && current.writable === descriptor.writable &&
        current.configurable === descriptor.configurable && current.enumerable === descriptor.enumerable;

    if (!owned) continue;
    Object.defineProperty(target, key, descriptor);

    if (dropped) orders.set(target, order);
  }

  for (const [target, order] of orders) {
    const descriptors = Object.getOwnPropertyDescriptors(target);

    // A later owner lock may forbid reordering even when individual values restore.
    if (!isReversible(target, descriptors)) continue;

    const current = Object.keys(target);

    // Restoring a trailing annotation already restores serialized key order.
    if (current.length === order.length && current.every((key, index) => key === order[index])) continue;
    const original = new Set(order);
    const keys = [...order.filter((key) => Object.hasOwn(descriptors, key)), ...current.filter((key) => !original.has(key))];

    for (const key of current) Reflect.deleteProperty(target, key);

    for (const key of keys) Object.defineProperty(target, key, descriptors[key]);
  }
}

/** Undo belongs to the objects we edited, not the (possibly repeated) tool name. */
export function createSchemaCompactor(getTools, spine) {
  const journal = [];
  let savedBytes = 0;
  /** @type {{limit:number, owners:{schema:object, keep:boolean}[]} | undefined} */
  let applied;

  function restore() {
    for (const undo of journal.reverse()) restorePrunedSchema(undo);
    journal.length = savedBytes = 0;
    applied = undefined;
  }

  function apply(config, promoted) {
    const options = config.compactSchemas;

    if (!config.enabled || options?.enabled !== true) return restore();
    const limit = options.maxParamDescriptionChars;
    const full = new Set([...spine, ...promoted, ...(options.keepFull ?? [])]);
    const owners = getTools().map(({ name, parameters }) => ({ schema: parameters, keep: full.has(name) }));
    const last = applied;

    if (last && last.limit === limit && last.owners.length === owners.length &&
        owners.every(({ schema, keep }, i) => schema === last.owners[i].schema && keep === last.owners[i].keep)) return;
    restore();

    const unmeasurable = new Set();
    const protectedNodes = sharedSchemaNodes(owners.map(owner => owner.schema), unmeasurable);

    for (const { schema, keep } of owners) {
      if (keep || unmeasurable.has(schema) || !isObject(schema)) continue;
      const undo = [];

      try {
        const before = Buffer.byteLength(JSON.stringify(schema));
        pruneSchemaInPlace(schema, { maxChars: limit, protectedNodes }, undo);

        if (undo.length) {
          savedBytes += before - Buffer.byteLength(JSON.stringify(schema));
          journal.push(undo);
        }
      } catch {
        // A second serialization may also fail. Only commit measured changes.
        restorePrunedSchema(undo);
      }
    }

    applied = { limit, owners };
  }

  return { apply, restore, stats: () => ({ compactedTools: journal.length, savedBytes }) };
}
