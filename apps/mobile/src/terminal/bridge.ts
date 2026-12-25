import type { TerminalRow } from "./adapter";

export interface TerminalModel {
  rows: readonly TerminalRow[];
  cols: number;
  fontSize: number;
  fitWidth: boolean;
  mouse?: boolean;
  liveRows?: number;
  inputReady?: boolean;
  hostPaste?: boolean;
  hardwareKeyboard?: boolean;
  screenReader?: boolean;
  /** Chat covers the terminal, which then says what is on its screen less often. */
  covered?: boolean;
  /** Raw mode: the screen comes from `TerminalVtMessage`s, not rows. */
  vt?: boolean;
  cursor: { key: string; x: number; accent: string; blinking: boolean; inferred?: boolean } | null;
}
export interface TerminalFrame extends Omit<TerminalModel, "rows"> {
  document: string;
  revision: number;
  initialAnchor?: string | null;
  order?: string[];
  upsert: TerminalRow[];
}

export { TerminalVtBridge, type VtSource } from "./vt-bridge";
export { type TerminalVtMessage, VT_MESSAGE_BYTES } from "./vt-wire";

export class TerminalBridge {
  private document: string | null = null;
  private revision = 0;
  private latest: TerminalModel | null = null;
  private baseline: TerminalModel | null = null;
  private pending: TerminalModel | null = null;
  private initialAnchor: string | null = null;
  constructor(private readonly send: (frame: TerminalFrame) => void) {}
  present(model: TerminalModel): void {
    this.latest = model;
    this.pump();
  }

  isPresented(model: TerminalModel): boolean {
    return this.document !== null && this.pending === null && this.baseline === model;
  }
  detach(): void {
    this.document = null;
    this.pending = null;
    this.baseline = null;
  }
  ready(document: string, initialAnchor: string | null = null): void {
    this.document = document;
    this.initialAnchor = initialAnchor;
    this.revision = 0;
    this.baseline = null;
    this.pending = null;
    this.pump();
  }
  acknowledge(document: string, revision: number): void {
    if (document !== this.document || revision !== this.revision || !this.pending) return;
    this.baseline = this.pending;
    this.pending = null;
    this.pump();
  }
  private pump(): void {
    if (!this.document || !this.latest || this.pending || this.latest === this.baseline) return;
    const next = this.latest;
    const previous = new Map(this.baseline?.rows.map((row) => [row.key, row]));
    const orderChanged =
      !this.baseline ||
      next.rows.length !== this.baseline.rows.length ||
      next.rows.some((row, i) => row.key !== this.baseline?.rows[i]?.key);
    const upsert = next.rows.filter((row) => {
      const old = previous.get(row.key);
      return (
        !old ||
        old.line !== row.line ||
        old.absoluteRow !== row.absoluteRow ||
        old.history !== row.history ||
        old.liveRow !== row.liveRow
      );
    });
    this.pending = next;
    this.send({
      document: this.document,
      revision: ++this.revision,
      ...(orderChanged ? { order: next.rows.map((row) => row.key) } : {}),
      upsert,
      cols: next.cols,
      fontSize: next.fontSize,
      fitWidth: next.fitWidth,
      mouse: next.mouse,
      liveRows: next.liveRows,
      inputReady: next.inputReady,
      hostPaste: next.hostPaste,
      hardwareKeyboard: next.hardwareKeyboard,
      screenReader: next.screenReader,
      covered: next.covered,
      vt: next.vt,
      cursor: next.cursor,
      initialAnchor: this.initialAnchor,
    });
  }
}
