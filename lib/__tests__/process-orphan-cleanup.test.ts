// @vitest-environment node
import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { killProcessTree, listDescendantPids } from "../process-orphan-cleanup";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

const spawned: number[] = [];

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
});

async function startTreeWithForeignGroupChild(
  shellScript = "set -m; sleep 300 & echo $!; wait",
): Promise<{ root: ChildProcess; grandchildPid: number }> {
  const root = spawn("sh", ["-c", shellScript], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  spawned.push(root.pid!);
  const rl = createInterface({ input: root.stdout! });
  const firstLine = await new Promise<string>((resolve) => rl.once("line", resolve));
  rl.close();
  const grandchildPid = Number(firstLine.trim());
  spawned.push(grandchildPid);
  return { root, grandchildPid };
}

describe("listDescendantPids", () => {
  it("returns children of the given process", async () => {
    const { root, grandchildPid } = await startTreeWithForeignGroupChild();
    expect(listDescendantPids(root.pid!)).toContain(grandchildPid);
  });

  it("returns an empty list for a process with no children", () => {
    expect(listDescendantPids(2 ** 22 + 12345)).toEqual([]);
  });
});

describe("killProcessTree", () => {
  it("kills a descendant that lives in a different process group", async () => {
    const { root, grandchildPid } = await startTreeWithForeignGroupChild();
    expect(isAlive(grandchildPid)).toBe(true);

    killProcessTree(root.pid!, 50);

    expect(await waitFor(() => !isAlive(grandchildPid))).toBe(true);
    expect(await waitFor(() => !isAlive(root.pid!))).toBe(true);
  });

  it("escalates to SIGKILL for a descendant that ignores SIGTERM", async () => {
    const { root, grandchildPid } = await startTreeWithForeignGroupChild(
      "set -m; sh -c 'trap \"\" TERM; while :; do sleep 1; done' & echo $!; wait",
    );

    killProcessTree(root.pid!, 200);

    await new Promise((r) => setTimeout(r, 100));
    expect(isAlive(grandchildPid)).toBe(true);
    expect(await waitFor(() => !isAlive(grandchildPid))).toBe(true);
  });
});
