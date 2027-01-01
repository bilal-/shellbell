import { describe, expect, it } from "vitest";
import { DEVICE, wordForDevice } from "../src/util/device-word";

describe("wordForDevice", () => {
  it("names an iPad, and keeps to a neutral word for Android tablets and unfolded phones", () => {
    expect(wordForDevice(2, "Apple")).toBe("iPad");
    expect(wordForDevice(2, "samsung")).toBe("device");
    expect(wordForDevice(1, "Apple")).toBe("phone");
    expect(wordForDevice(null, null)).toBe("phone");
    expect(DEVICE).toBe("phone");
  });
});
