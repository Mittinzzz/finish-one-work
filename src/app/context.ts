import { RoleRegistry } from "../agent/roles/registry.js";
import type { AppConfig } from "../config/config.js";
import { DispatchService } from "../core/dispatch/dispatch-service.js";
import { DeterministicOrchestrator } from "../core/orchestrator/deterministic-orchestrator.js";
import { TaskService } from "../core/task/task-service.js";
import { CommandVerifier } from "../core/verifier/command-verifier.js";
import { ToolPermissionPolicy } from "../policy/tool-permission-policy.js";
import { ModelInvoker } from "../runtime/model/model-invoker.js";
import { createDefaultModelProviders } from "../runtime/model/create-providers.js";
import type { ModelProviderRegistry } from "../runtime/model/provider-registry.js";
import { FileArtifactStore } from "../runtime/react/artifact-store.js";
import { SqliteReActCheckpointStore } from "../runtime/react/sqlite-checkpoint-store.js";
import { StructuredDecisionEngine } from "../runtime/react/decision-engine.js";
import { MultiAgentRuntime } from "../runtime/react/multi-agent-runtime.js";
import { ReActRuntime } from "../runtime/react/react-runtime.js";
import { SideEffectLedger } from "../runtime/react/side-effect-ledger.js";
import { createLogger } from "../shared/logger.js";
import { openDatabase, type DatabaseHandle } from "../storage/database.js";
import { DispatchRepository } from "../storage/dispatch-repository.js";
import { ResumeRepository } from "../storage/resume-repository.js";
import { RuntimeRepository } from "../storage/runtime-repository.js";
import { TaskRepository } from "../storage/task-repository.js";
import { editFileTool } from "../tools/filesystem/edit-file-tool.js";
import { listFilesTool } from "../tools/filesystem/list-files-tool.js";
import { readFileTool } from "../tools/filesystem/read-file-tool.js";
import { searchFilesTool } from "../tools/filesystem/search-files-tool.js";
import { gitDiffTool } from "../tools/git/git-diff-tool.js";
import { gitStatusTool } from "../tools/git/git-status-tool.js";
import { ToolRegistry } from "../tools/registry/tool-registry.js";
import { allowedCommandTool } from "../tools/shell/allowed-command-tool.js";
import { readonlyCommandTool } from "../tools/shell/readonly-command-tool.js";
import { testCommandTool } from "../tools/shell/test-command-tool.js";
import { webFetchTool } from "../tools/web/web-fetch-tool.js";
import { webSearchTool } from "../tools/web/web-search-tool.js";

export interface AppContext {
  config: AppConfig;
  database: DatabaseHandle;
  tasks: TaskService;
  runtime: RuntimeRepository;
  resume: ResumeRepository;
  sideEffects: SideEffectLedger;
  roles: RoleRegistry;
  tools: ToolRegistry;
  providers: ModelProviderRegistry;
  modelInvoker: ModelInvoker;
  reactRuntime: ReActRuntime;
  multiAgentRuntime: MultiAgentRuntime;
  dispatch: DispatchService;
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
  const tools = new ToolRegistry([
    editFileTool,
    readFileTool,
    listFilesTool,
    searchFilesTool,
    allowedCommandTool,
    readonlyCommandTool,
    testCommandTool,
    gitStatusTool,
    gitDiffTool,
    webSearchTool,
    webFetchTool,
  ]);
  const providers = createDefaultModelProviders();
  const modelInvoker = new ModelInvoker(providers);
  const verifier = new CommandVerifier(tools);
  const permissions = new ToolPermissionPolicy(roles, tools);
  const resume = new ResumeRepository(database.db);
  const sideEffects = new SideEffectLedger(resume);
  const checkpoints = new SqliteReActCheckpointStore(resume);
  const reactRuntime = new ReActRuntime(
    new StructuredDecisionEngine(modelInvoker),
    tools,
    roles,
    permissions,
    checkpoints,
    new FileArtifactStore(config.dataDirectory),
    sideEffects,
  );
  const dispatchRepository = new DispatchRepository(database.db);
  const dispatch = new DispatchService(dispatchRepository, roles, tools);
  return {
    config,
    database,
    tasks,
    runtime,
    resume,
    sideEffects,
    roles,
    tools,
    providers,
    modelInvoker,
    reactRuntime,
    multiAgentRuntime: new MultiAgentRuntime(
      reactRuntime,
      roles,
      tools,
      dispatch,
      resume,
      sideEffects,
    ),
    dispatch,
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