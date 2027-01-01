import { Text, type TextProps } from "react-native";
import { useLiveRegion } from "./announce";

/** Text a screen reader says when it appears or changes, on iOS as on Android. */
export function LiveText({
  children,
  ...props
}: Omit<TextProps, "children"> & { children: string }) {
  useLiveRegion(children);
  return (
    <Text accessibilityLiveRegion="polite" {...props}>
      {children}
    </Text>
  );
}
