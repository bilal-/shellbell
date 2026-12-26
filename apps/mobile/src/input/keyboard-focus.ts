import { TextInput } from "react-native";

/**
 * Someone is typing in a field: a search, an answer, a size. Whatever wants a physical keyboard's
 * keys for itself waits, however it came to ask.
 */
export function fieldHasKeyboard(): boolean {
  return TextInput.State.currentlyFocusedInput() !== null;
}
