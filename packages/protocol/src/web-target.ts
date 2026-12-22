/**
 * Which addresses Shellbell opens itself: plain `http` on a loopback name of the paired computer.
 * Parsed by hand because React Native's `URL` doesn't implement `hostname` or `port`.
 */

export type LocalHost =
  | { kind: "ipv4"; address: string } // 127.0.0.0/8, dotted: 127.0.0.1
  | { kind: "ipv6" } // [::1]
  | { kind: "name"; name: string }; // localhost or *.localhost

export interface LocalOrigin {
  /** `http://<authority>`, lower-cased, with the port only when it was written. */
  origin: string;
  /** The authority as written, such as `localhost:5173`; the `Host` header the target sees. */
  authority: string;
  host: LocalHost;
  port: number;
}

export type WebLink =
  | { kind: "local"; origin: LocalOrigin; path: string }
  | { kind: "secure-local" }
  | { kind: "public" }
  | { kind: "refused" };

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * An IPv4 host as a browser reads it (WHATWG): one to four numbers, decimal, `0x` hex or `0`
 * octal, the last filling the bytes left, so `127.1` is 127.0.0.1. Null when it isn't numeric at
 * all; NaN when it is but no browser accepts it.
 */
function ipv4Number(host: string): number | null {
  const parts = host.split(".");
  // A name ending in a number is an address to a browser, or nothing.
  if (!/^(?:0x[0-9a-f]*|\d+)$/.test(parts.at(-1)!)) return null;
  if (parts.length > 4) return Number.NaN;
  const numbers: number[] = [];
  for (const part of parts) {
    let value: number;
    if (/^0x[0-9a-f]*$/.test(part)) value = Number.parseInt(`0${part.slice(2)}`, 16);
    else if (/^0[0-7]*$/.test(part)) value = Number.parseInt(part, 8);
    else if (/^[1-9]\d*$/.test(part)) value = Number(part);
    else return Number.NaN;
    numbers.push(value);
  }
  const last = numbers.pop()!;
  if (numbers.some((n) => n > 255) || last >= 256 ** (4 - numbers.length)) return Number.NaN;
  return numbers.reduce((sum, n, i) => sum + n * 256 ** (3 - i), last);
}

/** A bracketed IPv6 host's eight groups, or null when it isn't one. */
function ipv6Groups(host: string): number[] | null {
  if (!/^\[[0-9a-f:.]+\]$/.test(host)) return null;
  let body = host.slice(1, -1);
  const tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(body);
  if (dotted) {
    const bytes = dotted[2]!.split(".").map(Number);
    if (bytes.some((b) => b > 255)) return null;
    tail.push(bytes[0]! * 256 + bytes[1]!, bytes[2]! * 256 + bytes[3]!);
    body = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const groups = (text: string) => (text === "" ? [] : text.split(":"));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  if ([...head, ...rest].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const written = head.length + rest.length + tail.length;
  const missing = 8 - written;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [
    ...head.map((g) => Number.parseInt(g, 16)),
    ...Array<number>(halves.length === 2 ? missing : 0).fill(0),
    ...rest.map((g) => Number.parseInt(g, 16)),
    ...tail,
  ];
}

const dottedQuad = (n: number) => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");

/**
 * Every way of writing the computer's own loopback is the computer, never a public address the
 * phone's browser would load from the phone: any 127.0.0.0/8 address however written,
 * `localhost.`, and `[::1]` or `[::ffff:127.0.0.1]` in any spelling.
 */
function parseHost(raw: string): LocalHost | "public" | null {
  let host = raw.toLowerCase();
  if (host.length === 0 || /[\s<>"{}|\\^`]/.test(host)) return null;
  if (host.startsWith("[")) {
    const groups = ipv6Groups(host);
    if (!groups) return null;
    const zeros = (from: number, to: number) => groups.slice(from, to).every((g) => g === 0);
    // A server that says it listens on every address is reachable as localhost.
    if (zeros(0, 8)) return { kind: "name", name: "localhost" };
    if (zeros(0, 7) && groups[7] === 1) return { kind: "ipv6" };
    if (zeros(0, 5) && groups[5] === 0xffff && groups[6]! >> 8 === 127)
      return { kind: "ipv4", address: dottedQuad(groups[6]! * 65_536 + groups[7]!) };
    return "public";
  }
  // `localhost.` is localhost: a final dot only says the name is complete.
  if (host.endsWith(".") && !host.endsWith("..")) host = host.slice(0, -1);
  const ipv4 = ipv4Number(host);
  if (ipv4 !== null) {
    if (Number.isNaN(ipv4)) return null;
    if (ipv4 === 0) return { kind: "name", name: "localhost" };
    return ipv4 >>> 24 === 127 ? { kind: "ipv4", address: dottedQuad(ipv4) } : "public";
  }
  if (host === "localhost") return { kind: "name", name: "localhost" };
  if (host.endsWith(".localhost")) {
    const labels = host.slice(0, -".localhost".length).split(".");
    return labels.every((label) => LABEL.test(label)) ? { kind: "name", name: host } : null;
  }
  return "public";
}

/** A local host as Shellbell writes it, such as `127.0.0.1`, `[::1]` or `localhost`. */
export function hostText(host: LocalHost): string {
  if (host.kind === "ipv4") return host.address;
  if (host.kind === "ipv6") return "[::1]";
  return host.name;
}

interface Split {
  scheme: string;
  userinfo: boolean;
  host: string;
  port: string | null;
  rest: string;
}

function split(url: string): Split | null {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)(.*)$/s.exec(url.trim());
  if (!match) return null;
  const [, scheme, authority, rest] = match as unknown as [string, string, string, string];
  const at = authority.lastIndexOf("@");
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  const bracket = /^(\[[^\]]*\])(?::(\d*))?$/.exec(hostPort);
  const plain = /^([^:[\]]*)(?::(\d*))?$/.exec(hostPort);
  const parts = bracket ?? plain;
  if (!parts) return null;
  return {
    scheme: scheme.toLowerCase(),
    userinfo: at !== -1,
    host: parts[1] ?? "",
    port: parts[2] === undefined || parts[2] === "" ? null : parts[2],
    rest,
  };
}

function localOrigin(host: LocalHost, port: string | null): LocalOrigin | null {
  const number = port === null ? 80 : Number(port);
  if (!Number.isInteger(number) || number < 1 || number > 65_535) return null;
  const authority = port === null ? hostText(host) : `${hostText(host)}:${number}`;
  return { origin: `http://${authority}`, authority, host, port: number };
}

/**
 * Parses an origin the phone sends in `web.open`. Null for anything that isn't local `http`, or
 * whose host isn't written as Shellbell writes it (`127.1` or `localhost.`, say).
 */
export function parseLocalOrigin(origin: string): LocalOrigin | null {
  const parts = split(origin);
  if (parts?.scheme !== "http" || parts.userinfo || parts.rest !== "") return null;
  const host = parseHost(parts.host);
  if (host === null || host === "public") return null;
  const written = parts.host.toLowerCase();
  // `0.0.0.0` and `[::]`, a server's listening address, stand for localhost.
  if (written !== hostText(host) && written !== "0.0.0.0" && written !== "[::]") return null;
  return localOrigin(host, parts.port);
}

/** Classifies a link the person tapped, or a page navigation. */
export function classifyWebLink(url: string): WebLink {
  const parts = split(url);
  if (!parts) return { kind: "refused" };
  if (parts.scheme !== "http" && parts.scheme !== "https") return { kind: "refused" };
  const host = parseHost(parts.host);
  if (host === null) return { kind: "refused" };
  if (host === "public") return { kind: "public" };
  // `http://localhost@example.com` reads as local to a person but isn't to a browser.
  if (parts.userinfo) return { kind: "refused" };
  if (parts.scheme === "https") return { kind: "secure-local" };
  const origin = localOrigin(host, parts.port);
  if (!origin) return { kind: "refused" };
  const path = parts.rest.split("#")[0] ?? "";
  return { kind: "local", origin, path: path.startsWith("/") ? path : `/${path}` };
}

/** Where to connect, in order. Numeric addresses keep their family; names try IPv4 then IPv6. */
export function connectAddresses(host: LocalHost): Array<{ address: string; family: 4 | 6 }> {
  if (host.kind === "ipv4") return [{ address: host.address, family: 4 }];
  if (host.kind === "ipv6") return [{ address: "::1", family: 6 }];
  return [
    { address: "127.0.0.1", family: 4 },
    { address: "::1", family: 6 },
  ];
}

/**
 * Whether `other` is this page under another name (3.4 aliases): the same port, the same address
 * as the one that answered, and for `*.localhost` the same name.
 */
export function sameLocalPage(page: LocalOrigin, family: 4 | 6, other: LocalOrigin): boolean {
  if (page.port !== other.port) return false;
  const a = page.host;
  const b = other.host;
  if (a.kind === "name" && a.name !== "localhost") return b.kind === "name" && b.name === a.name;
  const answered =
    a.kind === "ipv4" ? a.address : a.kind === "ipv6" || family === 6 ? "::1" : "127.0.0.1";
  if (b.kind === "name")
    return b.name === "localhost" && (answered === "127.0.0.1" || answered === "::1");
  return (b.kind === "ipv4" ? b.address : "::1") === answered;
}
