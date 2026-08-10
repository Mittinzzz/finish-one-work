import type { ReActCheckpoint } from "./types.js";

export interface ReActCheckpointStore {
  save(checkpoint: ReActCheckpoint): Promise<void>;
  get(instanceId: string): ReActCheckpoint | null;
}

export class InMemoryReActCheckpointStore implements ReActCheckpointStore {
  readonly #checkpoints = new Map<string, ReActCheckpoint>();

  public save(checkpoint: ReActCheckpoint): Promise<void> {
    this.#checkpoints.set(checkpoint.instanceId, structuredClone(checkpoint));
    return Promise.resolve();
  }

  public get(instanceId: string): ReActCheckpoint | null {
    const checkpoint = this.#checkpoints.get(instanceId);
    return checkpoint ? structuredClone(checkpoint) : null;
  }
}