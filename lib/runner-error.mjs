export class RunnerError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

export function fail(message, exitCode = 1) {
  throw new RunnerError(message, exitCode);
}

// Prints an error the way the runner reports it; returns the exit code.
export function reportError(error) {
  if (error instanceof RunnerError) {
    console.error(`ci-cd: ${error.message}`);
    return error.exitCode;
  }
  console.error(error);
  return 1;
}
