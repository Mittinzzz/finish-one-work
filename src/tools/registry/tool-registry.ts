import { ConflictError, NotFoundError } from "../../shared/errors.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

export class ToolRegistry {
  readonly #tools = new Map<string, Tool>();

  public constructor(tools: readonly Tool[] = []) {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  public register(tool: Tool): Tool {
    if (this.#tools.has(tool.name)) {
      throw new ConflictError(`Tool already registered: ${tool.name}`);
    }
    this.#tools.set(tool.name, tool);
    return tool;
  }

  public get(name: string): Tool {
    const tool = this.#tools.get(name);
    if (!tool) {
      throw new NotFoundError("Tool", name);
    }
    return tool;
  }

  public list(): readonly Tool[] {
    return [...this.#tools.values()].sort((left, right) => left.name.localeCompare(right.name));
  }

  public async execute(
    name: string,
    input: unknown,
    context: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.get(name);
    return tool.execute(tool.inputSchema.parse(input), context);
  }
}
