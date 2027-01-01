import { requireOptionalNativeModule } from "expo-modules-core";

/**
 * Asks the system to leave the app its network while it is briefly off the screen, at most `ms`.
 * iOS gives about half a minute, Android 12 and later all of it; before that it does nothing.
 */
export const shortAbsence = requireOptionalNativeModule<{
  begin(ms: number): void;
  end(): void;
}>("ShellbellShortAbsence");
