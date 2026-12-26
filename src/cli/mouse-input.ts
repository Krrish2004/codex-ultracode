export interface PointerEvent {
  x: number;
  y: number;
  kind: "click" | "up" | "down" | "back";
}

interface MouseInputCallbacks {
  keys: (data: Buffer) => void;
  mouse: (event: PointerEvent) => void;
  cursor: (row: number, column: number) => void;
  expectCursor?: () => boolean;
}

const escape = "\x1b";
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
const mouseReport = /^\x1b\[<(\d{1,9});(\d{1,9});(\d{1,9})([Mm])/;
const cursorReport = /^\x1b\[(\d{1,9});(\d{1,9})R/;
const partialReport = /^\x1b\[(?:<\d{0,9}(?:;\d{0,9}){0,2}|\d{0,9}(?:;\d{0,9})?)$/;
const escapeDelayMs = 40;

const buttonKinds: Partial<Record<number, PointerEvent["kind"]>> = {
  0: "click",
  2: "back",
  64: "up",
  65: "down",
};

/** Separate terminal reports from the raw byte stream before readline sees it. */
export class MouseInput {
  private pending: Buffer = Buffer.alloc(0);
  private timer?: ReturnType<typeof setTimeout>;
  private inPaste = false;
  private closed = false;

  constructor(private readonly callbacks: MouseInputCallbacks) {}

  write(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;
    clearTimeout(this.timer);
    const data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = Buffer.alloc(0);
    // Latin-1 keeps string offsets aligned with byte offsets, including split UTF-8.
    const input = data.toString("latin1");
    let start = 0;
    let scan = 0;
    while (scan < input.length && !this.closed) {
      if (this.inPaste) {
        const end = input.indexOf(pasteEnd, scan);
        if (end === -1) {
          this.forwardPasteTail(data, input, scan);
          return;
        }
        scan = end + pasteEnd.length;
        this.inPaste = false;
        this.forward(data, start, scan);
        start = scan;
        continue;
      }

      const index = input.indexOf(escape, scan);
      if (index === -1) break;
      const tail = input.slice(index);
      if (tail.startsWith(pasteStart)) {
        scan = index + pasteStart.length;
        this.inPaste = true;
        this.forward(data, start, scan);
        start = scan;
        continue;
      }

      const report = mouseReport.exec(tail) ?? cursorReport.exec(tail);
      // Modified F3 uses the same sequence as a cursor report from row one.
      if (report && (report[3] !== undefined || this.callbacks.expectCursor?.() !== false)) {
        this.forward(data, start, index);
        if (this.closed) return;
        this.dispatch(report);
        scan = index + report[0].length;
        start = scan;
        continue;
      }

      if (pasteStart.startsWith(tail) || partialReport.test(tail)) {
        this.forward(data, start, index);
        if (this.closed) return;
        this.pending = Buffer.from(data.subarray(index));
        this.timer = setTimeout(() => this.flush(), escapeDelayMs).unref();
        return;
      }
      scan = index + 1;
    }
    if (!this.closed) this.forward(data, start, data.length);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.flush();
  }

  private dispatch(report: RegExpExecArray): void {
    const [, first, second, third, final] = report;
    if (third === undefined) {
      const row = Number(first);
      const column = Number(second);
      if (row > 0 && column > 0) this.callbacks.cursor(row, column);
      return;
    }
    const kind = buttonKinds[Number(first) & ~0x1c];
    const x = Number(second);
    const y = Number(third);
    if (final === "M" && kind && x > 0 && y > 0) this.callbacks.mouse({ x, y, kind });
  }

  private forwardPasteTail(data: Buffer, input: string, start: number): void {
    for (let size = Math.min(pasteEnd.length - 1, input.length - start); size > 0; size--) {
      if (input.endsWith(pasteEnd.slice(0, size))) {
        this.pending = Buffer.from(data.subarray(data.length - size));
        this.forward(data, start, data.length - size);
        return;
      }
    }
    this.forward(data, start, data.length);
  }

  private forward(data: Buffer, start: number, end: number): void {
    if (start < end) this.callbacks.keys(data.subarray(start, end));
  }

  private flush(): void {
    const data = this.pending;
    this.pending = Buffer.alloc(0);
    this.forward(data, 0, data.length);
  }
}
