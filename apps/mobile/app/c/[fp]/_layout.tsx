import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback } from "react";
import { View } from "react-native";
import { SessionSidebar } from "../../../src/sessions/SessionSidebar";
import { useComputersStore } from "../../../src/store/computers";
import { tokens } from "../../../src/theme/tokens";
import { HeaderButton } from "../../../src/ui/HeaderButton";
import { SettingsButton } from "../../../src/ui/SettingsButton";
import { useSplitView } from "../../../src/ui/split-view";
import { LocalLinkContext, openLocalLink } from "../../../src/web/links";

export default function ComputerLayout() {
  const { fp } = useLocalSearchParams<{ fp: string }>();
  const router = useRouter();
  const computer = useComputersStore((s) => s.computers.find((c) => c.fp === fp));
  const { split } = useSplitView();
  const localLink = useCallback((url: string) => openLocalLink(fp, url), [fp]);
  return (
    <LocalLinkContext.Provider value={localLink}>
      {/* The stack keeps its place in the tree either way, so turning or folding the device, or
          hiding the list, never remounts the open session. */}
      <View style={{ flex: 1, flexDirection: "row", backgroundColor: tokens.bg }}>
        {split && fp ? <SessionSidebar fp={fp} /> : null}
        <View key="detail" style={{ flex: 1, minWidth: 0 }}>
          <Stack
            screenOptions={{
              headerStyle: { backgroundColor: tokens.bg },
              headerTintColor: tokens.text,
              contentStyle: { backgroundColor: tokens.bg },
            }}
          >
            <Stack.Screen
              name="index"
              options={{
                headerShown: !split,
                title: computer?.name ?? "Computer",
                headerLeft: () => (
                  <HeaderButton
                    icon="left"
                    label="Back to computers"
                    onPress={() => router.dismissTo("/")}
                  />
                ),
                headerRight: () => (
                  <SettingsButton href={`/c/${fp}/settings`} label="Computer settings" />
                ),
              }}
            />
            <Stack.Screen name="settings" options={{ title: "Computer settings" }} />
            <Stack.Screen name="s/[sid]" options={split ? { animation: "none" } : undefined} />
            <Stack.Screen name="page" />
            <Stack.Screen name="file" options={{ title: "File" }} />
          </Stack>
        </View>
      </View>
    </LocalLinkContext.Provider>
  );
}
