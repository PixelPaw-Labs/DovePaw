// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { sessionRunner } from "../session-runner";

const onComplete = vi.fn();
const onAbort = vi.fn();

beforeEach(() => {
  sessionRunner.abortAll();
  onComplete.mockReset();
  onAbort.mockReset();
  sessionRunner.configure({ onComplete, onAbort });
});

describe("sessionRunner", () => {
  it("aborts every turn registered for a session", () => {
    const first = new AbortController();
    const second = new AbortController();
    sessionRunner.register("s1", first, "label");
    sessionRunner.register("s1", second, "label");

    sessionRunner.abort("s1");

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(sessionRunner.isRunning("s1")).toBe(false);
    expect(onAbort).toHaveBeenCalledWith("s1");
  });

  it("stays running until the last turn completes", () => {
    const first = new AbortController();
    const second = new AbortController();
    sessionRunner.register("s1", first, "label");
    sessionRunner.register("s1", second, "label");

    sessionRunner.complete("s1", first);
    expect(sessionRunner.isRunning("s1")).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();

    sessionRunner.complete("s1", second);
    expect(sessionRunner.isRunning("s1")).toBe(false);
    expect(onComplete).toHaveBeenCalledWith("s1");
  });

  it("a finished earlier turn does not stop a later turn from being stopped", () => {
    const first = new AbortController();
    const second = new AbortController();
    sessionRunner.register("s1", first, "label");
    sessionRunner.register("s1", second, "label");

    sessionRunner.complete("s1", first);
    sessionRunner.abort("s1");

    expect(second.signal.aborted).toBe(true);
  });

  it("ignores complete for a session that was already stopped", () => {
    const controller = new AbortController();
    sessionRunner.register("s1", controller, "label");
    sessionRunner.abort("s1");

    sessionRunner.complete("s1", controller);

    expect(onComplete).not.toHaveBeenCalled();
  });
});
