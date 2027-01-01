import { expect, it } from "vitest";
import { PASTE_MAX_CHARS, pastedPairingCode } from "../src/net/pairing-paste";

it("takes out the breaks and indent a terminal's wrapping put into a code", () => {
  const code = '{"v":1,"n":"My Mac","p":"abc"}';
  expect(pastedPairingCode(`  ${code}\n`)).toBe(code);
  expect(pastedPairingCode('{"v":1,"n":"My Mac",\r\n    "p":"abc"}')).toBe(code);
  // A space inside the computer's name is the name's own.
  expect(pastedPairingCode(code)).toContain("My Mac");
});

it("reads nothing from an empty clipboard, or from one far too large to be a code", () => {
  expect(pastedPairingCode("")).toBeNull();
  expect(pastedPairingCode(" \n ")).toBeNull();
  expect(pastedPairingCode("x".repeat(PASTE_MAX_CHARS + 1))).toBeNull();
});
