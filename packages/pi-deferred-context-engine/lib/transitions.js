import { isFunction } from "./decode.js";

/** Keep synchronous hosts synchronous. Queue only behind unsettled operations. */
export function createToolTransitions(pi, normalize) {
  /** @type {Promise<unknown> | undefined} */
  let tail;
  /** @type {string | null} */
  let error = null;

  function serialize(operation) {
    const result = tail ? tail.then(operation, operation) : operation();

    if (!isFunction(result?.then)) return result;
    const pending = tail = Promise.resolve(result);

    return pending.finally(() => {
      if (tail === pending) tail = undefined;
    });
  }

  function write(next) {
    error = null;
    const expected = normalize(next);
    const current = pi.getActiveTools();

    // Pi applies priority order. OMP may reorder but must retain every member exactly once.
    if (expected.length === current.length && expected.every((name, i) => name === current[i])) return current;

    function observe() {
      const actual = pi.getActiveTools();
      const membership = new Set(actual);

      if (expected.length !== actual.length || !expected.every(name => membership.has(name))) {
        error ??= "Host did not apply the requested active-tool state";
      }

      return actual;
    }

    function failed(reason) {
      error = reason instanceof Error ? reason.message : String(reason);

      return pi.getActiveTools();
    }

    try {
      const result = pi.setActiveTools(expected);

      if (isFunction(result?.then)) return Promise.resolve(result).then(observe, failed);
    } catch (reason) { return failed(reason); }

    return observe();
  }

  return { write, serialize, get error() { return error; } };
}
