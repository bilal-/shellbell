import { useEffect, useRef, useState } from "react";

/** The longest a jump to the latest row can take before scroll events count again. */
const JUMP_MS = 1500;

/**
 * The slide to the newest row after a tap on the button.
 *
 * While it runs, scroll events still report the list part way up, and Android can drop the last
 * one at the bottom, so they must not bring the button back. In a long chat the slide can also
 * stop part way, at rows that were being drawn and measured as it passed, with nothing to say
 * so: one that comes to rest short, or whose time is up, is finished by `land`, which puts the
 * list at the newest row without sliding. That row is always drawn, so it arrives; where the
 * list already is there, nothing is seen.
 */
export function useJump(slide: () => void, land: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef({ slide, land });
  latest.current = { slide, land };
  const [jump] = useState(() => {
    const end = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
    const finish = () => {
      end();
      latest.current.land();
    };
    return {
      /** Whether one is under way. */
      get running() {
        return timer.current !== null;
      },
      start() {
        end();
        timer.current = setTimeout(finish, JUMP_MS);
        latest.current.slide();
      },
      /** The owner took over the scroll, or the list is at the newest row. */
      end,
      finish,
    };
  });
  useEffect(() => jump.end, [jump]);
  return jump;
}
