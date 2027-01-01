/**
 * The session this phone last asked its computer to make. The computer's list names it a moment
 * later, or never on a computer with more sessions than one list holds; until then this is what
 * says that it is there, and a terminal.
 */
let last: string | null = null;

export function noteCreated(fp: string, sessionId: string): void {
  last = `${fp}\n${sessionId}`;
}

export function forgetCreated(fp: string, sessionId: string): void {
  if (wasCreated(fp, sessionId)) last = null;
}

export function wasCreated(fp: string, sessionId: string): boolean {
  return last === `${fp}\n${sessionId}`;
}
