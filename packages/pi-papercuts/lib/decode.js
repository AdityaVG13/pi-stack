const toStr = Object.prototype.toString;

export const isString = (v) => toStr.call(v) === "[object String]";

export const isObject = (v) => toStr.call(v) === "[object Object]";

// Even a JSON value can shadow toString. Validation and replay must not throw on it.
export function wireText(value) {
  try { return String(value); }
  catch { return "[invalid value]"; }
}
