// Two error shapes cross module boundaries:
//  - ToolError: a refused or failed operation, carrying what a caller needs to recover.
//  - Interrupt: the reason running work was told to stop. It is thrown through routine code
//    by aborted operations and decides what state the task ends in.

export class ToolError extends Error {
  operation: string;
  observed: Record<string, unknown>;
  recovery: string;

  constructor(operation: string, message: string, recovery: string, observed: Record<string, unknown> = {}) {
    super(message);
    this.operation = operation;
    this.recovery = recovery;
    this.observed = observed;
  }

  toJSON() {
    return { operation: this.operation, message: this.message, observed: this.observed, recovery: this.recovery };
  }
}

export type InterruptKind =
  | 'stop'          // operator manual stop
  | 'preempted'     // a local controller (eating, threat, follow) took the body
  | 'interrupted'   // a newer task was started on top
  | 'pause'         // explicit pause request
  | 'cancel'        // explicit cancel request
  | 'disconnected'  // lost the server connection or the worker is shutting down
  | 'deadline';     // the task's hard deadline ran out

export class Interrupt extends Error {
  kind: InterruptKind;
  detail: string;

  constructor(kind: InterruptKind, detail = '') {
    super(`interrupted: ${kind}${detail ? ` (${detail})` : ''}`);
    this.kind = kind;
    this.detail = detail;
  }
}

/** Rethrows the abort reason if the signal fired. Call between steps of local work. */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}
