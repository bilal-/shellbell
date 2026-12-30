import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import { RelaySetting } from "../../../src/components/RelaySetting";
import { unpairComputer } from "../../../src/net/unpair-computer";
import { ComputerNotifications } from "../../../src/notifications/ComputerNotifications";
import { useComputersStore } from "../../../src/store/computers";
import { useConnectionsStore } from "../../../src/store/connections";
import { tokens } from "../../../src/theme/tokens";
import { activeBackends, backendLabel } from "../../../src/util/backends";
import { DEVICE } from "../../../src/util/device-word";

const ACCENT_KEYS = Object.keys(tokens.accents) as (keyof typeof tokens.accents)[];

export default function ComputerSettings() {
  const [removing, setRemoving] = useState(false);
  const { fp } = useLocalSearchParams<{ fp: string }>();
  const router = useRouter();
  const computer = useComputersStore((s) => s.computers.find((c) => c.fp === fp));
  const update = useComputersStore((s) => s.update);
  const conn = useConnectionsStore((s) => s.byComputer[fp ?? ""]);
  const backends = activeBackends(conn?.hello);

  if (!fp || !computer) return null;

  const unpair = () => {
    Alert.alert(
      "Unpair this computer?",
      "You can re-pair any time by scanning its QR code again.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Unpair",
          style: "destructive",
          onPress: async () => {
            if (removing) return;
            setRemoving(true);
            try {
              await unpairComputer(computer);
              router.replace("/");
            } catch {
              Alert.alert(
                "Could not finish unpairing",
                "This computer will stay disconnected. Tap Finish unpairing to retry local cleanup.",
              );
            } finally {
              setRemoving(false);
            }
          },
        },
      ],
    );
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: tokens.bg }}
      contentContainerStyle={{
        padding: 16,
        gap: 24,
        width: "100%",
        maxWidth: tokens.settingsWidth + 32,
        alignSelf: "center",
      }}
      contentInsetAdjustmentBehavior="automatic"
    >
      <View style={{ gap: 4 }}>
        <Text style={{ color: tokens.textMuted, fontSize: 12, letterSpacing: 1 }}>COMPUTER</Text>
        <Text style={{ color: tokens.text, fontSize: 17 }}>{computer.name}</Text>
      </View>

      {backends.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: tokens.textMuted, fontSize: 12, letterSpacing: 1 }}>TERMINALS</Text>
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {backends.map((b) => (
              <View
                key={b.name}
                style={{
                  borderWidth: 1,
                  borderColor: tokens.border,
                  borderRadius: 999,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                }}
              >
                <Text style={{ color: tokens.text, fontSize: 13 }}>
                  {backendLabel(b.name, conn?.hello?.backendCatalog)}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}

      <RelaySetting key={fp} fp={fp} relayUrl={computer.relayUrl} />

      <View style={{ gap: 8 }}>
        <Text style={{ color: tokens.textMuted, fontSize: 12, letterSpacing: 1 }}>ACCENT</Text>
        <View style={{ flexDirection: "row", gap: 10, flexWrap: "wrap" }}>
          {ACCENT_KEYS.map((key) => (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityLabel={`Accent ${key}`}
              accessibilityState={{ selected: computer.accent === key }}
              onPress={() => update(fp, { accent: key })}
              style={{
                width: 44,
                height: 44,
                borderRadius: 22,
                backgroundColor: tokens.accents[key],
                borderWidth: computer.accent === key ? 3 : 0,
                borderColor: tokens.text,
              }}
            />
          ))}
        </View>
      </View>

      <ComputerNotifications fp={fp} enabled={computer.pushEnabled} />

      <View style={{ gap: 8 }}>
        <Pressable
          onPress={unpair}
          accessibilityRole="button"
          accessibilityState={{ disabled: removing, busy: removing }}
          disabled={removing}
          style={{
            backgroundColor: tokens.surface2,
            borderColor: tokens.accents.rose,
            borderWidth: 1,
            borderRadius: tokens.radius.md,
            paddingVertical: 12,
            alignItems: "center",
          }}
        >
          <Text style={{ color: tokens.accents.rose, fontSize: 15 }}>
            {removing ? "Removing…" : computer.removing ? "Finish unpairing" : "Unpair"}
          </Text>
        </Pressable>
        <Text style={{ color: tokens.textFaint, fontSize: 12 }}>
          Removes this computer and its notification keys from this {DEVICE}. If the computer is
          unreachable, also remove this {DEVICE} with `shellbell unpair` there.
        </Text>
      </View>
    </ScrollView>
  );
}
