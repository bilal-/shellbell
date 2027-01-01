import {
  type BackendDescriptor,
  type BackendName,
  preferredLaunchTarget,
  type SessionPlacement,
} from "@shellbell/protocol";
import { useFocusEffect, useRouter } from "expo-router";
import { type MutableRefObject, memo, useCallback, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useShallow } from "zustand/react/shallow";
import { NotSentError } from "../net/connection";
import { connectionManager } from "../net/manager";
import { NOT_SENT_TOAST } from "../net/toasts";
import { useCloseWhenHidden } from "../security/screen-hidden";
import { noteCreated } from "../sessions/created";
import { openBesideList } from "../sessions/open-session";
import { useConnectionsStore } from "../store/connections";
import { newSessionSize } from "../terminal/new-session-size";
import { tokens } from "../theme/tokens";
import {
  activeBackends,
  asBackendName,
  backendLabel,
  backendOf,
  creationErrorText,
  newSessionLabel,
  newTabLabel,
  newWindowLabel,
} from "../util/backends";
import { announceCreated } from "../util/creation-notice";
import { DEVICE } from "../util/device-word";
import { sidToRoute } from "../util/routes";
import { sessionSubtitle, sessionTitle } from "../util/session-label";
import { AppIcon } from "./AppIcon";
import { useFocusScope } from "./focus-scope";
import { HeaderButton } from "./HeaderButton";
import { Sheet } from "./Sheet";
import { useSplitView } from "./split-view";

/** Terminals that open a tab beside a session in the window already showing it. */
const TAB_ENGINES: ReadonlySet<string> = new Set(["herdr", "tmux", "iterm2"]);

/** Phone view controls. Conversation choices also start/stop the consented computer subscription. */
export interface SessionViewActions {
  reading: boolean;
  onToggleReading: () => void;
  conversation?: {
    active: boolean;
    available: boolean;
    onConversation: () => void;
    onTerminal: () => void;
  };
  /** Omitted when the visible view cannot search (Reading view). */
  onSearch?: () => void;
  onSelectText?: () => void;
  /** Omitted when this session's terminal does not accept mouse clicks. */
  mouse?: { enabled: boolean; available: boolean; onToggle: () => void };
  /**
   * The one-tap switch beside the menu, for agent sessions on a computer that offers chat.
   * `chat` says Chat is showing now, so the button offers the terminal.
   */
  modeToggle?: { chat: boolean; onToggle: () => void };
}

interface MenuSnapshot {
  hasSession: boolean;
  title: string;
  subtitle: string | undefined;
  windowId: string | undefined;
  shown: boolean;
  canFocus: boolean;
  canCreate: boolean;
  strict: BackendName | null;
  catalog: readonly BackendDescriptor[] | undefined;
  targetLabel: string | undefined;
  targetHost: string | undefined;
  shownHereHost: string | undefined;
  issueReason: string | undefined;
  connected: boolean;
}

const ROW_STYLE = {
  minHeight: 48,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  justifyContent: "space-between" as const,
  gap: 12,
};

/**
 * Mounted only once the menu is opened, and kept mounted afterwards so the native fade-out and
 * iOS `onDismiss` hand-off (`afterClose`) finish cleanly while skipping re-renders when closed.
 */
const SessionMenuSheet = memo(
  function SessionMenuSheet({
    fp,
    sessionId,
    view,
    open,
    pending,
    setOpen,
    setPending,
    afterClose,
    screenFocus,
  }: {
    fp: string;
    sessionId: string;
    view?: SessionViewActions;
    open: boolean;
    pending: boolean;
    setOpen: (open: boolean) => void;
    setPending: (pending: boolean) => void;
    afterClose: MutableRefObject<(() => void) | null>;
    screenFocus: { start(): () => boolean };
  }) {
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const hidden = useCloseWhenHidden(open, () => setOpen(false));
    const { split: besideList, detail } = useSplitView();
    const requestPending = useRef(false);
    const backend = backendOf(sessionId);
    const state = useConnectionsStore(
      useShallow((s): MenuSnapshot => {
        const c = s.byComputer[fp];
        const session = sessionId ? c?.sessions.find((x) => x.id === sessionId) : undefined;
        const hello = c?.hello;
        const caps = activeBackends(hello).find((b) => b.name === backend)?.capabilities;
        const strict = asBackendName(backend, hello?.backendCatalog);
        const targets = hello?.sessionLaunchTargets;
        const target =
          !session || !strict || strict === "iterm2"
            ? undefined
            : (targets?.find(
                (entry) => entry.backend === strict && session.shownIn?.includes(entry.label),
              ) ?? preferredLaunchTarget(strict, targets));
        const shownHere =
          session && target && session.shownIn?.includes(target.label) ? target : undefined;
        return {
          hasSession: Boolean(session),
          title: session ? sessionTitle(session) : "Session",
          subtitle: session ? sessionSubtitle(session)?.text : undefined,
          windowId: session?.windowId,
          shown: strict === "iterm2" || Boolean(session?.shownIn?.length),
          canFocus: Boolean(session && caps?.focus),
          canCreate: Boolean(session && caps?.createSession && strict !== null),
          strict,
          catalog: hello?.backendCatalog,
          targetLabel: target?.label,
          targetHost: target?.host,
          shownHereHost: shownHere?.host,
          issueReason: strict
            ? hello?.sessionLaunchIssues?.find((entry) => entry.backend === strict)?.reason
            : undefined,
          connected: c?.status === "online" && c.transport?.ready !== false,
        };
      }),
    );

    const toast = (message: string) =>
      useConnectionsStore.getState().patch(fp, () => ({ toast: message }));
    /** iOS presents one modal at a time: wait until the menu has animated out. */
    const closeThen = (next: () => void) => {
      if (Platform.OS === "ios") {
        afterClose.current = next;
        setOpen(false);
        return;
      }
      setOpen(false);
      next();
    };

    const goToAck =
      (focused: () => boolean) =>
      (ack: {
        sessionId?: string;
        opened?: SessionPlacement;
        openedIn?: string;
        error?: string;
      }) => {
        if (ack.sessionId) {
          announceCreated(fp, {
            sessionId: ack.sessionId,
            opened: ack.opened,
            openedIn: ack.openedIn,
          });
          // The person moved on meanwhile; the session exists and appears in its list.
          if (!focused()) return;
          noteCreated(fp, ack.sessionId);
          if (besideList)
            openBesideList(router, `/c/${fp}/s/${sidToRoute(sessionId)}`, fp, ack.sessionId);
          else router.push(`/c/${fp}/s/${sidToRoute(ack.sessionId)}`);
        } else
          toast(
            creationErrorText(ack.error) ??
              "Could not create a session. Check the terminal app on your computer.",
          );
      };
    const run = async (action: () => Promise<void>) => {
      if (requestPending.current) return;
      requestPending.current = true;
      setPending(true);
      setOpen(false);
      try {
        await action();
      } catch (failure) {
        toast(
          failure instanceof NotSentError
            ? NOT_SENT_TOAST
            : "No response from your computer. Check the session list before trying again.",
        );
      } finally {
        requestPending.current = false;
        setPending(false);
      }
    };
    const focus = async () => {
      const c = connectionManager.get(fp);
      if (!c?.online) throw new Error("offline");
      const ack = await c.request({ type: "session.focus", reqId: c.newReqId(), sessionId });
      if (!ack.ok) toast("Could not bring this session to the front on your computer.");
    };
    /** A new window of its own, sized for the phone: the owner asked for exactly this. */
    const createWindow = async (name: BackendName, host?: string) => {
      const c = connectionManager.get(fp);
      if (!c?.online) throw new Error("offline");
      const focused = screenFocus.start();
      const initialSize = newSessionSize(insets, detail);
      await c
        .request({
          type: "session.create",
          reqId: c.newReqId(),
          in: {
            kind: "tab",
            backend: name,
            ...(host ? { host } : {}),
            explicit: true,
            ...(initialSize ? { initialSize } : {}),
          },
        })
        .then(goToAck(focused));
    };
    /** A tab beside this session, in the window or workspace that already shows it. */
    const createTabHere = async (name: BackendName, host?: string) => {
      const c = connectionManager.get(fp);
      if (!c?.online || !state.hasSession) throw new Error("offline");
      const focused = screenFocus.start();
      await c
        .request({
          type: "session.create",
          reqId: c.newReqId(),
          in: {
            kind: "tab",
            backend: name,
            windowId: state.windowId,
            ...(host ? { host } : {}),
          },
        })
        .then(goToAck(focused));
    };
    const split = async (direction: "vertical" | "horizontal") => {
      const c = connectionManager.get(fp);
      if (!c?.online) throw new Error("offline");
      const focused = screenFocus.start();
      await c
        .request({
          type: "session.create",
          reqId: c.newReqId(),
          in: { kind: "split", sessionId, direction },
        })
        .then(goToAck(focused));
    };

    const actions: { text: string; onPress: () => Promise<void> }[] = [];
    if (state.canFocus) actions.push({ text: "Bring to front on computer", onPress: focus });
    if (state.canCreate && state.strict !== null) {
      const strict = state.strict;
      if (state.shown && TAB_ENGINES.has(strict))
        actions.push({
          text: newTabLabel(strict, state.catalog),
          onPress: () => createTabHere(strict, state.shownHereHost),
        });
      if (strict === "iterm2")
        actions.push({
          text: newWindowLabel(backendLabel(strict, state.catalog)),
          onPress: () => createWindow(strict),
        });
      else if (state.targetLabel)
        actions.push({
          text: newWindowLabel(state.targetLabel),
          onPress: () => createWindow(strict, state.targetHost),
        });
      else if (state.issueReason) {
        // Say why rather than hiding it, e.g. a herdr program that does not match the running Herdr.
        const reason = state.issueReason;
        actions.push({
          text: newSessionLabel(strict, state.catalog),
          onPress: async () => toast(reason),
        });
      }
      // A split lands in the session's own window. iTerm2 shows it; the computer allows a tmux
      // split only while a tmux window on the computer shows that session, and says so otherwise;
      // a Herdr split is offered once a desktop app shows the session.
      if (strict === "iterm2" || strict === "tmux" || (strict === "herdr" && state.shown)) {
        actions.push({ text: "Split vertical", onPress: () => split("vertical") });
        actions.push({ text: "Split horizontal", onPress: () => split("horizontal") });
      }
    }

    const local: {
      text: string;
      /** One line saying what the choice is for, under its name. */
      detail?: string;
      onPress: () => void;
      checked?: boolean;
      disabled?: boolean;
    }[] = view
      ? [
          ...(view.conversation
            ? [
                {
                  text: "Chat",
                  detail: `The whole session, sized for your ${DEVICE}. Scroll back to the start.`,
                  onPress: view.conversation.onConversation,
                  checked: view.conversation.active,
                  disabled: !view.conversation.available,
                },
                {
                  text: "Terminal",
                  detail: "Exactly what's on your computer's screen. Use it for menus and prompts.",
                  onPress: view.conversation.onTerminal,
                  // Reading view stands in its place; it is ticked by itself, further down.
                  checked: !view.conversation.active && !view.reading,
                },
              ]
            : []),
          {
            text: "Reading view",
            detail: `The terminal's text as paragraphs that fit your ${DEVICE}, easy to read and copy.`,
            onPress: view.onToggleReading,
            checked: view.reading,
          },
          ...(view.mouse
            ? [
                {
                  text: "Terminal mouse",
                  detail: view.mouse.available
                    ? "Taps click inside the program, for apps you can use with a mouse."
                    : "This program doesn't take mouse clicks.",
                  onPress: view.mouse.onToggle,
                  checked: view.mouse.enabled,
                  disabled: !view.mouse.available,
                },
              ]
            : []),
          ...(view.onSearch ? [{ text: "Search terminal history", onPress: view.onSearch }] : []),
          ...(view.onSelectText ? [{ text: "Select text", onPress: view.onSelectText }] : []),
        ]
      : [];

    return (
      <Sheet
        visible={open && !hidden}
        onClose={() => setOpen(false)}
        onDismiss={() => {
          const next = afterClose.current;
          afterClose.current = null;
          next?.();
        }}
        dismissLabel="Dismiss session actions"
      >
        <View style={{ gap: 2 }}>
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={{ color: tokens.text, fontSize: 20, fontWeight: "600" }}
          >
            {state.title}
          </Text>
          {state.subtitle ? (
            <Text numberOfLines={2} style={{ color: tokens.textMuted, fontSize: 13 }}>
              {state.subtitle}
            </Text>
          ) : null}
        </View>
        <ScrollView>
          {local.map((item) => (
            <Pressable
              key={item.text}
              accessibilityRole={item.checked === undefined ? "button" : "switch"}
              accessibilityLabel={item.text}
              accessibilityHint={item.detail}
              accessibilityState={{
                disabled: item.disabled === true,
                ...(item.checked === undefined ? {} : { checked: item.checked }),
              }}
              disabled={item.disabled}
              onPress={() => closeThen(item.onPress)}
              style={({ pressed }) => ({
                ...ROW_STYLE,
                opacity: item.disabled ? 0.4 : pressed ? 0.6 : 1,
              })}
            >
              <View style={{ flex: 1, gap: 2, paddingVertical: item.detail ? 6 : 0 }}>
                <Text style={{ color: tokens.text, fontSize: 16 }}>{item.text}</Text>
                {item.detail ? (
                  <Text style={{ color: tokens.textMuted, fontSize: 13 }}>{item.detail}</Text>
                ) : null}
              </View>
              {item.checked ? (
                <AppIcon name="check" size={18} color={tokens.accents.emerald} />
              ) : null}
            </Pressable>
          ))}
          {state.hasSession && !state.connected ? (
            <Text style={{ color: tokens.textMuted, paddingVertical: 6 }}>
              Reconnect to your computer to use session actions.
            </Text>
          ) : null}
          {state.hasSession && actions.length === 0 && !view ? (
            <Text style={{ color: tokens.textMuted }}>
              This terminal does not offer session actions.
            </Text>
          ) : null}
          {actions.map((action) => (
            <Pressable
              key={action.text}
              accessibilityRole="button"
              accessibilityLabel={action.text}
              disabled={!state.connected || pending}
              accessibilityState={{ disabled: !state.connected || pending }}
              onPress={() => void run(action.onPress)}
              style={{ ...ROW_STYLE, opacity: state.connected ? 1 : 0.4 }}
            >
              <Text style={{ color: tokens.text, fontSize: 16 }}>{action.text}</Text>
            </Pressable>
          ))}
        </ScrollView>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel session actions"
          onPress={() => setOpen(false)}
          style={{ minHeight: 48, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ color: tokens.text, fontSize: 15 }}>Cancel</Text>
        </Pressable>
      </Sheet>
    );
  },
  (prev, next) =>
    !prev.open && !next.open && prev.fp === next.fp && prev.sessionId === next.sessionId,
);

/**
 * Session actions are filtered by the capabilities `hello.backends`
 * reports for *this session's* backend (spec 10.6). `session.create`/`session.focus` reach the
 * agent's strict parser, so an unknown backend only ever offers "Bring to front" (which needs no
 * strict `BackendName`, just a `sessionId`).
 */
export function SessionMenuButton({
  fp,
  sessionId,
  view,
}: {
  fp: string;
  sessionId: string;
  view?: SessionViewActions;
}) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [pending, setPending] = useState(false);
  const afterClose = useRef<(() => void) | null>(null);
  const screenFocus = useFocusScope();
  // Lives in the session header: close with its screen so it cannot re-present over another.
  useFocusEffect(
    useCallback(
      () => () => {
        afterClose.current = null;
        setOpen(false);
      },
      [],
    ),
  );
  const hasSession = useConnectionsStore(
    (s) =>
      Boolean(view) ||
      Boolean(sessionId && s.byComputer[fp]?.sessions.some((x) => x.id === sessionId)),
  );

  if (!sessionId || (!hasSession && !view)) return null;

  const more = (
    <HeaderButton
      icon="more"
      label="Session actions"
      disabled={pending}
      onPress={() => {
        setMounted(true);
        setOpen(true);
      }}
    />
  );
  const toggle = view?.modeToggle;
  return (
    <>
      {toggle ? (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <HeaderButton
            icon={toggle.chat ? "terminal" : "chat"}
            label={toggle.chat ? "Show terminal" : "Show chat"}
            onPress={toggle.onToggle}
          />
          {more}
        </View>
      ) : (
        more
      )}
      {mounted ? (
        <SessionMenuSheet
          fp={fp}
          sessionId={sessionId}
          view={view}
          open={open}
          pending={pending}
          setOpen={setOpen}
          setPending={setPending}
          afterClose={afterClose}
          screenFocus={screenFocus}
        />
      ) : null}
    </>
  );
}
