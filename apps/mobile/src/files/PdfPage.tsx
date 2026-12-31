import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { tokens } from "../theme/tokens";
import { base64 } from "./file-load";
import { pdfHtml } from "./pdf/gen/document";
import { PDF_PIECE_BYTES, parsePdfPageMessage } from "./pdf/messages";

/** Why a PDF that reached the phone whole still can't be shown, in plain words. */
const PROBLEMS = {
  locked: "This PDF needs a password, so Shellbell can’t show it.",
  invalid: "This file isn’t a PDF Shellbell can read. It may be damaged.",
  failed: "Shellbell couldn’t show this PDF.",
  stopped: "The PDF viewer stopped. Go back and open the file again.",
} as const;

/**
 * A PDF drawn on the phone by an offline copy of pdf.js, in a page that can connect to nothing:
 * the file goes in piece by piece, each sent once the page has taken the one before. Pages draw
 * as they come into view; pinch to zoom.
 */
export function PdfPage({
  file,
  onPage,
}: {
  file: { readonly path: string; readonly bytes: Uint8Array };
  /** The page in view and how many there are, once the file is open. */
  onPage?: (page: number, pages: number) => void;
}) {
  const web = useRef<WebView>(null);
  const [state, setState] = useState<"opening" | "open" | keyof typeof PROBLEMS>("opening");
  const pages = useRef(0);
  const told = useRef(onPage);
  told.current = onPage;
  // The same object for as long as the screen shows this file: a new one would load the page again.
  const source = useMemo(() => ({ html: pdfHtml, baseUrl: "about:blank" }), []);
  const run = (script: string) => web.current?.injectJavaScript(`${script};true;`);
  const send = (offset: number) => {
    const { bytes } = file;
    if (offset >= bytes.byteLength) return run("window.shellbellPdf.open()");
    const piece = base64(bytes.subarray(offset, offset + PDF_PIECE_BYTES));
    run(`window.shellbellPdf.piece(${offset},"${piece}")`);
  };
  useEffect(() => () => told.current?.(0, 0), []);
  const problem = state !== "opening" && state !== "open" ? PROBLEMS[state] : null;
  if (problem)
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Text
          accessibilityRole="alert"
          style={{ color: tokens.text, fontSize: 16, lineHeight: 23, textAlign: "center" }}
        >
          {problem}
        </Text>
      </View>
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
              run(`window.shellbellPdf.begin(${file.bytes.byteLength})`);
              return send(0);
            case "piece":
              return send(message.offset + PDF_PIECE_BYTES);
            case "opened":
              pages.current = message.pages;
              setState("open");
              return told.current?.(1, message.pages);
            case "page":
              if (pages.current)
                told.current?.(Math.min(message.page, pages.current), pages.current);
              return;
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
