import { uniqueNames, settleTransition } from "./decode.js";
import { compileToolPolicy, SPINE_NAMES } from "./config.js";
import { createSchemaCompactor } from "./compact.js";
import { createToolTransitions } from "./transitions.js";
import { catalogState, filterRows, formatCatalog } from "./catalog.js";

export function orderByPriority(names, priority) {
  if (!Array.isArray(priority) || !priority.length) return names;
  const remaining = new Set(names);
  const first = priority.filter(name => remaining.delete(name));

  return first.length ? first.concat(names.filter(name => remaining.has(name))) : names;
}

const sorted = names => [...names].sort();

/**
 * @typedef {{kind:"promote", names:string[]} | {kind:"demote", names:string[]}} Activation
 * @typedef {{filter?:string, state?:string, kind?:string}} CatalogFilter
 */
export function createDeferredController(pi, initialConfig) {
  let config = initialConfig;
  const deferred = new Set();
  const manual = new Set();
  const promoted = new Set();
  const sessionUnblocked = new Set();
  const tools = () => pi.getAllTools();
  const compactor = createSchemaCompactor(tools, SPINE_NAMES);
  const applyCompaction = () => compactor.apply(config, promoted);
  const rules = () => compileToolPolicy(config, sessionUnblocked);
  const transitions = createToolTransitions(pi, next => orderByPriority(uniqueNames(next), config.enabled && config.toolPriority));

  // A registry snapshot lasts for one operation. The host can change exposure
  // and membership between calls without notifying the extension.
  function registry() {
    const entries = tools();
    const names = new Set(), hidden = new Set();

    for (const tool of entries) {
      names.add(tool.name);

      if (tool.exposure === "hidden") hidden.add(tool.name);
    }

    return { entries, names, hidden, policy: rules() };
  }

  function policyDefers(policy, name) {
    return config.enabled && !policy.pins.has(name) && !promoted.has(name) &&
      (manual.has(name) ? !policy.guards.has(name) : policy.defers(name));
  }

  function deferredNames(policy = rules()) {
    return new Set(config.enabled ? tools().map(tool => tool.name).filter(name => policyDefers(policy, name)) : []);
  }

  function prepareLoadout(loadout) {
    if (!config.enabled) return;
    const policy = rules();
    const hidden = deferredNames(policy);

    return { hiddenDeclarations: loadout.declared.filter(({ name }) =>
      policy.blocks(name) || loadout.getExposure(name) === "hidden" || hidden.has(name)).map(tool => tool.name) };
  }

  function searchableTools() {
    const { blocks } = rules();
    const active = new Set(pi.getActiveTools());

    return tools().filter(({ name, exposure }) => !active.has(name) && exposure !== "hidden" && !SPINE_NAMES.has(name) && !blocks(name));
  }

  function withState(result, registry) {
    if (sessionUnblocked.size) result.sessionUnblocked = sorted(sessionUnblocked);

    if (registry) {
      const missing = [...registry.policy.pins].filter(name => !registry.names.has(name) || registry.hidden.has(name));

      if (missing.length) result.missingPins = missing.sort();
    }

    if (transitions.error) result.setActiveError = transitions.error;

    return result;
  }

  function reconcile(resetPromotions, finish) {
    if (resetPromotions) promoted.clear();
    deferred.clear();
    const view = registry();
    const { names, entries, hidden, policy } = view;
    const current = new Set(pi.getActiveTools());
    const denied = new Set([...names].filter(policy.blocks));
    const eligible = name => !hidden.has(name) && !denied.has(name);
    let next;

    if (!config.enabled) {
      manual.clear();
      next = entries.filter(({ name, exposure }) => !hidden.has(name) &&
        (current.has(name) || (exposure !== "codemode" && exposure !== "deferred"))).map(tool => tool.name);
    } else {
      // Drop stale overrides before computing policy so a lost promotion re-enters deferral now.
      for (const name of promoted) if (!names.has(name) || !eligible(name) || !current.has(name)) promoted.delete(name);

      for (const name of manual) if (!names.has(name) || !eligible(name)) manual.delete(name);

      for (const name of names) if (eligible(name) && policyDefers(policy, name)) deferred.add(name);

      next = [...current].filter(name => eligible(name) && !deferred.has(name));

      for (const name of policy.pins) if (names.has(name) && eligible(name)) next.push(name);
    }

    return settleTransition(transitions.write(next), active => {
      const actual = new Set(active);

      for (const name of deferred) if (actual.has(name)) deferred.delete(name);

      if (config.enabled) for (const name of promoted) if (!actual.has(name)) promoted.delete(name);
      applyCompaction();

      return finish({ active, actual, view, denied });
    });
  }

  function synchronize({ resetPromotions = false } = {}) {
    return reconcile(resetPromotions, ({ active, view, denied }) => withState({
      active, deferred: sorted(deferred), blocked: sorted(denied), promoted: sorted(promoted),
    }, config.enabled && view));
  }

  function setConfig(next, { resetPromotions = true, clearSessionUnblocks = true } = {}) {
    config = next;

    if (clearSessionUnblocks) sessionUnblocked.clear();

    return synchronize({ resetPromotions });
  }

  /** @param {Activation} request */
  function change(request, view = registry()) {
    const enable = request.kind === "promote";
    const next = new Set(pi.getActiveTools());
    const changed = [], already = [], unknown = [], hidden = [], refused = [];

    for (const name of uniqueNames(request.names)) {
      if (!view.names.has(name)) unknown.push(name);
      else if (enable && view.hidden.has(name)) hidden.push(name);
      else if (enable ? view.policy.blocks(name) : view.policy.guards.has(name)) refused.push(name);
      else if (next.has(name) === enable) already.push(name);
      else {
        changed.push(name);

        if (enable) next.add(name);
        else next.delete(name);
      }
    }

    return settleTransition(transitions.write([...next]), active => {
      const actual = new Set(active);
      const rejected = [];

      // Only confirmed changes alter policy. A host may accept a strict subset.
      function confirm(name) {
        if (actual.has(name) !== enable) {
          rejected.push(name);

          return false;
        }

        if (enable) {
          promoted.add(name);
          manual.delete(name);
          deferred.delete(name);
        } else {
          promoted.delete(name);
          manual.add(name);

          if (!view.policy.blocks(name) && !view.hidden.has(name)) deferred.add(name);
        }

        return true;
      }

      const landed = changed.filter(confirm);
      const kept = already.filter(confirm);

      const receipt = enable
        ? { added: landed, already: kept, unknown, blocked: refused }
        : { removed: landed, alreadyInactive: kept, protected: refused, unknown };

      applyCompaction();

      return { ...receipt, ...(hidden.length && { hidden }), ...(rejected.length && { rejected }),
        ...(transitions.error && { setActiveError: transitions.error }) };
    });
  }

  function sessionUnblock(requested, { activate = true } = {}) {
    const view = registry();
    const unknown = [], already = [], notBlocked = [], unblocked = [], names = [];

    for (const name of uniqueNames(requested)) {
      if (!view.names.has(name)) {
        unknown.push(name);
        continue;
      }

      if (SPINE_NAMES.has(name)) already.push(name);
      else if (!view.policy.configuredBlock(name)) notBlocked.push(name);
      else if (sessionUnblocked.has(name)) already.push(name);
      else {
        sessionUnblocked.add(name);
        unblocked.push(name);
      }

      // A persisted edit may remove the block without ending a live session exemption.
      if (sessionUnblocked.has(name)) names.push(name);
    }

    const promotion = activate && names.length ? change({ kind: "promote", names }, view) : { added: [], already: [], unknown: [], blocked: [] };

    return settleTransition(promotion, settled => ({ unblocked, already, unknown, notBlocked, promotion: settled }));
  }

  function catalog(/** @type {CatalogFilter} */ options = {}) {
    const active = new Set(pi.getActiveTools());

    return filterRows(formatCatalog(tools(), deferred, active, rules().blocks), options);
  }

  function hasDeferred() {
    if (!deferred.size) return false;
    const active = new Set(pi.getActiveTools());
    const { blocks } = rules();

    return tools().some(tool => catalogState(tool, tool.name, deferred, active, blocks) === "deferred");
  }

  function status() {
    const view = registry();
    const current = pi.getActiveTools();
    const active = new Set(current);
    const denied = new Set([...view.names].filter(view.policy.blocks));
    const count = view.entries.filter(tool => catalogState(tool, tool.name, deferred, active, view.policy.blocks) === "deferred").length;

    return withState({ enabled: Boolean(config.enabled), compaction: compactor.stats(), all: view.entries.length,
      active: current.length, deferred: count, blocked: denied.size, blockedNames: sorted(denied), promoted: promoted.size,
      ...(view.hidden.size && { hidden: view.hidden.size }) }, view);
  }

  // Request declarations can predate activation. Never remove a provider-native
  // tool absent from our registry unless an explicit block rule covers its name.
  function prepareRequest() {
    return reconcile(false, ({ actual: active, view: { policy } }) => {
      const excluded = new Set();

      for (const { name, exposure } of tools()) {
        if (exposure === "hidden" || !active.has(name) || policyDefers(policy, name)) excluded.add(name);
      }

      return { priority: config.toolPriority, excludes: name => excluded.has(name) || policy.blocks(name) };
    });
  }

  function pinnable() {
    const { configuredBlock } = rules();
    const pinned = new Set(config.alwaysActive);

    return sorted(promoted).filter(name => !pinned.has(name) && !configuredBlock(name));
  }

  // The public mutation boundary serializes the whole read/decide/confirm cycle.
  return {
    applyCompaction: () => transitions.serialize(applyCompaction),
    restoreCompaction: () => transitions.serialize(compactor.restore),
    get config() { return config; },
    catalog, status, deferredNames, hasDeferred, pinnable, prepareLoadout, searchableTools,
    prepareRequest: () => transitions.serialize(prepareRequest),
    clearSessionUnblocks: () => transitions.serialize(() => sessionUnblocked.clear()),
    compactionStats: compactor.stats,
    configuredBlockedNames: () => tools().map(tool => tool.name).filter(rules().configuredBlock).sort(),
    isNameBlocked: name => rules().blocks(name),
    isNameDeferred: name => Boolean(policyDefers(rules(), name) && tools().some(tool => tool.name === name)),
    promotedNames: () => sorted(promoted),
    demote: names => transitions.serialize(() => change({ kind: "demote", names })),
    promote: names => transitions.serialize(() => change({ kind: "promote", names })),
    sessionUnblock: (names, options) => transitions.serialize(() => sessionUnblock(names, options)),
    setConfig: (next, options) => transitions.serialize(() => setConfig(next, options)),
    synchronize: options => transitions.serialize(() => synchronize(options)),
  };
}
