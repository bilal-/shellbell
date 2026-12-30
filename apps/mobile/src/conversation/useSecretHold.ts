import { useCallback, useRef } from "react";
import { SECRET_SETTLE_MS } from "./liveTail";

/** A secret sent while `step` was running, at `at`. */
export interface SecretHold {
  readonly step: string | null;
  readonly at: number;
}

/**
 * Whether a secret's hold has ended: once its step has changed or the turn has finished, and not
 * before `SECRET_SETTLE_MS`. Blocked or unknown is not finished: the same step can resume and
 * echo the secret.
 */
export function secretHoldOver(
  hold: SecretHold,
  now: number,
  runningStep: string | null,
  turnFinished: boolean,
): boolean {
  return now - hold.at >= SECRET_SETTLE_MS && (runningStep !== hold.step || turnFinished);
}

/**
 * A secret was sent during this step: its echo may arrive at any time until the step ends, so
 * the screen stays private until then. `begin` starts the hold when a secret is sent.
 */
export function useSecretHold(
  runningStep: string | null,
  turnFinished: boolean,
): { readonly held: boolean; readonly begin: () => void } {
  const hold = useRef<SecretHold | null>(null);
  const stepNow = useRef(runningStep);
  stepNow.current = runningStep;
  if (hold.current && secretHoldOver(hold.current, Date.now(), runningStep, turnFinished))
    hold.current = null;
  const begin = useCallback(() => {
    hold.current = { step: stepNow.current, at: Date.now() };
  }, []);
  return { held: hold.current !== null, begin };
}
