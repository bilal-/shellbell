import { RELAY_URL_MAX_LENGTH } from "@shellbell/protocol";
/** Relay origins match pairing QR rules; an insecure origin needs explicit local-test consent. */
export function parseRelaySetting(value: string, allowInsecure: boolean): string {
  const url = new URL(value.trim());
  if (url.protocol !== "wss:" && !(allowInsecure && url.protocol === "ws:"))
    throw new Error(
      // The switch only shows for a ws:// address, so nothing else is pointed at it.
      url.protocol === "ws:"
        ? "This address isn't encrypted. Use wss://, or turn on the switch for local testing."
        : "Use an address that starts with wss://.",
    );
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error(
      "Use a relay origin such as wss://relay.example.com, without a path or credentials.",
    );
  const origin = `${url.protocol}//${url.host}`;
  if (origin.length > RELAY_URL_MAX_LENGTH) throw new Error("Relay URL is too long.");
  return origin;
}
