import { requireOptionalNativeModule } from "expo-modules-core";

/**
 * Asks the system to leave the app its network while it is briefly off the screen, at most `ms`.
 * Android 12 and later; elsewhere there is no module, or it does nothing, and the system decides.
 */
export const shortAbsence = requireOptionalNativeModule<{
  begin(ms: number): void;
  end(): void;
}>("ShellbellShortAbsence");
