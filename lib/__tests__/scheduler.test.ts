import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDef } from "../agents";

const mockExternalPackagesInBundle = vi.fn();

vi.mock("../bundle-utils", () => ({
  externalPackagesInBundle: mockExternalPackagesInBundle,
}));

const { installAgentWithBundlePackages, scheduler } = await import("../scheduler");

describe("installAgentWithBundlePackages", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockExternalPackagesInBundle.mockReset();
  });

  it("installs each agent with the packages its own bundle imports", async () => {
    const installAgent = vi.spyOn(scheduler, "installAgent").mockResolvedValue({ skipped: false });
    mockExternalPackagesInBundle.mockImplementation((name: string) =>
      name === "writer" ? ["@anthropic-ai/claude-agent-sdk", "zod"] : ["@ladybugdb/core"],
    );
    const writer = { name: "writer" } as AgentDef;
    const builder = { name: "builder" } as AgentDef;

    await Promise.all([writer, builder].map(installAgentWithBundlePackages));

    expect(mockExternalPackagesInBundle).toHaveBeenCalledWith("writer");
    expect(mockExternalPackagesInBundle).toHaveBeenCalledWith("builder");
    expect(installAgent).toHaveBeenCalledWith(writer, ["@anthropic-ai/claude-agent-sdk", "zod"]);
    expect(installAgent).toHaveBeenCalledWith(builder, ["@ladybugdb/core"]);
  });

  it("propagates an install failure to the caller", async () => {
    vi.spyOn(scheduler, "installAgent").mockRejectedValue(new Error("launchctl failed"));
    mockExternalPackagesInBundle.mockReturnValue([]);

    await expect(installAgentWithBundlePackages({ name: "writer" } as AgentDef)).rejects.toThrow(
      "launchctl failed",
    );
  });
});
