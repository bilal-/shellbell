import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Image, Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { ConversationTypeContext, conversationType } from "../conversation/conversation-type";
import { FileLinkContext, type FileOpener, useWebLink } from "../conversation/LinkedText";
import { Markdown } from "../conversation/MarkdownView";
import { useUiStore } from "../store/computers";
import { tokens } from "../theme/tokens";
import { TextButton } from "../ui/TextButton";
import { useTextScale } from "../ui/text-scale";
import { nativeWebDoor } from "../web/native-door";
import { canRetry, type FileLoad } from "./file-load";
import { folderOf, pathFrom } from "./file-page";
import { type HtmlDocument, htmlPage, pageAddress, pageLink } from "./html-page";
import { type DocumentBlock, documentBlocks } from "./markdown-document";
import { type PictureSize, pictureBox, SVG_LIMIT, svgPage, svgSize } from "./picture";

interface PageProps {
  readonly file: { readonly path: string; readonly text: string };
  /** Reads another file the page names, from the same computer. */
  readonly load: (path: string, cancelled?: () => boolean) => Promise<FileLoad>;
  readonly onOpen: FileOpener["open"];
}

function Loading({ label }: { label: string }) {
  return (
    <View
      accessible
      accessibilityLabel={label}
      style={{ flex: 1, minHeight: 80, alignItems: "center", justifyContent: "center" }}
    >
      <ActivityIndicator color={tokens.textMuted} />
    </View>
  );
}

/** A Markdown file as Chat shows an agent's words, its links and pictures found from its folder. */
export function MarkdownPage({ file, load, onOpen }: PageProps) {
  const insets = useSafeAreaInsets();
  const fontSize = useUiStore((s) => s.fontSize);
  const textScale = useTextScale();
  const type = useMemo(() => conversationType(fontSize, textScale), [fontSize, textScale]);
  const folder = folderOf(file.path);
  const blocks = useMemo(() => documentBlocks(file.text), [file.text]);
  const files = useMemo<FileOpener>(
    () => ({
      relative: true,
      open: (target) => onOpen({ ...target, path: pathFrom(folder, target.path) }),
    }),
    [folder, onOpen],
  );
  const renderItem = ({ item }: { item: DocumentBlock }) => (
    <View
      style={{
        width: "100%",
        maxWidth: tokens.readingWidth,
        alignSelf: "center",
        paddingHorizontal: 16,
        paddingTop: item.kind === "heading" ? type.paragraph : 0,
        paddingBottom: type.paragraph,
      }}
    >
      {item.kind === "picture" ? (
        <DocumentPicture key={item.target} picture={item} folder={folder} load={load} />
      ) : (
        <Markdown blocks={[item]} />
      )}
    </View>
  );
  return (
    <ConversationTypeContext.Provider value={type}>
      <FileLinkContext.Provider value={files}>
        <FlatList
          testID="markdown-page"
          data={blocks}
          keyExtractor={(_, index) => `${index}`}
          renderItem={renderItem}
          initialNumToRender={20}
          contentContainerStyle={{ paddingTop: 16, paddingBottom: 16 + insets.bottom }}
        />
      </FileLinkContext.Provider>
    </ConversationTypeContext.Provider>
  );
}

/**
 * A picture beside the document. One on the web stays words: opening a file contacts nobody.
 * One the computer couldn't send just now says so, and a tap asks for it again.
 */
export function DocumentPicture({
  picture,
  folder,
  load,
}: {
  picture: { alt: string; target: string };
  folder: string;
  load: PageProps["load"];
}) {
  const remote = /^(?:[a-z][\w+.-]*:|\/\/)/i.test(picture.target);
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(remote);
  /** It didn't come, for a reason that passes; and how many times it has been asked for. */
  const [again, setAgain] = useState(false);
  const [asked, setAsked] = useState(0);
  const [size, setSize] = useState<PictureSize | null>(null);
  /** An SVG's source: drawn by a web view, as the app's own pictures can't be. */
  const [drawing, setDrawing] = useState<string | null>(null);
  /** How wide the column is. A picture is never wider, and is only as tall as that makes it. */
  const [room, setRoom] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `asked` asks again on a tap.
  useEffect(() => {
    if (remote) return;
    let gone = false;
    let path = picture.target.replace(/[?#].*$/, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      // As written, then.
    }
    setFailed(false);
    setAgain(false);
    void load(pathFrom(folder, path), () => gone).then((result) => {
      if (gone) return;
      if (!result.ok) {
        setAgain(canRetry(result.error));
        return setFailed(true);
      }
      const found = result.file;
      if (found.kind === "image") return setUri(found.uri);
      if (found.kind === "pdf") return setFailed(true);
      const svg = !found.truncated && found.text.length <= SVG_LIMIT ? svgSize(found.text) : null;
      if (!svg) return setFailed(true);
      setSize(svg);
      setDrawing(found.text);
    });
    return () => {
      gone = true;
    };
  }, [remote, picture.target, folder, load, asked]);
  if (failed && again)
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Picture didn’t load: ${picture.alt || picture.target}. Try again`}
        onPress={() => setAsked((count) => count + 1)}
        style={{ minHeight: 44, justifyContent: "center" }}
      >
        <Text style={{ color: tokens.textMuted, fontSize: 13 }}>
          {`Picture didn’t load: ${picture.alt || picture.target}. `}
          <Text style={{ color: tokens.accents.emerald }}>Try again</Text>
        </Text>
      </Pressable>
    );
  if (failed)
    return (
      <Text style={{ color: tokens.textMuted, fontSize: 13 }}>
        {`Picture: ${picture.alt || picture.target}`}
      </Text>
    );
  if (!uri && !drawing) return <Loading label="Loading picture" />;
  const box = size && room ? pictureBox(size, room) : null;
  return (
    <View
      onLayout={(event) => setRoom(event.nativeEvent.layout.width)}
      accessible
      accessibilityRole="image"
      accessibilityLabel={picture.alt || "Picture"}
    >
      {drawing ? (
        // Touches pass through: the document scrolls, and the drawing has nowhere to lead.
        <View pointerEvents="none" style={box ?? { height: 0 }}>
          <WebView
            testID="svg-picture"
            source={{ html: svgPage(drawing) }}
            originWhitelist={["about:*", "data:*"]}
            javaScriptEnabled={false}
            incognito
            sharedCookiesEnabled={false}
            thirdPartyCookiesEnabled={false}
            allowFileAccess={false}
            setSupportMultipleWindows={false}
            scrollEnabled={false}
            onShouldStartLoadWithRequest={(request) => /^(?:about|data):/i.test(request.url)}
            style={{ flex: 1, backgroundColor: "#ffffff" }}
          />
        </View>
      ) : (
        <Image
          source={{ uri: uri! }}
          resizeMode="contain"
          onError={() => setFailed(true)}
          onLoad={(event) => {
            const { width, height } = event.nativeEvent.source;
            if (width > 0 && height > 0) setSize({ width, height });
          }}
          style={box ?? { width: "100%", height: 200 }}
        />
      )}
    </View>
  );
}

/** How soon after a touch a page may leave for somewhere else: a tap did it, not a script. */
const TAP_MS = 1000;

/**
 * Forgets what pages' scripts stored. Android keeps one store for every page the app shows, which
 * the private mode leaves on disk; iOS gives each page a store of its own that goes with it.
 */
async function forgetPageData(): Promise<void> {
  if (Platform.OS !== "android") return;
  await nativeWebDoor?.clearWebData().catch(() => false);
}

/**
 * An HTML file as a browser shows it, kept to itself: no scripts and no web until they are turned
 * on, no storage left behind, no way into the app. A link that was tapped comes back here, to open as a
 * file or, once agreed to, in the browser.
 */
export function HtmlPage({ file, load, onOpen }: PageProps) {
  const openWeb = useWebLink();
  const [on, setOn] = useState(false);
  const [page, setPage] = useState<HtmlDocument | null>(null);
  const touchedAt = useRef(Number.NEGATIVE_INFINITY);
  const drawn = useRef(false);
  const { path, text } = file;
  useEffect(() => {
    let gone = false;
    drawn.current = false;
    setPage(null);
    const cancelled = () => gone;
    // Scripts start with nothing an earlier page left, and leave nothing behind for the next.
    void (on ? forgetPageData() : Promise.resolve())
      .then(() => htmlPage({ path, text }, (beside) => load(beside, cancelled), { on, cancelled }))
      .then((made) => {
        if (!gone) setPage(made);
      });
    return () => {
      gone = true;
      if (on) void forgetPageData();
    };
  }, [path, text, load, on]);
  if (!page) return <Loading label="Loading page" />;
  const follow = (url: string): boolean => {
    // The page itself, as it first loads.
    if (!drawn.current && url === pageAddress(path)) return true;
    const link = pageLink(url, path);
    if (link.kind === "here") return true;
    // One tap, one place: a script can't open files or ask about links by itself.
    const tapped = Date.now() - touchedAt.current < TAP_MS;
    touchedAt.current = Number.NEGATIVE_INFINITY;
    if (tapped && link.kind === "file") onOpen({ path: link.path });
    else if (tapped && link.kind === "web") openWeb(url);
    return false;
  };
  return (
    <View style={{ flex: 1 }}>
      {page.active && !on ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 16,
            borderBottomWidth: 1,
            borderBottomColor: tokens.border,
          }}
        >
          <Text style={{ flex: 1, color: tokens.textMuted, fontSize: 13 }}>
            Scripts and web content are off.
          </Text>
          <TextButton
            label="Turn on scripts and web content"
            text="Turn on"
            onPress={() => setOn(true)}
          />
        </View>
      ) : null}
      <View
        style={{ flex: 1 }}
        // Only the page's own touches: one on the bar above is no leave for a script to go.
        onTouchStart={() => {
          touchedAt.current = Date.now();
        }}
      >
        <WebView
          key={on ? "on" : "off"}
          testID="html-page"
          source={{ html: page.html, baseUrl: pageAddress(path) }}
          originWhitelist={["*"]}
          javaScriptEnabled={on}
          incognito
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          allowFileAccess={false}
          setSupportMultipleWindows={false}
          // No camera or microphone for a page, and no prompt for one. On Android the patched
          // WebView refuses them for every page in the app.
          mediaCapturePermissionGrantType="deny"
          // A page with no background of its own expects a browser's white, not the app's black.
          style={{ flex: 1, backgroundColor: "#ffffff" }}
          onLoadEnd={() => {
            drawn.current = true;
          }}
          onOpenWindow={(event) => {
            follow(event.nativeEvent.targetUrl);
          }}
          // A frame inside the page, such as an embedded map, loads in place.
          onShouldStartLoadWithRequest={(request) =>
            request.isTopFrame === false
              ? on && /^(?:https?|about|data|blob):/i.test(request.url)
              : follow(request.url)
          }
        />
      </View>
    </View>
  );
}
