export class AdtError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly adtMessage?: string,
    public readonly rawBody?: string
  ) {
    super(message);
    this.name = "AdtError";
  }
}

export class ConnectionError extends AdtError {
  constructor(message: string, statusCode?: number) {
    super(message, statusCode);
    this.name = "ConnectionError";
  }
}

export class LockError extends AdtError {
  constructor(
    message: string,
    public readonly lockHolder?: string
  ) {
    super(message);
    this.name = "LockError";
  }
}

export class ActivationError extends AdtError {
  constructor(
    message: string,
    public readonly activationMessages: string[]
  ) {
    super(message);
    this.name = "ActivationError";
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export class ProductionSystemError extends Error {
  constructor(systemId: string) {
    super(
      `SAFETY: apply_fix is disabled on production system '${systemId}'. ` +
        "Connect to a development or quality system to apply fixes."
    );
    this.name = "ProductionSystemError";
  }
}

export function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Unknown error occurred";
}
