// JSONL wire format from treygoff24/papercuts (MIT). IDs are content addressed;
// readers tolerate torn lines and only explicit prune rewrites history.
import { isString, isObject } from "./decode.js";
import { SEVERITIES, MAX_TEXT_BYTES } from "./vocab.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";

/** @typedef {{kind:"cut", id:string, ts?:string, agent?:string, severity?:string, text?:string, tags?:string[]} | {kind:"resolve", id:string, ts?:string, agent?:string, note?:string|null}} LogEvent */

/** JSON tuple framing preserves tag boundaries and escapes lone UTF-16 surrogates. */
export function cutId(ts, agent, text, severity, tags) {
  const preimage = JSON.stringify([ts, agent, text, severity, [...tags].sort()]);

  return `pc_${createHash("sha256").update(preimage, "utf8").digest("hex").slice(0, 12)}`;
}

/** @param {{file?:string, cwd?:string, env?:NodeJS.ProcessEnv}} [options] */
export function resolveLogPath({ file, cwd, env } = {}) {
  const base = path.resolve(cwd ?? process.cwd());
  const override = file || (env ?? process.env).PAPERCUTS_FILE;

  if (override) return path.resolve(base, override);

  for (let dir = base; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return path.join(dir, ".papercuts.jsonl");

    if (dir === path.dirname(dir)) return path.join(os.homedir(), ".papercuts", "log.jsonl");
  }
}

// Legacy records may omit fields; present values consumed by list/UI must be text.
const TEXT_FIELDS = { cut: ["ts", "agent", "text", "severity"], resolve: ["ts", "agent"] };

/** @returns {{ok:true, event:LogEvent} | {ok:false, reason:string}} */
export function parseEvent(line) {
  const trimmed = isString(line) ? line.trim() : "";

  if (!trimmed) return { ok: false, reason: "empty" };
  let parsed;

  try { parsed = JSON.parse(trimmed); }
  catch { return { ok: false, reason: "json" }; }

  if (!isObject(parsed)) return { ok: false, reason: "not_object" };

  if (parsed.kind !== "cut" && parsed.kind !== "resolve") return { ok: false, reason: "illegal_kind" };

  if (!isString(parsed.id) || !parsed.id.length) return { ok: false, reason: "invalid_id" };

  if (parsed.tags !== undefined && (!Array.isArray(parsed.tags) || !parsed.tags.every(isString))) return { ok: false, reason: "invalid_tags" };

  for (const field of TEXT_FIELDS[parsed.kind]) {
    if (parsed[field] !== undefined && !isString(parsed[field])) return { ok: false, reason: "invalid_" + field };
  }

  return { ok: true, event: parsed };
}

function failure(message, code = "usage") {
  return Object.assign(new Error(message), { code });
}

function checkRegular(st, file) {
  if (st.isFIFO()) throw failure("papercuts log path is a FIFO/pipe (would hang): " + file);

  if (!st.isFile()) throw failure("papercuts log path is not a regular file: " + file);
}

function readLog(file) {
  // Nonblocking open, then inspect the descriptor: the path could be swapped for a FIFO.
  let fd;

  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    checkRegular(fs.fstatSync(fd), file);

    return fs.readFileSync(fd);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    const link = fs.lstatSync(file, { throwIfNoEntry: false });

    if (!link) return Buffer.alloc(0);

    if (link.isSymbolicLink()) throw failure("dangling papercuts log symlink: " + file);
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readEvents(filePath) {
  const raw = readLog(filePath);
  const events = [];
  let tornLines = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });

  // Decode each record strictly: replacement decoding can turn corrupt bytes into
  // apparently healthy JSON, and one bad record must not hide its valid neighbors.
  for (let start = 0; start < raw.length;) {
    const newline = raw.indexOf(10, start);
    const end = newline === -1 ? raw.length : newline;
    const bytes = raw.subarray(start, end);
    start = end + 1;
    let line;

    try { line = decoder.decode(bytes); }
    catch { tornLines++; continue; }

    const result = parseEvent(line);

    if (result.ok) events.push(result.event);
    else if (result.reason !== "empty") tornLines++;
  }

  return { events, tornLines };
}

/** @param {LogEvent[]} events */
export function fold(events) {
  const items = new Map(), resolutions = new Map();

  // First event of each kind wins, even when a resolve precedes its cut.
  for (const event of events) {
    const { id } = event;

    if (event.kind === "cut") {
      if (!items.has(id)) items.set(id, { ...event, status: "open" });
    } else if (!resolutions.has(id)) resolutions.set(id, event);
  }

  for (const [id, { ts, agent, note }] of resolutions) {
    const item = items.get(id);

    if (!item) continue;
    item.status = "resolved";
    item.resolution = { ts, agent, note };
  }

  return Array.from(items.values());
}

const MAX_TAGS = 32;

const MAX_TAG_BYTES = 64;

export function normalizeTags(tags) {
  const out = [];

  for (const raw of tags ?? []) {
    const t = String(raw).trim();

    if (!t) continue;
    out.push(truncateBytes(t, MAX_TAG_BYTES));

    if (out.length >= MAX_TAGS) break;
  }

  return out;
}

function writablePath(file) {
  const link = fs.lstatSync(file, { throwIfNoEntry: false });
  const st = link?.isSymbolicLink() ? fs.statSync(file, { throwIfNoEntry: false }) : link;

  if (link && !st) throw failure("dangling papercuts log symlink: " + file);

  if (st?.isDirectory()) throw failure("papercuts log path is a directory: " + file);

  if (st) checkRegular(st, file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const canonical = st ? fs.realpathSync(file) : path.join(fs.realpathSync(path.dirname(file)), path.basename(file));

  if (/\.lock$/i.test(canonical)) throw failure(`papercuts log/archive paths must not use the reserved .lock suffix: ${file}`);

  if ((fs.statSync(canonical, { throwIfNoEntry: false })?.nlink ?? 1) !== 1) throw failure(`papercuts log must not have hard-link aliases: ${file}`);

  return canonical;
}

// All cooperating writers use canonical-path locks. Fail closed on contention/crash;
// time-based lock stealing could release a live writer's lock and reintroduce loss.
function withLogLocks(paths, action) {
  const canonical = paths.map(writablePath);
  const locks = [];

  try {
    for (const file of [...new Set(canonical)].sort()) {
      const lock = `${file}.lock`;
      let fd;

      try { fd = fs.openSync(lock, "wx", 0o600); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") throw failure("papercuts log busy; inspect lock " + lock, "busy");

        throw error;
      }

      locks.push(lock);

      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created: now() }) + "\n"); }
      finally { fs.closeSync(fd); }
    }

    return action(...canonical);
  } finally {
    for (const lock of locks.reverse()) fs.unlinkSync(lock);
  }
}

function appendUnlocked(filePath, events) {
  if (events.length === 0) return;
  const serialized = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const fd = fs.openSync(filePath, "a+", 0o600);

  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(1);

    if (size > 0) fs.readSync(fd, tail, 0, 1, size - 1);
    fs.appendFileSync(fd, (size > 0 && tail[0] !== 10 ? "\n" : "") + serialized, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// The callback is synchronous. Its decision and append share one lock with prune.
export function updateEvents(filePath, update) {
  return withLogLocks([filePath], (file) => {
    const { events } = readEvents(file);
    const next = update(events);
    appendUnlocked(file, next.events);

    return next.result;
  });
}

export function appendEvents(filePath, events) {
  return withLogLocks([filePath], (file) => appendUnlocked(file, events));
}

// Parse offsets and optional fractions once, not on every sort comparison.
export function sortItems(items) {
  const keys = items.map(item => {
    const raw = item.ts ?? "";
    const time = Date.parse(raw);

    return { item, severity: SEVERITIES.indexOf(item.severity), time: Number.isNaN(time) ? -Infinity : time, raw };
  });

  keys.sort((a, b) => {
    if (a.severity !== b.severity) return b.severity - a.severity;

    if (a.time !== b.time) return b.time - a.time;

    if (a.time !== -Infinity || a.raw === b.raw) return 0;

    return a.raw < b.raw ? 1 : -1;
  });

  return keys.map(key => key.item);
}

/** @param {string} filePath @param {{archivePath?: string}} [options] */
export function prune(filePath, { archivePath } = {}) {
  const target = archivePath ??
    (filePath.endsWith(".jsonl") ? `${filePath.slice(0, -6)}.archive.jsonl` : `${filePath}.archive.jsonl`);

  return withLogLocks([filePath, target], (file, archiveFile) => {
    if (file === archiveFile) throw failure("archive must differ from the log");

    return pruneUnlocked(file, archiveFile);
  });
}

function pruneUnlocked(filePath, archivePath) {
  const { events, tornLines } = readEvents(filePath);
  const items = fold(events);
  const resolvedIds = new Set(items.filter((i) => i.status === "resolved").map((i) => i.id));
  const keep = [];
  const archive = [];

  for (const e of events) (resolvedIds.has(e.id) ? archive : keep).push(e);

  if (archive.length > 0 || tornLines > 0) {
    appendUnlocked(archivePath, archive);
    const tmp = `${filePath}.tmp-prune-${process.pid}-${randomUUID()}`;
    const mode = fs.statSync(filePath).mode & 0o777;
    fs.writeFileSync(tmp, keep.length > 0 ? keep.map((e) => JSON.stringify(e)).join("\n") + "\n" : "", { encoding: "utf8", flag: "wx", mode });
    const fd = fs.openSync(tmp, "r");

    // Creation applies umask; restore the existing log's basic permission bits.
    try { fs.fchmodSync(fd, mode); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }

    fs.renameSync(tmp, filePath);
  }

  return {
    archived: resolvedIds.size,
    archivedEvents: archive.length,
    open: items.length - resolvedIds.size,
    tornDropped: tornLines,
    archiveFile: archivePath,
  };
}

export function now() {
  return new Date().toISOString();
}

export function truncateText(text) {
  return truncateBytes(text, MAX_TEXT_BYTES);
}

const encoder = new TextEncoder();

export function truncateBytes(text, maxBytes) {
  const value = String(text);

  if (Buffer.byteLength(value, "utf-8") <= maxBytes) return value;
  // encodeInto reports how much of the original UTF-16 fits. Do not decode
  // its buffer: distinct lone surrogates must still hash to distinct IDs.
  const { read } = encoder.encodeInto(value, new Uint8Array(Math.max(0, maxBytes)));

  return value.slice(0, read);
}

export function matchIds(items, prefixes) {
  const buckets = new Map(), widths = new Set();

  const requests = prefixes.map(raw => {
    const hex = raw.toLowerCase().replace(/^pc_/, "");
    const key = "pc_" + hex;

    if (/^[0-9a-f]{4,}$/.test(hex)) {
      widths.add(key.length);
      buckets.set(key, []);
    }

    return { raw, key };
  });

  // Even full IDs are prefixes of legacy IDs. Group by width, not by request.
  for (const width of widths) {
    for (const item of items) {
      if (item.id.length >= width) buckets.get(item.id.slice(0, width))?.push(item);
    }
  }

  const found = new Map(), missing = [], ambiguous = [];

  for (const { raw, key } of requests) {
    const hits = buckets.get(key);

    if (!hits?.length) missing.push(raw);
    else if (hits.length > 1) ambiguous.push({ prefix: raw, ids: hits.map(item => item.id) });
    else found.set(hits[0].id, hits[0]);
  }

  return { found: [...found.values()], missing, ambiguous };
}
