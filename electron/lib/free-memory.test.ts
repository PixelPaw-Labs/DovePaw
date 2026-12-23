import { describe, expect, it, vi } from "vitest";
import {
  type CacheSession,
  formatFreedMemory,
  formatMemory,
  freeMemory,
  sumProcessTreeKB,
} from "./free-memory";

function makeSession(): CacheSession & {
  clearCache: ReturnType<typeof vi.fn>;
  clearCodeCaches: ReturnType<typeof vi.fn>;
} {
  return {
    clearCache: vi.fn(() => Promise.resolve()),
    clearCodeCaches: vi.fn(() => Promise.resolve()),
  };
}

describe("freeMemory", () => {
  it("closes browser tabs, clears every session's caches, and measures before and after", async () => {
    const a = makeSession();
    const b = makeSession();
    const closeBrowserTabs = vi.fn();
    const measureKB = vi.fn().mockResolvedValueOnce(3072).mockResolvedValueOnce(1024);

    const result = await freeMemory({
      sessions: [a, b],
      closeBrowserTabs,
      measureKB,
      settle: () => Promise.resolve(),
    });

    expect(closeBrowserTabs).toHaveBeenCalledOnce();
    for (const s of [a, b]) {
      expect(s.clearCache).toHaveBeenCalledOnce();
      expect(s.clearCodeCaches).toHaveBeenCalledWith({});
    }
    expect(result).toEqual({ beforeKB: 3072, afterKB: 1024 });
  });

  it("measures after settling, not before", async () => {
    const order: string[] = [];
    await freeMemory({
      sessions: [],
      closeBrowserTabs: () => order.push("close"),
      measureKB: () => {
        order.push("measure");
        return Promise.resolve(0);
      },
      settle: () => {
        order.push("settle");
        return Promise.resolve();
      },
    });

    expect(order).toEqual(["measure", "close", "settle", "measure"]);
  });
});

describe("sumProcessTreeKB", () => {
  const ps = [
    "    1     0   500",
    "  100     1  1000",
    "  101   100   200",
    "  102   101    30",
    "  200     1  9999",
    "",
  ].join("\n");

  it("sums the root and all its descendants", () => {
    expect(sumProcessTreeKB(ps, 100)).toBe(1230);
  });

  it("ignores processes outside the tree", () => {
    expect(sumProcessTreeKB(ps, 101)).toBe(230);
  });

  it("returns 0 for an unknown root", () => {
    expect(sumProcessTreeKB(ps, 999)).toBe(0);
  });
});

describe("formatMemory", () => {
  it("uses MB below 1 GB and GB with one decimal above", () => {
    expect(formatMemory(512 * 1024)).toBe("512 MB");
    expect(formatMemory(2.5 * 1024 * 1024)).toBe("2.5 GB");
  });
});

describe("formatFreedMemory", () => {
  it("reports the freed amount", () => {
    expect(formatFreedMemory({ beforeKB: 3 * 1024 * 1024, afterKB: 1024 * 1024 })).toBe(
      "Freed 2.0 GB (3.0 GB → 1.0 GB)",
    );
  });

  it("never reports a negative amount when memory grew", () => {
    expect(formatFreedMemory({ beforeKB: 1024, afterKB: 4096 })).toBe("Freed 0 MB (1 MB → 4 MB)");
  });
});
