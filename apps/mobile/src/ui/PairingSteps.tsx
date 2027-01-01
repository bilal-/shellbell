import { Text, View } from "react-native";
import { tokens } from "../theme/tokens";
import { DEVICE } from "../util/device-word";

const STEPS = [
  "On your computer, install Shellbell from shellbell.dev.",
  "In its menu choose Pair Device…, or run shellbell pair in a terminal. It shows a code.",
  `Scan that code with this ${DEVICE}.`,
];

/** Where the pairing code comes from, for someone who has only installed the phone app. */
export function PairingSteps() {
  return (
    <View style={{ gap: 10, maxWidth: 420, alignSelf: "center" }}>
      {STEPS.map((step, index) => (
        <View key={step} accessible style={{ flexDirection: "row", gap: 10 }}>
          <Text style={{ color: tokens.text, fontSize: 15, fontWeight: "600" }}>{index + 1}.</Text>
          <Text style={{ color: tokens.textMuted, fontSize: 15, flexShrink: 1 }}>{step}</Text>
        </View>
      ))}
    </View>
  );
}
