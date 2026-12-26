import { shortAbsence } from "./short-absence";

const CHECK_MS = 1000;

/**
 * One stretch of time with the app off the screen, and how much of it the app spent suspended.
 * Timers stop with a suspended app, so a late tick shows for how long.
 */
export class Absence {
  private readonly since = Date.now();
  private checkedAt = this.since;
  private suspendedMs = 0;
  private readonly checker: ReturnType<typeof setInterval>;
  private grace: ReturnType<typeof setTimeout> | null = null;

  /** `over` is called once `graceMs` have passed with the app still away. */
  constructor(
    graceMs: number,
    private readonly over: () => void,
  ) {
    this.checker = setInterval(() => this.check(), CHECK_MS);
    this.wait(graceMs);
    shortAbsence?.begin(graceMs);
  }

  /** How long it has lasted. */
  get lasted(): number {
    return Date.now() - this.since;
  }

  /** The longest the app was suspended, up to now. */
  get suspended(): number {
    return Math.max(this.suspendedMs, Date.now() - this.checkedAt);
  }

  end(): void {
    clearInterval(this.checker);
    if (this.grace) clearTimeout(this.grace);
    this.grace = null;
    shortAbsence?.end();
  }

  private check(): void {
    this.suspendedMs = this.suspended;
    this.checkedAt = Date.now();
  }

  private wait(ms: number): void {
    const due = Date.now() + ms;
    this.grace = setTimeout(() => {
      this.grace = null;
      // A suspended app runs this late, just before it hears that it is active again.
      if (Date.now() - due > CHECK_MS) this.wait(CHECK_MS);
      else this.over();
    }, ms);
  }
}
