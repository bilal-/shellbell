import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { WebView } from "react-native-webview";
import { tokens } from "../theme/tokens";
import { FileProblem } from "./FileProblem";
import { base64 } from "./file-load";
import { pdfHtml } from "./pdf/gen/document";
import { PDF_PIECE_BYTES, parsePdfPageMessage } from "./pdf/messages";

/** Why a PDF that reached the phone whole still can't be shown, in plain words. */
const PROBLEMS = {
  locked: "This PDF needs a password, so Shellbell can’t show it.",
  invalid: "This file isn’t a PDF Shellbell can read. It may be damaged.",
  failed: "Shellbell couldn’t show this PDF.",
  stopped: "The PDF viewer stopped.",
} as const;
/** The ones that opening the file once more may well cure. */
const PASSING = new Set<keyof typeof PROBLEMS>(["failed", "stopped"]);

/**
 * A PDF drawn on the phone by an offline copy of pdf.js, in a page that can connect to nothing:
 * the file goes in piece by piece, each sent once the page has taken the one before. Pages draw
 * as they come into view; pinch to zoom.
 */
export function PdfPage({
  file,
  onPage,
  onTaken,
  onPartial,
  onAgain,
}: {
  file: { readonly path: string; readonly bytes: Uint8Array };
  /** The page in view and how many there are, once the file is open. */
  onPage?: (page: number, pages: number) => void;
  /** The page holds the whole file now: these bytes are read no more, and may be let go. */
  onTaken?: () => void;
  /** Some of its text can't be drawn. */
  onPartial?: () => void;
  /** Opens the file afresh, from the computer: the viewer that stopped took its bytes with it. */
  onAgain?: () => void;
}) {
  const web = useRef<WebView>(null);
  const [state, setState] = useState<"opening" | "open" | keyof typeof PROBLEMS>("opening");
  const pages = useRef(0);
  const told = useRef(onPage);
  told.current = onPage;
  /** Where the piece the page is taking starts; null before the first and once all are in. */
  const sending = useRef<number | null>(null);
  const taken = useRef(false);
  // The same object for as long as the screen shows this file: a new one would load the page again.
  const source = useMemo(() => ({ html: pdfHtml, baseUrl: "about:blank" }), []);
  const run = (script: string) => web.current?.injectJavaScript(`${script};true;`);
  const send = (offset: number) => {
    const { bytes } = file;
    if (offset >= bytes.byteLength) {
      sending.current = null;
      taken.current = true;
      run("window.shellbellPdf.open()");
      return onTaken?.();
    }
    sending.current = offset;
    const piece = base64(bytes.subarray(offset, offset + PDF_PIECE_BYTES));
    run(`window.shellbellPdf.piece(${offset},"${piece}")`);
  };
  useEffect(() => () => told.current?.(0, 0), []);
  const problem = state !== "opening" && state !== "open" ? PROBLEMS[state] : null;
  // A viewer that stopped shows no page: its count leaves the heading.
  useEffect(() => {
    if (problem) told.current?.(0, 0);
  }, [problem]);
  if (problem)
    return (
      <FileProblem
        text={problem}
        action="Open again"
        onAction={
          state !== "opening" && state !== "open" && PASSING.has(state) ? onAgain : undefined
        }
      />
    );
  return (
    <View style={{ flex: 1 }}>
      <WebView
        ref={web}
        testID="pdf-page"
        source={source}
        style={{ flex: 1, backgroundColor: tokens.bg }}
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={(request) => request.url === "about:blank"}
        onOpenWindow={() => {}}
        setSupportMultipleWindows={false}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        mixedContentMode="never"
        sharedCookiesEnabled={false}
        thirdPartyCookiesEnabled={false}
        cacheEnabled={false}
        incognito
        // Pinch to zoom, without Android's own plus and minus buttons over the page.
        scalesPageToFit
        setBuiltInZoomControls
        setDisplayZoomControls={false}
        automaticallyAdjustContentInsets={false}
        onContentProcessDidTerminate={() => setState("stopped")}
        onRenderProcessGone={() => setState("stopped")}
        onError={() => setState("failed")}
        onMessage={(event) => {
          const message = parsePdfPageMessage(event.nativeEvent.data);
          if (!message) return;
          switch (message.type) {
            case "ready":
              // A page that loaded again after taking the file has lost it, and the bytes are
              // let go by then: say so, and the file opens again from the screen before.
              if (taken.current) return setState("stopped");
              run(`window.shellbellPdf.begin(${file.bytes.byteLength})`);
              return send(0);
            case "piece":
              // Only the piece just sent moves things on: one said twice would open twice.
              if (message.offset !== sending.current) return;
              return send(message.offset + PDF_PIECE_BYTES);
            case "opened":
              pages.current = message.pages;
              setState("open");
              return told.current?.(1, message.pages);
            case "page":
              if (pages.current)
                told.current?.(Math.min(message.page, pages.current), pages.current);
              return;
            case "partial":
              return onPartial?.();
            case "error":
              return setState(message.error);
          }
        }}
      />
      {state === "opening" ? (
        <View
          accessible
          accessibilityLabel="Opening PDF"
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: tokens.bg,
          }}
        >
          <ActivityIndicator color={tokens.textMuted} />
        </View>
      ) : null}
    </View>
  );
}
