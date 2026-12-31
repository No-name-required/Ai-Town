// Error type for the Pixelton runner host (Phase 3B).
// Mirrors the Worker's RunnerError: .code is a stable machine code, .status an HTTP status.
export class RunnerHostError extends Error {
  constructor(code, message, status = 502) {
    super(message || code);
    this.name = 'RunnerHostError';
    this.code = code;
    this.status = status;
  }
}
