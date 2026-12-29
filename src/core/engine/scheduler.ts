import type { EngineEmitter, NodeEventIdentity } from './emitter.ts';
import { EngineError, NodeError } from './errors.ts';
import type {
  BaseNode,
  ExecutionContext,
  NodeResult,
  NodeRunResult,
  PlatformRuntime,
} from './nodes/base.ts';

export type NodeStatus = 'pending' | 'in_flight' | 'skipped' | 'completed' | 'failed' | 'cancelled';

interface NodeStateEntry {
  node: BaseNode;
  status: NodeStatus;
  // The latest attempt started, 1-based; 0 until the node is dispatched.
  attempt: number;
}

export interface SchedulerOptions {
  platform?: PlatformRuntime | undefined;
  emitter: EngineEmitter;
  // External cancellation signal (e.g. a LoopNode's attempt signal). When it fires, the scheduler
  // stops dispatching, drains in-flight nodes through the grace period, and aborts node runs.
  signal?: AbortSignal | undefined;
  runId: string;
  // Instance path segments of the scoped nodes enclosing this node list; empty at the top level.
  scopePath: readonly string[];
}

export interface SchedulerResult {
  outcome: 'completed' | 'exited' | 'broke';
  success: boolean;
  exitReason?: string | undefined;
  // First node failure to settle; later sibling failures surface only through node_failed.
  failure?: NodeError | undefined;
  // Accumulated results of completed nodes, keyed by node id.
  nodeResults: ReadonlyMap<string, NodeResult>;
}

const RETRY_DEFAULTS = {
  max_attempts: 0,
  initial_delay_ms: 1000,
  max_delay_ms: 30000,
} as const;

// Bounds the wait for an aborted node run to stop, so one that ignores its signal can't hang the scheduler.
const CANCELLATION_GRACE_MS = 5 * 60 * 1000;

// Resolves after ms, or immediately if the signal fires — avoids blocking shutdown during backoff.
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();

      return;
    }

    // onAbort is declared after timer so the const binding is visible in the closure —
    // both callbacks only fire asynchronously, so timer is always assigned before either runs.
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });

const computeRetryDelay = (attempt: number, initialDelayMs: number, maxDelayMs: number): number => {
  const exp = initialDelayMs * Math.pow(2, attempt - 1);
  const jittered = exp * (0.5 + Math.random()); // symmetric ±50% jitter keeps delays spread around the target rather than always compressing downward

  return Math.min(maxDelayMs, jittered);
};

interface AttemptOutcome {
  result: NodeRunResult;
  // Resolves true once the run has stopped, or false if it was abandoned while still working.
  stopped: Promise<boolean>;
}

const waitForStop = async (
  runPromise: Promise<NodeRunResult>,
  drainOverSignal: AbortSignal
): Promise<boolean> => {
  const settled = runPromise.then(
    () => true,
    () => true
  );

  const graceController = new AbortController();
  const stopped = await Promise.race([
    settled,
    sleep(CANCELLATION_GRACE_MS, AbortSignal.any([graceController.signal, drainOverSignal])).then(
      () => false
    ),
  ]);
  graceController.abort();

  return stopped;
};

const runWithTimeout = async (
  runPromise: Promise<NodeRunResult>,
  timeoutMs: number | undefined,
  node: BaseNode,
  attemptController: AbortController,
  drainOverSignal: AbortSignal
): Promise<AttemptOutcome> => {
  if (timeoutMs === undefined || timeoutMs <= 0) {
    return { result: await runPromise, stopped: Promise.resolve(true) };
  }

  // timer is assigned synchronously inside the Promise executor, before .finally() ever runs.
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => {
      // Resolve before aborting: a run that settles synchronously on abort must not win the race.
      resolve('timed_out');
      // Abort only this attempt so the underlying node can stop its work.
      attemptController.abort();
    }, timeoutMs);
  });

  const winner = await Promise.race([runPromise, timeout]).finally(() => {
    clearTimeout(timer);
  });

  if (winner !== 'timed_out') {
    return { result: winner, stopped: Promise.resolve(true) };
  }

  const error = new NodeError(
    `Node timed out after ${timeoutMs}ms`,
    'ENGINE_NODE_TIMEOUT',
    node.id,
    { nodeName: node.name }
  );

  return { result: { status: 'failed', error }, stopped: waitForStop(runPromise, drainOverSignal) };
};

// startAttempt is called right before each attempt runs, with its 1-based number.
const runWithRetry = async (
  node: BaseNode,
  schedulerSignal: AbortSignal,
  drainOverSignal: AbortSignal,
  startAttempt: (attempt: number, signal: AbortSignal) => Parameters<BaseNode['run']>[0]
): Promise<AttemptOutcome> => {
  const maxAttempts = node.retries?.max_attempts ?? RETRY_DEFAULTS.max_attempts;
  const initialDelayMs = node.retries?.initial_delay_ms ?? RETRY_DEFAULTS.initial_delay_ms;
  const maxDelayMs = node.retries?.max_delay_ms ?? RETRY_DEFAULTS.max_delay_ms;
  const retrySignal = AbortSignal.any([schedulerSignal, drainOverSignal]);

  let lastError: unknown;
  let stopped = Promise.resolve(true);

  // attempt 0 is the initial try; attempts 1..maxAttempts are retries
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    if (attempt > 0) {
      // An abandoned run may still be working, so a retry would overlap it.
      if (!(await stopped)) {
        break;
      }

      if (retrySignal.aborted) {
        break;
      }

      const waitMs = computeRetryDelay(attempt, initialDelayMs, maxDelayMs);
      await sleep(waitMs, retrySignal);

      // Re-check after the (possibly early-woken) sleep.
      if (retrySignal.aborted) {
        break;
      }
    }

    // Compose the per-attempt timeout signal with the scheduler's cancellation signal so BOTH abort the run.
    const attemptController = new AbortController();
    const attemptSignal = AbortSignal.any([schedulerSignal, attemptController.signal]);

    try {
      const outcome = await runWithTimeout(
        node.run(startAttempt(attempt + 1, attemptSignal)),
        node.timeout,
        node,
        attemptController,
        drainOverSignal
      );

      if (outcome.result.status !== 'failed') {
        return outcome;
      }

      lastError = outcome.result.error;
      ({ stopped } = outcome);
    } catch (err) {
      lastError = err;
    }
  }

  return { result: { status: 'failed', error: lastError }, stopped };
};

export const runScheduler = async (
  nodes: BaseNode[],
  ctx: ExecutionContext,
  options: SchedulerOptions
): Promise<SchedulerResult> => {
  const { platform, emitter, runId, scopePath } = options;
  const externalSignal = options.signal;

  // Mutable needs map — shared by reference across all concurrent dispatches so nodes always see the latest completed results
  const needs = new Map<string, NodeResult>(ctx.needs);

  const state = new Map<string, NodeStateEntry>(
    nodes.map((node) => [node.id, { node, status: 'pending', attempt: 0 }])
  );

  let failure: NodeError | undefined;
  let exitResult: { reason?: string | undefined; failure: boolean } | undefined;
  let broke = false;
  let pendingCount = nodes.length;

  const inFlightSet = new Set<Promise<void>>();
  const controller = new AbortController();

  // Fires on every exit, including throws: ends pending grace waits and retry backoffs, and abandons runs still stopping, so no retry starts.
  const drainOver = new AbortController();
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    drainOver.abort();
  });

  // Node runs abort when EITHER the scheduler's internal control-flow signal (exit/break) or the
  // external cancellation signal fires.
  const nodeRunSignal = externalSignal
    ? AbortSignal.any([externalSignal, controller.signal])
    : controller.signal;

  const buildCtx = (): ExecutionContext => ({ ...ctx, needs });

  const identify = ({ node, attempt }: NodeStateEntry): NodeEventIdentity => ({
    nodeId: node.id,
    nodeName: node.displayName(),
    nodeType: node.type(),
    path: [...scopePath, node.id],
    attempt,
  });

  // Marks all in-flight nodes as cancelled, emits node_cancelled for each, then signals the abort controller
  const cancelInFlight = (): void => {
    for (const e of state.values()) {
      if (e.status === 'in_flight') {
        e.status = 'cancelled';
        emitter.emit('node_cancelled', identify(e));
      }
    }

    controller.abort();
  };

  const dispatchNode = (entry: NodeStateEntry): void => {
    const { node } = entry;

    entry.status = 'in_flight';
    pendingCount--;

    const startAttempt = (attempt: number, signal: AbortSignal): Parameters<BaseNode['run']>[0] => {
      entry.attempt = attempt;
      emitter.emit('node_started', identify(entry));

      return {
        ctx: buildCtx(),
        platform,
        emitter,
        signal,
        runId,
        instancePath: [...scopePath, node.id],
      };
    };

    const settle = (result: NodeRunResult): void => {
      // Discard settlements after exit/break, after this node's cancellation, or once the scheduler has returned or thrown.
      if (exitResult || broke || entry.status === 'cancelled' || drainOver.signal.aborted) {
        return;
      }

      switch (result.status) {
        case 'exited':
          entry.status = 'completed';
          exitResult = { reason: result.reason, failure: result.failure };

          cancelInFlight();

          if (scopePath.length === 0) {
            emitter.emit('workflow_exited', { reason: result.reason, failure: result.failure });
          }

          return;

        case 'break':
          // break is a control-flow signal surfaced to the caller (e.g. LoopNode); top-level break never reaches here because validation rejects it
          entry.status = 'completed';
          broke = true;

          cancelInFlight();

          return;

        case 'completed':
          entry.status = 'completed';

          needs.set(node.id, result.result);
          emitter.emit('node_completed', { ...identify(entry), result: result.result });

          return;

        case 'failed': {
          const error = new NodeError('Node failed', 'ENGINE_NODE_FAILED', node.id, {
            nodeName: node.name,
            cause: result.error,
          });

          entry.status = 'failed';
          failure ??= error;
          emitter.emit('node_failed', { ...identify(entry), error });
        }
      }
    };

    const promise = runWithRetry(node, nodeRunSignal, drainOver.signal, startAttempt).then(
      async ({ result, stopped }) => {
        settle(result);

        // The node is settled, but its promise stays in inFlightSet until the run stops or is abandoned.
        await stopped;
      }
    );

    const tracked = promise.finally(() => inFlightSet.delete(tracked));
    inFlightSet.add(tracked);
  };

  const dispatchEligible = (): void => {
    // A skip can unblock dependents, so re-scan after any progress instead of recursing.
    let progressed: boolean;
    do {
      if (exitResult || broke || failure || externalSignal?.aborted) {
        return;
      }

      progressed = false;

      for (const entry of state.values()) {
        // Re-check halt guards before each decision so a failure mid-scan stops peers too.
        if (exitResult || broke || failure || externalSignal?.aborted) {
          return;
        }

        if (entry.status !== 'pending') {
          continue;
        }

        const deps = entry.node.getDependencies();
        const allSettled = deps.every((depId) => {
          const depStatus = state.get(depId)?.status;

          return depStatus === 'completed' || depStatus === 'skipped';
        });

        if (!allSettled) {
          continue;
        }

        // A skipped dependency only cascades its skip when its node propagates skip. Control-flow
        // nodes (break/exit) settle their ordering edges but stay transparent to skip-propagation,
        // so a dependent of a skipped break/exit still runs.
        const anySkipped = deps.some((depId) => {
          const dep = state.get(depId);

          return dep?.status === 'skipped' && dep.node.propagatesSkip();
        });
        if (anySkipped) {
          entry.status = 'skipped';
          pendingCount--;
          emitter.emit('node_skipped', { ...identify(entry), reason: 'dependency_skipped' });
          progressed = true;

          continue;
        }

        let shouldRun: boolean;
        try {
          shouldRun = entry.node.evaluateIf(buildCtx());
        } catch (err) {
          // The original diagnostic (e.g. NodeError from evaluateIf) is preserved as cause.
          const error = new NodeError(
            'Failed to evaluate if expression',
            'ENGINE_NODE_IF_ERROR',
            entry.node.id,
            { nodeName: entry.node.name, cause: err }
          );

          entry.status = 'failed';
          pendingCount--;
          failure ??= error;
          emitter.emit('node_failed', { ...identify(entry), error });

          return;
        }

        if (!shouldRun) {
          entry.status = 'skipped';
          pendingCount--;
          emitter.emit('node_skipped', { ...identify(entry), reason: 'if' });
          progressed = true;

          continue;
        }

        dispatchNode(entry);
      }
    } while (progressed);
  };

  dispatchEligible();

  // Wake on each settlement to dispatch newly-unblocked nodes. Stops as soon as exit/break is recorded or the external signal aborts — the in-flight drain is handled below.
  while (
    !(exitResult || broke || externalSignal?.aborted) &&
    (pendingCount > 0 || inFlightSet.size > 0)
  ) {
    if (inFlightSet.size === 0) {
      // A failure halted dispatch, leaving pending nodes undispatched; anything else means the graph is deadlocked.
      if (failure) {
        break;
      }

      throw new EngineError(
        `Scheduler deadlocked: ${pendingCount} node(s) pending with nothing in-flight; the node list was not validated (cycle or unknown dependency reference)`,
        'ENGINE_SCHEDULER_DEADLOCK'
      );
    }

    await Promise.race(inFlightSet);
    dispatchEligible();
  }

  // On external abort (and not already torn down by exit/break), mark in-flight nodes cancelled and
  // emit node_cancelled for each, mirroring the exit/break teardown.
  if (externalSignal?.aborted && !(exitResult || broke)) {
    cancelInFlight();
  }

  // Exit/break/external-abort drains all in-flight nodes at once, bounded by a single grace period so a node that ignores its abort can't hang the scheduler forever.
  if ((exitResult || broke || externalSignal?.aborted) && inFlightSet.size > 0) {
    const graceTimeout = sleep(CANCELLATION_GRACE_MS, drainOver.signal).then(
      () => 'grace' as const
    );

    const winner = await Promise.race([
      Promise.allSettled(inFlightSet).then(() => 'drained' as const),
      graceTimeout,
    ]);

    if (winner === 'grace') {
      // Detach un-settled promises so late rejections from nodes ignoring the abort can't surface as unhandled rejections after we return.
      for (const promise of inFlightSet) {
        promise.catch(() => undefined);
      }
    }
  }

  if (exitResult) {
    return {
      outcome: 'exited',
      success: !exitResult.failure && !failure,
      exitReason: exitResult.reason,
      failure,
      nodeResults: new Map(needs),
    };
  }

  if (broke) {
    return { outcome: 'broke', success: !failure, failure, nodeResults: new Map(needs) };
  }

  return { outcome: 'completed', success: !failure, failure, nodeResults: new Map(needs) };
};
