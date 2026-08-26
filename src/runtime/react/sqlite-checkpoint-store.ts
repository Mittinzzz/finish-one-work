import type { ResumeRepository } from "../../storage/resume-repository.js";
import type { ReActCheckpointStore } from "./checkpoint-store.js";
import type { ReActCheckpoint } from "./types.js";

/**
 * SQLite 持久化 Checkpoint Store：进程退出后实例消息历史仍可恢复，
 * 是"等待用户时退出进程、重启后可继续"的基础。
 */
export class SqliteReActCheckpointStore implements ReActCheckpointStore {
  public constructor(private readonly repo: ResumeRepository) {}

  public save(checkpoint: ReActCheckpoint): Promise<void> {
    this.repo.saveReactCheckpoint({
      instanceId: checkpoint.instanceId,
      taskId: checkpoint.taskId,
      roleId: checkpoint.roleId,
      turn: checkpoint.turn,
      modelCalls: checkpoint.modelCalls,
      toolCalls: checkpoint.toolCalls,
      messages: [...checkpoint.messages],
      updatedAt: checkpoint.updatedAt,
    });
    return Promise.resolve();
  }

  public get(instanceId: string): ReActCheckpoint | null {
    const row = this.repo.getReactCheckpoint(instanceId);
    if (!row) return null;
    return {
      taskId: row.taskId,
      instanceId: row.instanceId,
      roleId: row.roleId as ReActCheckpoint["roleId"],
      turn: row.turn,
      modelCalls: row.modelCalls,
      toolCalls: row.toolCalls,
      messages: row.messages,
      updatedAt: row.updatedAt,
    };
  }
}
