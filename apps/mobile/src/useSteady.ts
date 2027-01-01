import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * `fn` as one function for the life of the component, which calls whichever `fn` was last given:
 * for a handler handed to a child that shouldn't draw again each time its parent does. Only for
 * functions called from events, never while drawing. `undefined` stays `undefined`.
 */
// biome-ignore lint/suspicious/noExplicitAny: any function's arguments pass through as they are.
export function useSteady<T extends (...args: any[]) => unknown>(fn: T): T;
// biome-ignore lint/suspicious/noExplicitAny: any function's arguments pass through as they are.
export function useSteady<T extends (...args: any[]) => unknown>(fn: T | undefined): T | undefined;
// biome-ignore lint/suspicious/noExplicitAny: any function's arguments pass through as they are.
export function useSteady<T extends (...args: any[]) => unknown>(fn: T | undefined): T | undefined {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  const steady = useCallback((...args: Parameters<T>) => latest.current?.(...args), []);
  return fn ? (steady as T) : undefined;
}
