import { useCallback, useEffect, useRef, useState } from "react";
import { connectionManager } from "../net/manager";
import { useConnectionsStore } from "../store/connections";
import { type FileLoad, type FileResume, loadFile, type ReadPiece } from "./file-load";

/**
 * A file on the computer, loaded for the viewer once `allowed`, and again on `again`.
 *
 * A load the connection ended keeps the pieces it has for the next try at the same file, and is
 * tried again when the computer is reached again: nobody should have to notice that and press
 * Try again. `waiting` says a load is in that state, with the computer still out of reach.
 */
export function useFileLoad(fp: string, sessionId: string, path: string, allowed: boolean) {
  const [load, setLoad] = useState<FileLoad | null>(null);
  /** How much of a file of many pieces has come, as a whole percentage. */
  const [percent, setPercent] = useState<number | null>(null);
  const [tries, setTries] = useState(0);
  /**
   * Each piece by the connection there is now: a route that changed part way through a file has
   * a new one, and the one it started on answers no more.
   */
  const read = useCallback<ReadPiece>(
    (request) => {
      const connection = connectionManager.get(fp);
      if (!connection?.online) throw new Error("offline");
      return connection.readFile(request);
    },
    [fp],
  );
  const again = useCallback(() => setTries((value) => value + 1), []);
  const resume = useRef<{ key: string; hold: FileResume }>({ key: "", hold: {} });
  const status = useConnectionsStore((s) => s.byComputer[fp]?.status);
  const online = status === "online";
  const wasOnline = useRef(online);
  /** How many times the computer has been reached again, and the count when this load began. */
  const reached = useRef(0);
  const began = useRef(0);
  useEffect(() => {
    if (online && !wasOnline.current) reached.current += 1;
    wasOnline.current = online;
    // Also when the load says so only after the computer is back: its last piece can fail late.
    if (online && load && !load.ok && load.error === "offline" && began.current < reached.current)
      setTries((value) => value + 1);
  }, [online, load]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tries` loads again.
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    setLoad(null);
    setPercent(null);
    began.current = reached.current;
    // What came of this file on a try the connection ended is carried on from.
    const key = `${fp}\n${sessionId}\n${path}`;
    if (resume.current.key !== key) resume.current = { key, hold: {} };
    const { hold } = resume.current;
    if (!connectionManager.get(fp)?.online) {
      setLoad({ ok: false, error: "offline" });
      return;
    }
    void loadFile(
      read,
      sessionId,
      path,
      () => cancelled,
      // Told a whole percent at a time, so a long file draws its screen a hundred times at most.
      (loaded, total) => setPercent(Math.floor((loaded / total) * 100)),
      hold,
    ).then((result) => {
      if (!cancelled) setLoad(result);
    });
    return () => {
      cancelled = true;
    };
  }, [fp, sessionId, path, tries, allowed]);

  // Not for a computer this phone has stopped trying to reach: that one isn't coming back.
  const waiting =
    !online &&
    status !== undefined &&
    status !== "error" &&
    status !== "idle" &&
    load !== null &&
    !load.ok &&
    load.error === "offline";
  return { load, setLoad, percent, read, again, tries, waiting };
}
