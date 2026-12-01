// Task lifecycle: one root task runs at a time; newer roots suspend older ones (a goal stack);
// routines can run prerequisite child tasks. Every transition is persisted before it is reported.
import type { Body } from './body.ts';
import { PRIORITY } from './body.ts';
import type { Clock } from './clock.ts';
import { Interrupt, ToolError } from './errors.ts';
import type { EventLog } from './events.ts';
import type { Store } from './store.ts';

export type TaskState = 'queued' | 'running' | 'paused' | 'blocked' | 'completed' | 'failed' | 'cancelled';
const TERMINAL: TaskState[] = ['blocked', 'completed', 'failed', 'cancelled'];
const OPEN = "('queued','running','paused')";

export interface Outcome {
  status: 'completed' | 'blocked' | 'failed';
  summary: string;                         // what was verified, or what stopped the job
  evidence?: Record<string, unknown>;      // observed state backing the summary
  recovery?: string;                       // a useful next step when not completed
}

export interface TaskRecord {
  id: string;
  key: string;
  routine: string;
  params: unknown;
  goal: string;
  until: string;
  state: TaskState;
  parentId: string | null;
  stackPos: number | null;
  pauseReason: string | null;
  progress: Record<string, unknown>;
  outcome: Outcome | null;
  requester: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskContext<Env> {
  task: TaskRecord;
  signal: AbortSignal;
  env: Env;
  /** Progress saved by earlier runs of this task. Use it to avoid replaying finished steps. */
  progress: Record<string, unknown>;
  save(patch: Record<string, unknown>): void;
  /** Runs a prerequisite as a child task and returns its outcome. Throws the Interrupt if aborted. */
  child(routine: string, params: unknown): Promise<Outcome>;
}

export interface Routine<Env, P = any> {
  name: string;
  summary: string;                         // one line for the routine catalogue
  params: string;                          // concise parameter reference
  parse(raw: unknown): P;                  // throws ToolError on invalid parameters
  goal(p: P): string;
  until(p: P): string;
  deadlineMs(p: P): number;                // hard limit on active run time
  run(ctx: TaskContext<Env>, p: P): Promise<Outcome>;
}

export type StartMode = 'interrupt' | 'queue' | 'replace';

type Row = Record<string, string | number | null>;
const fromRow = (r: Row): TaskRecord => ({
  id: r.id as string,
  key: r.key as string,
  routine: r.routine as string,
  params: JSON.parse(r.params as string),
  goal: r.goal as string,
  until: r.until as string,
  state: r.state as TaskState,
  parentId: r.parent_id as string | null,
  stackPos: r.stack_pos as number | null,
  pauseReason: r.pause_reason as string | null,
  progress: JSON.parse(r.progress as string),
  outcome: r.outcome ? JSON.parse(r.outcome as string) : null,
  requester: r.requester as string | null,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
});

const PAUSE_REASON: Record<string, (detail: string) => string> = {
  stop: () => 'manual_stop',
  preempted: (d) => `preempted:${d}`,
  interrupted: (d) => `interrupted_by:${d}`,
  pause: () => 'requested',
  disconnected: () => 'disconnected',
};

export interface TaskManagerDeps<Env> {
  store: Store;
  events: EventLog;
  clock: Clock;
  body: Body;
  env: Env;
  routines: Map<string, Routine<Env>>;
  /** False while manually stopped or disconnected: nothing may start. */
  canRun: () => boolean;
  log: (line: string) => void;
}

export class TaskManager<Env> {
  private d: TaskManagerDeps<Env>;
  private running: { id: string; abort: AbortController; done: Promise<void> } | null = null;
  private pumping = false;

  constructor(deps: TaskManagerDeps<Env>) {
    this.d = deps;
    // A task left "running" by a crash or kill did not finish; it resumes after revalidation.
    this.d.store.db.prepare("UPDATE tasks SET state = 'paused', pause_reason = 'restart' WHERE state = 'running'").run();
    this.d.body.onRelease(() => this.pump());
  }

  // ---- queries

  get(id: string): TaskRecord | null {
    const row = this.d.store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  private require(id: string, operation: string): TaskRecord {
    const task = this.get(id);
    if (!task) {
      throw new ToolError(operation, `no task with id "${id}"`, 'Use an id from the goal stack or a start_task response.', {
        active_task_ids: this.stack().map((t) => t.id),
      });
    }
    return task;
  }

  /** Root tasks that are not finished, top of the stack first. */
  stack(): TaskRecord[] {
    const rows = this.d.store.db
      .prepare(`SELECT * FROM tasks WHERE stack_pos IS NOT NULL AND state IN ${OPEN} ORDER BY stack_pos DESC`)
      .all() as Row[];
    return rows.map(fromRow);
  }

  /** Unfinished prerequisite chain under a task, outermost first. */
  children(id: string): TaskRecord[] {
    const chain: TaskRecord[] = [];
    let parent = id;
    for (;;) {
      const row = this.d.store.db
        .prepare(`SELECT * FROM tasks WHERE parent_id = ? AND state IN ${OPEN} ORDER BY updated_at DESC LIMIT 1`)
        .get(parent) as Row | undefined;
      if (!row) return chain;
      chain.push(fromRow(row));
      parent = row.id as string;
    }
  }

  runningId(): string | null {
    return this.running?.id ?? null;
  }

  // ---- commands

  start(req: { routine: string; params: unknown; key?: string; mode?: StartMode; requester?: string }): { task: TaskRecord; duplicate: boolean } {
    const routine = this.d.routines.get(req.routine);
    if (!routine) {
      throw new ToolError('start_task', `unknown routine "${req.routine}"`, 'Pick a routine from the catalogue.', { routines: [...this.d.routines.keys()] });
    }
    if (req.key) {
      const existing = this.d.store.db.prepare('SELECT * FROM tasks WHERE key = ?').get(req.key) as Row | undefined;
      if (existing) return { task: fromRow(existing), duplicate: true };
    }
    const params = routine.parse(req.params);
    const mode = req.mode ?? 'interrupt';
    if (mode === 'replace') for (const t of this.stack()) void this.cancel(t.id);

    const bounds = this.d.store.db
      .prepare('SELECT COALESCE(MAX(stack_pos), 0) AS hi, COALESCE(MIN(stack_pos), 0) AS lo FROM tasks WHERE stack_pos IS NOT NULL')
      .get() as { hi: number; lo: number };
    const task = this.insert(routine, params, {
      key: req.key ?? null,
      parentId: null,
      stackPos: mode === 'queue' ? bounds.lo - 1 : bounds.hi + 1,
      requester: req.requester ?? null,
    });
    if (mode === 'interrupt' && this.running) this.running.abort.abort(new Interrupt('interrupted', task.id));
    this.pump();
    return { task: this.get(task.id)!, duplicate: false };
  }

  async pause(id: string): Promise<TaskRecord> {
    const task = this.require(id, 'pause_task');
    if (TERMINAL.includes(task.state)) throw new ToolError('pause_task', `task ${id} is already ${task.state}`, 'Nothing to pause.', { state: task.state });
    const root = this.rootOf(task);
    if (this.running?.id === root.id) {
      const done = this.running.done;
      this.running.abort.abort(new Interrupt('pause'));
      await done;
    } else {
      this.update(root.id, { state: 'paused', pause_reason: 'requested' });
    }
    return this.get(id)!;
  }

  resume(id: string): TaskRecord {
    const task = this.require(id, 'resume_task');
    if (task.state !== 'paused') throw new ToolError('resume_task', `task ${id} is ${task.state}, not paused`, 'Only paused tasks can be resumed.', { state: task.state });
    this.update(this.rootOf(task).id, { pause_reason: 'resumable' });
    this.pump();
    return this.get(id)!;
  }

  async cancel(id: string): Promise<TaskRecord> {
    const task = this.require(id, 'cancel_task');
    if (TERMINAL.includes(task.state)) return task;
    const root = this.rootOf(task);
    if (this.running?.id === root.id) {
      const done = this.running.done;
      this.running.abort.abort(new Interrupt('cancel'));
      await done;
    } else {
      this.settleCancelled(root.id);
      this.pump();
    }
    return this.get(id)!;
  }

  /** Stops the running task for a manual stop or disconnect and waits until it has let go. */
  async halt(kind: 'stop' | 'disconnected'): Promise<void> {
    if (!this.running) return;
    const done = this.running.done;
    this.running.abort.abort(new Interrupt(kind));
    await done;
  }

  /** Starts the top of the stack if nothing is running and running is allowed. */
  pump(): void {
    if (this.pumping || this.running || !this.d.canRun() || !this.nextRunnable()) return;
    this.pumping = true;
    void this.d.body
      .acquire({ name: 'task', priority: PRIORITY.task, preempt: (by) => this.preempt(by) })
      .then((got) => {
        this.pumping = false;
        if (!got) return;
        const next = this.running || !this.d.canRun() ? null : this.nextRunnable();
        if (next) this.launch(next);
        else this.d.body.release('task');
      });
  }

  private nextRunnable(): TaskRecord | null {
    const top = this.stack()[0];
    // An explicitly paused task holds the stack: the actor is honestly idle until it is resumed.
    return top && !(top.state === 'paused' && top.pauseReason === 'requested') ? top : null;
  }

  // ---- execution

  private async preempt(by: string): Promise<void> {
    if (!this.running) return this.d.body.release('task');
    const done = this.running.done;
    this.running.abort.abort(new Interrupt('preempted', by));
    await done;
  }

  private launch(task: TaskRecord): void {
    const abort = new AbortController();
    const done = this.execute(task, abort).then((settled) => {
      this.running = null;
      if (TERMINAL.includes(settled.state)) this.announce(settled);
      this.d.body.release('task'); // release also pumps the next task
    });
    this.running = { id: task.id, abort, done };
  }

  /** Runs one task (root or child) until it settles, and records the result. */
  private async execute(task: TaskRecord, abort: AbortController): Promise<TaskRecord> {
    const routine = this.d.routines.get(task.routine)!;
    const signal = abort.signal;
    this.update(task.id, { state: 'running', pause_reason: null });
    this.d.log(`task ${task.id} running: ${task.goal}${task.pauseReason ? ` (was paused: ${task.pauseReason})` : ''}`);

    const progress = { ...task.progress };
    const startedAt = this.d.clock.now();
    const usedMs = Number(progress._active_ms ?? 0);
    const limitMs = routine.deadlineMs(task.params);
    // Children share the root's abort controller, so only the root arms a deadline.
    const deadline = new AbortController();
    if (!task.parentId) {
      void this.d.clock.sleep(Math.max(limitMs - usedMs, 0), deadline.signal).then(() => abort.abort(new Interrupt('deadline')), () => {});
    }

    const ctx: TaskContext<Env> = {
      task,
      signal,
      env: this.d.env,
      progress,
      save: (patch) => {
        Object.assign(progress, patch);
        this.update(task.id, { progress: JSON.stringify(progress) });
      },
      child: (name, params) => this.runChild(task, name, params, abort),
    };

    let result: Outcome | Interrupt;
    try {
      const outcome = await routine.run(ctx, task.params);
      result = signal.aborted && outcome.status !== 'completed' ? (signal.reason as Interrupt) : outcome;
    } catch (err) {
      if (err instanceof Interrupt) result = err;
      else if (signal.aborted && signal.reason instanceof Interrupt) result = signal.reason;
      else if (err instanceof ToolError) result = { status: 'failed', summary: err.message, evidence: err.observed, recovery: err.recovery };
      else result = { status: 'failed', summary: `unexpected error: ${(err as Error).stack ?? err}`, recovery: 'Read the worker log, then retry or choose another approach.' };
    } finally {
      deadline.abort();
    }
    progress._active_ms = usedMs + (this.d.clock.now() - startedAt);
    const saved = JSON.stringify(progress);

    if (result instanceof Interrupt && result.kind === 'deadline') {
      const { _active_ms, ...visible } = progress;
      result = {
        status: 'failed',
        summary: `hard deadline reached before: ${task.until}`,
        evidence: { progress: visible },
        recovery: 'Starting the same routine again continues from the current world state. Consider a smaller target.',
      };
    }
    if (result instanceof Interrupt) {
      if (result.kind === 'cancel') this.settleCancelled(task.id);
      else this.update(task.id, { state: 'paused', pause_reason: PAUSE_REASON[result.kind]!(result.detail), progress: saved });
      this.d.log(`task ${task.id} ${result.kind === 'cancel' ? 'cancelled' : `paused (${result.kind}${result.detail ? ` ${result.detail}` : ''})`}`);
      if (task.parentId) throw result; // unwind the parent as well
    } else {
      this.update(task.id, { state: result.status, outcome: JSON.stringify(result), progress: saved, pause_reason: null });
      this.d.log(`task ${task.id} ${result.status}: ${result.summary}`);
    }
    return this.get(task.id)!;
  }

  private async runChild(parent: TaskRecord, name: string, rawParams: unknown, abort: AbortController): Promise<Outcome> {
    const routine = this.d.routines.get(name);
    if (!routine) throw new Error(`routine ${parent.routine} requested unknown child routine ${name}`);
    const params = routine.parse(rawParams);
    // The same parent asking for the same thing is the same child: a resumed parent continues
    // its unfinished child instead of starting a duplicate.
    const key = `${parent.id}>${name}:${JSON.stringify(params)}`;
    const open = this.d.store.db.prepare(`SELECT * FROM tasks WHERE key = ? AND state IN ${OPEN}`).get(key) as Row | undefined;
    const child = open ? fromRow(open) : this.insert(routine, params, { key, parentId: parent.id, stackPos: null, requester: null });
    const settled = await this.execute(child, abort);
    return settled.outcome!;
  }

  // ---- persistence helpers

  private insert(routine: Routine<Env>, params: unknown, o: { key: string | null; parentId: string | null; stackPos: number | null; requester: string | null }): TaskRecord {
    const seq = this.d.store.get('task_seq', 0) + 1;
    this.d.store.set('task_seq', seq);
    const id = `t${seq}`;
    const now = this.d.clock.now();
    // A finished child keeps its record under a retired key, so the same request can run again later.
    if (o.parentId && o.key) this.d.store.db.prepare("UPDATE tasks SET key = key || '#' || id WHERE key = ?").run(o.key);
    this.d.store.db
      .prepare('INSERT INTO tasks (id, key, routine, params, goal, until, state, parent_id, stack_pos, requester, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, o.key ?? `auto:${id}`, routine.name, JSON.stringify(params), routine.goal(params), routine.until(params), 'queued', o.parentId, o.stackPos, o.requester, now, now);
    return this.get(id)!;
  }

  private update(id: string, fields: Record<string, string | number | null>): void {
    const cols = Object.keys(fields);
    this.d.store.db
      .prepare(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...cols.map((c) => fields[c]!), this.d.clock.now(), id);
  }

  private settleCancelled(id: string): void {
    for (const t of [this.get(id)!, ...this.children(id)]) this.update(t.id, { state: 'cancelled', pause_reason: null });
    this.announce(this.get(id)!);
  }

  private rootOf(task: TaskRecord): TaskRecord {
    let t = task;
    while (t.parentId) t = this.get(t.parentId)!;
    return t;
  }

  /** Exactly one finish event per root task, however many times this is reached. */
  private announce(task: TaskRecord): void {
    if (task.parentId) return;
    this.d.events.emit(
      'task_finished',
      { task_id: task.id, routine: task.routine, goal: task.goal, state: task.state, requester: task.requester, outcome: task.outcome },
      `task_finished:${task.id}`,
    );
  }
}
