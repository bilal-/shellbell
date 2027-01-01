import { usePathname, useRouter } from "expo-router";
import { Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useComputersStore } from "../store/computers";
import { tokens } from "../theme/tokens";
import { HeaderButton } from "../ui/HeaderButton";
import { useSplitView } from "../ui/split-view";
import { openBesideList, sessionInPath } from "./open-session";
import { SessionList } from "./SessionList";

/** A computer's sessions, kept on screen beside the one that is open. */
export function SessionSidebar({ fp }: { fp: string }) {
  const insets = useSafeAreaInsets();
  const { sidebar } = useSplitView();
  const router = useRouter();
  const pathname = usePathname();
  const name = useComputersStore((s) => s.computers.find((c) => c.fp === fp)?.name);
  return (
    <View
      testID="session-sidebar"
      style={{
        width: sidebar,
        paddingTop: insets.top,
        backgroundColor: tokens.bg,
        borderRightWidth: 1,
        borderRightColor: tokens.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 4 }}>
        <HeaderButton icon="left" label="Back to computers" onPress={() => router.dismissTo("/")} />
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={{ flex: 1, color: tokens.text, fontSize: 17, fontWeight: "600" }}
        >
          {name ?? "Computer"}
        </Text>
        <HeaderButton
          icon="settings"
          label="Computer settings"
          onPress={() => {
            const path = `/c/${fp}/settings` as const;
            if (pathname !== path) router.push(path);
          }}
        />
      </View>
      <SessionList
        key={fp}
        fp={fp}
        beside
        selectedId={sessionInPath(pathname, fp)}
        onOpen={(sessionId) => openBesideList(router, pathname, fp, sessionId)}
      />
    </View>
  );
}
