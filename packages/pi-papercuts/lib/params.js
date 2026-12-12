import { isString, isObject, wireText } from "./decode.js";
import { truncateBytes } from "./store.js";
import { SEVERITIES, SCHEMA_TARGETS, LIST_STATUSES, LIST_FORMATS, actionName, COMMANDS, MAX_EVIDENCE_FIELD_BYTES } from "./vocab.js";
import { errorEnvelope, PapercutsParams } from "./contract.js";

/**
 * @typedef {{note:string, cmd?:never, exit?:never, stderr?:never} | {note?:never, cmd?:string, exit?:number, stderr?:string}} Evidence
 * @typedef {typeof SEVERITIES[number]} Severity
 * @typedef {{file?:string, agent?:string} & (
 *   {action:"add", text:string, tags?:string[], severity:Severity, evidence?:Evidence} |
 *   {action:"resolve", ids:string[], note:string|null} |
 *   {action:"list", status:typeof LIST_STATUSES[number], tag?:string, severity?:Severity, limit:number, format:typeof LIST_FORMATS[number]} |
 *   {action:"doctor"} | {action:"prune"})} StorageRequest
 * @typedef {StorageRequest | {action:"schema", target:typeof SCHEMA_TARGETS[number]}} Command
 */
const actionHelp = "Use action: " + Object.keys(COMMANDS).join("|") + ".";

const usage = (message, fix = actionHelp) => errorEnvelope("usage", message, fix);

const cap = value => truncateBytes(value, MAX_EVIDENCE_FIELD_BYTES);

const strings = ["text", "evidence", "cmd", "stderr", "agent", "file", "note", "tag"];

/** @param {Command} value @returns {{ok:true, value:Command}} */
const accepted = value => ({ ok: true, value });

function add({ text, tags, severity, evidence, cmd, exit, stderr, agent, file }) {
  if (!text?.trim()) return usage("papercuts add requires non-empty 'text'.", "papercuts({action:'add', text:'<what you hit + what would have prevented it>'})");

  if (severity === undefined || severity === "") severity = "minor";

  if (!SEVERITIES.includes(severity)) return usage(`severity must be ${SEVERITIES.join("|")}.`, "papercuts({action:'add', text:'…', severity:'minor'})");
  const tool = cmd !== undefined || exit !== undefined || stderr !== undefined;

  if (evidence && tool) return usage("evidence free-note XOR tool-failure fields (cmd/exit/stderr); do not mix.", "Use evidence:'…' alone, or cmd/exit/stderr without evidence.");

  if (exit !== undefined && !Number.isInteger(exit)) return usage("exit must be an integer when provided.", "papercuts({action:'add', text:'…', exit:1})");
  const details = {};

  if (cmd !== undefined) details.cmd = cap(cmd);

  if (exit !== undefined) details.exit = exit;

  if (stderr !== undefined) details.stderr = cap(stderr);

  return accepted({ action: "add", text, tags, severity, evidence: evidence ? { note: cap(evidence) } : tool ? details : undefined, agent, file });
}

function list(params) {
  const { status = "open", format = "json", limit = 50, tag, agent, file } = params;
  const severity = params.severity === "" ? undefined : params.severity;

  if (!LIST_STATUSES.includes(status)) return usage("list status must be open|resolved|all.", "papercuts({action:'list', status:'open'})");

  if (!LIST_FORMATS.includes(format)) return usage("list format must be json|md.", "papercuts({action:'list', format:'json'})");

  if (severity !== undefined && !SEVERITIES.includes(severity)) return usage(`list severity must be ${SEVERITIES.join("|")}.`, "papercuts({action:'list', severity:'major'})");

  if (!Number.isInteger(limit) || limit < 0) return usage("list limit must be an integer >= 0.", "papercuts({action:'list', limit:50})");

  return accepted({ action: "list", status, tag, agent, severity, limit, format, file });
}

function resolve({ ids, note = null, agent, file }) {
  if (!Array.isArray(ids) || !ids.length) return usage("papercuts resolve requires 'ids' (one or more pc_ id prefixes, ≥4 hex).", "papercuts({action:'resolve', ids:['pc_9f2c'], note:'fixed'})");

  if (!Array.from(ids).every(id => isString(id) && id.length)) return usage("resolve ids must be non-empty strings.", "papercuts({action:'resolve', ids:['pc_9f2c']})");

  return accepted({ action: "resolve", ids, note, agent, file });
}

function schema(params) {
  const target = params.target ?? "all";

  if (!SCHEMA_TARGETS.includes(target)) return usage(`schema target must be ${SCHEMA_TARGETS.join("|")} (got ${JSON.stringify(target)}).`, "papercuts({action:'schema', target:'all'})");

  return accepted({ action: "schema", target });
}

/** @satisfies {Record<keyof typeof COMMANDS, (input:never) => ReturnType<typeof accepted> | ReturnType<typeof usage>>} */
const parsers = {
  add, list, resolve, schema,
  prune: ({ file }) => accepted({ action: "prune", file }),
  doctor: ({ file }) => accepted({ action: "doctor", file }),
};

/** @returns {ReturnType<typeof accepted> | ReturnType<typeof errorEnvelope>} */
export function parsePapercutsParams(input) {
  if (!isObject(input)) return usage("papercuts params must be an object.", "papercuts({action:'add', text:'…'})");
  const unknown = Object.keys(input).filter(key => !Object.hasOwn(PapercutsParams.properties, key));

  if (unknown.length) return usage(`Unknown papercuts field(s): ${unknown.join(", ")}.`);
  const params = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null));
  const { action, tags } = params;

  if (action == null || action === "") return usage("papercuts requires 'action'.");

  const family = actionName(action);

  if (!isString(action) || !Object.hasOwn(COMMANDS, family)) return usage(`Unknown papercuts action '${wireText(action)}'.`);
  const { fields } = COMMANDS[family];
  const foreign = Object.keys(params).filter(key => key !== "action" && !fields.includes(key));

  if (foreign.length) return usage(`Illegal field(s) for action '${action}': ${foreign.join(", ")}.`, `For ${family}, only: ${fields.join(", ")}.`);

  for (const key of strings) {
    if (params[key] === undefined) continue;

    if (!isString(params[key])) return usage(`${key} must be a string when provided.`);
    params[key] = String(params[key]);
  }

  if (tags !== undefined && (!Array.isArray(tags) || !Array.from(tags).every(isString))) return usage("tags must be an array of strings.", "papercuts({action:'add', text:'…', tags:['tooling']})");

  return parsers[family](params);
}
