export const CONTRACT_VERSION = 1;

export const SEVERITIES = /** @type {const} */ (["minor", "major", "blocker"]);

export const SCHEMA_TARGETS = /** @type {const} */ (["all", "record", "error"]);

export const LIST_STATUSES = /** @type {const} */ (["open", "resolved", "all"]);

export const LIST_FORMATS = /** @type {const} */ (["json", "md"]);

export const ERROR_CODES = /** @type {const} */ (["usage", "not_found", "busy", "internal"]);

export const MAX_TEXT_BYTES = 10_000;

export const MAX_EVIDENCE_FIELD_BYTES = 4096;

export const ENV_KEYS = ["PAPERCUTS_FILE", "PAPERCUTS_AGENT", "PAPERCUTS_NOW"];

export const COMMANDS = {
  add: {
    alias: ["log"], required: ["text"], evidence: "free-note evidence XOR cmd/exit/stderr", appends: true, read_only: false,
    fields: ["text", "tags", "severity", "evidence", "cmd", "exit", "stderr", "agent", "file"],
  },
  list: { required: [], read_only: true, fields: ["status", "tag", "agent", "severity", "limit", "format", "file"] },
  resolve: { required: ["ids"], appends: true, read_only: false, fields: ["ids", "note", "agent", "file"] },
  prune: { archives: true, read_only: false, fields: ["file"] },
  doctor: { required: [], read_only: true, fields: ["file"] },
  schema: { required: [], read_only: true, targets: SCHEMA_TARGETS, fields: ["target"] },
};

export const actionName = action => COMMANDS.add.alias.includes(action) ? "add" : action;
