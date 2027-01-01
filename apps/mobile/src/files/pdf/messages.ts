/** How many bytes of the file go to the page in one message: a multiple of 3, so each piece's
 * base64 stands alone, and small enough to cross the WebView's bridge without a stall. */
export const PDF_PIECE_BYTES = 261_120;

/** What the PDF page tells the app. */
export type PdfPageMessage =
  /** The page has loaded and can take a file. */
  | { readonly type: "ready" }
  /** A piece was taken in; the next may be sent. */
  | { readonly type: "piece"; readonly offset: number }
  /** The file is open; its first page is being drawn. */
  | { readonly type: "opened"; readonly pages: number }
  /** The page nearest the top of the screen. */
  | { readonly type: "page"; readonly page: number }
  /** Some of the file's text needs tables the page doesn't carry, and is left out. */
  | { readonly type: "partial" }
  /** `locked` it needs a password; `invalid` it isn't a PDF that can be read; else `failed`. */
  | { readonly type: "error"; readonly error: "locked" | "invalid" | "failed" };

export function parsePdfPageMessage(data: string): PdfPageMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const message = value as Record<string, unknown>;
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n);
  switch (message.type) {
    case "ready":
      return { type: "ready" };
    case "partial":
      return { type: "partial" };
    case "piece":
      return whole(message.offset) && message.offset >= 0
        ? { type: "piece", offset: message.offset }
        : null;
    case "opened":
      return whole(message.pages) && message.pages >= 1
        ? { type: "opened", pages: message.pages }
        : null;
    case "page":
      return whole(message.page) && message.page >= 1 ? { type: "page", page: message.page } : null;
    case "error":
      return message.error === "locked" || message.error === "invalid"
        ? { type: "error", error: message.error }
        : { type: "error", error: "failed" };
    default:
      return null;
  }
}
