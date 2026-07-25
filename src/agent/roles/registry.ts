import { ConflictError, NotFoundError } from "../../shared/errors.js";
import { DEFAULT_ROLES } from "./default-roles.js";
import {
  AgentRoleDefinitionSchema,
  type AgentRoleDefinition,
  type RunnableRoleId,
} from "./types.js";

export class RoleRegistry {
  readonly #roles = new Map<RunnableRoleId, AgentRoleDefinition>();

  public constructor(roles: readonly AgentRoleDefinition[] = DEFAULT_ROLES) {
    for (const role of roles) {
      this.register(role);
    }
  }

  public register(input: AgentRoleDefinition): AgentRoleDefinition {
    const role = AgentRoleDefinitionSchema.parse(input);
    if (this.#roles.has(role.id)) {
      throw new ConflictError(`Role already registered: ${role.id}`);
    }
    this.#roles.set(role.id, role);
    return role;
  }

  public get(id: RunnableRoleId): AgentRoleDefinition {
    const role = this.#roles.get(id);
    if (!role) {
      throw new NotFoundError("Role", id);
    }
    return role;
  }

  public list(): readonly AgentRoleDefinition[] {
    return [...this.#roles.values()].sort(
      (left, right) => right.routing.priority - left.routing.priority,
    );
  }

  public has(id: string): id is RunnableRoleId {
    return this.#roles.has(id as RunnableRoleId);
  }
}
