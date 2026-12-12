import { CONTRACT_VERSION, SEVERITIES, SCHEMA_TARGETS, LIST_STATUSES, LIST_FORMATS, COMMANDS, ERROR_CODES, MAX_TEXT_BYTES, MAX_EVIDENCE_FIELD_BYTES } from "./vocab.js";

const choices = (values, description) => ({ anyOf: values.map(value => ({ type: "string", const: value })), description });

const optional = schema => ({ anyOf: [schema, { type: "null" }] });

const text = description => optional({ type: "string", description });

const strings = description => optional({ type: "array", items: { type: "string" }, description });

const integer = description => optional({ type: "integer", description });

// A flat root retains Anthropic field typing. Strict hosts send null for absent fields.
export const PapercutsParams = {
  type: "object", required: ["action"], additionalProperties: false,
  properties: {
    action: choices(Object.entries(COMMANDS).flatMap(([name, spec]) => "alias" in spec ? [name, ...spec.alias] : [name]), "add (log = wire alias) | list | resolve | prune | doctor | schema"),
    text: text("add: what you hit and what would have prevented it: one line"),
    tags: strings("add: area tags, e.g. ['tooling','docs']"),
    severity: optional(choices(SEVERITIES, "minor=annoyance (default), major=time sink, blocker=hard wall; closed SEVERITIES only")),
    evidence: text("add: free-note evidence (XOR with cmd/exit/stderr; not both)"),
    cmd: text("add: failed command (tool-failure evidence; XOR with free-note evidence)"),
    exit: integer("add: failed command exit status (tool-failure evidence path)"),
    stderr: text(`add: sanitized stderr <=${MAX_EVIDENCE_FIELD_BYTES} bytes; never env dumps (tool-failure path)`),
    status: optional(choices(LIST_STATUSES, "list: default open")),
    tag: text("list: filter by tag"),
    limit: integer("list: default 50; integer >= 0"),
    format: optional(choices(LIST_FORMATS, "list: default json; md is a human review digest")),
    ids: strings("resolve: papercut id prefixes (pc_ + at least 4 hex)"),
    note: text("resolve: resolution note"),
    target: optional(choices(SCHEMA_TARGETS, "schema: all|record|error; default all")),
    agent: text("filter by agent (list) or override recorded agent name (add/resolve)"),
    file: text("override the log file path (else git root .papercuts.jsonl)"),
  },
};

export const outputSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    data: {},
    error: {
      type: "object",
      properties: {
        code: { type: "string" }, message: { type: "string" },
        retryable: { type: "boolean" }, suggested_fix: { type: "string" },
      },
      required: ["code", "message", "retryable", "suggested_fix"],
    },
    meta: { type: "object", properties: { contract: { const: CONTRACT_VERSION } }, required: ["contract"] },
  },
  required: ["ok", "meta"],
  anyOf: [
    { properties: { ok: { const: true } }, required: ["data"] },
    { properties: { ok: { const: false } }, required: ["error"] },
  ],
};

export function envelope(data, meta = {}) {
  return { ok: /** @type {const} */ (true), data, meta: { contract: CONTRACT_VERSION, ...meta } };
}

/** @param {typeof ERROR_CODES[number]} code */
export function errorEnvelope(code, message, suggestedFix) {
  return { ok: /** @type {const} */ (false), error: { code, message, retryable: code === "busy", suggested_fix: suggestedFix }, meta: { contract: CONTRACT_VERSION } };
}

export function textResult(payload, humanLine) {
  const json = JSON.stringify(payload);
  const text = humanLine ? `${humanLine}\n${json}` : json;

  return { content: [{ type: "text", text }], details: payload, structuredContent: payload, isError: payload.ok === false };
}

/** @param {Extract<import("./params.js").Command, {action:"schema"}>} params */
export function describeSchema(params) {
  const records = {
    cut: { kind: "cut", id: "pc_<12 lowercase hex>", ts: "RFC3339 UTC milliseconds", agent: "string", text: `string <= ${MAX_TEXT_BYTES} bytes`, tags: ["string"], severity: SEVERITIES.join("|"), cwd: "absolute path", repo: "absolute path|null", evidence: `optional free-note {note} XOR tool-failure {cmd?,exit?,stderr?}; fields capped to ${MAX_EVIDENCE_FIELD_BYTES} bytes at parse; never env dumps` },
    resolve: { kind: "resolve", id: "pc_<12 lowercase hex> (the cut id)", ts: "RFC3339 UTC milliseconds", agent: "string", note: "string|null" },
    list_item: { cut: "all cut fields", status: "open|resolved", resolution: "{ts,agent,note}|omitted" },
  };

  const errors = {
    error_envelope: { ok: false, error: { code: ERROR_CODES.join("|"), message: "string", retryable: false, suggested_fix: "optional string" }, meta: { contract: CONTRACT_VERSION } },
    codes: [...ERROR_CODES],
  };

  if (params.target === "record") return textResult(envelope({ contract: CONTRACT_VERSION, records }));

  if (params.target === "error") return textResult(envelope({ contract: CONTRACT_VERSION, errors }));

  return textResult(envelope({
    contract: CONTRACT_VERSION,
    commands: structuredClone(COMMANDS),
    env: { PAPERCUTS_FILE: "log-file override", PAPERCUTS_AGENT: "agent-name fallback", PAPERCUTS_NOW: "clock override" },
    records,
    id: { prefix: "pc_", hex_digits: 12, hash: "SHA-256 first 6 bytes", encoding: "JSON array tuple; lone surrogates escaped", fields_in_order: ["ts", "agent", "text", "severity", "sorted tags array"] },
    discovery: ["file", "PAPERCUTS_FILE", "nearest .git then <root>/.papercuts.jsonl", "$HOME/.papercuts/log.jsonl"],
    errors,
    storage: { format: "JSONL", note: "add/resolve append; prune archives resolved events then rewrites the working log under shared writer locks" },
  }));
}
