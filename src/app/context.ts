import { RoleRegistry } from "../agent/roles/registry.js";
import type { AppConfig } from "../config/config.js";
import { CommandVerifier } from "../core/verifier/command-verifier.js";
import { DeterministicOrchestrator } from "../core/orchestrator/deterministic-orchestrator.js";
import { TaskService } from "../core/task/task-service.js";
import { createLogger } from "../shared/logger.js";
import { openDatabase, type DatabaseHandle } from "../storage/database.js";
import { RuntimeRepository } from "../storage/runtime-repository.js";
import { TaskRepository } from "../storage/task-repository.js";
import { editFileTool } from "../tools/filesystem/edit-file-tool.js";
import { ToolRegistry } from "../tools/registry/tool-registry.js";
import { testCommandTool } from "../tools/shell/test-command-tool.js";

export interface AppContext {
  config: AppConfig;
  database: DatabaseHandle;
  tasks: TaskService;
  runtime: RuntimeRepository;
  roles: RoleRegistry;
  tools: ToolRegistry;
  verifier: CommandVerifier;
  orchestrator: DeterministicOrchestrator;
  logger: ReturnType<typeof createLogger>;
  close(): void;
}

export function createAppContext(config: AppConfig): AppContext {
  const database = openDatabase(config);
  const taskRepository = new TaskRepository(database.db);
  const tasks = new TaskService(taskRepository);
  const runtime = new RuntimeRepository(database.db);
  const roles = new RoleRegistry();
  const tools = new ToolRegistry([editFileTool, testCommandTool]);
  const verifier = new CommandVerifier(tools);
  return {
    config,
    database,
    tasks,
    runtime,
    roles,
    tools,
    verifier,
    orchestrator: new DeterministicOrchestrator(
      tasks,
      runtime,
      roles,
      tools,
      verifier,
    ),
    logger: createLogger(config),
    close: () => database.close(),
  };
}
