/** Foreground resubscription backoff; subsequent attempts stay capped at thirty seconds. */
export const VIEW_RETRY_DELAYS_MS: readonly number[] = [
  250, 1000, 2000, 5000, 10_000, 20_000, 30_000,
];

/** What a run of retries belongs to: one view over one handshake of one connection. */
export interface ViewRetryOwner {
  readonly token: object;
  readonly connection: object;
  readonly generation: number;
}

interface Run extends ViewRetryOwner {
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * How long the view on screen waits before subscribing again after a failed delivery. One run at
 * a time: another view, connection or handshake starts afresh, and drops the wait of the last.
 */
export class ViewRetries {
  private run: Run | null = null;

  /** Whether the run under way is this owner's. */
  isFor(owner: ViewRetryOwner): boolean {
    const run = this.run;
    return (
      run?.token === owner.token &&
      run.connection === owner.connection &&
      run.generation === owner.generation
    );
  }

  /** Whether any run is under way, and whether it is waiting to try again. */
  get started(): boolean {
    return this.run !== null;
  }
  get waiting(): boolean {
    return this.run?.timer !== undefined;
  }

  /** The owner's next try waits the shortest time again. */
  reset(owner: ViewRetryOwner): void {
    this.runFor(owner).attempts = 0;
  }

  /** One try made: the next waits longer, up to the longest wait. */
  spend(owner: ViewRetryOwner): void {
    const run = this.runFor(owner);
    run.attempts = Math.min(run.attempts + 1, VIEW_RETRY_DELAYS_MS.length - 1);
  }

  /** Calls `fire` after the owner's wait, unless a wait is under way or the run is over by then. */
  schedule(owner: ViewRetryOwner, fire: () => void): void {
    const run = this.runFor(owner);
    if (run.timer) return;
    run.timer = setTimeout(
      () => {
        run.timer = undefined;
        if (this.run === run) fire();
      },
      VIEW_RETRY_DELAYS_MS[Math.min(run.attempts, VIEW_RETRY_DELAYS_MS.length - 1)],
    );
  }

  /** Stops waiting; the run keeps how many tries it has made. */
  clearTimer(): void {
    const run = this.run;
    if (run?.timer) clearTimeout(run.timer);
    if (run) run.timer = undefined;
  }

  /** The view is gone: no run, and nothing waiting. */
  forget(): void {
    this.clearTimer();
    this.run = null;
  }

  private runFor(owner: ViewRetryOwner): Run {
    if (this.isFor(owner)) return this.run!;
    this.clearTimer();
    const fresh = {
      token: owner.token,
      connection: owner.connection,
      generation: owner.generation,
      attempts: 0,
    };
    this.run = fresh;
    return fresh;
  }
}
