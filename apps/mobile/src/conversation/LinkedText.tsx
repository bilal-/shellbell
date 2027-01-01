import * as Linking from "expo-linking";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { Alert, Text } from "react-native";
import { tokens } from "../theme/tokens";
import { withoutBidi } from "../util/bidi";
import { LocalLinkContext } from "../web/link-context";
import { refuseLink } from "../web/refused";
import {
  type ChatLink,
  type FileTarget,
  fileLinkTarget,
  findLinks,
  type LinkOptions,
} from "./links";

/** Opens a file the agent named in the in-app viewer; set by the session's screen. */
export interface FileOpener extends LinkOptions {
  open(target: FileTarget): void;
}
export const FileLinkContext = createContext<FileOpener | null>(null);

export const LINK_COLOR = tokens.terminal16[4];
const LINK_STYLE = { color: LINK_COLOR, textDecorationLine: "underline" } as const;

function openWebLink(url: string) {
  // Show the address first; nothing an agent writes opens without the owner choosing it.
  Alert.alert("Open link?", withoutBidi(url), [
    { text: "Cancel", style: "cancel" },
    { text: "Open", onPress: () => void Linking.openURL(url).catch(() => {}) },
  ]);
}

/** How a tapped link opens: a page on the computer through its own door, else the browser. */
export function useWebLink(): (url: string) => void {
  const localLink = useContext(LocalLinkContext);
  return (url) => {
    // A refused address is refused here too, where no computer's screen handles links.
    if (!localLink?.(url) && !refuseLink(url)) openWebLink(url);
  };
}

/** What a screen reader says for a file link. */
export function fileLabel(target: FileTarget): string {
  return `Open file ${target.path}${target.line ? `, line ${target.line}` : ""}`;
}

/** A web address as a link inside a run of text. */
export function WebLink({ url, text, style }: { url: string; text: string; style?: object }) {
  const open = useWebLink();
  // Bidirectional controls could make the words read as another address.
  const shown = withoutBidi(text);
  return (
    <Text
      accessibilityRole="link"
      // The words shown, then where they go when that differs; the role already says "link".
      accessibilityLabel={shown === url ? url : `${shown}, ${withoutBidi(url)}`}
      onPress={() => open(url)}
      style={{ ...LINK_STYLE, ...style }}
    >
      {shown}
    </Text>
  );
}

/** A file on the computer as a link inside a run of text; plain text where it can't open. */
export function FileLink({
  target,
  text,
  style,
}: {
  target: FileTarget | null;
  text: string;
  style?: object;
}) {
  const files = useContext(FileLinkContext);
  if (!files || !target) return <Text style={style}>{text}</Text>;
  return (
    <Text
      accessibilityRole="link"
      accessibilityLabel={fileLabel(target)}
      onPress={() => files.open(target)}
      style={{ ...LINK_STYLE, ...style }}
    >
      {text}
    </Text>
  );
}

/**
 * A Markdown link's target as a file this session can open, or null; with `literal`, a path as a
 * tool wrote it, whose `%` and `#` are its own.
 */
export function useFileTarget(target: string, literal = false): FileTarget | null {
  const files = useContext(FileLinkContext);
  const relative = files?.relative ?? false;
  return useMemo(
    () => (files ? fileLinkTarget(target, { relative, literal }) : null),
    [files, target, relative, literal],
  );
}

/** Links in `text` that can open here: web addresses, and file paths when a session can open them. */
export function useLinks(text: string): readonly ChatLink[] {
  const files = useContext(FileLinkContext);
  const relative = files?.relative ?? false;
  const canOpenFiles = files !== null;
  return useMemo(
    () => findLinks(text, { relative }).filter((link) => link.kind === "web" || canOpenFiles),
    [text, relative, canOpenFiles],
  );
}

/**
 * `text` with its web addresses and file paths as links, for inside a `Text`. Plain text where
 * nothing is found, so a long output costs one scan.
 */
export function Linked({
  text,
  links: parsed,
  style,
}: {
  text: string;
  links?: readonly ChatLink[];
  style?: object;
}): ReactNode {
  const files = useContext(FileLinkContext);
  const relative = files?.relative ?? false;
  const canOpenFiles = files !== null;
  const links = useMemo(
    () =>
      parsed ?? findLinks(text, { relative }).filter((link) => link.kind === "web" || canOpenFiles),
    [parsed, text, relative, canOpenFiles],
  );
  if (!links.length) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const link of links) {
    if (link.start > last) parts.push(text.slice(last, link.start));
    const shown = text.slice(link.start, link.end);
    parts.push(
      link.kind === "web" ? (
        <WebLink key={link.start} url={link.url} text={shown} style={style} />
      ) : (
        <FileLink key={link.start} target={link} text={shown} style={style} />
      ),
    );
    last = link.end;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
