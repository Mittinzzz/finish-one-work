export class FinishError extends Error {
  public constructor(
    message: string,
    public readonly code: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class NotFoundError extends FinishError {
  public constructor(entity: string, id: string) {
    super(`${entity} not found: ${id}`, "NOT_FOUND");
  }
}

export class ConflictError extends FinishError {
  public constructor(message: string) {
    super(message, "CONFLICT");
  }
}
