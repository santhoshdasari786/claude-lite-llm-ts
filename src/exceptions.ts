/**
 * Exception classes for claude-lite-llm-ts.
 */

/**
 * Base exception for all claude-lite-llm errors.
 */
export class ClaudeError extends Error {
  public readonly code: string;

  constructor(message: string, code = 'ERR_CLAUDE') {
    super(message);
    this.name = 'ClaudeError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Raised when the `claude` executable cannot be found or is not executable.
 */
export class ClaudeCLINotFoundError extends ClaudeError {
  constructor(message: string) {
    super(message, 'ERR_CLAUDE_NOT_FOUND');
    this.name = 'ClaudeCLINotFoundError';
  }
}

/**
 * Raised when authentication fails (missing/invalid token, 401/403).
 */
export class ClaudeAuthError extends ClaudeError {
  constructor(message: string) {
    super(message, 'ERR_CLAUDE_AUTH');
    this.name = 'ClaudeAuthError';
  }
}

/**
 * Raised when subscription quota or rate limit (429) is encountered.
 */
export class ClaudeRateLimitError extends ClaudeError {
  public readonly rawResponse?: Record<string, unknown>;

  constructor(message: string, rawResponse?: Record<string, unknown>) {
    super(message, 'ERR_CLAUDE_RATE_LIMIT');
    this.name = 'ClaudeRateLimitError';
    this.rawResponse = rawResponse;
  }
}

/**
 * Raised when the CLI returns a non-zero exit code or execution error.
 */
export class ClaudeExecutionError extends ClaudeError {
  public readonly returncode?: number;
  public readonly stdout?: string;
  public readonly stderr?: string;
  public readonly rawResponse?: Record<string, unknown>;

  constructor(
    message: string,
    options?: {
      returncode?: number;
      stdout?: string;
      stderr?: string;
      rawResponse?: Record<string, unknown>;
    },
  ) {
    super(message, 'ERR_CLAUDE_EXECUTION');
    this.name = 'ClaudeExecutionError';
    this.returncode = options?.returncode;
    this.stdout = options?.stdout;
    this.stderr = options?.stderr;
    this.rawResponse = options?.rawResponse;
  }
}

/**
 * Base exception for all codex-lite errors.
 */
export class CodexError extends Error {
  public readonly code: string;

  constructor(message: string, code = 'ERR_CODEX') {
    super(message);
    this.name = 'CodexError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Raised when the `codex` executable cannot be found or is not executable.
 */
export class CodexCLINotFoundError extends CodexError {
  constructor(message: string) {
    super(message, 'ERR_CODEX_NOT_FOUND');
    this.name = 'CodexCLINotFoundError';
  }
}

/**
 * Raised when authentication fails with Codex CLI.
 */
export class CodexAuthError extends CodexError {
  constructor(message: string) {
    super(message, 'ERR_CODEX_AUTH');
    this.name = 'CodexAuthError';
  }
}

/**
 * Raised when OpenAI / Codex quota or rate limit is encountered.
 */
export class CodexRateLimitError extends CodexError {
  public readonly rawResponse?: Record<string, unknown>;

  constructor(message: string, rawResponse?: Record<string, unknown>) {
    super(message, 'ERR_CODEX_RATE_LIMIT');
    this.name = 'CodexRateLimitError';
    this.rawResponse = rawResponse;
  }
}

/**
 * Raised when the Codex CLI returns a non-zero exit code or execution error.
 */
export class CodexExecutionError extends CodexError {
  public readonly returncode?: number;
  public readonly stdout?: string;
  public readonly stderr?: string;
  public readonly rawResponse?: Record<string, unknown>;

  constructor(
    message: string,
    options?: {
      returncode?: number;
      stdout?: string;
      stderr?: string;
      rawResponse?: Record<string, unknown>;
    },
  ) {
    super(message, 'ERR_CODEX_EXECUTION');
    this.name = 'CodexExecutionError';
    this.returncode = options?.returncode;
    this.stdout = options?.stdout;
    this.stderr = options?.stderr;
    this.rawResponse = options?.rawResponse;
  }
}

/**
 * Raised when the LLM gateway refuses or fails a request.
 */
export class GatewayError extends ClaudeError {
  /** HTTP status, if the request was refused before an answer started. */
  public readonly statusCode?: number;
  /** The gateway's own code, such as `requests_per_day` or `model_not_allowed`. */
  public readonly reason?: string;
  /** Seconds until the same request can work, if the gateway knows. */
  public readonly retryAfter?: number;
  /** The session of an agent run that stopped early. Continue it with `sessionId`. */
  public readonly sessionId?: string;

  constructor(
    message: string,
    details: { statusCode?: number; reason?: string; retryAfter?: number; sessionId?: string } = {},
    code = 'ERR_GATEWAY',
  ) {
    super(message, code);
    this.name = 'GatewayError';
    this.statusCode = details.statusCode;
    this.reason = details.reason;
    this.retryAfter = details.retryAfter;
    this.sessionId = details.sessionId;
  }
}

type GatewayErrorDetails = ConstructorParameters<typeof GatewayError>[1];

/** Raised when the gateway key is missing, wrong, expired or revoked. */
export class GatewayAuthError extends GatewayError {
  constructor(message: string, details?: GatewayErrorDetails) {
    super(message, details, 'ERR_GATEWAY_AUTH');
    this.name = 'GatewayAuthError';
  }
}

/** Raised when the key is paused, or may not use the model or what an agent run asks for. */
export class GatewayPermissionError extends GatewayError {
  constructor(message: string, details?: GatewayErrorDetails) {
    super(message, details, 'ERR_GATEWAY_PERMISSION');
    this.name = 'GatewayPermissionError';
  }
}

/** Raised when a limit is reached, or the gateway or the session is busy. Try again later. */
export class GatewayRateLimitError extends GatewayError {
  constructor(message: string, details?: GatewayErrorDetails) {
    super(message, details, 'ERR_GATEWAY_RATE_LIMIT');
    this.name = 'GatewayRateLimitError';
  }
}

/** Raised when the answer took longer than `timeoutMs` or than the key allows. */
export class GatewayTimeoutError extends GatewayError {
  constructor(message: string, details?: GatewayErrorDetails) {
    super(message, details, 'ERR_GATEWAY_TIMEOUT');
    this.name = 'GatewayTimeoutError';
  }
}

/** Raised when the gateway cannot be reached or the connection breaks. */
export class GatewayConnectionError extends GatewayError {
  constructor(message: string, details?: GatewayErrorDetails) {
    super(message, details, 'ERR_GATEWAY_CONNECTION');
    this.name = 'GatewayConnectionError';
  }
}

/** Raised when a gateway request is cancelled through `signal`. */
export class GatewayCancelledError extends GatewayError {
  constructor(message: string, details?: GatewayErrorDetails) {
    super(message, details, 'ERR_GATEWAY_CANCELLED');
    this.name = 'GatewayCancelledError';
  }
}
