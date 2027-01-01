import { createContext, useContext } from "react";
import { FONT, tokens } from "../theme/tokens";

/** A JetBrains Mono row is this many times its font size, as one xterm cell is tall. */
const ROW = 1.32;
/** A monospace character is this many times its font size wide. */
export const CELL = 0.6;
/** JetBrains Mono's box-drawing glyphs are this many times the font size tall. */
export const TABLE_ROW = 1.15;

/** Prose is this many times the terminal's font size: about two points larger at phone sizes. */
const PROSE = 1.2;
/** Prose line height as a share of its size, for comfortable reading. */
const PROSE_ROW = 1.45;

/**
 * Two faces that follow the same font size setting as Terminal. Prose (what you and the agent
 * write, headings, lists, notices) uses the platform's own sans-serif, a little larger, for
 * reading. The agent's own screen (code, tables, diffs, tool steps, file names) keeps the
 * terminal's monospace font and row height, so columns and box lines still line up. The system
 * enlarges text by `textScale` itself; what is measured in points beside text must do so too.
 */
export function conversationType(fontSize: number, textScale = 1) {
  const lineHeight = Math.round(fontSize * ROW);
  const mono = { fontFamily: FONT.regular, fontSize, lineHeight } as const;
  const proseSize = Math.round(fontSize * PROSE);
  // No fontFamily: the system face (San Francisco on iOS, Roboto on Android).
  const prose = { fontSize: proseSize, lineHeight: Math.round(proseSize * PROSE_ROW) } as const;
  const noteSize = Math.max(fontSize, proseSize - 2);
  const note = { fontSize: noteSize, lineHeight: Math.round(noteSize * PROSE_ROW) } as const;
  return {
    lineHeight,
    /** The marker column: two cells, like the agent's own `⏺ ` and `⎿ `. */
    gutter: Math.ceil(fontSize * CELL * 2 * textScale),
    /** As tall as a line is drawn, for a mark that is a shape rather than text. */
    drawnLine: Math.round(lineHeight * textScale),
    textScale,
    mono,
    text: { ...mono, color: tokens.text },
    muted: { ...mono, color: tokens.textMuted },
    small: { ...mono, color: tokens.textMuted },
    prose: { ...prose, color: tokens.text },
    proseMuted: { ...prose, color: tokens.textMuted },
    /** Names over messages, notices such as `Worked for 17s`, and the view's own status lines. */
    note: { ...note, color: tokens.textMuted },
    /** Inline code inside prose: monospace, a touch smaller so it sits in the line. */
    inlineCode: { fontFamily: FONT.regular, fontSize: Math.round(proseSize * 0.9) },
    /** Space between paragraphs: a little under one prose line. */
    paragraph: Math.round(prose.lineHeight * 0.6),
  } as const;
}
export type ConversationType = ReturnType<typeof conversationType>;
export const ConversationTypeContext = createContext<ConversationType>(conversationType(12));
export const useType = () => useContext(ConversationTypeContext);
/** Additions, finished steps and copied code. */
export const green = tokens.terminal16[2];
