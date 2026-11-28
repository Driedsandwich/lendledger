// Test doubles. Kept out of src/ so the shipped code has no fault injection in it.
import { MemoryBackend, type LedgerBackend } from "../src/core/backend";

export type FlakyMode = "ok" | "fail_before_write" | "fail_after_write" | "hang";

/** Wraps a backend and fails in the two ways a real network write can: nothing written, or written but no answer. */
export class FlakyBackend implements LedgerBackend {
  readonly name = "flaky";
  mode: FlakyMode = "ok";
  writeAttempts = 0;
  constructor(readonly inner: MemoryBackend = new MemoryBackend()) {}
  readLog(): Promise<string> {
    return this.inner.readLog();
  }
  async appendEvent(line: string, commitMessage: string, actionId: string): Promise<void> {
    this.writeAttempts++;
    if (this.mode === "fail_before_write") throw new Error("network down before the write");
    if (this.mode === "hang") return new Promise<void>(() => undefined);
    await this.inner.appendEvent(line, commitMessage, actionId);
    if (this.mode === "fail_after_write") throw new Error("timed out after the write reached the backend");
  }
  hasAction(actionId: string): Promise<boolean> {
    return this.inner.hasAction(actionId);
  }
}
