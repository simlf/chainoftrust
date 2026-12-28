import { describe, expect, it } from "vitest";
import * as entry from "../src/index";

// Intent: `npm run dev` starts. The exported number that stopped it passed the
// type check, this suite and the dry-run build, so nothing in CI could see it.
describe("the Worker's entry module", () => {
  it("exports nothing the local runtime refuses to start with", () => {
    const refused = Object.entries(entry)
      .filter(([, value]) => {
        const kind = typeof value;
        return !(kind === "function" || (kind === "object" && value !== null));
      })
      .map(([name]) => name);

    expect(refused).toEqual([]);
  });
});
