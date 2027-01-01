import type { DirectRouteStats } from "@shellbell/protocol";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useShallow } from "zustand/react/shallow";
import { connectionManager } from "../net/manager";
import { useConnectionsStore } from "../store/connections";
import { useNetworkStore } from "../store/network";
import { tokens } from "../theme/tokens";
import { directRouteDetail, transportPresentation } from "../util/transport-state";
import { AppIcon } from "./AppIcon";
import { usePauseShown } from "./usePauseShown";

/**
 * The committed terminal route, never an inference from Wi-Fi, 5G, or socket presence.
 * `pausedOnly` keeps it out of the way while terminal traffic flows; the session header's
 * connection dot covers that state.
 */
export function TransportStatus({ fp, pausedOnly = false }: { fp: string; pausedOnly?: boolean }) {
  const network = useNetworkStore((s) => s.snapshot);
  const { online, label, detail, tone, busy } = useConnectionsStore(
    useShallow((s) => {
      const c = s.byComputer[fp];
      const presentation = transportPresentation(c, network);
      return {
        online: c?.status === "online",
        label: presentation.label,
        detail: presentation.detail,
        tone: presentation.tone,
        busy: presentation.busy,
      };
    }),
  );
  const pauseShown = usePauseShown(fp);
  const [expanded, setExpanded] = useState(false);
  const color =
    tone === "direct"
      ? tokens.accents.emerald
      : tone === "offline"
        ? tokens.textMuted
        : tokens.accents.blue;
  const details = pausedOnly || expanded || !online;
  const canExpand = !pausedOnly && online && tone === "direct";
  const route = useRouteStats(fp, canExpand && expanded);
  if (pausedOnly && !pauseShown) return null;
  return (
    <View
      style={{
        paddingHorizontal: 16,
        paddingVertical: 8,
        gap: 6,
        backgroundColor: tokens.surface,
        borderBottomWidth: 1,
        borderBottomColor: tokens.border,
      }}
    >
      <Pressable
        accessibilityRole={canExpand ? "button" : "text"}
        accessibilityLabel={`Connection: ${label}`}
        accessibilityHint={canExpand ? "Show or hide connection details" : undefined}
        accessibilityState={canExpand ? { expanded: details } : undefined}
        disabled={!canExpand}
        onPress={() => setExpanded((value) => !value)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: canExpand ? 44 : 24,
        }}
      >
        {busy ? (
          <ActivityIndicator size="small" color={color} />
        ) : (
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
        )}
        <Text
          accessibilityLiveRegion="polite"
          style={{ color, fontSize: 13, fontWeight: "600", flex: 1 }}
        >
          {label}
        </Text>
        {canExpand ? (
          <AppIcon
            name={details ? "chevronUp" : "chevronDown"}
            size={16}
            color={tokens.textMuted}
          />
        ) : null}
      </Pressable>
      {details ? <Text style={{ color: tokens.textMuted, fontSize: 12 }}>{detail}</Text> : null}
      {details && route ? (
        <Text style={{ color: tokens.textMuted, fontSize: 12 }}>{route}</Text>
      ) : null}
    </View>
  );
}

const ROUTE_POLL_MS = 2000;

/** While the Direct row is open: the route's measurements, refreshed every two seconds. */
function useRouteStats(fp: string, active: boolean): string | null {
  const [detail, setDetail] = useState<string | null>(null);
  useEffect(() => {
    if (!active) {
      setDetail(null);
      return;
    }
    let live = true;
    const read = () => {
      const connection = connectionManager.get(fp);
      if (!connection) return;
      connection
        .routeStats()
        .then((stats: DirectRouteStats | null) => {
          if (live)
            setDetail(
              directRouteDetail(stats, connection.transportDiagnostics.directSetupMs ?? null),
            );
        })
        .catch(() => {});
    };
    read();
    const timer = setInterval(read, ROUTE_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [fp, active]);
  return detail;
}
