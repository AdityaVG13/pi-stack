import { parentPort } from "node:worker_threads";
import { executeStorage } from "./actions.js";

if (!parentPort) throw new Error("Papercuts storage requires a worker port");

const port = parentPort;

port.on("message", ({ id, params, cwd, env, stop }) => {
  if (stop) return port.close();

  try { port.postMessage({ id, result: executeStorage(params, cwd, env) }); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    port.postMessage({ id, error: { message, code } });
  }
});
