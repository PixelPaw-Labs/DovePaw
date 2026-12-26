interface RunnerEntry {
  controllers: Set<AbortController>;
  label: string;
}

export interface SessionStatusCallbacks {
  onComplete?: (sessionId: string) => void;
  onAbort?: (sessionId: string) => void;
}

class SessionRunner {
  private readonly sessions = new Map<string, RunnerEntry>();
  private callbacks: SessionStatusCallbacks = {};

  configure(callbacks: SessionStatusCallbacks): void {
    this.callbacks = callbacks;
  }

  register(sessionId: string, controller: AbortController, label: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      entry.controllers.add(controller);
      entry.label = label;
      return;
    }
    this.sessions.set(sessionId, { controllers: new Set([controller]), label });
  }

  abort(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    for (const controller of entry.controllers) controller.abort();
    this.sessions.delete(sessionId);
    this.callbacks.onAbort?.(sessionId);
  }

  complete(sessionId: string, controller: AbortController): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.controllers.delete(controller);
    if (entry.controllers.size > 0) return;
    this.sessions.delete(sessionId);
    this.callbacks.onComplete?.(sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getRunningSessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  abortAll(): void {
    for (const [sessionId, entry] of this.sessions) {
      for (const controller of entry.controllers) controller.abort();
      try {
        this.callbacks.onAbort?.(sessionId);
      } catch {
        // best-effort during shutdown
      }
    }
    this.sessions.clear();
  }
}

export const sessionRunner = new SessionRunner();
