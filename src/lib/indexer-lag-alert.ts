export interface IndexerLagProgress {
  cursor: number;
  latest: number;
  lag: number;
  threshold: number;
}

/** Emits one alert when lag crosses the threshold, then rearms after recovery. */
export class IndexerLagAlert {
  private active = false;
  private readonly threshold: number;
  private readonly emit: (progress: IndexerLagProgress) => void;

  constructor(
    threshold: number,
    emit: (progress: IndexerLagProgress) => void,
  ) {
    if (!Number.isSafeInteger(threshold) || threshold < 1) {
      throw new Error("indexer lag alert threshold must be a positive safe integer");
    }
    this.threshold = threshold;
    this.emit = emit;
  }

  check(cursor: number, latest: number): void {
    const lag = Math.max(0, latest - cursor);
    if (lag < this.threshold) {
      this.active = false;
      return;
    }
    if (this.active) return;
    this.active = true;
    this.emit({ cursor, latest, lag, threshold: this.threshold });
  }
}
