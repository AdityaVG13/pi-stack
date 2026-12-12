import * as path from "node:path";
import * as store from "./store.js";
import { envelope, errorEnvelope, textResult } from "./contract.js";
import { flattenText, clipText } from "./text.js";

/** @param {import("./params.js").StorageRequest} params */
export function executeStorage(params, cwd, env) {
  const file = store.resolveLogPath({ file: params.file, cwd, env });

  switch (params.action) {
    case "prune": return prune(file);
    case "doctor": return doctor(file);
    case "list": return list(params, file);
    case "resolve": return store.updateEvents(file, events => resolve(params, file, env, events));
    case "add": return add(params, file, cwd, env);
  }
}

/** @param {Extract<import("./params.js").StorageRequest, {action:"add"}>} params */
function add(params, file, cwd, env) {
  const { severity, evidence } = params;
  const ts = env.PAPERCUTS_NOW || store.now();
  const agent = params.agent || env.PAPERCUTS_AGENT || "pi";
  const agentSource = params.agent ? "param" : env.PAPERCUTS_AGENT ? "env" : "default";
  const tags = store.normalizeTags(params.tags);
  const text = store.truncateText(params.text.trim());
  const repo = path.basename(file) === ".papercuts.jsonl" ? path.dirname(file) : cwd;
  const id = store.cutId(ts, agent, text, severity, tags);
  const record = { kind: "cut", id, ts, agent, text, tags, severity, cwd, repo };

  if (evidence) record.evidence = evidence;

  return store.updateEvents(file, events => {
    const duplicate = events.find(item => item.kind === "cut" && item.id === id);

    const human = duplicate
      ? `papercut already filed · ${id} · ${severity}`
      : `filed ${id} · ${severity} · ${clipText(text, 72)}`;

    const receipt = envelope({ changed: !duplicate, record: duplicate ?? record }, { file, agent_source: agentSource });

    return { events: duplicate ? [] : [record], result: textResult(receipt, human) };
  });
}

/** @param {Extract<import("./params.js").StorageRequest, {action:"list"}>} params */
function list({ status, tag, agent, severity, limit, format }, file) {
  const { events } = store.readEvents(file);
  const normalized = tag && store.normalizeTags([tag])[0];

  const items = store.fold(events).filter(item =>
    (status === "all" || status === item.status) && (!tag || (normalized && item.tags?.includes(normalized))) &&
    (!agent || item.agent === agent) && (!severity || item.severity === severity));

  const total = items.length;
  const truncated = total > limit;
  const shown = limit ? store.sortItems(items).slice(0, limit) : [];

  if (format === "md") {
    const lines = [`# Papercuts (${status}): ${total} item${total === 1 ? "" : "s"}`, ""];

    for (const item of shown) {
      const agent = flattenText(item.agent);
      const text = flattenText(item.text);
      lines.push(`- [${flattenText(item.severity)}] ${flattenText(item.id)}${agent ? ` (${agent})` : ""}${text ? ` ${text}` : ""}`);
    }

    if (truncated) lines.push(`\n… ${total - shown.length} more (raise limit).`);

    const payload = envelope({ count: shown.length, total, truncated }, { file });

    return textResult(payload, lines.join("\n"));
  }

  return textResult(envelope({ items: shown, count: shown.length, total, truncated }, { file }));
}

/** @param {Extract<import("./params.js").StorageRequest, {action:"resolve"}>} params */
function resolve(params, file, env, events) {
  const { found, missing, ambiguous } = store.matchIds(store.fold(events), params.ids);

  if (ambiguous.length) {
    const detail = ambiguous.map((a) => `${a.prefix}→${a.ids.join("|")}`).join("; ");

    return { events: [], result: textResult(errorEnvelope("usage", `Ambiguous papercut id prefix: ${detail}`, "Pass a longer unique prefix (pc_ + ≥4 hex).")) };
  }

  if (missing.length) {
    return { events: [], result: textResult(errorEnvelope("not_found", `No papercut matching: ${missing.join(", ")}`, "Run papercuts({action:'list', status:'all'}) to see ids.")) };
  }

  const ts = env.PAPERCUTS_NOW || store.now();
  const agent = params.agent || env.PAPERCUTS_AGENT || "pi";
  const alreadyResolved = [], resolved = [];

  for (const item of found) (item.status === "open" ? resolved : alreadyResolved).push(item.id);
  const meta = { file };

  if (alreadyResolved.length) meta.warnings = [`already resolved: ${alreadyResolved.length} (${alreadyResolved.join(", ")})`];

  return {
    events: resolved.map(id => ({ kind: "resolve", id, ts, agent, note: params.note })),
    result: textResult(envelope({ changed: resolved.length > 0, resolved, alreadyResolved }, meta)),
  };
}

function prune(file) {
  const receipt = store.prune(file);

  const line = receipt.archivedEvents > 0
    ? `pruned ${receipt.archived} resolved papercut(s) to ${receipt.archiveFile} · ${receipt.open} open remain`
    : receipt.tornDropped > 0
      ? `dropped ${receipt.tornDropped} torn line(s) · ${receipt.open} open`
      : `nothing to prune · ${receipt.open} open`;

  return textResult(envelope(receipt, { file }), line);
}

function doctor(file) {
  const { events, tornLines } = store.readEvents(file);
  const items = store.fold(events);
  const resolves = events.filter((e) => e.kind === "resolve").length;
  const findings = [];

  if (tornLines) findings.push(`${tornLines} torn/unparseable line(s) skipped; raw lines remain until explicit prune`);
  const openCount = items.filter((i) => i.status === "open").length;
  const healthy = tornLines === 0;

  return textResult(envelope({ healthy, findings, checked_lines: events.length, cuts: items.length, resolves, open: openCount }, { file }));
}
