import test from "node:test";
import assert from "node:assert/strict";
import { createToolTransitions } from "../lib/transitions.js";

test("accept host presentation order but not dropped or duplicate activations", async () => {
  let active = ["a"];
  let response = ["b", "a"];

  const transitions = createToolTransitions({
    getActiveTools: () => active,
    async setActiveTools() { active = response; },
  }, names => names);

  assert.deepEqual(await transitions.write(["a", "b"]), ["b", "a"]);
  assert.equal(transitions.error, null);

  for (response of [["a"], ["a", "a"]]) {
    await transitions.write(["a", "b"]);
    assert.match(transitions.error, /did not apply/);
  }
});
