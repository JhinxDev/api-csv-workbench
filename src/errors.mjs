export class WorkbenchError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WorkbenchError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code, message, details) {
  throw new WorkbenchError(code, message, details);
}

// Never echo upstream messages, response bodies or stack traces to a caller.
export function envelope(error) {
  const known = error instanceof WorkbenchError;
  return {
    ok: false,
    error: {
      code: known ? error.code : 'INTERNAL_ERROR',
      message: known ? error.message : 'Something failed inside the app. Check the input and try again.',
      details: known ? error.details : {}
    }
  };
}
