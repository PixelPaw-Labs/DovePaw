import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { DOVEPAW_DIR } from "@@/lib/paths";

describe("test isolation", () => {
  it("never points tests at the user's real DovePaw data", () => {
    expect(DOVEPAW_DIR).not.toBe(join(homedir(), ".dovepaw"));
    expect(process.env.DOVEPAW_PORT).not.toBe("7473");
  });
});
