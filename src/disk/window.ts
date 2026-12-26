// 0.7: how many chunks are asked for at once. One at a time, a far peer gives one chunk per round trip whatever the
// line can carry. The window opens by one with every chunk that comes back fast and halves when one takes long, so
// what waits on the line is well under a second's worth: a large file fills the line, and a small one asked for
// meanwhile does not wait behind much. What small files need goes first, and has some room
// of its own: a large file's chunks that hang on a peer that went silent do not hold it up.

/** Never more than this many at once (a chunk is 256 KiB at most: 8 MiB). */
const MOST = 32;
/** Room beyond the limit, for what does not say `later`. */
const SPARE = 4;
/** An answer this much later than the line's quickest: it can carry more. */
const FAST_MS = 300;
/** Later than this: too much was asked for at once. */
const SLOW_MS = 1000;

export class Window {
  limit = 4;
  private active = 0;
  private readonly first: (() => void)[] = [];
  private readonly later: (() => void)[] = [];
  /** The quickest answer lately: the way there and back, and one chunk. */
  private quickest = Number.POSITIVE_INFINITY;
  private cutAt = Number.NEGATIVE_INFINITY;

  /** Runs `f` when there is room; `later`: after everything asked for without it. */
  async run<T>(f: () => Promise<T>, later = false): Promise<T> {
    if (this.active >= this.limit + (later ? 0 : SPARE)) await new Promise<void>((r) => (later ? this.later : this.first).push(r));
    else this.active++;
    const t0 = performance.now();
    try {
      return await f();
    } finally {
      const now = performance.now();
      const ms = now - t0;
      // it creeps up, so a line that became longer is not taken for a full one for ever
      this.quickest = Math.min(ms, this.quickest === Number.POSITIVE_INFINITY ? ms : this.quickest + (ms - this.quickest) * 0.01);
      if (ms < this.quickest + FAST_MS) this.limit = Math.min(MOST, this.limit + 1);
      else if (ms > this.quickest + SLOW_MS && t0 > this.cutAt) {
        // once for everything that was on its way together
        this.limit = Math.max(1, this.limit >> 1);
        this.cutAt = now;
      }
      this.active--;
      for (;;) {
        const next = (this.active < this.limit + SPARE ? this.first.shift() : undefined) ?? (this.active < this.limit ? this.later.shift() : undefined);
        if (!next) break;
        this.active++;
        next();
      }
    }
  }
}
