import {
  type DirectIceServer,
  directIceServers,
  hexToBytes,
  type NativeDirectEvents,
  type NativeDirectPeer,
  V2_FRAME_BYTES,
} from "@shellbell/protocol";
import { candidateForNative } from "./candidate";
import { verifyRemoteDtlsFingerprint } from "./fingerprint";
import { directRouteStats } from "./route-stats";

/**
 * How long a route that reports `disconnected` may take to come back. WebRTC reports it after a
 * few missed checks, as when Wi-Fi drops for a moment or the app resumes, and usually recovers by
 * itself; the computer's engine waits about thirty seconds for the same silence.
 */
export const DISCONNECTED_GRACE_MS = 8000;

/** Native binary, reliable and ordered channel; no media capture permissions. */
export const createDirectPeer = async (
  events: NativeDirectEvents,
  iceServers: DirectIceServer[] = directIceServers(),
): Promise<NativeDirectPeer> => {
  const { RTCPeerConnection, RTCSessionDescription } = await import("react-native-webrtc");
  // Keeps looking for paths, so a route can move to Wi-Fi instead of dying with mobile data.
  // Android only: the iOS library ignores it.
  const config = { iceServers, continualGatheringPolicy: "gather_continually" };
  const peer = new RTCPeerConnection(config);
  const channel = peer.createDataChannel("shellbell-v2", { ordered: true });
  channel.binaryType = "arraybuffer";
  let closed = false;
  let remoteSdp: string | undefined;
  let recovering: ReturnType<typeof setTimeout> | null = null;
  const settled = () => {
    if (recovering) clearTimeout(recovering);
    recovering = null;
  };
  const fail = () => {
    settled();
    if (!closed) events.closed();
  };
  peer.addEventListener("icecandidate", (event) => {
    const c = event.candidate;
    if (!closed && c?.candidate)
      events.candidate(c.candidate, c.sdpMid ?? null, c.sdpMLineIndex ?? null);
  });
  peer.onconnectionstatechange = () => {
    const state = peer.connectionState;
    if (state === "failed" || state === "closed") fail();
    else if (state === "connected") settled();
    else if (state === "disconnected" && !recovering && !closed)
      recovering = setTimeout(() => {
        recovering = null;
        // Timers stop with a suspended app, so this can run late: ask for the state now.
        if (peer.connectionState !== "connected") fail();
      }, DISCONNECTED_GRACE_MS);
  };
  channel.onopen = () => {
    if (!closed) events.open();
  };
  channel.onclose = fail;
  channel.onerror = fail;
  channel.addEventListener("message", (event) => {
    if (closed) return;
    const data: unknown = event.data;
    if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) {
      fail();
      return;
    }
    const bytes = new Uint8Array(data);
    if (bytes.length > V2_FRAME_BYTES) {
      fail();
      return;
    }
    events.message(bytes);
  });
  return {
    async offer() {
      const description = await peer.createOffer();
      await peer.setLocalDescription(description);
      if (!closed && description.sdp) events.description(description.sdp, "offer");
    },
    async answer() {
      throw new Error("phone is WebRTC initiator");
    },
    async acceptAnswer(sdp) {
      await peer.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp }));
      remoteSdp = sdp;
    },
    async candidate(candidate, mid, mlineIndex) {
      if (remoteSdp === undefined) throw new Error("ICE remote description unavailable");
      await peer.addIceCandidate(candidateForNative(candidate, mid, mlineIndex, remoteSdp));
    },
    async remoteCertificate(expected) {
      if (closed || channel.readyState !== "open") throw new Error("DTLS not connected");
      const value = [...expected].map((byte) => byte.toString(16).padStart(2, "0")).join(":");
      const actual = verifyRemoteDtlsFingerprint(await peer.getStats(), {
        algorithm: "sha-256",
        value,
      });
      return hexToBytes(actual.replaceAll(":", ""));
    },
    send(bytes) {
      if (
        closed ||
        channel.readyState !== "open" ||
        bytes.length > V2_FRAME_BYTES ||
        channel.bufferedAmount + bytes.length > 262_144
      )
        return false;
      try {
        channel.send(bytes);
        return true;
      } catch {
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      settled();
      channel.close();
      peer.close();
    },
    async routeStats() {
      if (closed) return null;
      return directRouteStats(await peer.getStats());
    },
  };
};
