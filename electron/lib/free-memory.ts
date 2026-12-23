import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CacheSession {
  clearCache: () => Promise<void>;
  clearCodeCaches: (options: { urls?: string[] }) => Promise<void>;
}

export interface FreeMemoryDeps {
  sessions: CacheSession[];
  closeBrowserTabs: () => void;
  measureKB: () => Promise<number>;
  settle: () => Promise<void>;
}

export interface FreeMemoryResult {
  beforeKB: number;
  afterKB: number;
}

export async function freeMemory(deps: FreeMemoryDeps): Promise<FreeMemoryResult> {
  const beforeKB = await deps.measureKB();
  deps.closeBrowserTabs();
  await Promise.all(deps.sessions.flatMap((s) => [s.clearCache(), s.clearCodeCaches({})]));
  await deps.settle();
  return { beforeKB, afterKB: await deps.measureKB() };
}

/** Sums resident memory (KB) of rootPid and every descendant, from `ps -axo pid=,ppid=,rss=` output. */
export function sumProcessTreeKB(psOutput: string, rootPid: number): number {
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const line of psOutput.split("\n")) {
    const [pid, ppid, kb] = line.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(kb)) continue;
    rss.set(pid, kb);
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  let total = 0;
  const stack = [rootPid];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += rss.get(pid) ?? 0;
    stack.push(...(children.get(pid) ?? []));
  }
  return total;
}

export async function readProcessTreeKB(rootPid: number): Promise<number> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss="]);
  return sumProcessTreeKB(stdout, rootPid);
}

function toMB(kb: number): number {
  return Math.round(kb / 1024);
}

export function formatMemory(kb: number): string {
  const mb = toMB(kb);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}

export function formatFreedMemory({ beforeKB, afterKB }: FreeMemoryResult): string {
  const freedKB = Math.max(0, beforeKB - afterKB);
  return `Freed ${formatMemory(freedKB)} (${formatMemory(beforeKB)} → ${formatMemory(afterKB)})`;
}
