import { brand, DeviceType, deviceType } from "expo-device";

/**
 * What to call what the app runs on in its own text: "this iPad", "this phone". Android tablets
 * are a "device", as a folding phone can count as either.
 */
export function wordForDevice(type: DeviceType | null, maker: string | null): string {
  if (type !== DeviceType.TABLET) return "phone";
  return maker === "Apple" ? "iPad" : "device";
}

export const DEVICE = wordForDevice(deviceType, brand);
