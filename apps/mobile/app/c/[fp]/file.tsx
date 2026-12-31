import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { FileTarget } from "../../../src/conversation/links";
import { FileProblem } from "../../../src/files/FileProblem";
import {
  canRetry,
  type DisplayRow,
  displayRows,
  type FileLoad,
  type FileResume,
  fileErrorText,
  fileLines,
  formatSize,
  loadFile,
  type ReadPiece,
  wrapsByDefault,
} from "../../../src/files/file-load";
import { pageKind } from "../../../src/files/file-page";
import { openFile } from "../../../src/files/open-file";
import { HtmlPage, MarkdownPage } from "../../../src/files/PageFile";
import { PdfPage } from "../../../src/files/PdfPage";
import { connectionManager } from "../../../src/net/manager";
import { useAppLock } from "../../../src/security/app-lock";
import { useUiStore } from "../../../src/store/computers";
import { useConnectionsStore } from "../../../src/store/connections";
import { FONT, tokens } from "../../../src/theme/tokens";
import { Choice } from "../../../src/ui/Choice";
import { useSplitView } from "../../../src/ui/split-view";
import { TextButton } from "../../../src/ui/TextButton";
import { sidFromRoute } from "../../../src/util/routes";
import { computerName } from "../../../src/web/links";

/** A JetBrains Mono row is this many times its font size, as in Chat and Terminal. */
const ROW = 1.32;
const CELL = 0.6;
/** The text limit as people read it, for the truncation note. */
const TEXT_LIMIT_WORDS = "1 MB";

function decodeParam(value: string | undefined): string {
  try {
    return sidFromRoute(value ?? "");
  } catch {
    return "";
  }
}

/** A page file as it is meant to be read, or as it was written. */
const VIEWS = [
  { value: "page", text: "Rendered" },
  { value: "source", text: "Raw" },
] as const;

const baseName = (path: string) => path.replace(/\/+$/, "").split("/").at(-1) || path;

/**
 * A file the agent named, read-only: Markdown and HTML rendered, with Raw beside it in the header;
 * other text in the terminal's font with line numbers, jumping to the line the link gave; or a
 * picture fit to the screen; or a PDF, its pages drawn on the phone. Loaded piece by piece from the
 * computer over the session's own route; nothing is kept once the screen closes.
 */
const NO_BYTES = new Uint8Array(0);

export default function FileScreen() {
  const params = useLocalSearchParams<{ fp: string; sid: string; path: string; line?: string }>();
  const { fp } = params;
  // Both encoded by the session screen, as the router would otherwise decode a `%` in them.
  const sid = useMemo(() => decodeParam(params.sid), [params.sid]);
  const path = useMemo(() => decodeParam(params.path), [params.path]);
  const line = params.line ? Number(params.line) : undefined;
  const name = computerName(fp);
  const [load, setLoad] = useState<FileLoad | null>(null);
  /** How much of a file of many pieces has come, as a whole percentage. */
  const [percent, setPercent] = useState<number | null>(null);
  /** The PDF page in view, and how many there are. */
  const [pdfPage, setPdfPage] = useState<{ page: number; pages: number } | null>(null);
  const onPdfPage = useCallback(
    (page: number, pages: number) => setPdfPage(pages ? { page, pages } : null),
    [],
  );
  const [attempt, setAttempt] = useState(0);
  /**
   * Each piece by the connection there is now: a route that changed part way through a file has
   * a new one, and the one it started on answers no more.
   */
  const read = useCallback<ReadPiece>(
    (request) => {
      const connection = connectionManager.get(fp);
      if (!connection?.online) throw new Error("offline");
      return connection.readFile(request);
    },
    [fp],
  );
  const again = useCallback(() => setAttempt((value) => value + 1), []);
  const resume = useRef<{ key: string; hold: FileResume }>({ key: "", hold: {} });
  // A load the connection ended is tried again when the computer is reached again: nobody
  // should have to notice that and press Try again.
  const online = useConnectionsStore((s) => s.byComputer[fp]?.status === "online");
  const wasOnline = useRef(online);
  /** How many times the computer has been reached again, and the count when this load began. */
  const reached = useRef(0);
  const began = useRef(0);
  useEffect(() => {
    if (online && !wasOnline.current) reached.current += 1;
    wasOnline.current = online;
    // Also when the load says so only after the computer is back: its last piece can fail late.
    if (online && load && !load.ok && load.error === "offline" && began.current < reached.current)
      setAttempt((value) => value + 1);
  }, [online, load]);
  /** A PDF with text the viewer can't draw. */
  const [pdfPartial, setPdfPartial] = useState(false);
  const onPdfPartial = useCallback(() => setPdfPartial(true), []);
  /** A PDF's bytes are in its page by now: the copy here is let go, its size kept. */
  const onPdfTaken = useCallback(
    () =>
      setLoad((was) =>
        was?.ok && was.file.kind === "pdf"
          ? { ok: true, file: { ...was.file, bytes: NO_BYTES } }
          : was,
      ),
    [],
  );
  // A link can open this screen while App Lock is on, under the lock screen: nothing is read
  // from the computer until the phone is unlocked. A file already shown stays, as Terminal does.
  const locked = useAppLock((s) => s.locked);
  const [unlocked, setUnlocked] = useState(!locked);
  useEffect(() => {
    if (!locked) setUnlocked(true);
  }, [locked]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` reloads on Try again.
  useEffect(() => {
    if (!unlocked) return;
    let cancelled = false;
    setLoad(null);
    setPercent(null);
    setPdfPage(null);
    setPdfPartial(false);
    began.current = reached.current;
    // What came of this file on a try the connection ended is carried on from.
    const key = `${fp}\n${sid}\n${path}`;
    if (resume.current.key !== key) resume.current = { key, hold: {} };
    const { hold } = resume.current;
    if (!connectionManager.get(fp)?.online) {
      setLoad({ ok: false, error: "offline" });
      return;
    }
    void loadFile(
      read,
      sid,
      path,
      () => cancelled,
      // Told a whole percent at a time, so a long file draws this screen a hundred times at most.
      (loaded, total) => setPercent(Math.floor((loaded / total) * 100)),
      hold,
    ).then((result) => {
      if (!cancelled) setLoad(result);
    });
    return () => {
      cancelled = true;
    };
  }, [fp, sid, path, attempt, unlocked]);

  const shownPath = load?.ok ? load.file.path : path;
  const [wrap, setWrap] = useState(() => wrapsByDefault(path));
  const text = load?.ok && load.file.kind === "text" ? load.file : null;
  const page = text ? pageKind(text.path) : null;
  // A link to a line means the source; so does a page cut short, which may not draw at all.
  const [picked, setPicked] = useState<"page" | "source" | null>(null);
  const cutPage = page === "html" && !!text?.truncated;
  // Another file, or another line of this one, starts from its own default view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the place opened is what resets it.
  useEffect(() => {
    setPicked(null);
    setWrap(wrapsByDefault(path));
  }, [fp, sid, path, line]);
  const shows = page ? (picked ?? (line || cutPage ? "source" : "page")) : "source";
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const open = useCallback(
    (target: FileTarget) => openFile(routerRef.current, fp, sid, target),
    [fp, sid],
  );
  const loadBeside = useCallback(
    async (beside: string, cancelled?: () => boolean): Promise<FileLoad> => {
      if (!connectionManager.get(fp)?.online) return { ok: false, error: "offline" };
      return loadFile(read, sid, beside, cancelled);
    },
    [fp, sid, read],
  );
  const Page = page === "html" ? HtmlPage : MarkdownPage;

  return (
    <View style={{ flex: 1, backgroundColor: tokens.bg }}>
      <Stack.Screen
        options={{
          title: baseName(shownPath),
          headerRight: text
            ? () => (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  {shows === "source" ? (
                    <TextButton
                      role="switch"
                      label="Wrap long lines"
                      on={wrap}
                      text={wrap ? "Wrap: on" : "Wrap: off"}
                      onPress={() => setWrap((value) => !value)}
                    />
                  ) : null}
                  {page ? (
                    <Choice label="View" options={VIEWS} value={shows} onChange={setPicked} />
                  ) : null}
                </View>
              )
            : undefined,
        }}
      />
      <View
        style={{
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: tokens.border,
        }}
      >
        <Text
          selectable
          style={{ fontFamily: FONT.regular, fontSize: 12, color: tokens.textMuted }}
        >
          {shownPath}
          {load?.ok ? ` · ${formatSize(load.file.size)}` : ""}
          {pdfPage ? ` · Page ${pdfPage.page} of ${pdfPage.pages}` : ""}
        </Text>
        {pdfPartial ? (
          <Text style={{ fontSize: 13, color: tokens.accents.amber, marginTop: 4 }}>
            Some Chinese, Japanese or Korean text in this PDF can’t be shown here yet.
          </Text>
        ) : null}
        {text?.truncated ? (
          <Text style={{ fontSize: 13, color: tokens.accents.amber, marginTop: 4 }}>
            File too large, showing the first {TEXT_LIMIT_WORDS}.
          </Text>
        ) : null}
      </View>
      {load === null ? (
        <View
          accessible
          accessibilityLabel={percent === null ? "Loading file" : `Loading file, ${percent}%`}
          style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}
        >
          <ActivityIndicator color={tokens.textMuted} />
          {percent === null ? null : (
            <Text style={{ color: tokens.textMuted, fontSize: 14 }}>{percent}%</Text>
          )}
        </View>
      ) : !load.ok ? (
        <FileProblem
          text={fileErrorText(load.error, name)}
          action="Try again"
          onAction={canRetry(load.error) ? again : undefined}
        />
      ) : load.file.kind === "image" ? (
        <Picture
          uri={load.file.uri}
          label={baseName(load.file.path)}
          onError={() => setLoad({ ok: false, error: "binary" })}
        />
      ) : load.file.kind === "pdf" ? (
        <PdfPage
          key={load.file.path}
          file={load.file}
          onPage={onPdfPage}
          onTaken={onPdfTaken}
          onPartial={onPdfPartial}
          onAgain={again}
        />
      ) : shows === "page" ? (
        <Page key={load.file.path} file={load.file} load={loadBeside} onOpen={open} />
      ) : (
        <TextFile text={load.file.text} wrap={wrap} line={line} />
      )}
    </View>
  );
}

/** A picture fit to the screen's width; pinch zooms it where the platform's scroll view can. */
function Picture({ uri, label, onError }: { uri: string; label: string; onError: () => void }) {
  const { width } = useSplitView().detail;
  const insets = useSafeAreaInsets();
  const [ratio, setRatio] = useState<number | null>(null);
  const shown = width - 24;
  return (
    <ScrollView
      maximumZoomScale={5}
      minimumZoomScale={1}
      centerContent
      contentContainerStyle={{ padding: 12, paddingBottom: 12 + insets.bottom }}
    >
      <Image
        accessibilityRole="image"
        accessibilityLabel={label}
        source={{ uri }}
        resizeMode="contain"
        onError={onError}
        onLoad={(event) => {
          const { width: w, height: h } = event.nativeEvent.source;
          if (w > 0 && h > 0) setRatio(h / w);
        }}
        style={{ width: shown, height: ratio === null ? shown : shown * ratio }}
      />
    </ScrollView>
  );
}

/** Text with line numbers; the linked line is marked and scrolled to. */
function TextFile({ text, wrap, line }: { text: string; wrap: boolean; line?: number }) {
  // Rows have a height of their own, so the phone's text size is counted here, not by each Text.
  const { fontScale } = useWindowDimensions();
  const fontSize = useUiStore((s) => s.fontSize) * fontScale;
  const insets = useSafeAreaInsets();
  const rowHeight = Math.round(fontSize * ROW);
  const lines = useMemo(() => fileLines(text), [text]);
  const { rows, startOf } = useMemo(() => displayRows(lines), [lines]);
  const gutter = Math.ceil(String(lines.length).length * fontSize * CELL) + 15;
  const list = useRef<FlatList<DisplayRow>>(null);
  const retry = useRef<{ timer?: ReturnType<typeof setTimeout>; count: number }>({ count: 0 });
  useEffect(() => () => clearTimeout(retry.current.timer), []);
  const target = line !== undefined && line >= 1 && line <= lines.length ? line : null;
  const targetRow = target === null ? null : startOf(target);
  /** The row after the linked line's last, as a long line takes several. */
  const markedEnd =
    target === null ? null : target < lines.length ? startOf(target + 1) : rows.length;
  const mono = { fontFamily: FONT.regular, fontSize, lineHeight: rowHeight } as const;

  const jump = useCallback(() => {
    if (targetRow === null) return;
    list.current?.scrollToIndex({ index: targetRow, viewPosition: 0.3, animated: false });
  }, [targetRow]);
  // Rows that wrap have no fixed height, so jump once the list has laid out.
  useEffect(() => {
    if (!wrap || targetRow === null) return;
    const timer = setTimeout(jump, 50);
    return () => clearTimeout(timer);
  }, [wrap, targetRow, jump]);

  const renderItem = ({ item, index }: { item: DisplayRow; index: number }) => {
    const marked = targetRow !== null && index >= targetRow && index < markedEnd!;
    return (
      <View
        style={{
          flexDirection: "row",
          backgroundColor: marked ? tokens.surface2 : undefined,
          ...(wrap ? null : { height: rowHeight }),
        }}
      >
        <Text
          allowFontScaling={false}
          accessible={false}
          importantForAccessibility="no"
          accessibilityElementsHidden
          style={{
            ...mono,
            width: gutter,
            // The linked line is marked by a bar too, not by its colour alone.
            borderLeftWidth: 3,
            borderLeftColor: marked ? tokens.accents.amber : "transparent",
            paddingRight: 8,
            textAlign: "right",
            color: marked ? tokens.accents.amber : tokens.textFaint,
          }}
        >
          {item.line ?? ""}
        </Text>
        <Text
          allowFontScaling={false}
          selectable
          accessibilityLabel={
            item.line ? `${marked ? "Linked line" : "Line"} ${item.line}: ${item.text}` : item.text
          }
          style={{ ...mono, color: tokens.text, ...(wrap && { flex: 1 }) }}
        >
          {item.text || " "}
        </Text>
      </View>
    );
  };

  const listView = (
    <FlatList
      ref={list}
      data={rows}
      keyExtractor={(_, index) => `${index}`}
      renderItem={renderItem}
      initialNumToRender={60}
      windowSize={11}
      {...(wrap
        ? {}
        : {
            getItemLayout: (_: unknown, index: number) => ({
              length: rowHeight,
              offset: rowHeight * index,
              index,
            }),
            ...(targetRow !== null && { initialScrollIndex: Math.max(0, targetRow - 5) }),
          })}
      onScrollToIndexFailed={(info) => {
        list.current?.scrollToOffset({
          offset: info.averageItemLength * info.index,
          animated: false,
        });
        // Wrapped rows lay out as the list nears them; a few tries land on the line.
        if (retry.current.count >= 5) return;
        retry.current.count++;
        clearTimeout(retry.current.timer);
        retry.current.timer = setTimeout(jump, 100);
      }}
      onScrollBeginDrag={() => {
        retry.current.count = 5;
        clearTimeout(retry.current.timer);
      }}
      contentContainerStyle={{ paddingVertical: 8, paddingBottom: 8 + insets.bottom }}
    />
  );
  if (wrap) return <View style={{ flex: 1, paddingRight: 8 }}>{listView}</View>;
  return (
    <ScrollView horizontal contentContainerStyle={{ flexGrow: 1, paddingRight: 16 }}>
      {listView}
    </ScrollView>
  );
}
