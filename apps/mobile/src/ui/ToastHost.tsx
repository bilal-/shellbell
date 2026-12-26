import { useCallback, useLayoutEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { useConnectionsStore } from "../store/connections";
import { Toast } from "./Toast";

/**
 * Renders whichever computer currently has a toast (spec 12 lost-input, spec 10.8 foreground
 * rings). Mounted at the root so a ring that arrives while the user is on the computers or
 * sessions list is visible immediately instead of surfacing later on a session screen.
 */
export function ToastHost({
  onOpen,
}: {
  onOpen: (fp: string, sessionId: string, instance?: string) => void;
}) {
  /** The computer whose message shows: another's waits, rather than take its place under a tap. */
  const showing = useRef<string | null>(null);
  const fp = useConnectionsStore((s) => {
    const has = (k: string | null) => k !== null && s.byComputer[k]?.toast !== undefined;
    return has(showing.current) ? showing.current : (Object.keys(s.byComputer).find(has) ?? null);
  });
  useLayoutEffect(() => {
    showing.current = fp;
  }, [fp]);
  const text = useConnectionsStore((s) => (fp === null ? null : (s.byComputer[fp]?.toast ?? null)));
  const about = useConnectionsStore((s) => {
    const about = fp === null ? undefined : s.byComputer[fp]?.toastSession;
    return about && about.text === text ? about : null;
  });
  const onDone = useCallback(() => {
    if (fp === null) return;
    useConnectionsStore.getState().patch(fp, () => ({ toast: undefined, toastSession: undefined }));
  }, [fp]);

  if (fp === null || text === null) return null;
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <Toast
        text={text}
        about={about?.sessionId}
        onDone={onDone}
        onOpen={
          about === null
            ? undefined
            : () => {
                onDone();
                onOpen(fp, about.sessionId, about.instance);
              }
        }
      />
    </View>
  );
}
