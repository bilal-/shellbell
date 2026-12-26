/** Waits between tries at reading a computer's saved keys. */
export const KEY_RETRY_MS: readonly number[] = [300, 700, 1500, 3000, 5000, 10_000];
/** Misses that pass without a word on screen. */
const KEY_QUIET_MISSES = 3;

/**
 * A phone still unlocking refuses its saved keys for a moment, so they are tried again before and
 * after saying so. Counts each computer's misses since the app came to the front.
 */
export class KeyRetries {
  private readonly misses = new Map<
    string,
    { count: number; timer: ReturnType<typeof setTimeout> | null }
  >();

  constructor(
    private readonly say: (fp: string, quiet: boolean) => void,
    private readonly retry: () => void,
  ) {}

  missed(fp: string): void {
    const miss = this.misses.get(fp) ?? { count: 0, timer: null };
    // Another computer's try reads every key: only this one's own tries count.
    if (miss.timer) return;
    this.misses.set(fp, miss);
    this.say(fp, miss.count < KEY_QUIET_MISSES);
    const wait = KEY_RETRY_MS[miss.count++];
    if (wait === undefined) return;
    miss.timer = setTimeout(() => {
      miss.timer = null;
      this.retry();
    }, wait);
  }

  forget(fp: string): void {
    const timer = this.misses.get(fp)?.timer;
    if (timer) clearTimeout(timer);
    this.misses.delete(fp);
  }

  forgetAll(): void {
    for (const fp of [...this.misses.keys()]) this.forget(fp);
  }
}
