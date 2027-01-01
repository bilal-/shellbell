import type { Terminal } from "@xterm/xterm";

/** A renderer that is paused or gone never draws; the rebuild goes ahead without a picture. */
const DRAW_MS = 150;

/** Resolves just after the terminal has drawn, while its canvas can still be read. */
function drawn(term: Terminal, then: () => void = () => {}): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      listener.dispose();
      resolve();
    };
    const timer = setTimeout(done, DRAW_MS);
    const listener = term.onRender(() => {
      then();
      done();
    });
    term.refresh(0, term.rows - 1);
  });
}

/** A terminal opened for the first time has no picture worth waiting a frame for. */
function blank(term: Terminal): boolean {
  const { active } = term.buffer;
  for (let row = 0; row < term.rows; row++)
    if (active.getLine(active.viewportY + row)?.translateToString(true)) return false;
  return true;
}

/**
 * Keeps the last picture of the terminal over it while its buffer is emptied and built again, so
 * coming back from another app never flashes an empty screen.
 */
export class TerminalStill {
  private picture: HTMLElement | null = null;
  /** Counts rebuilds, so one that ends late leaves the next one's picture alone. */
  private rebuild = 0;

  async hold(term: Terminal): Promise<void> {
    this.rebuild++;
    // A picture still up from the last rebuild serves this one too.
    if (this.picture?.isConnected || blank(term)) return;
    await drawn(term, () => {
      const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
      if (!screen?.parentElement || !screen.clientWidth) return;
      const copy = screen.cloneNode(true) as HTMLElement;
      // Cloning a canvas leaves its pixels behind.
      const from = screen.querySelectorAll("canvas");
      copy.querySelectorAll("canvas").forEach((canvas, index) => {
        canvas.getContext("2d")?.drawImage(from[index]!, 0, 0);
      });
      copy.querySelector(".xterm-helpers")?.remove();
      copy.setAttribute("aria-hidden", "true");
      copy.dataset.still = "";
      Object.assign(copy.style, {
        position: "absolute",
        left: "0",
        top: "0",
        // Level with the frame's line, which comes later and so stays on top.
        zIndex: "1",
        pointerEvents: "none",
        background: String(term.options.theme?.background ?? "#000"),
      });
      // After the real screen, which stays the first match for every lookup.
      screen.parentElement.append(copy);
      this.picture = copy;
    });
  }

  /** Takes the picture away once the terminal beneath it has drawn. */
  async release(term: Terminal): Promise<void> {
    if (!this.picture) return;
    const { rebuild } = this;
    await drawn(term);
    if (rebuild === this.rebuild) this.drop();
  }

  drop(): void {
    this.picture?.remove();
    this.picture = null;
  }
}
