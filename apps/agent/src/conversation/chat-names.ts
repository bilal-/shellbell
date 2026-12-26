import { createHmac, hkdfSync } from "node:crypto";
import type { Identity } from "@shellbell/protocol";

/**
 * Makes the ids phones are told in place of an agent's own, which can't be learned or guessed
 * from them: the key comes from this computer's identity. Nothing is stored, and a chat keeps its
 * id when the service restarts, so a phone still knows which chat it has on screen.
 */
export function chatNames(identity: Identity): (chat: string) => string {
  const key = new Uint8Array(
    hkdfSync("sha256", identity.x25519.priv, "", "shellbell-chat-names-v1", 32),
  );
  return (chat) =>
    createHmac("sha256", key).update(chat).digest().subarray(0, 16).toString("base64url");
}
