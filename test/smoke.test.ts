/** Tooling smoke test keeps Bun test harness wired before deeper suites run. */

import { expect, test } from "bun:test";

test("tooling baseline smoke", () => {
  expect(true).toBe(true);
});
