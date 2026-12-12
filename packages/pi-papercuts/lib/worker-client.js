import { Worker } from "node:worker_threads";
import { ENV_KEYS } from "./vocab.js";

export function createActionExecutor(url = new URL("./worker.js", import.meta.url)) {
  let current;

  function start() {
    const worker = new Worker(url, { execArgv: [] });
    const pending = new Map();
    const { promise: closed, resolve } = Promise.withResolvers();
    const session = { worker, pending, closed, closing: false, nextId: 0 };

    function fail(error) {
      for (const request of pending.values()) request.reject(error);
      pending.clear();

      if (current === session) current = undefined;
    }

    worker.once("error", fail);
    worker.once("exit", code => {
      fail(new Error(`Papercuts worker exited before returning a receipt (${code})`));
      resolve(undefined);
    });
    worker.on("message", ({ id, result, error }) => {
      const request = pending.get(id);

      if (error) request?.reject(Object.assign(new Error(error.message), { code: error.code }));
      else request?.resolve(result);
    });

    return session;
  }

  /** @param {import("./params.js").StorageRequest} params */
  async function run(params, cwd, signal) {
    if (signal?.aborted) throw new Error("Papercuts cancelled before dispatch");

    if (current?.closing) throw Object.assign(new Error("Papercuts is shutting down; no new work accepted"), { code: "busy" });
    const session = current ??= start();
    const id = ++session.nextId;
    const env = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    const request = Promise.withResolvers();
    session.pending.set(id, request);
    session.worker.ref();

    try {
      session.worker.postMessage({ id, params, cwd, env });

      return await request.promise;
    } finally {
      session.pending.delete(id);

      if (!session.pending.size && !session.closing) session.worker.unref();
    }
  }

  function close() {
    if (!current) return Promise.resolve();

    if (!current.closing) {
      current.closing = true;
      current.worker.ref();
      // FIFO delivery drains accepted transactions before closing. Never interrupt fsync.
      current.worker.postMessage({ stop: true });
    }

    return current.closed;
  }

  return { run, close };
}
