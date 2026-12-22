import { classifyWebLink } from "@shellbell/protocol";
import { Alert } from "react-native";

/**
 * Says so when `url` is an address Shellbell refuses, such as `http://localhost:3000\x` or
 * `http://example.com@localhost`, and returns true: it must never reach the phone's browser,
 * which reads such an address its own way (there, the first opens `localhost:3000/x` on the
 * phone itself).
 */
export function refuseLink(url: string): boolean {
  if (classifyWebLink(url).kind !== "refused") return false;
  Alert.alert(
    "Can't open this link",
    "This address could lead somewhere other than it shows, so Shellbell won't open it.",
  );
  return true;
}
