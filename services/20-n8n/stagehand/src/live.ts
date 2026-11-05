export type Screenshotter = { screenshot(options: { type: "jpeg"; quality: number; caret: "initial" }): Promise<Uint8Array> };

export class LiveFrames {
  private readonly frames = new Map<string, Buffer>();

  constructor(private readonly intervalMs: number) {}

  start(id: string, page: Screenshotter): () => void {
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const tick = async () => {
      try {
        // Hiding the caret evaluates JS in every frame; mid-navigation Stagehand logs each failure as a CDP error.
        const img = await page.screenshot({ type: "jpeg", quality: 60, caret: "initial" });
        if (!stopped) this.frames.set(id, Buffer.from(img));
      } catch {
        // mid-navigation screenshots fail; the previous frame stays
      }
      if (!stopped) timer = setTimeout(tick, this.intervalMs);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      this.frames.delete(id);
    };
  }

  get(id: string): Buffer | undefined {
    return this.frames.get(id);
  }
}
