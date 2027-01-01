import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Text, View } from "react-native";
import { connectionManager } from "../net/manager";
import { useComputersStore } from "../store/computers";
import { tokens } from "../theme/tokens";
import { TextButton } from "../ui/TextButton";
import { Toggle } from "../ui/Toggle";
import { DEVICE } from "../util/device-word";
import { expoNotificationsApi, type PermissionState, registerPushTokenWhenConnected } from ".";

/**
 * Whether this computer may ring the phone. The phone's own permission counts too: while it is
 * off the switch says off, and turning it on asks for it, or opens Settings once the system no
 * longer lets the app ask.
 */
export function ComputerNotifications({ fp, enabled }: { fp: string; enabled: boolean }) {
  const update = useComputersStore((s) => s.update);
  const [permission, setPermission] = useState<PermissionState | null>(null);
  const check = useCallback(
    () =>
      expoNotificationsApi.getPermissions().then(setPermission, () => {
        // Unknown: the switch then shows only the choice made here.
      }),
    [],
  );
  useEffect(() => {
    void check();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void check();
    });
    return () => subscription.remove();
  }, [check]);
  const blocked = permission?.granted === false;
  // Allowed at last, here or in Settings: no computer could be told how to ring this phone before.
  const wasBlocked = useRef(false);
  useEffect(() => {
    if (blocked) wasBlocked.current = true;
    else if (permission && wasBlocked.current) {
      wasBlocked.current = false;
      for (const computer of useComputersStore.getState().computers)
        if (computer.pushEnabled && !computer.removing)
          void registerPushTokenWhenConnected(computer.fp);
    }
  }, [blocked, permission]);

  const allow = async () => {
    try {
      if (!permission?.canAskAgain) return await Linking.openSettings();
      setPermission(await expoNotificationsApi.requestPermissions());
    } catch {
      void check();
    }
  };
  const change = (on: boolean) => {
    update(fp, { pushEnabled: on });
    connectionManager.notifyPushToggle(fp, on);
    if (on && blocked) void allow();
  };

  return (
    <View style={{ gap: 4 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <Text style={{ color: tokens.text, fontSize: 15, flexShrink: 1 }}>
          Notifications for this computer
        </Text>
        <Toggle
          accessibilityLabel="Notifications for this computer"
          value={enabled && !blocked}
          onValueChange={change}
        />
      </View>
      {enabled && blocked ? (
        <View style={{ alignItems: "flex-start" }}>
          <Text style={{ color: tokens.textMuted, fontSize: 13 }}>
            Notifications are off for Shellbell on this {DEVICE}, so this computer can’t ring you.
          </Text>
          <View style={{ marginLeft: -8 }}>
            <TextButton
              text={permission.canAskAgain ? "Allow notifications" : "Open Settings"}
              label={permission.canAskAgain ? "Allow notifications" : "Open Settings"}
              onPress={() => void allow()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
