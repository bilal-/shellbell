import { Switch, type SwitchProps } from "react-native";
import { tokens } from "../theme/tokens";

/**
 * The system's switch, with a track that shows while it is off: the system's own is close to
 * black, and on this app's black it left a knob with nothing around it.
 */
export function Toggle(props: SwitchProps) {
  return (
    <Switch
      trackColor={{ false: tokens.textFaint }}
      ios_backgroundColor={tokens.textFaint}
      {...props}
    />
  );
}
