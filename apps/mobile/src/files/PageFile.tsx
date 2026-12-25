import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, Image, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import {
  ConversationTypeContext,
  conversationType,
  Markdown,
} from "../conversation/ConversationRows";
import { FileLinkContext, type FileOpener, useWebLink } from "../conversation/LinkedText";
import { useUiStore } from "../store/computers";
import { tokens } from "../theme/tokens";
import type { FileLoad } from "./file-load";
import { folderOf, pathFrom } from "./file-page";
import { htmlPage, pageAddress, pageLink } from "./html-page";
import { type DocumentBlock, documentBlocks } from "./markdown-document";

interface PageProps {
  readonly file: { readonly path: string; readonly text: string };
  /** Reads another file the page names, from the same computer. */
  readonly load: (path: string) => Promise<FileLoad>;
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
  const type = useMemo(() => conversationType(fontSize), [fontSize]);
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
        <DocumentPicture picture={item} folder={folder} load={load} />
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

/** A picture beside the document. One on the web stays words: opening a file contacts nobody. */
function DocumentPicture({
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
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    if (remote) return;
    let gone = false;
    let path = picture.target.replace(/[?#].*$/, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      // As written, then.
    }
    void load(pathFrom(folder, path)).then((result) => {
      if (gone) return;
      if (result.ok && result.file.kind === "image") setUri(result.file.uri);
      else setFailed(true);
    });
    return () => {
      gone = true;
    };
  }, [remote, picture.target, folder, load]);
  if (failed)
    return (
      <Text style={{ color: tokens.textMuted, fontSize: 13 }}>
        {`Picture: ${picture.alt || picture.target}`}
      </Text>
    );
  if (!uri) return <Loading label="Loading picture" />;
  return (
    <Image
      accessibilityRole="image"
      accessibilityLabel={picture.alt || "Picture"}
      source={{ uri }}
      resizeMode="contain"
      onError={() => setFailed(true)}
      onLoad={(event) => {
        const { width, height } = event.nativeEvent.source;
        if (width > 0 && height > 0) setSize({ width, height });
      }}
      style={
        size
          ? { width: "100%", maxWidth: size.width, aspectRatio: size.width / size.height }
          : { width: "100%", height: 200 }
      }
    />
  );
}

/**
 * An HTML file as a browser shows it, kept to itself: no storage left behind, no way into the app,
 * and every link it follows comes back here to open as a file or, once agreed to, in the browser.
 */
export function HtmlPage({ file, load, onOpen }: PageProps) {
  const openWeb = useWebLink();
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    setHtml(null);
    void htmlPage(file, load).then((page) => {
      if (!gone) setHtml(page);
    });
    return () => {
      gone = true;
    };
  }, [file, load]);
  if (html === null) return <Loading label="Loading page" />;
  const follow = (url: string): boolean => {
    const link = pageLink(url, file.path);
    if (link.kind === "file") onOpen({ path: link.path });
    else if (link.kind === "web") openWeb(url);
    return link.kind === "here";
  };
  return (
    <WebView
      testID="html-page"
      source={{ html, baseUrl: pageAddress(file.path) }}
      originWhitelist={["*"]}
      incognito
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      allowFileAccess={false}
      setSupportMultipleWindows={false}
      // A page with no background of its own expects a browser's white, not the app's black.
      style={{ flex: 1, backgroundColor: "#ffffff" }}
      // A frame inside the page, such as an embedded map, loads in place.
      onShouldStartLoadWithRequest={(request) =>
        request.isTopFrame === false || follow(request.url)
      }
    />
  );
}
