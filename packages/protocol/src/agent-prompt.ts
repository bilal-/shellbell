import type { Line } from "./screen.js";

/**
 * Reading an agent's prompt off its terminal screen: whether it waits for an answer (a single
 * highlighted numbered menu, or a y/n prompt on the cursor row), and what it asks. The phone
 * shows it; the computer refuses input from Chat while it says the agent waits. One reader for
 * both, so they can't disagree about the same screen.
 */

/** The rows of a terminal screen and where its cursor is. */
export interface PromptScreen {
  cursor: { x: number; y: number };
  lines: readonly Line[];
}

export function lineText(line: Line | undefined): string {
  return line ? line.r.map((run) => run.t).join("") : "";
}

/** A screen from plain rows, as a raw stream's terminal reports them. */
export function textScreen(rows: readonly string[], cursorY: number): PromptScreen {
  return { cursor: { x: 0, y: cursorY }, lines: rows.map((t) => ({ r: [{ t }] })) };
}

/** `Password:`, `[sudo] password for me:`, `Enter passphrase for key '…':`, `Passcode:`. */
const SECRET_PROMPT = /\bpass(?:word|phrase|code)\b[^:]*:\s*$/i;

/** Whether a row, such as the cursor's, ends with a password-like prompt. */
export function textAsksForSecret(text: string | null | undefined): boolean {
  return typeof text === "string" && SECRET_PROMPT.test(text);
}

/** A password is asked for where typing would land: the cursor's row, or the last with text. */
export function asksForSecret(screen: PromptScreen): boolean {
  let last = screen.lines.length - 1;
  while (last > 0 && lineText(screen.lines[last]).trim() === "") last--;
  return (
    textAsksForSecret(lineText(screen.lines[screen.cursor.y])) ||
    textAsksForSecret(lineText(screen.lines[last]))
  );
}

/** One choice of an agent's numbered menu, with its explicit reply key when shown. */
export interface MenuOption {
  digit: string;
  label: string;
  /** What a choice says about itself in a second column, as Codex's pickers draw it. */
  description?: string;
  /** A single letter, Enter or Esc. Mode-switch hints such as Shift+Tab are not replies. */
  shortcut?: string;
  /** A checkbox choice of a menu that takes several (`[ ]` or `[✔]`): whether it is ticked. */
  checked?: boolean;
}

/**
 * A choice's label and the description Codex's pickers draw in a second column after it:
 * a gap of two or more spaces, then a capitalised sentence.
 */
function columns(text: string): { label: string; description?: string } {
  const split = /^(.*?\S)\s{2,}(\p{Lu}.*)$/u.exec(text);
  return split ? { label: split[1]!, description: split[2]! } : { label: text };
}

export interface BlockedPrompt {
  /** One line of what the agent asks; `null` when nothing reads as one. */
  question: string | null;
  /** The agent's numbered choices, or `null` when there is no single unambiguous menu. */
  options: MenuOption[] | null;
  /** The current cursor prompt explicitly offers y/n; a question alone is not evidence. */
  yesNo?: "y/n" | "yes/no";
  /**
   * The agent's own folder-trust prompt, recognised by its words, a highlighted choice and its
   * confirm hint: the short question to show. Its choices, numbered or not, are `options`.
   */
  trust?: string;
  /**
   * A highlighted menu whose choices don't all fit on the screen: Claude Code marks the last one
   * it could draw with `↓`, or draws only the highlighted one over its "↑ N more lines" row. The
   * agent waits, but the choices can't be offered: some are missing.
   */
  clipped?: true;
}

/**
 * Folder-trust questions the agents ask before they start, in the words they use, and the short
 * form shown on the phone. Their long question rows wrap and don't end in `?`, so they are
 * matched by wording rather than by the general question rule.
 */
const TRUST_QUESTIONS: readonly [RegExp, string][] = [
  // Claude Code 2.1: "Quick safety check: Is this a project you created or one you trust?"
  [/\bIs this a project you (?:created or one you )?trust\?/i, "Is this a project you trust?"],
  // Codex 0.166: "Trust this folder? Codex can read, edit, and run files here…"
  [/\bTrust this folder\?/i, "Trust this folder?"],
  // Earlier Claude Code: "Do you trust the files in this folder?"
  [/\bDo you trust the files in this folder\?/i, "Do you trust the files in this folder?"],
];
/** A highlighted choice row, numbered or not. */
const MARKED = /^[❯›▶➤▸]\s*\S/u;
/** An unnumbered choice row, highlighted or not, as Claude Code 2.1.353's trust prompt draws. */
const PLAIN_CHOICE = /^(?:([❯›▶➤▸])\s*)?(\S.*)$/u;
/** The hint under a trust prompt's choices. */
const CONFIRM_HINT = /\b(?:enter to confirm|enter continue|press enter to (?:confirm|continue))\b/i;

/** The short trust question when `rows` show an agent's folder-trust prompt, else `null`. */
function trustQuestion(rows: Row[]): string | null {
  if (!rows.some((r) => MARKED.test(r.text)) || !rows.some((r) => CONFIRM_HINT.test(r.text)))
    return null;
  const words = rows.map((r) => r.text).join(" ");
  for (const [pattern, short] of TRUST_QUESTIONS) if (pattern.test(words)) return short;
  return null;
}

/** Rows read either side of the cursor (or up from the last row of output). */
const WINDOW = 20;
export const MENU_LABEL_MAX = 48;
export const QUESTION_MAX = 120;

/** Claude Code draws `❯` at the highlighted choice, Codex `›`. A bare `>` is a quote or prompt. */
const OPTION = /^(?:([❯›▶➤▸])\s*)?([1-9])[.)]\s+(\S.*)$/u;
/** A choice's checkbox, in a menu that takes several: `[ ] Apple`, `[✔] Apple`. */
const CHECKBOX = /^\[([ xX✔✓×■●*])\]\s+(\S.*)$/u;
/**
 * The row under a checkbox menu that moves on: Claude Code's AskUserQuestion draws "Next" (or
 * "Submit" on the last question) unnumbered below the choices, and highlights it like a choice.
 */
const SUBMIT_ROW = /^(?:([❯›▶➤▸])\s*)?(Next|Submit)(?:\s+→)?$/u;
/**
 * Claude Code's row under a dialog too tall for the screen: how many of its rows are cut off at
 * the top, such as "↑ 26 more lines".
 */
const MORE_ABOVE = /^↑ (\d+) more lines?$/u;
/** Claude Code's last choice it could draw when more follow below it: `↓ 2. Yes, and …`. */
const MORE_BELOW = /^↓\s*([1-9])[.)]\s+\S/u;
/** Box edges and side bars that frame a dialog; stripped before a row is read. */
const EDGE_START = /^\s*[│┃║▌▐]/u;
const EDGE_END = /[│┃║▌▐]\s*$/u;
/** A row agents draw with only rule and corner characters, around their input or dialogs. */
export function isTerminalRule(text: string): boolean {
  return RULE.test(text);
}
/** A row drawn only with rule and corner characters. */
const RULE = /^[\s─━═▔┄┈╌╭╮╰╯┌┐└┘├┤┬┴┼-]*$/u;
/** A trailing keyboard hint such as `(esc)`, `(y)` or `(shift+tab)`. */
const KEY_HINT = /\s+\((?:esc|enter|tab|shift\+tab|ctrl\+[a-z]|[a-z])\)$/i;
const REPLY_HINT = /\s+\((esc|enter|[a-z])\)$/i;
const YES_NO =
  /(?:\[(?:y\/n|n\/y|yes\/no|no\/yes)\]|\((?:y\/n|n\/y|yes\/no|no\/yes)\))\s*[:?]?\s*$/i;

interface Row {
  indent: number;
  text: string;
  /** A full rule or a box's top edge, which starts a dialog; dashed rules sit inside one. */
  edge?: boolean;
}

/** A solid rule row (`────`), a box's top edge (`╭──╮`) or Claude Code's plan edge (`▔▔▔`). */
const SOLID_EDGE = /^\s*(?:[─━═▔]{40,}|[╭┌][─━═]{38,}[╮┐]?)\s*$/u;
/** The header Codex starts its approval dialogs with, which have no frame. */
const CODEX_HEADER = /^Would you like to .+\?$/;
/** The hint under Codex's list pickers, such as "enter select · esc back". */
const PICKER_HINT = /^(?:press )?enter (?:to )?select\b.*\besc\b/i;
/** At most this many rows of title and subtitle over a picker's choices. */
const PICKER_TITLE_ROWS = 4;
/** A row below a menu that is the agent's own message prompt: the menu is no longer current. */
const COMPOSER = /^[›❯>](?:\s|$)/u;
/** Claude Code draws a command between dashed rules inside its dialog. */
const DASHED = /^\s*[╌┄┈]{8,}\s*$/u;

function row(raw: string): Row {
  const inner = raw.replace(EDGE_START, "").replace(EDGE_END, "").trimEnd();
  const text = inner.trimStart();
  const rule = isTerminalRule(text);
  return {
    indent: inner.length - text.length,
    text: rule ? "" : text,
    ...(rule && SOLID_EDGE.test(raw) ? { edge: true } : {}),
  };
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : flat;
}

interface Menu {
  first: number;
  /** The row of the last choice or its last continuation row, or of the submit row. */
  last: number;
  options: MenuOption[];
  markers: number;
  /**
   * The index of the choice carrying the highlight marker, when exactly one does; the number of
   * choices when the submit row carries it.
   */
  highlighted: number;
  /** A checkbox menu's own row that moves on, such as "Next", and where it is. */
  submit?: { label: string; row: number };
  /** Its choices go on past what the screen shows (Claude Code's `↓` or "↑ N more lines"). */
  cut?: boolean;
}

/**
 * Numbered lists starting at 1 in `rows`. A choice may wrap or carry a description on deeper
 * indented rows below it; anything else (a blank row, a shallower row, a number out of sequence)
 * ends the list.
 */
function menus(rows: Row[]): Menu[] {
  const found: Menu[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (OPTION.exec(rows[i]!.text)?.[2] !== "1") continue;
    const menu: Menu = { first: i, last: i, options: [], markers: 0, highlighted: -1 };
    let column = rows[i]!.indent;
    let j = i;
    for (; j < rows.length; j++) {
      const current = rows[j]!;
      const option = OPTION.exec(current.text);
      if (option && option[2] === String(menu.options.length + 1)) {
        if (option[1]) {
          menu.markers++;
          menu.highlighted = menu.options.length;
        }
        menu.last = j;
        // The highlighted row's marker shifts it left of its siblings' numbers.
        column = option[1] ? current.indent + 2 : current.indent;
        const box = CHECKBOX.exec(option[3]!);
        const { label, description } = columns((box?.[2] ?? option[3]!).replace(KEY_HINT, ""));
        const hint = REPLY_HINT.exec(option[3]!)?.[1];
        const shortcut = hint?.length === 1 ? hint : hint?.toLowerCase();
        menu.options.push({
          digit: option[2]!,
          label: clip(label, MENU_LABEL_MAX),
          ...(box && { checked: box[1] !== " " }),
          ...(description && { description: clip(description, QUESTION_MAX) }),
          // Enter confirms the highlighted row, never an unselected option.
          ...(shortcut && (shortcut !== "enter" || option[1]) && { shortcut }),
        });
        continue;
      }
      // A checkbox menu ends at its own "Next" row, which is not a choice's description. It sits
      // indented under the choices; the agent's composer ("❯ Next" typed by the owner) doesn't.
      // Claude Code draws a highlighted Submit row's marker two columns left of the choices.
      const marked = /^[❯›▶➤▸]/u.test(current.text);
      const firstIndent = rows[i]!.indent + (OPTION.exec(rows[i]!.text)?.[1] ? 2 : 0);
      const submit =
        menu.options.some((o) => o.checked !== undefined) &&
        current.indent > 0 &&
        current.indent + (marked ? 2 : 0) >= firstIndent
          ? SUBMIT_ROW.exec(current.text)
          : null;
      if (submit) {
        if (submit[1]) {
          menu.markers++;
          menu.highlighted = menu.options.length;
        }
        menu.last = j;
        menu.submit = { label: submit[2]!, row: j };
        j++;
        break;
      }
      if (j > i && current.text && !option && current.indent > column) {
        menu.last = j;
        continue;
      }
      break;
    }
    // Claude Code draws `↓` on the last choice that fits when more follow, and on a screen with
    // room for one choice only that one, over its "↑ N more lines" row.
    const after = rows[j]?.text ?? "";
    if (
      MORE_BELOW.exec(after)?.[1] === String(menu.options.length + 1) ||
      (menu.options.length === 1 && menu.markers === 1 && MORE_ABOVE.test(after))
    )
      menu.cut = true;
    found.push(menu);
    i = j - 1;
  }
  return found;
}

/**
 * What a blocked agent is asking, read from the screen near the cursor. A menu counts only when
 * it is the one numbered list there, runs 1, 2, 3… with at least two choices, and exactly one
 * choice carries the agent's highlight marker; anything less certain returns `options: null` so
 * the strip offers navigation keys instead of guessing replies.
 */
export function blockedPrompt(screen: PromptScreen | undefined): BlockedPrompt {
  if (!screen || screen.lines.length === 0) return { question: null, options: null };
  const all = screen.lines.map((line) => row(lineText(line)));
  let lastContent = all.length - 1;
  while (lastContent > 0 && !all[lastContent]!.text) lastContent--;
  const cursor = screen.cursor.y >= 0 && screen.cursor.y < all.length ? screen.cursor.y : -1;
  const from = Math.max(0, (cursor >= 0 ? cursor : lastContent) - WINDOW);
  const to = Math.min(all.length - 1, cursor >= 0 ? cursor + WINDOW : lastContent);
  const rows = all.slice(from, to + 1);
  // A message prompt below a menu means the agent has moved on: the "menu" is history, such as
  // the owner's own numbered message that Codex draws with its `›`.
  const current = (menu: Menu) =>
    menu.markers > 0 &&
    !rows.slice(menu.last + 1).some((r) => COMPOSER.test(r.text) && !OPTION.test(r.text));
  const found = menus(rows);
  const marked = found.filter((menu) => menu.options.length >= 2 && !menu.cut && current(menu));
  const menu = marked.length === 1 && marked[0]!.markers === 1 ? marked[0]! : null;
  const trust = trustQuestion(rows);
  if (menu)
    return {
      question: trust ?? questionAbove(rows, menu.first),
      options: menu.options,
      ...(trust ? { trust } : {}),
    };
  // A menu cut off by the screen's edge: the agent waits, but not every choice can be read.
  const cut = found.filter((m) => m.cut && m.markers === 1 && current(m));
  if (marked.length === 0 && cut.length === 1)
    return { question: questionAbove(rows, cut[0]!.first), options: null, clipped: true };
  // Claude Code 2.1.353's trust prompt draws its choices without numbers.
  const plain = trust ? plainChoices(rows) : null;
  // As for any menu, the agent's message prompt below it means it was answered.
  if (trust && plain && !rows.slice(plain.last + 1).some((r) => COMPOSER.test(r.text)))
    return {
      question: trust,
      options: plain.options.map((o) => ({ digit: o.digit, label: clip(o.label, MENU_LABEL_MAX) })),
      trust,
    };
  // Only the cursor row can offer y/n. A prompt above an empty row may already have been
  // answered with Enter; an older question or unknown cursor must not offer reply buttons.
  const at = cursor >= 0 ? all[cursor]?.text : undefined;
  const yesNo = at && !COMPOSER.test(at) && !inComposer(all, cursor) && YES_NO.exec(at)?.[0];
  return {
    question: cursorQuestion(all, cursor >= 0 ? cursor : lastContent),
    options: null,
    ...(yesNo ? { yesNo: /yes|no/i.test(yesNo) ? ("yes/no" as const) : ("y/n" as const) } : {}),
    ...(trust ? { trust } : {}),
  };
}

/** The question over a menu: a nearby row ending in `?`, else the closest row of text. */
function questionAbove(rows: Row[], first: number): string | null {
  let closest: string | null = null;
  for (let i = first - 1; i >= Math.max(0, first - 8); i--) {
    const text = rows[i]!.text;
    if (!text) continue;
    if (OPTION.test(text)) break;
    if (/\?\s*$/.test(text)) return clip(text, QUESTION_MAX);
    closest ??= text;
  }
  return closest === null ? null : clip(closest, QUESTION_MAX);
}

/** An unnumbered list of choices with one highlighted, as Claude Code 2.1.353's trust prompt draws. */
interface PlainChoices {
  first: number;
  last: number;
  options: { digit: string; label: string }[];
  highlighted: number;
}

/**
 * The one unnumbered list of choices in `rows`: a highlighted row and its siblings in the same
 * column right above and below it, two to nine in all, none numbered. `null` unless exactly one
 * row carries the highlight.
 */
function plainChoices(rows: Row[]): PlainChoices | null {
  let markedRows = rows
    .map((r, i) => (MARKED.test(r.text) && !OPTION.test(r.text) ? i : -1))
    .filter((i) => i >= 0);
  // Only the dialog's own rows: a shell prompt such as `❯ claude` above its rule is history.
  const lastMarked = markedRows.at(-1) ?? -1;
  let edge = lastMarked - 1;
  while (edge >= 0 && !rows[edge]!.edge) edge--;
  markedRows = markedRows.filter((i) => i > edge);
  if (markedRows.length !== 1) return null;
  const at = markedRows[0]!;
  const column = rows[at]!.indent + 2;
  const sibling = (i: number) => {
    const r = rows[i];
    return !!r && !!r.text && r.indent === column && !MARKED.test(r.text) && !OPTION.test(r.text);
  };
  let first = at;
  while (first > 0 && sibling(first - 1)) first--;
  let last = at;
  while (last + 1 < rows.length && sibling(last + 1)) last++;
  const count = last - first + 1;
  if (count < 2 || count > 9) return null;
  const options = rows.slice(first, last + 1).map((r, i) => ({
    digit: String(i + 1),
    label: PLAIN_CHOICE.exec(r.text)![2]!,
  }));
  return { first, last, options, highlighted: at - first };
}

/** The cursor row's text, or the closest row of text just above it. */
function cursorQuestion(rows: Row[], at: number): string | null {
  for (let i = at; i >= Math.max(0, at - 3); i--) {
    const text = rows[i]?.text;
    if (text) return clip(text, QUESTION_MAX);
  }
  return null;
}

/** What on screen shows the agent waits for an answer: a menu, a y/n prompt, or nothing. */
export type PromptEvidence = "menu" | "yes-no" | null;

/** The kind of evidence a read prompt carries, apart from the words it read. */
export function promptEvidence(prompt: BlockedPrompt): PromptEvidence {
  if (prompt.options || prompt.clipped) return "menu";
  if (prompt.yesNo) return "yes-no";
  return null;
}

/**
 * The question, only where the screen proves it: the y/n prompt's own row, or a row ending in `?`
 * over a menu. A nearby line of text alone is not shown as the agent's question.
 */
export function provenQuestion(prompt: BlockedPrompt): string | null {
  // An agent's own trust prompt is recognised by its words, so its short question is proven.
  if (prompt.trust) return prompt.trust;
  const evidence = promptEvidence(prompt);
  if (!prompt.question || !evidence) return null;
  if (evidence === "yes-no") return prompt.question;
  return /\?\s*$/.test(prompt.question) ? prompt.question : null;
}

/** How far above a menu its dialog may start. */
const DIALOG_ROWS = 24;
/** A dialog's text longer than this can't be matched as a whole, so it can't be answered. */
export const DIALOG_MAX = 4000;

/**
 * An agent's menu with the whole dialog around it, for answering it from the phone. The dialog
 * runs from the nearest solid rule or box edge above the menu (Claude Code), or from after a
 * run of three blank rows (Codex), down to the last choice. Its text is what an answer must
 * match on the computer when it is typed: the command, file or question being approved, not
 * just "Yes". `null` unless the screen shows exactly one clear menu whose start is in view.
 */
export interface PromptDialog {
  /** What kind of question it is, which decides the controls the phone shows. */
  kind: PromptKind;
  /** The dialog's rows as drawn, from its first row of text to its last choice. */
  rows: string[];
  /** The rows above the choices: what is asked, such as the command or the file. */
  body: string[];
  /** Every choice in full. */
  options: DialogOption[];
  /**
   * The index of the highlighted choice; `options.length` when a checkbox menu's own row that
   * moves on (`submit`) is highlighted.
   */
  highlighted: number;
  /** A checkbox menu that takes several choices: the label of its row that moves on. */
  submit?: string;
  /**
   * The questions of a tabbed AskUserQuestion, in order, as its tab row shows them, with the
   * ones already answered. The last is the Submit tab.
   */
  steps?: { label: string; done: boolean }[];
  /** The agent's hint under the choices offers Tab to add words to an answer ("tab to amend"). */
  amend?: boolean;
  /**
   * The choices carry no digits (Claude Code 2.1.353's trust prompt): a choice is answered by
   * moving the highlight to it and pressing Enter. `digit` is then its place, from 1.
   */
  unnumbered?: true;
  /**
   * A dialog taller than the screen: how many of its rows the agent cut off at the top ("↑ 26
   * more lines"). `body` then holds only the end of what is asked.
   */
  hiddenAbove?: number;
  /**
   * The agent's own field for words is open on the highlighted No (Claude Code after Tab):
   * a digit would be typed into it, so only Esc answers from the phone.
   */
  editing?: true;
  /** A y/n line prompt: the words that answer it. */
  reply?: { yes: string; no: string };
  /** The text an answer must match: the rows as drawn, one per line. */
  key: string;
}

/**
 * - `permission`: may the agent run a command or change a file (Yes … / No).
 * - `question`: the agent's own question tool, with descriptions, a "Type something" choice or
 *   checkboxes.
 * - `plan`: Claude Code's plan approval.
 * - `trust`: the agent's folder-trust question.
 * - `yes-no`: a program's y/n prompt on the cursor row, such as `Continue? [y/N]`.
 * - `menu`: any other numbered menu.
 */
export type PromptKind = "permission" | "question" | "plan" | "trust" | "yes-no" | "menu";

/**
 * How a choice is shown: the main Yes, a broader Yes ("and don't ask again"), a No, a No that
 * goes on to say what to do instead, a choice that takes the owner's own words, or a plain one.
 */
export type OptionRole =
  | "primary"
  | "allow-more"
  | "deny"
  | "deny-feedback"
  | "free-text"
  | "choice";

export interface DialogOption {
  /** Its digit as drawn. */
  digit: string;
  /** Its label as drawn, without a trailing key hint or checkbox; a wrapped label keeps its rows. */
  label: string;
  /** The description a picker draws in a second column, or a question draws below the label. */
  description?: string;
  /** A checkbox choice: whether it is ticked. */
  checked?: boolean;
  role: OptionRole;
}

/** The choice of an agent's question tool that takes the owner's own words. */
const FREE_TEXT = /^Type something\b/i;
/**
 * The row Claude Code 2.1.353 draws under its plan approval's "Tell Claude what to change":
 * that choice is a field for the owner's words, whatever it shows.
 */
const FEEDBACK_HINT = /^shift\+tab to approve with this feedback$/i;
/** That field's own words while it is empty. */
const PLAN_FIELD = /^Tell \S+ what to change$/i;
const AMEND_HINT = /\btab to amend\b/i;
/**
 * The hint under a checkbox menu: "space to toggle", or, while its free-text row is highlighted,
 * "enter to confirm" (Claude Code 2.1.353).
 */
const TOGGLE_HINT = /\btoggle\b|\benter to confirm\b/i;
const PLAN_CHOICE = /\bkeep planning\b/i;
/** Plan text kept above the plan approval's own rule in what must match, at most. */
const PLAN_CONTEXT_ROWS = 8;

function optionRole(label: string, index: number, freeText: boolean): OptionRole {
  if (freeText) return "free-text";
  if (/^No,? and tell\b/i.test(label)) return "deny-feedback";
  if (/^(?:No|Cancel|Deny|Reject|Don't allow)\b/i.test(label)) return "deny";
  if (/^Yes\b/i.test(label)) return index === 0 ? "primary" : "allow-more";
  return "choice";
}

/**
 * The tab row of Claude Code's AskUserQuestion with several questions, such as
 * `Ask  Colour ✔   Fruits   Submit` (2.1.353) or `← ☐ Colour  ✔ Submit →`: each question, ticked
 * once answered, and the Submit tab last.
 */
function tabSteps(text: string): { label: string; done: boolean }[] | null {
  let tokens = text
    .split(/\s{2,}/)
    .map((token) => token.trim().replace(/^←\s*/, "").replace(/\s*→$/, ""))
    .filter(Boolean);
  if (tokens[0] === "Ask") tokens = tokens.slice(1);
  if (tokens.length < 2 || tokens.at(-1)!.replace(/^[✔✓☒☐]\s*/u, "") !== "Submit") return null;
  const steps = tokens.map((token, index) => ({
    label: token.replace(/[☐☒✔✓]/gu, "").trim(),
    done: index < tokens.length - 1 && /[☒✔✓]/u.test(token),
  }));
  return steps.every((step) => step.label && step.label.length <= 40) ? steps : null;
}

/** The screen's rows, read, and the window around its cursor that a prompt is looked for in. */
function view(screen: PromptScreen) {
  const raws = screen.lines.map((line) => lineText(line).trimEnd());
  const all = raws.map(row);
  let lastContent = all.length - 1;
  while (lastContent > 0 && !all[lastContent]!.text) lastContent--;
  const cursor = screen.cursor.y >= 0 && screen.cursor.y < all.length ? screen.cursor.y : -1;
  const from = Math.max(0, (cursor >= 0 ? cursor : lastContent) - WINDOW);
  const to = Math.min(all.length - 1, cursor >= 0 ? cursor + WINDOW : lastContent);
  return { raws, all, cursor, from, to, rows: all.slice(from, to + 1) };
}

/** The top of a dialog over row `first`: the row under the nearest full rule or box edge. */
function edgeTop(all: Row[], first: number): number {
  for (let i = first - 1; i >= Math.max(0, first - DIALOG_ROWS); i--)
    if (all[i]!.edge) return i + 1;
  return -1;
}

/**
 * Claude Code 2.1.353's trust prompt, whose two choices carry no digits: from the rule over it to
 * its last choice, with its "enter to confirm" hint below.
 */
function plainDialog(v: ReturnType<typeof view>): PromptDialog | null {
  const trust = trustQuestion(v.rows);
  const plain = trust ? plainChoices(v.rows) : null;
  if (!plain) return null;
  const first = v.from + plain.first;
  const last = v.from + plain.last;
  const top = edgeTop(v.all, first);
  if (top < 0) return null;
  let footer = last + 1;
  while (footer < v.all.length && !v.all[footer]!.text) footer++;
  if (footer >= v.all.length || !CONFIRM_HINT.test(v.all[footer]!.text)) return null;
  for (let i = last + 1; i < v.all.length; i++) if (COMPOSER.test(v.all[i]!.text)) return null;
  const dialog = v.raws.slice(top, last + 1);
  while (dialog.length && !dialog[0]) dialog.shift();
  const key = dialog.join("\n");
  if (key.length > DIALOG_MAX) return null;
  return {
    kind: "trust",
    rows: dialog,
    body: v.all
      .slice(top, first)
      .map((r) => r.text)
      .filter(Boolean),
    options: plain.options.map((o) => ({
      ...o,
      role: /^No\b/i.test(o.label) ? "deny" : /^Yes\b/i.test(o.label) ? "primary" : "choice",
    })),
    highlighted: plain.highlighted,
    unnumbered: true,
    key,
  };
}

/**
 * Whether the cursor's row belongs to the agent's message prompt: it, or a row of the same run of
 * text above it, starts with the prompt's marker, as a draft of several rows wraps.
 */
const DRAFT = /^[❯›](?:\s|$)/u;
function inComposer(all: Row[], at: number): boolean {
  for (let i = at; i >= 0 && all[i]!.text; i--) if (DRAFT.test(all[i]!.text)) return true;
  return false;
}

/** Rows of a y/n prompt's question read above its own row, at most. */
const YES_NO_CONTEXT_ROWS = 3;

/**
 * A program's y/n prompt on the cursor row, such as `Overwrite? [y/N]`, with the rows of text
 * right above it. Never the agent's own message prompt, where the owner may type anything.
 */
function yesNoDialog(v: ReturnType<typeof view>): PromptDialog | null {
  if (v.cursor < 0) return null;
  const at = v.all[v.cursor]!.text;
  const yesNo =
    at && !COMPOSER.test(at) && !inComposer(v.all, v.cursor) ? YES_NO.exec(at)?.[0] : undefined;
  if (!yesNo) return null;
  let top = v.cursor;
  while (top > 0 && v.cursor - top < YES_NO_CONTEXT_ROWS && v.all[top - 1]!.text) top--;
  const dialog = v.raws.slice(top, v.cursor + 1);
  const key = dialog.join("\n");
  if (key.length > DIALOG_MAX) return null;
  const words = /yes|no/i.test(yesNo);
  return {
    kind: "yes-no",
    rows: dialog,
    body: v.all
      .slice(top, v.cursor + 1)
      .map((r) => r.text)
      .filter(Boolean),
    options: [
      { digit: "1", label: "Yes", role: "primary" },
      { digit: "2", label: "No", role: "deny" },
    ],
    // No highlight: neither is chosen until a key is typed.
    highlighted: -1,
    reply: words ? { yes: "yes", no: "no" } : { yes: "y", no: "n" },
    key,
  };
}

export function promptDialog(screen: PromptScreen | undefined): PromptDialog | null {
  if (!screen || screen.lines.length === 0) return null;
  // A menu can still show above a password prompt: that is no question to read out or answer.
  if (asksForSecret(screen)) return null;
  const v = view(screen);
  const { raws, all, from, to, rows } = v;
  const found = menus(rows);
  const marked = found.filter((menu) => menu.options.length >= 2 && menu.markers > 0);
  // A menu the screen cut off can't be answered: some of its choices aren't there to offer.
  if (found.some((menu) => menu.cut && menu.markers > 0)) return null;
  if (marked.length === 0) return plainDialog(v) ?? yesNoDialog(v);
  if (marked.length !== 1 || marked[0]!.markers !== 1) return null;
  const menu = marked[0]!;
  // The dialog's top, in screen rows: a full-width rule (Claude Code), or Codex's own header
  // ("Would you like to …?") after a blank row. Blank rows alone can sit inside a command, so
  // they never start a dialog.
  const first = from + menu.first;
  let top = -1;
  for (let i = first - 1; i >= Math.max(0, first - DIALOG_ROWS); i--) {
    const current = all[i]!;
    if (current.edge) {
      top = i + 1;
      break;
    }
    if (CODEX_HEADER.test(current.text) && i > 0 && !all[i - 1]!.text) {
      top = i;
      break;
    }
  }
  // The menu ends on screen with the agent's own footer below it, such as "Esc to cancel";
  // a menu at the screen's or the window's edge may go on, and can't be matched whole.
  const last = from + menu.last;
  let footer = last + 1;
  while (footer < all.length && !all[footer]!.text) footer++;
  // Claude Code's dialog taller than the screen: its "↑ N more lines" row sits between the
  // choices and the footer, and its top is cut off.
  const more = footer < all.length ? MORE_ABOVE.exec(all[footer]!.text) : null;
  const moreRow = more ? footer : -1;
  if (more) {
    footer++;
    while (footer < all.length && !all[footer]!.text) footer++;
  }
  if (footer >= all.length || footer > to + 1) return null;
  // Codex's pickers ("Approaching rate limits") have no frame or fixed header: their title and
  // subtitle sit right over the choices, under a blank row, with the picker's own hint below.
  if (top < 0 && PICKER_HINT.test(all[footer]!.text)) {
    let start = first;
    while (start > 0 && all[start - 1]!.text) start--;
    if (start < first && start > 0 && first - start <= PICKER_TITLE_ROWS) top = start;
  }
  // A dialog cut off at the top: what is in view of it, a fixed number of rows over its choices,
  // is what must match. Any rule in view sits inside what is asked, not over it.
  if (more) top = Math.max(0, first - DIALOG_ROWS);
  // A dialog that starts above what can be seen can't be matched whole.
  if (top < 0) return null;
  // A solid rule between an odd number of dashed rules sits inside a command, not over a dialog.
  if (!more && all[top - 1]?.edge) {
    let dashed = 0;
    for (let i = top; i < first; i++) if (DASHED.test(raws[i]!)) dashed++;
    if (dashed % 2 === 1) return null;
  }
  // A message prompt below the menu: the agent has moved on, and the menu is only history.
  for (let i = last + 1; i < all.length; i++) if (COMPOSER.test(all[i]!.text)) return null;
  // What shows: the rows of text, without rules or blank rows.
  const body = all
    .slice(top, first)
    .map((r) => r.text)
    .filter(Boolean);
  // A menu of checkboxes is answered only with its own Next row and its toggle hint in view.
  const boxes = menu.options.some((o) => o.checked !== undefined);
  if (boxes && (!menu.submit || !TOGGLE_HINT.test(all[footer]!.text))) return null;
  // A tabbed question's tab row heads the body; it shows as steps, not as text.
  const steps = body.length ? tabSteps(body[0]!) : null;
  if (steps) body.shift();
  // The agent's own question tool: the rows under a choice are its description, not its wrap.
  const asks = boxes || steps !== null || menu.options.some((o) => FREE_TEXT.test(o.label));
  const options: Omit<DialogOption, "role">[] = [];
  /** Whether each choice as drawn carries a reply key such as `(esc)`, on any of its rows. */
  const hinted: boolean[] = [];
  /** Each choice's first row as drawn, and the plan field's hint under it when there is one. */
  const drawn: string[] = [];
  const fed: (string | undefined)[] = [];
  const submitRow = menu.submit ? from + menu.submit.row : -1;
  for (let i = from + menu.first; i <= from + menu.last; i++) {
    if (i === submitRow) continue;
    const current = all[i]!.text;
    const option = OPTION.exec(current);
    if (option && option[2] === String(options.length + 1)) {
      const box = CHECKBOX.exec(option[3]!);
      const { label, description } = columns((box?.[2] ?? option[3]!).replace(KEY_HINT, ""));
      hinted.push(REPLY_HINT.test(option[3]!));
      drawn.push(option[3]!);
      fed.push(undefined);
      options.push({
        digit: option[2]!,
        label,
        ...(description && { description }),
        ...(box && { checked: box[1] !== " " }),
      });
    } else if (current && options.length) {
      const last = options.at(-1)!;
      if (FEEDBACK_HINT.test(current)) fed[options.length - 1] = current;
      else if (asks)
        last.description = last.description ? `${last.description} ${current}` : current;
      // A wrapped choice continues on deeper rows; it shows whole and as drawn, line by line, as
      // a wrap can split a word. Its reply key, such as `(esc)`, ends its last row.
      else {
        if (REPLY_HINT.test(current)) hinted[options.length - 1] = true;
        last.label += `\n${current.replace(REPLY_HINT, "")}`;
      }
    }
  }
  if (options.length !== menu.options.length) return null;
  // The plan's field for what to change: whatever words it holds are its label, whole, even
  // where they read as a second column, with its hint as the description.
  for (const [i, hint] of fed.entries())
    if (hint !== undefined)
      options[i] = {
        ...options[i]!,
        label: drawn[i]!.replace(KEY_HINT, ""),
        description: hint,
      };
  const feedback = (o: { description?: string }) => FEEDBACK_HINT.test(o.description ?? "");
  const trust = trustQuestion(rows);
  const kind: PromptKind = trust
    ? "trust"
    : asks
      ? "question"
      : options.some((o) => PLAN_CHOICE.test(o.label) || feedback(o))
        ? "plan"
        : options.some((o) => /^Yes\b/i.test(o.label)) &&
            options.some((o) => /^No\b/i.test(o.label))
          ? "permission"
          : "menu";
  // What must match is every row as drawn, indentation and blank rows included: a command's
  // spaces and lines are part of it. A plan approval's own rows hold no plan, so the end of the
  // plan over them is part of it too: another plan never takes the answer meant for this one.
  let start = top;
  if (kind === "plan") {
    let kept = 0;
    for (let i = top - 1; i >= Math.max(0, top - DIALOG_ROWS) && kept < PLAN_CONTEXT_ROWS; i--) {
      if (/^\s*▔/u.test(raws[i]!)) break;
      start = i;
      if (all[i]!.text) kept++;
    }
  }
  const dialog = raws.slice(start, last + 1);
  if (moreRow >= 0) dialog.push(raws[moreRow]!);
  while (dialog.length && !dialog[0]) dialog.shift();
  const key = dialog.join("\n");
  if (key.length > DIALOG_MAX) return null;
  // Claude Code after Tab on its No: the No row is the agent's own field for words ("No, and
  // tell Claude what to do differently", then what is typed) and its hint has no Tab any more.
  const highlightedOption = options[menu.highlighted];
  // The plan approval's field for what to change, once it holds words: they are the agent's,
  // and more typed there would join them.
  const editing =
    (kind === "permission" &&
      !!highlightedOption &&
      /^No,\s/i.test(highlightedOption.label) &&
      !hinted[menu.highlighted] &&
      !AMEND_HINT.test(all[footer]!.text) &&
      menu.highlighted === options.length - 1) ||
    (kind === "plan" && options.some((o) => feedback(o) && !PLAN_FIELD.test(o.label)));
  return {
    kind,
    rows: dialog,
    body,
    options: options.map((option, index) => ({
      ...option,
      role: optionRole(
        option.label,
        index,
        (asks && FREE_TEXT.test(option.label)) || (kind === "plan" && feedback(option)),
      ),
    })),
    highlighted: menu.highlighted,
    ...(menu.submit && { submit: menu.submit.label }),
    ...(steps && { steps }),
    ...(AMEND_HINT.test(all[footer]!.text) && { amend: true }),
    ...(more && { hiddenAbove: Number(more[1]) }),
    ...(editing && { editing: true as const }),
    key,
  };
}

/**
 * The question a dialog asks, apart from where its highlight is and which boxes are ticked: the
 * same while an answer of several keys is typed into it. A choice that takes the owner's words
 * may show them, so its label is left out.
 */
export function dialogQuestion(dialog: PromptDialog): string {
  return JSON.stringify([
    dialog.kind,
    dialog.body,
    dialog.submit ?? null,
    dialog.steps ?? null,
    dialog.options.map((o) =>
      o.role === "free-text" ? o.digit : [o.digit, o.label, o.description ?? null],
    ),
  ]);
}
