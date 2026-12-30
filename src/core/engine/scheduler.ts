import type { EngineEmitter } from './emitter.ts';
import { EngineError, NodeError } from './errors.ts';
import type {
  BaseNode,
  ExecutionContext,
  NodeResult,
  NodeRunFailed,
  NodeRunOptions,
  NodeRunResult,
  PlatformRuntime,
} from './nodes/base.ts';

export type NodeStatus =
  | 'pending'
  | 'in_flight'
  // Run returned without failing; cleanups are running and the result is not recorded yet.
  | 'cleaning_up'
  | 'skipped'
  | 'completed'
  | 'failed'
  | 'cancelled';

interface NodeStateEntry {
  node: BaseNode;
  status: NodeStatus;
}

export interface SchedulerOptions {
  platform?: PlatformRuntime | undefined;
  emitter: EngineEmitter;
  // External cancellation signal (e.g. a LoopNode's attempt signal). When it fires, the scheduler
  // stops dispatching, aborts node runs, and drains in-flight nodes and their cleanups.
  signal?: AbortSignal | undefined;
  runId: string;
  // Instance path segments of the scoped nodes enclosing this node list; empty at the top level.
  scopePath: readonly string[];
  // The enclosing attempt's `registerScheduler`; undefined at the top level.
  registerScheduler: NodeRunOptions['registerScheduler'] | undefined;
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

const isFailure = (result: NodeRunResult): boolean =>
  result.status === 'failed' || (result.status === 'exited' && result.failure);

const extendResult = (result: NodeRunResult, fields: NodeResult): NodeRunResult =>
  result.status === 'completed' ? { ...result, result: { ...result.result, ...fields } } : result;

interface CleanupOutcome {
  failure: NodeRunFailed | undefined;
  // Fields the cleanups passed to extendState.
  extension: NodeResult;
}

interface AttemptOutcome {
  // Undefined when the run was abandoned before producing a result.
  result: NodeRunResult | undefined;
  // True only when the run failed or timed out; an exit is never retried.
  retryable: boolean;
  // Resolves true once the run has stopped, or false if it was abandoned while still working.
  stopped: Promise<boolean>;
  // Waits for schedulers the run started, then runs the attempt's cleanups once; only the call that runs them resolves to a failure when one throws.
  cleanUp: () => Promise<CleanupOutcome>;
}

interface AttemptContext {
  emitter: EngineEmitter;
  schedulerSignal: AbortSignal;
  // Fires once the scheduler has returned or thrown.
  drainOverSignal: AbortSignal;
  // Fires when the cancellation grace period expires.
  abandonSignal: AbortSignal;
  buildOptions: (
    signal: AbortSignal
  ) => Omit<NodeRunOptions, 'registerCleanup' | 'registerScheduler'>;
  markCleaningUp: () => void;
  settle: (result: NodeRunResult) => void;
}

const startRun = async (node: BaseNode, options: NodeRunOptions): Promise<NodeRunResult> => {
  try {
    return await node.run(options);
  } catch (error) {
    return { status: 'failed', error };
  }
};

const waitForStop = async (
  runPromise: Promise<NodeRunResult>,
  abandonSignal: AbortSignal,
  drainOverSignal: AbortSignal
): Promise<boolean> => {
  const graceController = new AbortController();
  const stopped = await Promise.race([
    runPromise.then(() => true),
    sleep(
      CANCELLATION_GRACE_MS,
      AbortSignal.any([graceController.signal, abandonSignal, drainOverSignal])
    ).then(() => false),
  ]);
  graceController.abort();

  return stopped;
};

const listCleanupErrors = (error: unknown): unknown[] =>
  error instanceof SuppressedError
    ? [...listCleanupErrors(error.suppressed), error.error]
    : [error];

const toCleanupFailure = (error: unknown): unknown => {
  if (!(error instanceof SuppressedError)) {
    return error;
  }

  const messages = listCleanupErrors(error).map((cleanupError) =>
    cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
  );

  return new Error(`${messages.length} cleanups failed: ${messages.join('; ')}`, { cause: error });
};

const runAttempt = async (node: BaseNode, context: AttemptContext): Promise<AttemptOutcome> => {
  const { emitter, schedulerSignal, drainOverSignal, abandonSignal, buildOptions } = context;
  const { timeout: timeoutMs } = node;

  const identity = { nodeId: node.id, nodeName: node.displayName() };
  let cleanups: AsyncDisposableStack | undefined;
  let extension: NodeResult = {};
  let registrationClosed = false;

  const extendState = (fields: NodeResult): void => {
    extension = { ...extension, ...fields };
  };

  const registerCleanup: NodeRunOptions['registerCleanup'] = (cleanup) => {
    if (registrationClosed) {
      throw new NodeError(
        'Cannot register a cleanup after the run has returned or cleanup has begun',
        'ENGINE_NODE_CLEANUP_LATE',
        node.id,
        { nodeName: node.name }
      );
    }

    cleanups ??= new AsyncDisposableStack();
    cleanups.defer(async () => {
      try {
        await cleanup(extendState);
      } catch (error) {
        emitter.emit('node_cleanup_failed', { ...identity, error });

        throw error;
      }
    });
  };

  const nestedSchedulers = new Set<Promise<void>>();

  const registerScheduler: NodeRunOptions['registerScheduler'] = (returned) => {
    nestedSchedulers.add(returned);
    void returned.then(() => nestedSchedulers.delete(returned));
  };

  const cleanUp = async (): Promise<CleanupOutcome> => {
    registrationClosed = true;

    // An abandoned run may still be executing, so it can register another scheduler during the wait.
    for (const returned of nestedSchedulers) {
      await returned;
    }

    if (!cleanups || cleanups.disposed) {
      return { failure: undefined, extension };
    }

    emitter.emit('node_cleanup_started', identity);

    try {
      await cleanups.disposeAsync();
    } catch (error) {
      return { failure: { status: 'failed', error: toCleanupFailure(error) }, extension };
    }

    emitter.emit('node_cleanup_completed', identity);

    return { failure: undefined, extension };
  };

  // Compose the per-attempt timeout signal with the scheduler's cancellation signal so BOTH abort the run.
  const attemptController = new AbortController();
  const attemptSignal = AbortSignal.any([schedulerSignal, attemptController.signal]);
  const runPromise = startRun(node, {
    ...buildOptions(attemptSignal),
    registerCleanup,
    registerScheduler,
  });
  void runPromise.then(() => {
    registrationClosed = true;
  });

  const interruption = Promise.withResolvers<'timed_out' | 'abandoned'>();
  const onAbandon = (): void => {
    interruption.resolve('abandoned');
  };
  abandonSignal.addEventListener('abort', onAbandon, { once: true });

  let timer: NodeJS.Timeout | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      interruption.resolve('timed_out');
      // Abort only this attempt so the underlying node can stop its work.
      attemptController.abort();
    }, timeoutMs);
  }

  const winner = await Promise.race([runPromise, interruption.promise]);
  clearTimeout(timer);
  abandonSignal.removeEventListener('abort', onAbandon);

  if (winner === 'abandoned') {
    return {
      result: undefined,
      retryable: false,
      stopped: Promise.resolve(false),
      cleanUp,
    };
  }

  if (winner === 'timed_out') {
    const error = new NodeError(
      `Node timed out after ${timeoutMs}ms`,
      'ENGINE_NODE_TIMEOUT',
      node.id,
      { nodeName: node.name }
    );

    return {
      result: { status: 'failed', error },
      retryable: true,
      stopped: waitForStop(runPromise, abandonSignal, drainOverSignal),
      cleanUp,
    };
  }

  return {
    result: winner,
    retryable: winner.status === 'failed',
    stopped: Promise.resolve(true),
    cleanUp,
  };
};

const runWithRetry = async (node: BaseNode, context: AttemptContext): Promise<void> => {
  const { schedulerSignal, drainOverSignal, markCleaningUp, settle } = context;
  const maxAttempts = node.retries?.max_attempts ?? RETRY_DEFAULTS.max_attempts;
  const initialDelayMs = node.retries?.initial_delay_ms ?? RETRY_DEFAULTS.initial_delay_ms;
  const maxDelayMs = node.retries?.max_delay_ms ?? RETRY_DEFAULTS.max_delay_ms;
  const retrySignal = AbortSignal.any([schedulerSignal, drainOverSignal]);

  let outcome = await runAttempt(node, context);

  for (let retry = 1; retry <= maxAttempts && outcome.retryable && !retrySignal.aborted; retry++) {
    // An abandoned run may still be working, so a retry would overlap it.
    if (!(await outcome.stopped) || retrySignal.aborted) {
      break;
    }

    await outcome.cleanUp();

    const waitMs = computeRetryDelay(retry, initialDelayMs, maxDelayMs);
    await sleep(waitMs, retrySignal);

    // Re-check after the (possibly early-woken) sleep.
    if (retrySignal.aborted) {
      break;
    }

    outcome = await runAttempt(node, context);
  }

  const { result, stopped, cleanUp } = outcome;

  if (result && !isFailure(result)) {
    markCleaningUp();
    const { failure, extension } = await cleanUp();
    settle(failure ?? extendResult(result, extension));

    return;
  }

  if (result) {
    settle(result);
  }

  await stopped;
  await cleanUp();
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
    nodes.map((node) => [node.id, { node, status: 'pending' }])
  );

  let failure: NodeError | undefined;
  let exitResult: { reason?: string | undefined; failure: boolean } | undefined;
  let broke = false;
  let stoppedByAbort = false;
  let pendingCount = nodes.length;

  const inFlightSet = new Set<Promise<void>>();
  const controller = new AbortController();
  const abandonment = new AbortController();
  let graceTimer: NodeJS.Timeout | undefined;

  // Fires on every exit, including throws: ends pending grace waits and retry backoffs, and abandons runs still stopping, so no retry starts.
  const drainOver = new AbortController();
  const returned = Promise.withResolvers<void>();
  options.registerScheduler?.(returned.promise);
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    drainOver.abort();
    clearTimeout(graceTimer);
    returned.resolve();
  });

  // Node runs abort when EITHER the scheduler's internal control-flow signal (exit/break) or the
  // external cancellation signal fires.
  const nodeRunSignal = externalSignal
    ? AbortSignal.any([externalSignal, controller.signal])
    : controller.signal;

  const buildCtx = (): ExecutionContext => ({ ...ctx, needs });

  const cancelInFlight = (): void => {
    for (const [nodeId, e] of state.entries()) {
      if (e.status === 'in_flight') {
        e.status = 'cancelled';
        emitter.emit('node_cancelled', { nodeId, nodeName: e.node.displayName() });
      }
    }

    controller.abort();
    graceTimer ??= setTimeout(() => {
      abandonment.abort();
    }, CANCELLATION_GRACE_MS);
  };

  const onExternalAbort = (): void => {
    const hasUnfinishedNodes = [...state.values()].some(
      ({ status }) => status === 'pending' || status === 'in_flight'
    );
    stoppedByAbort = hasUnfinishedNodes && !exitResult && !broke;

    cancelInFlight();
  };

  if (externalSignal?.aborted) {
    onExternalAbort();
  }

  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  cleanup.defer(() => externalSignal?.removeEventListener('abort', onExternalAbort));

  const dispatchNode = (entry: NodeStateEntry): void => {
    const { node } = entry;

    entry.status = 'in_flight';
    pendingCount--;
    emitter.emit('node_started', { nodeId: node.id, nodeName: node.displayName() });

    const buildOptions: AttemptContext['buildOptions'] = (signal) => ({
      ctx: buildCtx(),
      platform,
      emitter,
      signal,
      runId,
      instancePath: [...scopePath, node.id],
    });

    const settle = (result: NodeRunResult): void => {
      if (entry.status === 'cancelled' || drainOver.signal.aborted) {
        return;
      }

      // The first recorded exit/break wins.
      if ((exitResult || broke) && (result.status === 'exited' || result.status === 'break')) {
        entry.status = 'cancelled';
        emitter.emit('node_cancelled', { nodeId: node.id, nodeName: node.displayName() });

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
          emitter.emit('node_completed', {
            nodeId: node.id,
            nodeName: node.displayName(),
            result: result.result,
          });

          return;

        case 'failed': {
          const error = new NodeError('Node failed', 'ENGINE_NODE_FAILED', node.id, {
            nodeName: node.name,
            cause: result.error,
          });

          entry.status = 'failed';
          failure ??= error;
          emitter.emit('node_failed', { nodeId: node.id, nodeName: node.displayName(), error });
        }
      }
    };

    const promise = runWithRetry(node, {
      emitter,
      schedulerSignal: nodeRunSignal,
      drainOverSignal: drainOver.signal,
      abandonSignal: abandonment.signal,
      buildOptions,
      markCleaningUp: () => {
        if (entry.status !== 'cancelled') {
          entry.status = 'cleaning_up';
        }
      },
      settle,
    });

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
          emitter.emit('node_skipped', {
            nodeId: entry.node.id,
            nodeName: entry.node.displayName(),
          });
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
          emitter.emit('node_failed', {
            nodeId: entry.node.id,
            nodeName: entry.node.displayName(),
            error,
          });

          return;
        }

        if (!shouldRun) {
          entry.status = 'skipped';
          pendingCount--;
          emitter.emit('node_skipped', {
            nodeId: entry.node.id,
            nodeName: entry.node.displayName(),
          });
          progressed = true;

          continue;
        }

        dispatchNode(entry);
      }
    } while (progressed);
  };

  dispatchEligible();

  // Wake on each settlement to dispatch newly-unblocked nodes.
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

  await Promise.all(inFlightSet);

  const success = !failure && !stoppedByAbort;

  if (exitResult) {
    return {
      outcome: 'exited',
      success: success && !exitResult.failure,
      exitReason: exitResult.reason,
      failure,
      nodeResults: new Map(needs),
    };
  }

  if (broke) {
    return { outcome: 'broke', success, failure, nodeResults: new Map(needs) };
  }

  return { outcome: 'completed', success, failure, nodeResults: new Map(needs) };
};
