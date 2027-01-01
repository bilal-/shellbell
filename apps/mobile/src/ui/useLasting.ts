import { useEffect, useState } from "react";
import { AppState } from "react-native";

/**
 * Android cuts an app off the network soon after it leaves the screen, and coming back to a new
 * route takes two to three and a half seconds. Shorter than this, the screen says nothing.
 */
export const PAUSE_SHOWN_MS = 4000;

/**
 * True once `active` has lasted `ms` with the app in front, so a short reconnect, as after a switch
 * to another app, neither dims the screen nor moves it. Time in the background doesn't count.
 * What is already so when the screen opens shows at once.
 */
export function useLasting(active: boolean, ms = PAUSE_SHOWN_MS): boolean {
  const [lasted, setLasted] = useState(active);
  useEffect(() => {
    if (!active) {
      setLasted(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setLasted(true), ms);
    };
    if (AppState.currentState !== "background") wait();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        clearTimeout(timer);
        timer = undefined;
        setLasted(false);
      } else if (state === "active" && !timer) wait();
    });
    return () => {
      clearTimeout(timer);
      sub.remove();
    };
  }, [active, ms]);
  return active && lasted;
}
