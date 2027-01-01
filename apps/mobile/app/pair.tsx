import { formatFingerprint, randomBytes, toBase64Url } from "@shellbell/protocol";
import { type BarcodeScanningResult, CameraView, useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { loadOrCreateIdentity, savePairSecret } from "../src/identity/keys";
import {
  PairingError,
  type PairingProgress,
  type PairingResult,
  parsePairingQr,
  runPairing,
} from "../src/net/pairing";
import {
  ALREADY_PAIRED,
  CAMERA_FAILED,
  type PairingFailure,
  pairingFailure,
  SAVE_FAILED,
  STORAGE_UNREADABLE,
} from "../src/net/pairing-failure";
import { NOT_A_PASTED_CODE, pastedPairingCode } from "../src/net/pairing-paste";
import { ScanGuard } from "../src/net/scan-guard";
import {
  notificationsAllowed,
  registerPushTokenWhenConnected,
  requestPermissionOnce,
} from "../src/notifications";
import { commitNewPairing, PairingConflictError } from "../src/notifications/cleanup";
import { useComputersStore } from "../src/store/computers";
import { acceptRelay } from "../src/store/consent";
import { FONT, tokens } from "../src/theme/tokens";
import { announce, useLiveRegion, useSpoken } from "../src/ui/announce";
import { PairingSteps } from "../src/ui/PairingSteps";
import { DEVICE } from "../src/util/device-word";
import { isCustomRelay, relayTrustMessage } from "../src/util/relay-trust";

const APP_VERSION = Constants.expoConfig?.version ?? "0.1.0";

type Capture = ReturnType<typeof parsePairingQr>;
/**
 * One screen state at a time. The camera runs only while scanning; every later state turns
 * it off, and only a button press brings it back.
 */
type Step =
  | { readonly kind: "scanning"; readonly notice?: string }
  | { readonly kind: "read"; readonly capture: Capture; readonly error?: string }
  | {
      readonly kind: "working";
      readonly capture: Capture;
      readonly progress: PairingProgress | "saving";
    }
  | {
      readonly kind: "failed";
      readonly failure: PairingFailure;
      readonly capture?: Capture;
      readonly result?: PairingResult;
      readonly fp?: string;
    }
  | { readonly kind: "paired" };

const PROGRESS = {
  connecting: "Connecting to your computer…",
  "awaiting-approval": "Waiting for your computer to approve",
  saving: "Saving this computer…",
} as const;

/** A fingerprint letter by letter: read as a word it is noise. */
const spelled = (fp: string) => fp.replace(/-/g, "").split("").join(" ");
const PASTED_WARNING =
  "You pasted this code. Pair only if you copied it from your own computer and the fingerprint above matches the one it shows beside its name.";

export const OTHER_RELAY =
  "This code uses a relay that isn’t Shellbell’s. Read the notice here before you pair.";
export const PASTED_SHORT =
  "You pasted this code. Pair only if it came from your own computer and its fingerprint there matches.";

const SAID_ON_ANDROID: ReadonlySet<Step["kind"]> = new Set(["read", "working", "failed"]);
const approveOn = (computer: string) =>
  `Approve this ${DEVICE} on ${computer}. Keep this screen open.`;

/** What a screen reader hears at each step; the screen changes without a tap. */
function spoken(step: Step, pasted: boolean): string | null {
  switch (step.kind) {
    case "scanning":
      return step.notice ?? null;
    case "read":
      // The card came up without a tap: which computer it is for, as the card says it.
      return (
        step.error ??
        `Code read for ${step.capture.displayName}. Fingerprint ${spelled(step.capture.fpPrefix)}.${
          // Pair computer is the consent to this relay: that there is a notice to read is heard
          // before it can be pressed. The notice itself is too long to say whole.
          isCustomRelay(step.capture.qr.r) ? ` ${OTHER_RELAY}` : ""
        }${
          // Both together, in full, are longer than is said: the card has the whole of each.
          pasted ? ` ${isCustomRelay(step.capture.qr.r) ? PASTED_SHORT : PASTED_WARNING}` : ""
        }`
      );
    case "working":
      // Where to approve is the part that needs doing, so it is said with the step.
      return step.progress === "awaiting-approval"
        ? `${PROGRESS[step.progress]}. ${approveOn(step.capture.displayName)}`
        : PROGRESS[step.progress];
    case "failed":
      return [step.failure.title, step.failure.body].filter(Boolean).join(". ");
    case "paired":
      return "Computer paired";
  }
}

/** The way in for a phone that can't scan, in the words of the command that prints the code. */
const NO_CAMERA =
  "No camera? On your computer choose Copy Code under the pairing code, or run shellbell pair --code and copy the line it prints. Then paste it here.";

const CAMERA_ASK = "Shellbell needs the camera to scan the pairing code your computer shows.";
/** Once the system won't ask again: where the switch is, and the way on without it. */
const CAMERA_OFF =
  "Camera access is turned off for Shellbell. Turn on Camera in Settings to scan the code, or paste a code below.";

/** How long the camera can read nothing before Android suggests checking Play services. */
const SLOW_SCAN_MS = 20_000;

export default function PairScreen() {
  const [perm, requestPerm, getPerm] = useCameraPermissions();
  const [step, setStep] = useState<Step>({ kind: "scanning" });
  const [phoneFp, setPhoneFp] = useState<string | null>(null);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  /** A paste under way, and what the last one found wrong with the clipboard. */
  const [pasting, setPasting] = useState(false);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  /** Counts each code taken up and each return to scanning; a paste that comes back to another count is dropped. */
  const claims = useRef(0);
  /**
   * The codes that came from the clipboard, by their pairing secret: where such a code came from
   * is the owner's to vouch for, on its card however the card is reached.
   */
  const pastedCodes = useRef(new Set<string>());
  // Android reads codes with Google Play services' barcode model; without it, or while it
  // downloads, the camera never reads anything. Say so instead of leaving the camera silent.
  const [slowScan, setSlowScan] = useState(false);
  // Setting up the computer first can take minutes; the wait starts with the camera.
  const scanning = step.kind === "scanning" && perm?.granted === true;
  const { width, height } = useWindowDimensions();
  // Room under it for the hint, on a phone held sideways too.
  const finder = Math.min(300, width * 0.7, height * 0.45);
  // What is left for the frame once the words and the button have theirs: with large text on a
  // short screen that is less than the frame, which then draws smaller, or not at all.
  const [frameRoom, setFrameRoom] = useState<number | null>(null);
  // Not before its room is known: a full frame drawn over the words for a moment would flash.
  const frame = frameRoom === null ? 0 : Math.min(finder, Math.floor(frameRoom));
  // Words scrolled down, then a code refused: what says so is the first line, brought back up.
  const words = useRef<ScrollView>(null);
  const scanNotice = step.kind === "scanning" ? step.notice : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the notice changes.
  useEffect(() => {
    words.current?.scrollTo?.({ y: 0, animated: false });
  }, [scanNotice]);
  useEffect(() => {
    setSlowScan(false);
    if (!scanning || Platform.OS !== "android") return;
    const timer = setTimeout(() => setSlowScan(true), SLOW_SCAN_MS);
    return () => clearTimeout(timer);
  }, [scanning]);
  const attempt = useRef<AbortController | null>(null);
  /**
   * Times each code found its computer not connected, by its pairing secret; past the allowance
   * only a new code is offered. Scanning the same code again doesn't reset it.
   */
  const tries = useRef(new Map<string, number>());
  const mounted = useRef(true);
  const guard = useRef(new ScanGuard());
  const router = useRouter();
  const add = useComputersStore((s) => s.add);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      attempt.current?.abort();
    };
  }, []);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active")
        void getPerm().catch(() =>
          setPermissionError("Could not check camera permission. Try again."),
        );
    });
    return () => subscription.remove();
  }, [getPerm]);

  /** Saving an approved pairing; a second press must not save it twice. */
  const saving = useRef(false);

  const scanAgain = () => {
    // Any attempt still running belongs to the code being left behind.
    attempt.current?.abort();
    attempt.current = null;
    guard.current.end("cancelled");
    guard.current.rearm();
    claims.current++;
    setPasteNote(null);
    setStep({ kind: "scanning" });
  };

  /** A code that reads as one: the computer already paired opens, any other asks to pair. */
  const accept = (capture: Capture, pasted = false) => {
    if (pasted) pastedCodes.current.add(capture.qr.p);
    else pastedCodes.current.delete(capture.qr.p);
    void Haptics.selectionAsync().catch(() => {});
    // Asked of the saved list itself: one that couldn't be read must not pass for an empty one.
    let paired: boolean;
    try {
      paired = useComputersStore
        .getState()
        .known()
        .some((c) => c.fp === capture.qr.c);
    } catch {
      guard.current.end("error");
      setStep({ kind: "failed", failure: STORAGE_UNREADABLE });
      return;
    }
    if (paired) {
      guard.current.end("error");
      setStep({ kind: "failed", failure: ALREADY_PAIRED, fp: capture.qr.c });
      return;
    }
    setStep({ kind: "read", capture });
  };

  /**
   * The code from the clipboard, for a phone whose camera can't be used or that has the code on
   * its own screen. Read only on this press, and then treated exactly as a scanned one.
   */
  const paste = async () => {
    if (pasting) return;
    setPasting(true);
    const claim = claims.current;
    try {
      const text = pastedPairingCode(await Clipboard.getStringAsync().catch(() => ""));
      // The camera read a code, or the screen closed, while the clipboard was being read.
      if (!mounted.current || claims.current !== claim) return;
      let capture: Capture | null = null;
      try {
        capture = text ? parsePairingQr(text, { allowInsecure: __DEV__ }) : null;
      } catch (cause) {
        if (cause instanceof PairingError && cause.code === "expired") {
          guard.current.end("error");
          claims.current++;
          setPasteNote(null);
          setStep({ kind: "failed", failure: pairingFailure(cause, 0) });
          return;
        }
      }
      if (!capture || !text) {
        setPasteNote(NOT_A_PASTED_CODE);
        // Each time: the same words on screen again would otherwise be met with silence.
        announce(NOT_A_PASTED_CODE);
        return;
      }
      setPasteNote(null);
      // From here the camera's frames are ignored, as after a scan.
      guard.current.rearm();
      guard.current.begin(text);
      claims.current++;
      accept(capture, true);
    } finally {
      if (mounted.current) setPasting(false);
    }
  };
  const pasteCode = (
    <View style={{ alignSelf: "stretch", alignItems: "center", gap: 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ busy: pasting }}
        onPress={() => void paste()}
        style={secondaryButton}
      >
        <Text style={{ color: tokens.text }}>{pasting ? "Pasting…" : "Paste code instead"}</Text>
      </Pressable>
      {pasteNote ? (
        <Text accessibilityRole="alert" style={{ color: tokens.accents.rose, textAlign: "center" }}>
          {pasteNote}
        </Text>
      ) : null}
    </View>
  );

  const onScan = (result: BarcodeScanningResult) => {
    setSlowScan(false);
    if (!guard.current.canHandle(result.data)) return;
    guard.current.begin(result.data);
    let capture: Capture;
    try {
      capture = parsePairingQr(result.data, { allowInsecure: __DEV__ });
    } catch (cause) {
      guard.current.end("error");
      if (cause instanceof PairingError && cause.code === "expired") {
        claims.current++;
        setStep({ kind: "failed", failure: pairingFailure(cause, 0) });
        return;
      }
      // Shown over the live camera, which keeps scanning; this code is ignored until another.
      guard.current.dismiss();
      setStep({ kind: "scanning", notice: "That isn't a Shellbell pairing code." });
      return;
    }
    setPasteNote(null);
    claims.current++;
    accept(capture);
  };

  /** Saves an approved pairing; on failure, offers to save again without a new request. */
  const save = async (capture: Capture | undefined, r: PairingResult) => {
    if (saving.current) return;
    saving.current = true;
    try {
      await saveOnce(capture, r);
    } finally {
      saving.current = false;
    }
  };
  const saveOnce = async (capture: Capture | undefined, r: PairingResult) => {
    if (capture) setStep({ kind: "working", capture, progress: "saving" });
    const isFirstComputer = useComputersStore.getState().computers.length === 0;
    try {
      await commitNewPairing(r.computerFp, {
        // Before the secret is written over: thrown, and nothing written, while it can't be read.
        hasRecord: (fp) =>
          useComputersStore
            .getState()
            .known()
            .some((c) => c.fp === fp),
        writeSecret: () => savePairSecret(r.computerFp, r.secret),
        addRecord: () =>
          add({
            fp: r.computerFp,
            name: r.computerName,
            accent: r.accent,
            relayUrl: r.relayUrl,
            pairedAt: new Date().toISOString(),
            pairingId: toBase64Url(randomBytes(16)),
            lastSeenAt: null,
            pushEnabled: true,
          }),
      });
    } catch (cause) {
      if (!mounted.current) return;
      setStep(
        cause instanceof PairingConflictError
          ? { kind: "failed", failure: ALREADY_PAIRED, fp: r.computerFp }
          : { kind: "failed", failure: SAVE_FAILED, capture, result: r },
      );
      return;
    }
    guard.current.end("success");
    if (!mounted.current) return;
    setStep({ kind: "paired" });
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    if (isFirstComputer) {
      // Spec 10.8: one line of context before the system dialog, which is otherwise unexplained.
      // Nothing to ask where the system already allows it, as after pairing again.
      // Not now leaves the system's question unasked, so this computer's settings can ask later.
      const allowed = await notificationsAllowed().catch(() => false);
      // Closed meanwhile: a question over whatever screen is up now would answer to nothing.
      if (!mounted.current) return;
      const wanted =
        allowed ||
        (await new Promise<boolean>((resolve) => {
          Alert.alert(
            "Turn on notifications?",
            "Shellbell notifies you when a command finishes or a program is waiting for you. You can change this later in the computer’s settings.",
            [
              { text: "Not now", style: "cancel", onPress: () => resolve(false) },
              { text: "Continue", onPress: () => resolve(true) },
            ],
            // Android alerts are cancelable by default (hardware Back / outside tap dismisses
            // without firing a button's onPress). Without onDismiss the await above would never
            // settle, wedging the first-run flow before the permission prompt and navigation.
            { cancelable: false, onDismiss: () => resolve(false) },
          );
        }));
      if (!mounted.current) return;
      if (wanted && (await requestPermissionOnce().catch(() => false))) {
        // The socket already authenticated without a token (permission came later), so register
        // now rather than waiting for the next foreground (review row C7/P2).
        void registerPushTokenWhenConnected(r.computerFp);
      }
    }
    if (mounted.current) router.replace(`/c/${r.computerFp}`);
  };

  const pair = async (capture: Capture) => {
    if (attempt.current) return;
    if (isCustomRelay(capture.qr.r)) {
      // The card already shows the relay notice; pressing Pair computer is the consent.
      try {
        acceptRelay(capture.qr.r);
      } catch {
        setStep({ kind: "read", capture, error: "Could not save your relay choice. Try again." });
        return;
      }
    }
    const controller = new AbortController();
    attempt.current = controller;
    setStep({ kind: "working", capture, progress: "connecting" });
    let r: PairingResult;
    try {
      // Stop takes effect at once, even while the identity is still loading.
      const { identity, fp } = await new Promise<Awaited<ReturnType<typeof loadOrCreateIdentity>>>(
        (resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(new PairingError("cancelled")), {
            once: true,
          });
          loadOrCreateIdentity().then(resolve, reject);
        },
      );
      if (controller.signal.aborted) throw new PairingError("cancelled");
      setPhoneFp(fp);
      r = await runPairing({
        qr: capture.qr,
        identity,
        phoneFp: fp,
        phoneName: Device.deviceName ?? "My phone",
        platform: Platform.OS === "ios" ? "ios" : "android",
        appVersion: APP_VERSION,
        signal: controller.signal,
        onProgress: (progress) => {
          if (mounted.current && !controller.signal.aborted)
            setStep({ kind: "working", capture, progress });
        },
      });
      if (controller.signal.aborted) throw new PairingError("cancelled", true);
    } catch (cause) {
      // A newer attempt, or Scan a different code, has taken over the screen.
      if (attempt.current !== controller) return;
      attempt.current = null;
      if (!mounted.current) return;
      guard.current.end("error");
      const before = tries.current.get(capture.qr.p) ?? 0;
      // Only a computer that wasn't there counts: a try this phone couldn't even send says
      // nothing about the code.
      if (cause instanceof PairingError && cause.code === "no-agent")
        tries.current.set(capture.qr.p, before + 1);
      setStep({ kind: "failed", failure: pairingFailure(cause, before), capture });
      return;
    }
    if (attempt.current !== controller) return;
    attempt.current = null;
    await save(capture, r);
  };

  // Shown without a tap on anything that names it, so said too.
  useSpoken(step.kind === "scanning" && !perm?.granted ? permissionError : null);
  // Refusing the system's prompt changes these words and nothing else: said, or it goes unheard.
  const refused = perm?.granted === false && perm.canAskAgain === false;
  const asked = useRef(false);
  if (perm?.granted === false && perm.canAskAgain) asked.current = true;
  const tell = step.kind === "scanning" && refused && asked.current;
  useSpoken(tell ? CAMERA_OFF : null);
  // Once for each refusal: coming back to scanning later is not another one.
  useEffect(() => {
    if (tell) asked.current = false;
  }, [tell]);
  const said = spoken(step, step.kind === "read" && pastedCodes.current.has(step.capture.qr.p));
  useLiveRegion(said);
  // The card, the steps and a failure have no live region of their own for Android to read. A
  // region around the steps would hold their Stop button, and read it out with each one.
  useSpoken(Platform.OS === "android" && SAID_ON_ANDROID.has(step.kind) ? said : null);
  const act = (failed: Extract<Step, { kind: "failed" }>) => {
    switch (failed.failure.action) {
      case "retry":
        if (!failed.capture) return scanAgain();
        return void pair(failed.capture);
      case "save":
        if (!failed.result) return scanAgain();
        return void save(failed.capture, failed.result);
      case "open":
        if (failed.fp) return router.replace(`/c/${failed.fp}`);
        return scanAgain();
      case "camera":
      case "rescan":
        return scanAgain();
    }
  };

  if (step.kind === "scanning" && !perm?.granted)
    return (
      <ScrollView style={{ flex: 1, backgroundColor: tokens.bg }} contentContainerStyle={scrolled}>
        <Text style={{ color: tokens.text, textAlign: "center" }}>
          {perm?.canAskAgain === false ? CAMERA_OFF : CAMERA_ASK}
        </Text>
        <Text style={muted}>{NO_CAMERA}</Text>
        <PairingSteps />
        <Pressable
          accessibilityRole="button"
          disabled={perm === null}
          accessibilityState={{ disabled: perm === null }}
          onPress={() => {
            setPermissionError(null);
            const request = perm?.canAskAgain === false ? Linking.openSettings() : requestPerm();
            void request.catch(() =>
              setPermissionError("Could not open camera permissions. Try again."),
            );
          }}
          style={primaryButton}
        >
          <Text style={{ color: tokens.bg, fontWeight: "600" }}>
            {perm === null
              ? "Checking permission…"
              : perm.canAskAgain === false
                ? "Open Settings"
                : "Allow camera"}
          </Text>
        </Pressable>
        {permissionError ? (
          <Text
            accessibilityRole="alert"
            style={{ color: tokens.accents.rose, textAlign: "center" }}
          >
            {permissionError}
          </Text>
        ) : null}
        {pasteCode}
      </ScrollView>
    );

  if (step.kind === "scanning")
    return (
      <View style={{ flex: 1, backgroundColor: tokens.bg }}>
        <CameraView
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={onScan}
          onMountError={() => setStep({ kind: "failed", failure: CAMERA_FAILED })}
        />
        {/* The frame is looked through; the words scroll when they must, and the button is pressed. */}
        <View style={[centered, { paddingBottom: 32 }]} pointerEvents="box-none">
          <View
            testID="scan-frame-room"
            pointerEvents="none"
            onLayout={(event) => setFrameRoom(event.nativeEvent.layout.height)}
            style={{ flex: 1, minHeight: 0, alignSelf: "stretch", ...FRAME_ROOM }}
          >
            {frame >= SMALLEST_FRAME ? (
              <View
                testID="scan-frame"
                style={{
                  // Both sides given: `aspectRatio` squares the width before `maxWidth` narrows it.
                  width: frame,
                  height: frame,
                  borderWidth: 3,
                  borderRadius: 16,
                  borderColor: tokens.text,
                }}
              />
            ) : null}
          </View>
          {/* Gives way before the button does: words too tall for the screen scroll, and the
              way to pair without the camera stays on it. */}
          <ScrollView
            ref={words}
            testID="scan-words"
            accessibilityLiveRegion="polite"
            style={{ flexGrow: 0, flexShrink: 1, maxWidth: COLUMN }}
            contentContainerStyle={{ alignItems: "center" }}
          >
            <Text style={[scanLabel, step.notice ? { color: tokens.accents.rose } : null]}>
              {step.notice ??
                (slowScan
                  ? "Not reading the code? Make sure Google Play services is installed and up to date."
                  : "Point at the QR code on your computer")}
            </Text>
            <Text style={[scanLabel, { color: tokens.textMuted, marginTop: 6 }]}>
              No code yet? On your computer choose Pair Device… in Shellbell’s menu, or run
              shellbell pair. Get Shellbell from shellbell.dev.
            </Text>
          </ScrollView>
          <View style={{ marginTop: 12, maxWidth: COLUMN, flexShrink: 0 }}>{pasteCode}</View>
        </View>
      </View>
    );

  if (step.kind === "paired")
    return (
      <View accessibilityLiveRegion="polite" style={[centered, { backgroundColor: tokens.bg }]}>
        <Text style={title}>Computer paired</Text>
      </View>
    );

  if (step.kind === "failed") {
    const { failure } = step;
    return (
      <ScrollView style={{ flex: 1, backgroundColor: tokens.bg }} contentContainerStyle={scrolled}>
        <Text accessibilityRole="alert" style={title}>
          {failure.title}
        </Text>
        {failure.body ? <Text style={muted}>{failure.body}</Text> : null}
        <Pressable accessibilityRole="button" onPress={() => act(step)} style={primaryButton}>
          <Text style={{ color: tokens.bg, fontWeight: "600" }}>{failure.label}</Text>
        </Pressable>
        {failure.action === "retry" || failure.action === "open" ? (
          <Pressable accessibilityRole="button" onPress={scanAgain} style={secondaryButton}>
            <Text style={{ color: tokens.text }}>Scan a different code</Text>
          </Pressable>
        ) : null}
        {failure.action === "camera" && perm?.canAskAgain === false ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => void Linking.openSettings().catch(() => {})}
            style={secondaryButton}
          >
            <Text style={{ color: tokens.text }}>Open Settings</Text>
          </Pressable>
        ) : null}
        {/* Where the next step is the camera, which this phone may not be able to use. */}
        {failure.action === "camera" || failure.action === "rescan" ? pasteCode : null}
      </ScrollView>
    );
  }

  const { capture } = step;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: tokens.bg }}
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: "center",
        width: "100%",
        maxWidth: COLUMN,
        alignSelf: "center",
        padding: 20,
        gap: 12,
      }}
    >
      <View style={card}>
        <Text style={{ color: tokens.text, fontSize: 20, fontWeight: "600" }}>
          {capture.displayName}
        </Text>
        <Text
          accessibilityLabel={`This computer’s fingerprint: ${spelled(capture.fpPrefix)}`}
          style={cardText}
        >
          This computer’s fingerprint: {capture.fpPrefix}
        </Text>
        {step.kind === "read" && pastedCodes.current.has(capture.qr.p) ? (
          <Text style={{ color: tokens.text }}>{PASTED_WARNING}</Text>
        ) : null}
        <Text style={cardText}>
          Pairing lets this {DEVICE} read and control terminals shared by this computer. Only pair
          computers you trust.
        </Text>
        {isCustomRelay(capture.qr.r) ? (
          <Text style={cardText}>{relayTrustMessage(capture.qr.r)}</Text>
        ) : null}
      </View>
      {step.kind === "read" ? (
        <>
          {step.error ? (
            <Text accessibilityRole="alert" style={{ color: tokens.accents.rose }}>
              {step.error}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => void pair(capture)}
            style={primaryButton}
          >
            <Text style={{ color: tokens.bg, fontWeight: "600" }}>Pair computer</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={scanAgain} style={secondaryButton}>
            <Text style={{ color: tokens.text }}>Scan a different code</Text>
          </Pressable>
        </>
      ) : (
        <View style={{ gap: 12, alignItems: "center" }}>
          <ActivityIndicator size="large" color={tokens.accents.emerald} />
          <Text style={title}>{PROGRESS[step.progress]}</Text>
          {step.progress === "awaiting-approval" ? (
            <>
              <Text style={muted}>{approveOn(capture.displayName)}</Text>
              {phoneFp ? (
                <View style={[card, { alignSelf: "stretch" }]}>
                  <Text style={[muted, { fontSize: 13 }]}>This {DEVICE}’s fingerprint</Text>
                  <Text
                    selectable
                    // Read letter by letter, and apart from the line under it, which says what
                    // to do with it.
                    accessibilityLabel={spelled(phoneFp)}
                    style={{
                      color: tokens.text,
                      fontFamily: FONT.regular,
                      fontSize: 17,
                      letterSpacing: 0.5,
                      lineHeight: 26,
                      textAlign: "center",
                    }}
                  >
                    {formatFingerprint(phoneFp)}
                  </Text>
                  <Text style={[muted, { fontSize: 13 }]}>
                    Allow only if your computer shows the same fingerprint.
                  </Text>
                </View>
              ) : null}
            </>
          ) : null}
          {step.progress !== "saving" ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => attempt.current?.abort()}
              style={[secondaryButton, { alignSelf: "stretch" }]}
            >
              <Text style={{ color: tokens.text }}>Stop</Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </ScrollView>
  );
}

/** Buttons and cards keep to a hand's width on a tablet. */
const COLUMN = 480;
const FRAME_ROOM = { alignItems: "center", justifyContent: "center" } as const;
/** A frame smaller than this reads as a stray mark, not as where to point. */
const SMALLEST_FRAME = 96;
const centered = {
  flex: 1,
  alignItems: "center",
  justifyContent: "center",
  gap: 12,
  padding: 24,
} as const;
/** Centred while it fits, and scrolling once large text needs more room. */
const scrolled = { ...centered, flex: undefined, flexGrow: 1 } as const;
const title = { color: tokens.text, fontSize: 22, fontWeight: "600", textAlign: "center" } as const;
const muted = { color: tokens.textMuted, textAlign: "center" } as const;
const cardText = { color: tokens.textMuted } as const;
const scanLabel = {
  color: tokens.text,
  backgroundColor: tokens.bg,
  paddingHorizontal: 14,
  paddingVertical: 8,
  borderRadius: 8,
  overflow: "hidden",
  textAlign: "center",
} as const;
const card = {
  gap: tokens.space[2],
  padding: tokens.space[4],
  borderRadius: tokens.radius.md,
  borderWidth: 1,
  borderColor: tokens.border,
  backgroundColor: tokens.surface,
} as const;
const primaryButton = {
  alignSelf: "center",
  width: "100%",
  maxWidth: COLUMN,
  backgroundColor: tokens.accents.emerald,
  padding: 14,
  borderRadius: tokens.radius.md,
  alignItems: "center",
} as const;
const secondaryButton = { ...primaryButton, backgroundColor: tokens.surface2 } as const;
