import { base64 } from "../base64";
import { VT_MESSAGE_BYTES } from "./vt-limits";
import type { VtHistoryHeader } from "./vt-replay-log";

export { VT_MESSAGE_BYTES } from "./vt-limits";
export type VtCheckpointCommand =
  /** `stitch`: keep old rows above an overlapping idle/reconnect seed, committed when it completes. */
  | { kind: "capture"; cols: number; rows: number; stitch?: "idle" | "reconnect" }
  | {
      kind: "restore";
      cols: number;
      rows: number;
      history: VtHistoryHeader;
      nativeSeed?: true;
      nativePage?: { rows: number; proof: string };
    }
  | { kind: "history"; offset: number }
  | {
      kind: "seed";
      complete: boolean;
      native?: { rows: number; proof: string; precedingRows: number };
    }
  | { kind: "tail" }
  | { kind: "present" };

/** One bounded local WebView operation. Epoch fences reload/replay/source transitions. */
export interface TerminalVtMessage {
  document: string;
  sequence: number;
  /** Optional only for legacy local renderer fixtures. Native bridges always provide it. */
  epoch?: number;
  reset?: { cols: number; rows: number };
  checkpoint?: VtCheckpointCommand;
  /** Canonical base64, at most VT_MESSAGE_BYTES decoded. */
  data: string;
}

export type VtRenderError =
  | "invalid-transfer"
  | "checkpoint-missing"
  | "renderer"
  | "history-rebuild";
export type VtRendererEvent = { document: string; sequence: number; epoch: number } & (
  | { type: "vt-ack" }
  | { type: "vt-progress" }
  | { type: "vt-error"; reason: VtRenderError }
  | { type: "vt-history-start"; history: VtHistoryHeader }
  | { type: "vt-history-part"; offset: number; data: string }
  | { type: "vt-history-end" }
  | { type: "vt-native-proof"; valid: boolean; normalRows: number }
);

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Every byte the terminal shows crosses to its page as base64, and its history comes back the
 * same way: the engine's own coder does both, many times faster than a loop here.
 */
export function encodeVtBytes(bytes: Uint8Array): string {
  if (bytes.byteLength > VT_MESSAGE_BYTES) throw new Error("Terminal byte message too large");
  return base64(bytes);
}

export function decodeVtBytes(text: string): Uint8Array {
  if (
    typeof text !== "string" ||
    text.length > Math.ceil(VT_MESSAGE_BYTES / 3) * 4 ||
    text.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(text)
  )
    throw new Error("Invalid terminal byte message");
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const size = (text.length / 4) * 3 - padding;
  if (size < 0 || size > VT_MESSAGE_BYTES) throw new Error("Invalid terminal byte message");
  // Only the one spelling of each message is taken: the bits a padded end leaves over are zero.
  if (
    (padding === 2 && (BASE64.indexOf(text[text.length - 3]!) & 15) !== 0) ||
    (padding === 1 && (BASE64.indexOf(text[text.length - 2]!) & 3) !== 0)
  )
    throw new Error("Invalid terminal byte message");
  const raw = atob(text);
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at++) bytes[at] = raw.charCodeAt(at);
  return bytes;
}
