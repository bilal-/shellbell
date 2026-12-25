import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { FileTarget } from "../../../src/conversation/links";
import {
  canRetry,
  type DisplayRow,
  displayRows,
  type FileLoad,
  fileErrorText,
  fileLines,
  formatSize,
  loadFile,
  wrapsByDefault,
} from "../../../src/files/file-load";
import { pageKind } from "../../../src/files/file-page";
import { openFile } from "../../../src/files/open-file";
import { HtmlPage, MarkdownPage } from "../../../src/files/PageFile";
import { connectionManager } from "../../../src/net/manager";
import { useAppLock } from "../../../src/security/app-lock";
import { useUiStore } from "../../../src/store/computers";
import { FONT, tokens } from "../../../src/theme/tokens";
import { useSplitView } from "../../../src/ui/split-view";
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

const baseName = (path: string) => path.replace(/\/+$/, "").split("/").at(-1) || path;

/**
 * A file the agent named, read-only: Markdown and HTML as pages, with their source a tap away;
 * other text in the terminal's font with line numbers, jumping to the line the link gave; or a
 * picture fit to the screen. Loaded piece by piece from the
 * computer over the session's own route; nothing is kept once the screen closes.
 */
export default function FileScreen() {
  const params = useLocalSearchParams<{ fp: string; sid: string; path: string; line?: string }>();
  const { fp } = params;
  // Both encoded by the session screen, as the router would otherwise decode a `%` in them.
  const sid = useMemo(() => decodeParam(params.sid), [params.sid]);
  const path = useMemo(() => decodeParam(params.path), [params.path]);
  const line = params.line ? Number(params.line) : undefined;
  const name = computerName(fp);
  const [load, setLoad] = useState<FileLoad | null>(null);
  const [attempt, setAttempt] = useState(0);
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
    const connection = connectionManager.get(fp);
    if (!connection?.online) {
      setLoad({ ok: false, error: "offline" });
      return;
    }
    void loadFile(
      (request) => connection.readFile(request),
      sid,
      path,
      () => cancelled,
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
  const shows = page ? (picked ?? (line || cutPage ? "source" : "page")) : "source";
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const open = useCallback(
    (target: FileTarget) => openFile(routerRef.current, fp, sid, target),
    [fp, sid],
  );
  const loadBeside = useCallback(
    async (beside: string): Promise<FileLoad> => {
      const connection = connectionManager.get(fp);
      if (!connection?.online) return { ok: false, error: "offline" };
      return loadFile((request) => connection.readFile(request), sid, beside);
    },
    [fp, sid],
  );
  const Page = page === "html" ? HtmlPage : MarkdownPage;

  return (
    <View style={{ flex: 1, backgroundColor: tokens.bg }}>
      <Stack.Screen
        options={{
          title: baseName(shownPath),
          headerRight: text
            ? () => (
                <View style={{ flexDirection: "row" }}>
                  {shows === "source" ? (
                    <HeaderText
                      role="switch"
                      label="Wrap long lines"
                      on={wrap}
                      text={wrap ? "Wrap: on" : "Wrap: off"}
                      onPress={() => setWrap((value) => !value)}
                    />
                  ) : null}
                  {page ? (
                    <HeaderText
                      label={shows === "page" ? "Show source" : "Show page"}
                      text={shows === "page" ? "Source" : "Page"}
                      onPress={() => setPicked(shows === "page" ? "source" : "page")}
                    />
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
        </Text>
        {text?.truncated ? (
          <Text style={{ fontSize: 13, color: tokens.accents.amber, marginTop: 4 }}>
            File too large, showing the first {TEXT_LIMIT_WORDS}.
          </Text>
        ) : null}
      </View>
      {load === null ? (
        <View
          accessible
          accessibilityLabel="Loading file"
          style={{ flex: 1, alignItems: "center", justifyContent: "center" }}
        >
          <ActivityIndicator color={tokens.textMuted} />
        </View>
      ) : !load.ok ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
          <Text
            accessibilityRole="alert"
            style={{ color: tokens.text, fontSize: 16, lineHeight: 23, textAlign: "center" }}
          >
            {fileErrorText(load.error, name)}
          </Text>
          {canRetry(load.error) ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setAttempt((value) => value + 1)}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 16 }}
            >
              <Text style={{ color: tokens.accents.emerald, fontSize: 16 }}>Try again</Text>
            </Pressable>
          ) : null}
        </View>
      ) : load.file.kind === "image" ? (
        <Picture
          uri={load.file.uri}
          label={baseName(load.file.path)}
          onError={() => setLoad({ ok: false, error: "binary" })}
        />
      ) : shows === "page" ? (
        <Page file={load.file} load={loadBeside} onOpen={open} />
      ) : (
        <TextFile text={load.file.text} wrap={wrap} line={line} />
      )}
    </View>
  );
}

function HeaderText({
  text,
  label,
  onPress,
  role = "button",
  on,
}: {
  text: string;
  label: string;
  onPress: () => void;
  role?: "button" | "switch";
  on?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={on === undefined ? undefined : { checked: on }}
      onPress={onPress}
      hitSlop={8}
      style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}
    >
      <Text style={{ color: on === false ? tokens.textMuted : tokens.text, fontSize: 15 }}>
        {text}
      </Text>
    </Pressable>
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
  const fontSize = useUiStore((s) => s.fontSize);
  const insets = useSafeAreaInsets();
  const rowHeight = Math.round(fontSize * ROW);
  const lines = useMemo(() => fileLines(text), [text]);
  const { rows, startOf } = useMemo(() => displayRows(lines), [lines]);
  const gutter = Math.ceil(String(lines.length).length * fontSize * CELL) + 12;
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
          accessible={false}
          importantForAccessibility="no"
          accessibilityElementsHidden
          style={{
            ...mono,
            width: gutter,
            paddingRight: 8,
            textAlign: "right",
            color: marked ? tokens.accents.amber : tokens.textFaint,
          }}
        >
          {item.line ?? ""}
        </Text>
        <Text
          selectable
          accessibilityLabel={item.line ? `Line ${item.line}: ${item.text}` : item.text}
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
