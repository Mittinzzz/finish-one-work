import type { AppConfig } from "../config/config.js";
import { openDatabase, type DatabaseHandle } from "../storage/database.js";
import { TaskRepository } from "../storage/task-repository.js";
import { TaskService } from "../core/task/task-service.js";
import { RoleRegistry } from "../agent/roles/registry.js";
import { createLogger } from "../shared/logger.js";

export interface AppContext {
  config: AppConfig;
  database: DatabaseHandle;
  tasks: TaskService;
  roles: RoleRegistry;
  logger: ReturnType<typeof createLogger>;
  close(): void;
}

export function createAppContext(config: AppConfig): AppContext {
  const database = openDatabase(config);
  const repository = new TaskRepository(database.db);
  return {
    config,
    database,
    tasks: new TaskService(repository),
    roles: new RoleRegistry(),
    logger: createLogger(config),
    close: () => database.close(),
  };
}
