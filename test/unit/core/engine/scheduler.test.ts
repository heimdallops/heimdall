import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import type {
  EngineEmitter,
  EngineEventMap,
  NodeCancelledEvent,
  NodeCompletedEvent,
  NodeFailedEvent,
  NodeSkippedEvent,
  NodeStartedEvent,
  WorkflowExitedEvent,
} from '../../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../../src/core/engine/emitter.ts';
import { EngineError, NodeError } from '../../../../src/core/engine/errors.ts';
import { ApprovalNode } from '../../../../src/core/engine/nodes/approval.ts';
import type {
  ExecutionContext,
  HeimdallContext,
  NodeCleanup,
  NodeResult,
  NodeRunOptions,
  NodeRunResult,
} from '../../../../src/core/engine/nodes/base.ts';
import type { BaseNodeData } from '../../../../src/core/engine/nodes/base.ts';
import { BaseNode } from '../../../../src/core/engine/nodes/base.ts';
import { BreakNode } from '../../../../src/core/engine/nodes/break.ts';
import type { SchedulerOptions } from '../../../../src/core/engine/scheduler.ts';
import { runScheduler } from '../../../../src/core/engine/scheduler.ts';

class StubNode extends BaseNode {
  public readonly capturedOptions: NodeRunOptions[] = [];
  private readonly result: NodeRunResult;

  constructor(data: BaseNodeData, result: NodeRunResult = { status: 'completed', result: {} }) {
    super(data);
    this.result = result;
  }

  public get runCount(): number {
    return this.capturedOptions.length;
  }

  public run(options: NodeRunOptions): Promise<NodeRunResult> {
    this.capturedOptions.push(options);

    return Promise.resolve(this.result);
  }
}

/** A node whose run() result is controlled externally via resolve/reject handles; captures the signal passed to run(). */
class DeferredNode extends BaseNode {
  private resolveRun!: (result: NodeRunResult) => void;
  private rejectRun!: (err: unknown) => void;
  public readonly started: Promise<void>;
  private signalStarted!: () => void;
  private readonly runResult: Promise<NodeRunResult>;
  public capturedSignal: AbortSignal | undefined;

  constructor(data: BaseNodeData) {
    super(data);
    this.started = new Promise<void>((res) => {
      this.signalStarted = res;
    });
    this.runResult = new Promise<NodeRunResult>((res, rej) => {
      this.resolveRun = res;
      this.rejectRun = rej;
    });
  }

  public resolve(result: NodeRunResult): void {
    this.resolveRun(result);
  }

  public reject(err: unknown): void {
    this.rejectRun(err);
  }

  public run(options: NodeRunOptions): Promise<NodeRunResult> {
    this.capturedSignal = options.signal;
    this.signalStarted();

    return this.runResult;
  }
}

/** A node that returns a preset sequence of results across successive run() calls (last result repeats once exhausted). */
class SequencedNode extends BaseNode {
  private index = 0;
  private readonly results: NodeRunResult[];

  constructor(data: BaseNodeData, results: NodeRunResult[]) {
    super(data);
    this.results = results;
  }

  public get runCount(): number {
    return this.index;
  }

  public run(_options: NodeRunOptions): Promise<NodeRunResult> {
    const result = this.results[this.index] ?? this.results[this.results.length - 1]!;
    this.index += 1;

    return Promise.resolve(result);
  }
}

/** A DeferredNode that registers the given cleanups, in order, when run, and keeps the registrar for later calls. */
class CleanupNode extends DeferredNode {
  public register!: NodeRunOptions['registerCleanup'];
  private readonly cleanups: NodeCleanup[];

  constructor(data: BaseNodeData, ...cleanups: NodeCleanup[]) {
    super(data);
    this.cleanups = cleanups;
  }

  public override run(options: NodeRunOptions): Promise<NodeRunResult> {
    this.register = options.registerCleanup;
    for (const cleanup of this.cleanups) {
      options.registerCleanup(cleanup);
    }

    return super.run(options);
  }
}

/** A SequencedNode that registers the cleanups built for each attempt, numbered from 1. */
class SequencedCleanupNode extends SequencedNode {
  private readonly cleanupsFor: (attempt: number) => NodeCleanup[];

  constructor(
    data: BaseNodeData,
    results: NodeRunResult[],
    cleanupsFor: (attempt: number) => NodeCleanup[]
  ) {
    super(data, results);
    this.cleanupsFor = cleanupsFor;
  }

  public override run(options: NodeRunOptions): Promise<NodeRunResult> {
    for (const cleanup of this.cleanupsFor(this.runCount + 1)) {
      options.registerCleanup(cleanup);
    }

    return super.run(options);
  }
}

/** A node that schedules a body inside its run, as loop, switch and worktree do. */
class CompositeNode extends BaseNode {
  private readonly body: BaseNode[];
  private readonly cleanup: NodeCleanup | undefined;

  constructor(data: BaseNodeData, body: BaseNode[], cleanup?: NodeCleanup) {
    super(data);
    this.body = body;
    this.cleanup = cleanup;
  }

  public override async run(options: NodeRunOptions): Promise<NodeRunResult> {
    if (this.cleanup) {
      options.registerCleanup(this.cleanup);
    }

    await runScheduler(this.body, options.ctx, {
      emitter: options.emitter,
      signal: options.signal,
      runId: options.runId,
      scopePath: options.instancePath,
      registerScheduler: options.registerScheduler,
    });

    return { status: 'completed', result: {} };
  }
}

const stopOnAbort = (
  node: DeferredNode,
  stop: () => void = () => {
    node.resolve({ status: 'completed', result: {} });
  }
): void => {
  node.capturedSignal!.addEventListener('abort', stop, { once: true });
};

const makeCtx = (overrides: Partial<ExecutionContext> = {}): ExecutionContext => ({
  inputs: {},
  vars: {},
  needs: new Map(),
  cwd: '/tmp/work',
  heimdall: { run_cwd: '/tmp/work', session_dir: '/tmp/session' },
  scopes: new Map(),
  ...overrides,
});

const makeOptions = (overrides: Partial<SchedulerOptions> = {}): SchedulerOptions => ({
  emitter: createEngineEmitter(),
  runId: 'run-1',
  scopePath: [],
  registerScheduler: undefined,
  ...overrides,
});

const collectEvents = <K extends keyof EngineEventMap>(
  emitter: EngineEmitter,
  event: K
): EngineEventMap[K][0][] => {
  const events: EngineEventMap[K][0][] = [];
  emitter.on(event, (payload) => {
    events.push(payload);
  });

  return events;
};

const waitForEvent = <K extends keyof EngineEventMap>(
  emitter: EngineEmitter,
  event: K,
  predicate?: (payload: EngineEventMap[K][0]) => boolean
): Promise<EngineEventMap[K][0]> =>
  new Promise((resolve) => {
    const handler = (payload: EngineEventMap[K][0]): void => {
      if (!predicate || predicate(payload)) {
        emitter.off(event, handler);
        resolve(payload);
      }
    };
    emitter.on(event, handler);
  });

const trackSettled = (promise: Promise<unknown>): (() => boolean) => {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });

  return () => settled;
};

describe('runScheduler', () => {
  let emitter: ReturnType<typeof createEngineEmitter>;
  let options: SchedulerOptions;

  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    emitter = createEngineEmitter();
    options = makeOptions({ emitter });
  });

  describe('dependency ordering', () => {
    it('does not start node B until node A has completed when B depends_on A', async () => {
      const order: string[] = [];

      const completedResult: NodeRunResult = { status: 'completed', result: { value: 'a' } };
      const nodeA = new (class extends BaseNode {
        public run(_options: NodeRunOptions): Promise<NodeRunResult> {
          order.push('A:start');

          return Promise.resolve(completedResult).then((r) => {
            order.push('A:end');

            return r;
          });
        }
      })({ id: 'nodeA' });

      const nodeB = new (class extends BaseNode {
        public run(_options: NodeRunOptions): Promise<NodeRunResult> {
          order.push('B:start');

          return Promise.resolve({ status: 'completed', result: {} });
        }
      })({ id: 'nodeB', depends_on: ['nodeA'] });

      await runScheduler([nodeA, nodeB], makeCtx(), options);

      expect(order.indexOf('A:end')).toBeLessThan(order.indexOf('B:start'));
    });

    it('resolves with outcome: completed and success: true after A → B chain completes', async () => {
      const nodeA = new StubNode({ id: 'nodeA' }, { status: 'completed', result: { out: 1 } });
      const nodeB = new StubNode({ id: 'nodeB', depends_on: ['nodeA'] });

      const result = await runScheduler([nodeA, nodeB], makeCtx(), options);

      expect(result.outcome).toBe('completed');
      expect(result.success).toBe(true);
    });
  });

  describe('concurrent dispatch', () => {
    it('dispatches two independent nodes concurrently — both start before either completes', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });

      // Start the scheduler without awaiting so both nodes can run concurrently with the test
      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      // Wait until both nodes have signalled they started
      await Promise.all([nodeA.started, nodeB.started]);

      // At this point neither has resolved yet, so they are truly concurrent
      nodeA.resolve({ status: 'completed', result: {} });
      nodeB.resolve({ status: 'completed', result: {} });

      const result = await schedulerDone;
      expect(result.success).toBe(true);
    });
  });

  describe('skip propagation', () => {
    it('runs a node whose if expression evaluates to true', async () => {
      const node = new StubNode({ id: 'gated', if: 'true' });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      const result = await runScheduler([node], makeCtx(), options);

      expect(node.runCount).toBe(1);
      expect(skipped).toHaveLength(0);
      expect(result.outcome).toBe('completed');
      expect(result.success).toBe(true);
    });

    it('skips a node whose if expression evaluates to false', async () => {
      const node = new StubNode({ id: 'gated', if: 'false' });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      await runScheduler([node], makeCtx(), options);

      expect(skipped).toHaveLength(1);
      expect(skipped[0]!.nodeId).toBe('gated');
      expect(node.capturedOptions).toHaveLength(0);
    });

    it('skips a direct dependent of a skipped node', async () => {
      const nodeA = new StubNode({ id: 'nodeA', if: 'false' });
      const nodeB = new StubNode({ id: 'nodeB', depends_on: ['nodeA'] });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      await runScheduler([nodeA, nodeB], makeCtx(), options);

      const skippedIds = skipped.map((e) => e.nodeId);
      expect(skippedIds).toContain('nodeA');
      expect(skippedIds).toContain('nodeB');
    });

    it('transitively skips C when A is skipped and C depends_on B which depends_on A', async () => {
      const nodeA = new StubNode({ id: 'nodeA', if: 'false' });
      const nodeB = new StubNode({ id: 'nodeB', depends_on: ['nodeA'] });
      const nodeC = new StubNode({ id: 'nodeC', depends_on: ['nodeB'] });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      await runScheduler([nodeA, nodeB, nodeC], makeCtx(), options);

      const skippedIds = skipped.map((e) => e.nodeId);
      expect(skippedIds).toContain('nodeA');
      expect(skippedIds).toContain('nodeB');
      expect(skippedIds).toContain('nodeC');
    });

    it('skips an if:false node whose dependency completed, and transitively skips its dependent', async () => {
      // B's if is evaluated on the re-scan after A settles, not on the initial dispatch scan.
      const nodeA = new StubNode({ id: 'nodeA' });
      const nodeB = new StubNode({ id: 'nodeB', depends_on: ['nodeA'], if: 'false' });
      const nodeC = new StubNode({ id: 'nodeC', depends_on: ['nodeB'] });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      await runScheduler([nodeA, nodeB, nodeC], makeCtx(), options);

      expect(nodeA.runCount).toBe(1);
      expect(nodeB.runCount).toBe(0);
      expect(nodeC.runCount).toBe(0);
      const skippedIds = skipped.map((e) => e.nodeId);
      expect(skippedIds).toContain('nodeB');
      expect(skippedIds).toContain('nodeC');
    });

    it('skips a node that depends on both a completed node and a skipped node', async () => {
      const nodeA = new StubNode({ id: 'nodeA' }, { status: 'completed', result: {} });
      const nodeB = new StubNode({ id: 'nodeB', if: 'false' });
      const nodeC = new StubNode({ id: 'nodeC', depends_on: ['nodeA', 'nodeB'] });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      await runScheduler([nodeA, nodeB, nodeC], makeCtx(), options);

      const skippedIds = skipped.map((e) => e.nodeId);
      expect(skippedIds).toContain('nodeB');
      expect(skippedIds).toContain('nodeC');
    });

    it('does not emit node_started for any skipped node', async () => {
      const nodeA = new StubNode({ id: 'nodeA', if: 'false' });
      const nodeB = new StubNode({ id: 'nodeB', depends_on: ['nodeA'] });
      const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');

      await runScheduler([nodeA, nodeB], makeCtx(), options);

      const startedIds = started.map((e) => e.nodeId);
      expect(startedIds).not.toContain('nodeA');
      expect(startedIds).not.toContain('nodeB');
    });
  });

  describe('skip propagation through control-flow nodes', () => {
    it('runs a node downstream of a skipped break — a skipped break does not cascade its skip', async () => {
      const stop = new BreakNode({ id: 'stop', if: 'false' });
      const after = new StubNode({ id: 'after', depends_on: ['stop'] });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      const result = await runScheduler([stop, after], makeCtx(), options);

      expect(after.runCount).toBe(1);
      const skippedIds = skipped.map((e) => e.nodeId);
      expect(skippedIds).toContain('stop');
      expect(skippedIds).not.toContain('after');
      expect(result.outcome).toBe('completed');
    });

    it('does not run a node downstream of a break that fires — the break halts the run', async () => {
      const stop = new BreakNode({ id: 'stop', if: 'true' });
      const after = new StubNode({ id: 'after', depends_on: ['stop'] });

      const result = await runScheduler([stop, after], makeCtx(), options);

      expect(after.runCount).toBe(0);
      expect(result.outcome).toBe('broke');
    });

    it('still skips a dependent when a data dependency is skipped, even if a skipped break is also a dependency', async () => {
      const data = new StubNode({ id: 'data', if: 'false' });
      const stop = new BreakNode({ id: 'stop', if: 'false' });
      const after = new StubNode({ id: 'after', depends_on: ['data', 'stop'] });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      await runScheduler([data, stop, after], makeCtx(), options);

      expect(after.runCount).toBe(0);
      const skippedIds = skipped.map((e) => e.nodeId);
      expect(skippedIds).toContain('after');
    });
  });

  describe('failure stops new dispatches', () => {
    it('does not dispatch a node that is still pending (blocked by a dep) when a peer fails', async () => {
      // blocker keeps pendingNode from being dispatched initially.
      // When failingNode fails, pendingNode is still pending — FR-006 must prevent it from ever running.
      const failingNode = new DeferredNode({ id: 'failing' });
      const blocker = new DeferredNode({ id: 'blocker' });
      const pendingNode = new StubNode({ id: 'pending', depends_on: ['blocker'] });

      const schedulerDone = runScheduler([failingNode, blocker, pendingNode], makeCtx(), options);

      // Wait for failingNode and blocker to start (both are independent, dispatched immediately)
      await failingNode.started;
      await blocker.started;

      // Fail failingNode; pendingNode is still pending (blocker hasn't settled yet)
      failingNode.resolve({ status: 'failed', error: new Error('boom') });

      // Now settle blocker — pendingNode would be eligible, but FR-006 must block it
      blocker.resolve({ status: 'completed', result: {} });

      await schedulerDone;

      expect(pendingNode.runCount).toBe(0);
    });

    it('resolves with success: false when any node fails', async () => {
      const node = new StubNode({ id: 'nodeA' }, { status: 'failed', error: new Error('oops') });

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.success).toBe(false);
    });

    it('resolves (does not throw) with outcome: completed and success: false when failure leaves a pending node undispatched', async () => {
      const failNode = new StubNode({ id: 'fail' }, { status: 'failed', error: new Error('fail') });
      const depNode = new StubNode({ id: 'dep', depends_on: ['fail'] });

      const result = await runScheduler([failNode, depNode], makeCtx(), options);

      expect(result.outcome).toBe('completed');
      expect(result.success).toBe(false);
    });

    it('lets in-flight nodes run to natural completion before resolving with success: false', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });

      const completedIds: string[] = [];
      emitter.on('node_completed', (e) => completedIds.push(e.nodeId));

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      // Wait for both to start concurrently
      await Promise.all([nodeA.started, nodeB.started]);

      // Fail A; B is still in-flight — wait for the scheduler to process A's failure
      const nodeAFailed = waitForEvent(emitter, 'node_failed', (e) => e.nodeId === 'nodeA');
      nodeA.resolve({ status: 'failed', error: new Error('A failed') });
      await nodeAFailed;

      nodeB.resolve({ status: 'completed', result: { value: 'b' } });

      const result = await schedulerDone;

      // B ran to completion even though A failed
      expect(completedIds).toContain('nodeB');
      // But the overall result is still a failure
      expect(result.success).toBe(false);
    });
  });

  describe('needs / inputs / vars context threading', () => {
    it('populates needs with completed node results so downstream nodes can read them', async () => {
      const capturedNeeds = new Map<string, unknown>();

      const nodeA = new StubNode({ id: 'nodeA' }, { status: 'completed', result: { out: 42 } });

      const nodeB = new (class extends BaseNode {
        public run(opts: NodeRunOptions): Promise<NodeRunResult> {
          for (const [k, v] of opts.ctx.needs.entries()) {
            capturedNeeds.set(k, v);
          }

          return Promise.resolve({ status: 'completed', result: {} });
        }
      })({ id: 'nodeB', depends_on: ['nodeA'] });

      await runScheduler([nodeA, nodeB], makeCtx(), options);

      expect(capturedNeeds.get('nodeA')).toEqual({ out: 42 });
    });

    it('threads inputs from ctx into every node run', async () => {
      const capturedInputs: Record<string, unknown>[] = [];

      const node = new (class extends BaseNode {
        public run(opts: NodeRunOptions): Promise<NodeRunResult> {
          capturedInputs.push(opts.ctx.inputs);

          return Promise.resolve({ status: 'completed', result: {} });
        }
      })({ id: 'nodeA' });

      const ctx = makeCtx({ inputs: { env: 'production', version: '2' } });
      await runScheduler([node], ctx, options);

      expect(capturedInputs[0]).toEqual({ env: 'production', version: '2' });
    });

    it('threads vars from ctx into every node run', async () => {
      const capturedVars: Record<string, unknown>[] = [];

      const node = new (class extends BaseNode {
        public run(opts: NodeRunOptions): Promise<NodeRunResult> {
          capturedVars.push(opts.ctx.vars);

          return Promise.resolve({ status: 'completed', result: {} });
        }
      })({ id: 'nodeA' });

      const ctx = makeCtx({ vars: { region: 'us-east-1', debug: 'true' } });
      await runScheduler([node], ctx, options);

      expect(capturedVars[0]).toEqual({ region: 'us-east-1', debug: 'true' });
    });

    it('delivers the same heimdall value to every node in a run, including one dispatched after a fan-in wave', async () => {
      const seenHeimdall: HeimdallContext[] = [];

      const makeRecordingNode = (id: string, deps?: string[]): BaseNode =>
        new (class extends BaseNode {
          public run(opts: NodeRunOptions): Promise<NodeRunResult> {
            seenHeimdall.push(opts.ctx.heimdall);

            return Promise.resolve({ status: 'completed', result: {} });
          }
        })({ id, ...(deps !== undefined ? { depends_on: deps } : {}) });

      // nodeA and nodeB dispatch in the first wave; nodeC depends on both, so it is only
      // dispatched in a later wave, once the scheduler has rebuilt its context with a
      // different `needs` map. heimdall must still come through unchanged for nodeC too.
      const nodeA = makeRecordingNode('nodeA');
      const nodeB = makeRecordingNode('nodeB');
      const nodeC = makeRecordingNode('nodeC', ['nodeA', 'nodeB']);

      const heimdall: HeimdallContext = {
        run_cwd: '/tmp/work',
        session_dir: '/tmp/specific-session-123',
      };
      const ctx = makeCtx({ heimdall });
      await runScheduler([nodeA, nodeB, nodeC], ctx, options);

      expect(seenHeimdall).toHaveLength(3);
      // Deduplicate by value (not reference) so this only fails when a run actually observes
      // a different heimdall, not merely a freshly-constructed-but-equal object.
      const distinctValues = new Set(seenHeimdall.map((h) => JSON.stringify(h)));
      expect(distinctValues.size).toBe(1);
      expect(seenHeimdall[0]).toEqual(heimdall);
    });

    it('makes upstream needs available to a downstream node that depends on a node with pre-existing needs', async () => {
      const existingNeeds = new Map([['seed', { value: 'seed-value' }]]);
      const ctx = makeCtx({ needs: existingNeeds });

      const capturedNeeds = new Map<string, unknown>();
      const node = new (class extends BaseNode {
        public run(opts: NodeRunOptions): Promise<NodeRunResult> {
          for (const [k, v] of opts.ctx.needs.entries()) {
            capturedNeeds.set(k, v);
          }

          return Promise.resolve({ status: 'completed', result: {} });
        }
      })({ id: 'nodeA' });

      await runScheduler([node], ctx, options);

      expect(capturedNeeds.get('seed')).toEqual({ value: 'seed-value' });
    });
  });

  describe('exit node behavior', () => {
    it('emits workflow_exited with the reason when a node returns exited', async () => {
      const node = new StubNode(
        { id: 'exit_node' },
        { status: 'exited', reason: 'goal achieved', failure: false }
      );
      const exitEvents: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

      await runScheduler([node], makeCtx(), options);

      expect(exitEvents).toHaveLength(1);
      expect(exitEvents[0]!.reason).toBe('goal achieved');
      expect(exitEvents[0]!.failure).toBe(false);
    });

    it('does not emit workflow_exited from a scoped scheduler, yet still reports the exit to its caller', async () => {
      const node = new StubNode(
        { id: 'exit_node' },
        { status: 'exited', reason: 'inner exit', failure: false }
      );
      const exitEvents: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

      const result = await runScheduler(
        [node],
        makeCtx(),
        makeOptions({ emitter, scopePath: ['loop1[0]'] })
      );

      expect(exitEvents).toHaveLength(0);
      expect(result.outcome).toBe('exited');
      expect(result.exitReason).toBe('inner exit');
    });

    it('resolves with outcome: exited, success: true, and exitReason when a node exits without failure', async () => {
      const node = new StubNode(
        { id: 'exit_node' },
        { status: 'exited', reason: 'done', failure: false }
      );

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.outcome).toBe('exited');
      expect(result.success).toBe(true);
      expect(result.exitReason).toBe('done');
    });

    it('resolves with success: false when a node exits with failure: true', async () => {
      const node = new StubNode(
        { id: 'exit_node' },
        { status: 'exited', reason: 'fatal error', failure: true }
      );

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.success).toBe(false);
      expect(result.exitReason).toBe('fatal error');
    });

    it('resolves without exitReason when the exited node provides no reason', async () => {
      const node = new StubNode({ id: 'exit_node' }, { status: 'exited', failure: false });

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.success).toBe(true);
      expect(result.exitReason).toBeUndefined();
    });

    it('does not dispatch nodes that depend on an exited node', async () => {
      const exitNode = new StubNode(
        { id: 'exiter' },
        { status: 'exited', reason: 'stopping', failure: false }
      );
      const downstream = new StubNode({ id: 'downstream', depends_on: ['exiter'] });

      await runScheduler([exitNode, downstream], makeCtx(), options);

      expect(downstream.runCount).toBe(0);
    });
  });

  describe('break signal', () => {
    it('resolves with outcome: broke and success: true when a node returns break', async () => {
      const node = new StubNode({ id: 'breaker' }, { status: 'break' });

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.outcome).toBe('broke');
      expect(result.success).toBe(true);
    });

    it('does not emit node_failed when a node returns break', async () => {
      const node = new StubNode({ id: 'breaker', name: 'Breaker' }, { status: 'break' });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      await runScheduler([node], makeCtx(), options);

      expect(failed).toHaveLength(0);
    });

    it('does not dispatch pending nodes after a node returns break', async () => {
      const breakNode = new DeferredNode({ id: 'breaker' });
      const blocker = new DeferredNode({ id: 'blocker' });
      const pendingNode = new StubNode({ id: 'pending', depends_on: ['blocker'] });

      const schedulerDone = runScheduler([breakNode, blocker, pendingNode], makeCtx(), options);

      // Wait for both independent nodes to start
      await Promise.all([breakNode.started, blocker.started]);

      // Break breakNode; pendingNode is still pending (blocker hasn't settled yet)
      breakNode.resolve({ status: 'break' });

      // Settle blocker — pendingNode would be eligible, but the break signal must block it
      blocker.resolve({ status: 'completed', result: {} });

      const result = await schedulerDone;

      expect(pendingNode.runCount).toBe(0);
      expect(result.outcome).toBe('broke');
      expect(result.success).toBe(true);
    });
  });

  describe('cancellation', () => {
    it('records a peer that completes at the same instant as an exit as completed', async () => {
      const exiter = new DeferredNode({ id: 'exiter' });
      const peer = new DeferredNode({ id: 'peer' });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([exiter, peer], makeCtx(), options);
      await Promise.all([exiter.started, peer.started]);

      exiter.resolve({ status: 'exited', failure: false });
      peer.resolve({ status: 'completed', result: { out: 1 } });
      const result = await schedulerDone;

      expect(completed.map((e) => e.nodeId)).toEqual(['peer']);
      expect(cancelled).toHaveLength(0);
      expect(result.nodeResults.get('peer')).toEqual({ out: 1 });
    });

    it('emits node_cancelled for an in-flight peer when an exit node fires', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA', name: 'Node A' });
      const nodeB = new DeferredNode({ id: 'nodeB', name: 'Node B' });
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      stopOnAbort(nodeB);

      nodeA.resolve({ status: 'exited', failure: false });

      const result = await schedulerDone;

      expect(result.outcome).toBe('exited');
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]!.nodeId).toBe('nodeB');
      expect(cancelled[0]!.nodeName).toBe('Node B');
    });

    it('emits node_cancelled for an in-flight peer when a break node fires', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA', name: 'Node A' });
      const nodeB = new DeferredNode({ id: 'nodeB', name: 'Node B' });
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      stopOnAbort(nodeB);

      nodeA.resolve({ status: 'break' });

      const result = await schedulerDone;

      expect(result.outcome).toBe('broke');
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]!.nodeId).toBe('nodeB');
      expect(cancelled[0]!.nodeName).toBe('Node B');
    });

    it('aborts the signal delivered to in-flight nodes when an exit fires', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      // At this point the signal should not yet be aborted
      expect(nodeB.capturedSignal).toBeDefined();
      expect(nodeB.capturedSignal!.aborted).toBe(false);

      // Wait for the scheduler to process the exit and call controller.abort()
      const nodeAExited = waitForEvent(emitter, 'workflow_exited');
      nodeA.resolve({ status: 'exited', failure: false });
      await nodeAExited;

      expect(nodeB.capturedSignal!.aborted).toBe(true);

      nodeB.resolve({ status: 'completed', result: {} });
      await schedulerDone;
    });

    it('discards a late settlement from a cancelled node — no node_completed emitted', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      // A exits, B gets cancelled — wait for the scheduler to mark B cancelled
      const nodeBCancelled = waitForEvent(emitter, 'node_cancelled', (e) => e.nodeId === 'nodeB');
      nodeA.resolve({ status: 'exited', failure: false });
      await nodeBCancelled;

      // Now B settles late — its result must be discarded
      nodeB.resolve({ status: 'completed', result: { leaked: true } });

      const result = await schedulerDone;

      expect(result.outcome).toBe('exited');
      const nodeBCompleted = completed.filter((e) => e.nodeId === 'nodeB');
      expect(nodeBCompleted).toHaveLength(0);
    });
  });

  describe('control-flow race: first exit/break wins', () => {
    it('break-then-exit: first settler (break) wins — outcome is broke, no workflow_exited emitted', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });
      const exitEvents: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      // Ensure both are in-flight before settling either
      await Promise.all([nodeA.started, nodeB.started]);

      // Wait for the scheduler to process A's break before resolving B
      const nodeBCancelled = waitForEvent(emitter, 'node_cancelled', (e) => e.nodeId === 'nodeB');
      nodeA.resolve({ status: 'break' });
      await nodeBCancelled;

      nodeB.resolve({ status: 'exited', failure: false });

      const result = await schedulerDone;

      expect(result.outcome).toBe('broke');
      expect(result.success).toBe(true);
      // The late exit settlement must be discarded — no workflow_exited event
      expect(exitEvents).toHaveLength(0);
    });

    it('exit-then-exit race: only the first exit wins — exactly one workflow_exited emitted with first reason', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });
      const exitEvents: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      // Wait for the scheduler to process A's exit before resolving B
      const nodeBCancelled = waitForEvent(emitter, 'node_cancelled', (e) => e.nodeId === 'nodeB');
      nodeA.resolve({ status: 'exited', reason: 'first', failure: false });
      await nodeBCancelled;

      nodeB.resolve({ status: 'exited', reason: 'second', failure: true });

      const result = await schedulerDone;

      expect(exitEvents).toHaveLength(1);
      expect(exitEvents[0]!.reason).toBe('first');
      expect(exitEvents[0]!.failure).toBe(false);

      expect(result.outcome).toBe('exited');
      expect(result.exitReason).toBe('first');
      expect(result.success).toBe(true);
    });

    it.each<[string, NodeRunResult, NodeRunResult, object, string[]]>([
      [
        'a second exit',
        { status: 'exited', reason: 'first', failure: false },
        { status: 'exited', reason: 'second', failure: false },
        { outcome: 'exited', success: true, exitReason: 'first' },
        ['first'],
      ],
      [
        'a second break',
        { status: 'break' },
        { status: 'break' },
        { outcome: 'broke', success: true },
        [],
      ],
      [
        'a break following an exit',
        { status: 'exited', reason: 'first', failure: false },
        { status: 'break' },
        { outcome: 'exited', success: true, exitReason: 'first' },
        ['first'],
      ],
      [
        'an exit following a break',
        { status: 'break' },
        { status: 'exited', reason: 'second', failure: false },
        { outcome: 'broke', success: true },
        [],
      ],
    ])(
      'emits node_cancelled for %s returned at the same instant, keeping the first outcome',
      async (_, firstResult, secondResult, expected, exitReasons) => {
        const first = new DeferredNode({ id: 'first' });
        const second = new DeferredNode({ id: 'second', name: 'Second' });
        const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');
        const exited: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

        const schedulerDone = runScheduler([first, second], makeCtx(), options);
        await Promise.all([first.started, second.started]);

        first.resolve(firstResult);
        second.resolve(secondResult);
        const result = await schedulerDone;

        expect(cancelled).toEqual([{ nodeId: 'second', nodeName: 'Second' }]);
        expect(exited.map((e) => e.reason)).toEqual(exitReasons);
        expect(result).toMatchObject(expected);
      }
    );
  });

  describe('failure before exit/break makes run unsuccessful', () => {
    it('failure then exit: prior failure is not masked — outcome: exited, success: false', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      // Wait for the scheduler to process A's failure before resolving B
      const nodeAFailed = waitForEvent(emitter, 'node_failed', (e) => e.nodeId === 'nodeA');
      nodeA.resolve({ status: 'failed', error: new Error('A failed') });
      await nodeAFailed;

      nodeB.resolve({ status: 'exited', failure: false });

      const result = await schedulerDone;

      expect(result.outcome).toBe('exited');
      expect(result.success).toBe(false);
    });

    it('failure then break: prior failure is not masked — outcome: broke, success: false', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      // Wait for the scheduler to process A's failure before resolving B
      const nodeAFailed = waitForEvent(emitter, 'node_failed', (e) => e.nodeId === 'nodeA');
      nodeA.resolve({ status: 'failed', error: new Error('A failed') });
      await nodeAFailed;

      nodeB.resolve({ status: 'break' });

      const result = await schedulerDone;

      expect(result.outcome).toBe('broke');
      expect(result.success).toBe(false);
    });
  });

  describe('evaluateIf error path', () => {
    it('resolves with success: false when if expression produces a non-boolean (e.g. numeric literal)', async () => {
      const node = new StubNode({ id: 'bad_if', if: '42' });

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.success).toBe(false);
    });

    it('emits node_failed when if expression produces a non-boolean', async () => {
      const nonBoolNode = new StubNode({ id: 'bad_if', name: 'Bad If', if: '42' });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      await runScheduler([nonBoolNode], makeCtx(), options);

      expect(failed).toHaveLength(1);
      expect(failed[0]!.nodeId).toBe('bad_if');
      expect(failed[0]!.error).toBeInstanceOf(NodeError);
      const ifError = failed[0]!.error as NodeError;
      expect(ifError.message).toBe('Failed to evaluate if expression (node: "Bad If")');
      expect(ifError.code).toBe('ENGINE_NODE_IF_ERROR');
      expect((ifError.cause as Error).message).toMatch(/must evaluate to a boolean/);
    });

    it('does not dispatch a peer after an if-evaluation failure that occurs during a skip cascade', async () => {
      // S (if:false) → skipped first, triggering a re-scan; X (if:'42') → throws mid-scan; Y must never start.
      const S = new StubNode({ id: 'S', if: 'false' });
      const X = new StubNode({ id: 'X', if: '42' });
      const Y = new StubNode({ id: 'Y' });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');
      const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');

      const result = await runScheduler([S, X, Y], makeCtx(), options);

      expect(Y.runCount).toBe(0);
      expect(started.some((e) => e.nodeId === 'Y')).toBe(false);
      expect(result.success).toBe(false);
      expect(failed.some((e) => e.nodeId === 'X')).toBe(true);
      const xFailure = failed.find((e) => e.nodeId === 'X')!.error as NodeError;
      expect(xFailure.code).toBe('ENGINE_NODE_IF_ERROR');
      expect(skipped.some((e) => e.nodeId === 'S')).toBe(true);
    });
  });

  describe('failure on the result', () => {
    it('carries the same error emitted in node_failed, with the raw error as its cause', async () => {
      const boom = new Error('boom');
      const node = new StubNode({ id: 'failer' }, { status: 'failed', error: boom });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.failure).toBe(failed[0]!.error);
      expect(result.failure).toMatchObject({ code: 'ENGINE_NODE_FAILED', nodeId: 'failer' });
      expect(result.failure?.cause).toBe(boom);
    });

    it('carries the first failure to settle when two nodes fail', async () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });
      const firstError = new Error('B failed first');

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);
      await Promise.all([nodeA.started, nodeB.started]);

      const nodeBFailed = waitForEvent(emitter, 'node_failed', (e) => e.nodeId === 'nodeB');
      nodeB.resolve({ status: 'failed', error: firstError });
      await nodeBFailed;
      nodeA.resolve({ status: 'failed', error: new Error('A failed second') });

      const result = await schedulerDone;

      expect(result.failure).toMatchObject({ code: 'ENGINE_NODE_FAILED', nodeId: 'nodeB' });
      expect(result.failure?.cause).toBe(firstError);
    });

    it('carries an if-evaluation failure', async () => {
      const node = new StubNode({ id: 'bad_if', if: '42' });

      const result = await runScheduler([node], makeCtx(), options);

      expect(result.failure).toMatchObject({ code: 'ENGINE_NODE_IF_ERROR', nodeId: 'bad_if' });
    });

    it('carries the failure when a sibling then exits the run', async () => {
      const failer = new DeferredNode({ id: 'failer' });
      const exiter = new DeferredNode({ id: 'exiter' });
      const schedulerDone = runScheduler([failer, exiter], makeCtx(), options);
      await Promise.all([failer.started, exiter.started]);

      const failerFailed = waitForEvent(emitter, 'node_failed', (e) => e.nodeId === 'failer');
      failer.resolve({ status: 'failed', error: new Error('boom') });
      await failerFailed;
      exiter.resolve({ status: 'exited', failure: false });

      const result = await schedulerDone;

      expect(result.outcome).toBe('exited');
      expect(result.failure).toMatchObject({ code: 'ENGINE_NODE_FAILED', nodeId: 'failer' });
    });

    it('carries no failure when every node succeeds', async () => {
      const result = await runScheduler([new StubNode({ id: 'ok' })], makeCtx(), options);

      expect(result.success).toBe(true);
      expect(result.failure).toBeUndefined();
    });
  });

  describe('retry behavior (runWithRetry)', () => {
    it('returns success when a node fails on the first attempt but succeeds on the second', async () => {
      vi.useFakeTimers();

      const node = new SequencedNode({ id: 'retryable', retries: { max_attempts: 1 } }, [
        { status: 'failed', error: new Error('first attempt failed') },
        { status: 'completed', result: { retried: true } },
      ]);

      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);

      // Advance timers to cover the retry delay
      await vi.runAllTimersAsync();

      const result = await schedulerDone;

      expect(result.success).toBe(true);
      expect(node.runCount).toBe(2);
      expect(completed).toHaveLength(1);
      expect(failed).toHaveLength(0);
    });

    it('resolves with success: false and emits node_failed when all attempts are exhausted', async () => {
      vi.useFakeTimers();

      const error = new Error('always fails');
      const node = new StubNode(
        { id: 'always_fail', retries: { max_attempts: 2 } },
        { status: 'failed', error }
      );

      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);

      await vi.runAllTimersAsync();

      const result = await schedulerDone;

      expect(result.success).toBe(false);
      expect(node.runCount).toBe(3); // initial attempt + max_attempts retries
      expect(failed).toHaveLength(1);
      expect(failed[0]!.nodeId).toBe('always_fail');
    });

    it.each<[string, boolean, boolean]>([
      ['successful', false, true],
      ['failing', true, false],
    ])(
      'does not retry a node that returns a %s exit — propagates immediately',
      async (_, failure, success) => {
        vi.useFakeTimers();

        const node = new StubNode(
          { id: 'exiter', retries: { max_attempts: 3 } },
          { status: 'exited', reason: 'done', failure }
        );

        const schedulerDone = runScheduler([node], makeCtx(), options);
        await vi.runAllTimersAsync();
        const result = await schedulerDone;

        expect(node.runCount).toBe(1);
        expect(result).toMatchObject({ outcome: 'exited', success, exitReason: 'done' });
      }
    );

    it('does not retry a node that returns break — propagates immediately', async () => {
      const node = new StubNode(
        { id: 'breaker', retries: { max_attempts: 3 } },
        { status: 'break' }
      );

      const result = await runScheduler([node], makeCtx(), options);

      expect(node.runCount).toBe(1);
      expect(result.outcome).toBe('broke');
      expect(result.success).toBe(true);
    });

    it('emits node_failed with a timeout error when a node exceeds its timeout', async () => {
      vi.useFakeTimers();

      const node = new DeferredNode({ id: 'slow_node', timeout: 5000 });

      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      stopOnAbort(node);

      await vi.advanceTimersByTimeAsync(6000);

      const result = await schedulerDone;

      expect(result.success).toBe(false);
      expect(failed).toHaveLength(1);
      expect(failed[0]!.nodeId).toBe('slow_node');
      expect(failed[0]!.error).toBeInstanceOf(NodeError);
      const outerError = failed[0]!.error as NodeError;
      expect(outerError.message).toBe('Node failed (node: "slow_node")');
      expect(outerError.code).toBe('ENGINE_NODE_FAILED');
      const causeError = outerError.cause as NodeError;
      expect(causeError).toBeInstanceOf(NodeError);
      expect(causeError.message).toMatch(/timed out after \d+ms \(node: "slow_node"\)/i);
      expect(causeError.code).toBe('ENGINE_NODE_TIMEOUT');
    });
  });

  describe('instance identity threading', () => {
    it('gives each node an instance path of the enclosing scope path followed by its own id', async () => {
      const nodeA = new StubNode({ id: 'a' });
      const nodeB = new StubNode({ id: 'b', depends_on: ['a'] });
      const runOptions = makeOptions({ emitter, scopePath: ['outer[2]', 'wt'] });

      await runScheduler([nodeA, nodeB], makeCtx(), runOptions);

      expect(nodeA.capturedOptions[0]!.instancePath).toEqual(['outer[2]', 'wt', 'a']);
      expect(nodeB.capturedOptions[0]!.instancePath).toEqual(['outer[2]', 'wt', 'b']);
    });

    it('gives a top-level node an instance path of just its id', async () => {
      const node = new StubNode({ id: 'a' });

      await runScheduler([node], makeCtx(), makeOptions({ emitter, scopePath: [] }));

      expect(node.capturedOptions[0]!.instancePath).toEqual(['a']);
    });

    it('forwards the run id to every node', async () => {
      const nodeA = new StubNode({ id: 'a' });
      const nodeB = new StubNode({ id: 'b' });

      await runScheduler([nodeA, nodeB], makeCtx(), makeOptions({ emitter, runId: 'run-xyz' }));

      expect(nodeA.capturedOptions[0]!.runId).toBe('run-xyz');
      expect(nodeB.capturedOptions[0]!.runId).toBe('run-xyz');
    });

    it('keeps the same instance path across retry attempts', async () => {
      vi.useFakeTimers();
      let attempts = 0;
      const paths: (readonly string[])[] = [];

      class FlakyNode extends BaseNode {
        public run(nodeOptions: NodeRunOptions): Promise<NodeRunResult> {
          paths.push(nodeOptions.instancePath);
          attempts += 1;

          return Promise.resolve(
            attempts === 1
              ? { status: 'failed', error: new Error('first attempt fails') }
              : { status: 'completed', result: {} }
          );
        }
      }

      const node = new FlakyNode({ id: 'flaky', retries: { max_attempts: 1 } });
      const pending = runScheduler(
        [node],
        makeCtx(),
        makeOptions({ emitter, scopePath: ['lp[0]'] })
      );
      await vi.runAllTimersAsync();
      await pending;

      expect(paths).toEqual([
        ['lp[0]', 'flaky'],
        ['lp[0]', 'flaky'],
      ]);
    });
  });

  describe('lifecycle events', () => {
    it('emits node_started with correct nodeId and nodeName', async () => {
      const node = new StubNode({ id: 'myNode', name: 'My Node' });
      const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');

      await runScheduler([node], makeCtx(), options);

      expect(started).toHaveLength(1);
      expect(started[0]!.nodeId).toBe('myNode');
      expect(started[0]!.nodeName).toBe('My Node');
    });

    it('uses id as nodeName when name is not set', async () => {
      const node = new StubNode({ id: 'unnamed_node' });
      const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');

      await runScheduler([node], makeCtx(), options);

      expect(started[0]!.nodeName).toBe('unnamed_node');
    });

    it('emits node_completed with correct nodeId, nodeName, and result', async () => {
      const node = new StubNode(
        { id: 'worker', name: 'Worker' },
        { status: 'completed', result: { output: 'done' } }
      );
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      await runScheduler([node], makeCtx(), options);

      expect(completed).toHaveLength(1);
      expect(completed[0]!.nodeId).toBe('worker');
      expect(completed[0]!.nodeName).toBe('Worker');
      expect(completed[0]!.result).toEqual({ output: 'done' });
    });

    it('emits node_skipped with correct nodeId and nodeName for an if:false node', async () => {
      const node = new StubNode({ id: 'skippable', name: 'Skippable Step', if: 'false' });
      const skipped: NodeSkippedEvent[] = collectEvents(emitter, 'node_skipped');

      await runScheduler([node], makeCtx(), options);

      expect(skipped).toHaveLength(1);
      expect(skipped[0]!.nodeId).toBe('skippable');
      expect(skipped[0]!.nodeName).toBe('Skippable Step');
    });

    it('emits node_failed with correct nodeId, nodeName, and error', async () => {
      const boom = new Error('something broke');
      const node = new StubNode(
        { id: 'failer', name: 'Failer' },
        { status: 'failed', error: boom }
      );
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      await runScheduler([node], makeCtx(), options);

      expect(failed).toHaveLength(1);
      expect(failed[0]!.nodeId).toBe('failer');
      expect(failed[0]!.nodeName).toBe('Failer');
      expect(failed[0]!.error).toBeInstanceOf(NodeError);
      const nodeError = failed[0]!.error as NodeError;
      expect(nodeError.message).toBe('Node failed (node: "Failer")');
      expect(nodeError.code).toBe('ENGINE_NODE_FAILED');
      expect(nodeError.nodeId).toBe('failer');
      expect(nodeError.nodeName).toBe('Failer');
      expect(nodeError.cause).toBe(boom);
    });

    it('emits node_started before node_completed for the same node', async () => {
      const node = new StubNode({ id: 'ordered' });
      const eventLog: string[] = [];

      emitter.on('node_started', () => eventLog.push('started'));
      emitter.on('node_completed', () => eventLog.push('completed'));

      await runScheduler([node], makeCtx(), options);

      expect(eventLog).toEqual(['started', 'completed']);
    });

    it('emits node_started for each node in a two-node linear chain', async () => {
      const nodeA = new StubNode({ id: 'step1' });
      const nodeB = new StubNode({ id: 'step2', depends_on: ['step1'] });
      const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');

      await runScheduler([nodeA, nodeB], makeCtx(), options);

      const startedIds = started.map((e) => e.nodeId);
      expect(startedIds[0]).toBe('step1');
      expect(startedIds[1]).toBe('step2');
    });

    it('emits node_completed in dependency order for a linear chain', async () => {
      const nodeA = new StubNode({ id: 'first' });
      const nodeB = new StubNode({ id: 'second', depends_on: ['first'] });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      await runScheduler([nodeA, nodeB], makeCtx(), options);

      expect(completed[0]!.nodeId).toBe('first');
      expect(completed[1]!.nodeId).toBe('second');
    });
  });

  describe('approval flow', () => {
    it('blocks an approval node until the hook resolves, then emits node_completed for it', async () => {
      const gate = new ApprovalNode({
        id: 'gate',
        message: 'Deploy?',
        exitOnNo: false,
        enableFeedback: false,
      });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      // Register before starting the scheduler — approval_requested fires during dispatch.
      const requestArrived = waitForEvent(emitter, 'approval_requested');

      const schedulerDone = runScheduler([gate], makeCtx(), options);
      const request = await requestArrived;

      expect(request.nodeId).toBe('gate');
      // The node stays blocked until the hook resolves the request.
      expect(completed).toHaveLength(0);

      request.resolve({ approved: true });
      const result = await schedulerDone;

      expect(result.success).toBe(true);
      expect(completed).toHaveLength(1);
      expect(completed[0]!.nodeId).toBe('gate');
      expect(completed[0]!.result).toEqual({ approved: true });
    });
  });

  describe('retry jitter bounds (computeRetryDelay)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('lower bound: delay = 0.5 × exp when Math.random returns 0', async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0);

      const node = new SequencedNode(
        {
          id: 'min_jitter_node',
          retries: { max_attempts: 1, initial_delay_ms: 1000, max_delay_ms: 30000 },
        },
        [
          { status: 'failed', error: new Error('first') },
          { status: 'completed', result: {} },
        ]
      );

      const schedulerDone = runScheduler([node], makeCtx(), options);

      await vi.advanceTimersByTimeAsync(499);
      expect(node.runCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1);

      const result = await schedulerDone;

      expect(result.success).toBe(true);
      expect(node.runCount).toBe(2);
    });

    it('upper excursion: delay exceeds exp and reaches up to 1.5 × exp when unclamped (Math.random near 1)', async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.9999);

      const node = new SequencedNode(
        {
          id: 'upper_jitter_node',
          retries: { max_attempts: 1, initial_delay_ms: 1000, max_delay_ms: 30000 },
        },
        [
          { status: 'failed', error: new Error('first') },
          { status: 'completed', result: {} },
        ]
      );

      const schedulerDone = runScheduler([node], makeCtx(), options);

      // At 1000 ms (= exp) the retry must NOT have fired yet — jitter pushes it above exp.
      await vi.advanceTimersByTimeAsync(1000);
      expect(node.runCount).toBe(1);

      // At ~1500 ms (= 1.5 × exp) the retry must have fired.
      await vi.advanceTimersByTimeAsync(500);

      const result = await schedulerDone;

      expect(result.success).toBe(true);
      expect(node.runCount).toBe(2);
    });

    it('hard ceiling: delay is clamped to max_delay_ms when 1.5 × exp exceeds max_delay_ms', async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.9999);

      const node = new SequencedNode(
        {
          id: 'clamped_jitter_node',
          retries: { max_attempts: 1, initial_delay_ms: 1000, max_delay_ms: 1200 },
        },
        [
          { status: 'failed', error: new Error('first') },
          { status: 'completed', result: {} },
        ]
      );

      const schedulerDone = runScheduler([node], makeCtx(), options);

      await vi.advanceTimersByTimeAsync(1199);
      expect(node.runCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1);

      const result = await schedulerDone;

      expect(result.success).toBe(true);
      expect(node.runCount).toBe(2);
    });
  });

  describe('retry stops immediately on scheduler abort', () => {
    it('does not retry after the first failure when another node aborts the scheduler', async () => {
      vi.useFakeTimers();

      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new StubNode(
        { id: 'nodeB', retries: { max_attempts: 5, initial_delay_ms: 10000, max_delay_ms: 30000 } },
        { status: 'failed', error: new Error('b failed') }
      );

      // Register before runScheduler so we don't miss the synchronous node_started emit
      const nodeBStarted = waitForEvent(emitter, 'node_started', (e) => e.nodeId === 'nodeB');

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      // Wait until nodeB has been dispatched (run once) before aborting via nodeA
      await nodeA.started;
      await nodeBStarted;

      nodeA.resolve({ status: 'exited', failure: false });

      const result = await schedulerDone;

      expect(result.outcome).toBe('exited');
      expect(nodeB.runCount).toBe(1);
    });
  });

  describe('per-attempt timeout signal isolation', () => {
    it('aborts the signal passed to the timed-out node after the timeout fires', async () => {
      vi.useFakeTimers();

      const node = new DeferredNode({ id: 'hanging_node', timeout: 3000 });

      const schedulerDone = runScheduler([node], makeCtx(), options);
      stopOnAbort(node);

      expect(node.capturedSignal!.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(3001);

      expect(node.capturedSignal!.aborted).toBe(true);

      const result = await schedulerDone;
      expect(result.success).toBe(false);
    });

    it('does not abort a sibling node signal when a peer node times out', async () => {
      vi.useFakeTimers();

      const nodeA = new DeferredNode({ id: 'nodeA', timeout: 2000 });

      const nodeB = new DeferredNode({ id: 'nodeB' });

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await nodeB.started;
      stopOnAbort(nodeA);

      expect(nodeB.capturedSignal).toBeDefined();
      expect(nodeB.capturedSignal!.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(2001);

      expect(nodeB.capturedSignal!.aborted).toBe(false);

      nodeB.resolve({ status: 'completed', result: {} });

      const result = await schedulerDone;
      expect(result.success).toBe(false);
    });

    it('retries a node whose first attempt timed out and succeeds on the second attempt', async () => {
      vi.useFakeTimers();

      let attempt = 0;
      const node = new (class extends BaseNode {
        public run(runOptions: NodeRunOptions): Promise<NodeRunResult> {
          attempt += 1;
          if (attempt === 1) {
            return new Promise<NodeRunResult>((resolve) => {
              runOptions.signal.addEventListener('abort', () => {
                resolve({ status: 'completed', result: {} });
              });
            });
          }

          return Promise.resolve({ status: 'completed', result: { retried: true } });
        }
      })({
        id: 'timeout_retry_node',
        timeout: 1000,
        retries: { max_attempts: 1, initial_delay_ms: 200, max_delay_ms: 1000 },
      });

      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      const schedulerDone = runScheduler([node], makeCtx(), options);

      await vi.advanceTimersByTimeAsync(1001);

      await vi.advanceTimersByTimeAsync(1001);

      const result = await schedulerDone;

      expect(result.success).toBe(true);
      expect(attempt).toBe(2);
      expect(completed).toHaveLength(1);
      expect(completed[0]!.nodeId).toBe('timeout_retry_node');
    });
  });

  describe('waiting for a timed-out run to stop', () => {
    const GRACE_MS = 5 * 60 * 1000;

    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('reports the timeout when it fires and returns only after a node still running past the abort stops', async () => {
      const node = new DeferredNode({ id: 'slow_stop_node', timeout: 1000 });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      await vi.advanceTimersByTimeAsync(1000);

      expect(node.capturedSignal!.aborted).toBe(true);
      expect(failed.map((e) => e.nodeId)).toEqual(['slow_stop_node']);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(hasReturned()).toBe(false);

      node.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(hasReturned()).toBe(true);
    });

    it('leaves no grace timer pending once a timed-out run stops', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000 });
      const sibling = new DeferredNode({ id: 'sibling' });

      const schedulerDone = runScheduler([slow, sibling], makeCtx(), options);
      stopOnAbort(slow);
      await vi.advanceTimersByTimeAsync(1000);

      expect(vi.getTimerCount()).toBe(0);

      sibling.resolve({ status: 'completed', result: {} });
      await schedulerDone;
    });

    it.each<[string, (node: DeferredNode) => void]>([
      [
        'completed',
        (node): void => {
          node.resolve({ status: 'completed', result: {} });
        },
      ],
      [
        'failed',
        (node): void => {
          node.resolve({ status: 'failed', error: new Error('own failure') });
        },
      ],
      [
        'exited',
        (node): void => {
          node.resolve({ status: 'exited', failure: false });
        },
      ],
      [
        'break',
        (node): void => {
          node.resolve({ status: 'break' });
        },
      ],
      [
        'a rejection',
        (node): void => {
          node.reject(new Error('aborted'));
        },
      ],
    ])('reports a timeout failure when the run stops on abort with %s', async (_, stop) => {
      const node = new DeferredNode({ id: 'late_node', timeout: 1000 });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      const exited: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      stopOnAbort(node, () => {
        stop(node);
      });
      await vi.advanceTimersByTimeAsync(1000);
      const result = await schedulerDone;

      expect(result.outcome).toBe('completed');
      expect(result.success).toBe(false);
      expect(result.failure?.cause).toMatchObject({ code: 'ENGINE_NODE_TIMEOUT' });
      expect(completed).toHaveLength(0);
      expect(exited).toHaveLength(0);
    });

    it('returns exactly when the grace period after the timeout elapses if the node ignores the abort', async () => {
      const node = new DeferredNode({ id: 'stuck_node', timeout: 1000 });

      const schedulerDone = runScheduler([node], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);

      await vi.advanceTimersByTimeAsync(1000 + GRACE_MS - 1);
      expect(hasReturned()).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(hasReturned()).toBe(true);

      const result = await schedulerDone;
      expect(result.failure?.cause).toMatchObject({ code: 'ENGINE_NODE_TIMEOUT' });
    });

    it('does not surface a late rejection from an abandoned run as unhandled', async () => {
      const node = new DeferredNode({ id: 'stuck_node', timeout: 1000 });
      const onUnhandled = vi.fn();

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(1000 + GRACE_MS);
      await schedulerDone;

      process.on('unhandledRejection', onUnhandled);
      try {
        node.reject(new Error('late failure'));
        vi.useRealTimers();
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      expect(onUnhandled).not.toHaveBeenCalled();
    });

    it('retries an attempt that fails before its timeout', async () => {
      const node = new SequencedNode({ id: 'flaky', timeout: 1000, retries: { max_attempts: 1 } }, [
        { status: 'failed', error: new Error('flaky') },
        { status: 'completed', result: {} },
      ]);

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.runAllTimersAsync();
      const result = await schedulerDone;

      expect(node.runCount).toBe(2);
      expect(result.success).toBe(true);
    });

    interface Attempt {
      resolve: (result: NodeRunResult) => void;
      reject: (err: unknown) => void;
    }

    it.each<[string, (attempt: Attempt) => void]>([
      [
        'resolves',
        ({ resolve }): void => {
          resolve({ status: 'completed', result: {} });
        },
      ],
      [
        'rejects',
        ({ reject }): void => {
          reject(new Error('aborted'));
        },
      ],
    ])('starts the next attempt only after the timed-out attempt %s', async (_, stop) => {
      const attempts: Attempt[] = [];
      const node = new (class extends BaseNode {
        public run(_options: NodeRunOptions): Promise<NodeRunResult> {
          return new Promise<NodeRunResult>((resolve, reject) => {
            attempts.push({ resolve, reject });
          });
        }
      })({
        id: 'slow_stop_node',
        timeout: 1000,
        retries: { max_attempts: 1, initial_delay_ms: 200, max_delay_ms: 1000 },
      });

      const schedulerDone = runScheduler([node], makeCtx(), options);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toHaveLength(1);

      stop(attempts[0]!);
      await vi.advanceTimersByTimeAsync(500);
      expect(attempts).toHaveLength(2);

      attempts[1]!.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;
      expect(result.success).toBe(true);
    });

    it('skips the remaining retries after abandoning a timed-out attempt', async () => {
      const node = new DeferredNode({
        id: 'stuck_retry_node',
        timeout: 1000,
        retries: { max_attempts: 3 },
      });
      const runSpy = vi.spyOn(node, 'run');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.runAllTimersAsync();
      const result = await schedulerDone;

      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(result.failure?.cause).toMatchObject({ code: 'ENGINE_NODE_TIMEOUT' });
    });

    it('keeps the timeout failure when a sibling exits successfully while the timed-out run is still stopping', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000 });
      const exiter = new DeferredNode({ id: 'exiter' });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([slow, exiter], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      await vi.advanceTimersByTimeAsync(1000);
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(hasReturned()).toBe(false);

      slow.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;

      expect(failed.map((e) => e.nodeId)).toEqual(['slow']);
      expect(cancelled).toHaveLength(0);
      expect(result.outcome).toBe('exited');
      expect(result.success).toBe(false);
      expect(result.failure?.cause).toMatchObject({ code: 'ENGINE_NODE_TIMEOUT' });
    });

    it('keeps the timeout as the failure when a sibling fails while the timed-out run is still stopping', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000 });
      const sibling = new DeferredNode({ id: 'sibling' });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const schedulerDone = runScheduler([slow, sibling], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      await vi.advanceTimersByTimeAsync(1000);
      sibling.resolve({ status: 'failed', error: new Error('sibling failed') });
      await vi.advanceTimersByTimeAsync(0);
      expect(hasReturned()).toBe(false);

      slow.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;

      expect(failed.map((e) => e.nodeId)).toEqual(['slow', 'sibling']);
      expect(result.failure).toMatchObject({
        nodeId: 'slow',
        cause: { code: 'ENGINE_NODE_TIMEOUT' },
      });
    });

    it('cancels a timed-out node with retries left when a sibling exits, without retrying', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000, retries: { max_attempts: 1 } });
      const exiter = new DeferredNode({ id: 'exiter' });
      const runSpy = vi.spyOn(slow, 'run');
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([slow, exiter], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(1000);
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(0);
      slow.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;

      expect(cancelled.map((e) => e.nodeId)).toEqual(['slow']);
      expect(failed).toHaveLength(0);
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
    });

    it('halts dispatch at the timeout of a final attempt, while its run is still stopping', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000 });
      const blocker = new DeferredNode({ id: 'blocker' });
      const dependent = new StubNode({ id: 'dependent', depends_on: ['blocker'] });

      const schedulerDone = runScheduler([slow, blocker, dependent], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(1000);
      blocker.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(0);

      expect(dependent.runCount).toBe(0);

      slow.resolve({ status: 'completed', result: {} });
      await schedulerDone;
    });

    it('keeps dispatching while a timed-out attempt has retries left', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000, retries: { max_attempts: 1 } });
      const blocker = new DeferredNode({ id: 'blocker' });
      const dependent = new StubNode({ id: 'dependent', depends_on: ['blocker'] });

      const schedulerDone = runScheduler([slow, blocker, dependent], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(1000);
      blocker.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(0);

      expect(dependent.runCount).toBe(1);

      slow.resolve({ status: 'completed', result: {} });
      await vi.runAllTimersAsync();
      await schedulerDone;
    });

    it('keeps a node cancelled when its timeout fires during the exit drain', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000 });
      const exiter = new StubNode({ id: 'exiter' }, { status: 'exited', failure: false });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([slow, exiter], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      await vi.advanceTimersByTimeAsync(1000);
      expect(hasReturned()).toBe(false);

      slow.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;

      expect(cancelled.map((e) => e.nodeId)).toEqual(['slow']);
      expect(failed).toHaveLength(0);
      expect(result.success).toBe(true);
    });

    it('leaves no timer pending after the exit drain gives up on a node that timed out during it', async () => {
      const stuck = new DeferredNode({ id: 'stuck', timeout: 1000 });
      const exiter = new DeferredNode({ id: 'exiter' });

      const schedulerDone = runScheduler([stuck, exiter], makeCtx(), options);
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(GRACE_MS);
      await schedulerDone;

      expect(vi.getTimerCount()).toBe(0);
    });

    it('emits nothing and starts no retry after the scheduler has thrown', async () => {
      const node = new DeferredNode({ id: 'slow', timeout: 1000, retries: { max_attempts: 1 } });
      const broken = new StubNode({ id: 'broken' });
      vi.spyOn(broken, 'getDependencies').mockImplementation(() => {
        throw new Error('broken node');
      });
      const runSpy = vi.spyOn(node, 'run');
      const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      await expect(runScheduler([node, broken], makeCtx(), options)).rejects.toThrow('broken node');
      node.resolve({ status: 'failed', error: new Error('late') });
      await vi.advanceTimersByTimeAsync(60_000);

      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(started.map((e) => e.nodeId)).toEqual(['slow']);
      expect(failed).toHaveLength(0);
    });

    it('leaves no timer pending when it throws while a timed-out run is still stopping', async () => {
      const slow = new DeferredNode({ id: 'slow', timeout: 1000, retries: { max_attempts: 1 } });
      const gate = new DeferredNode({ id: 'gate' });
      const broken = new StubNode({ id: 'broken' });
      vi.spyOn(broken, 'getDependencies')
        .mockReturnValueOnce(['gate'])
        .mockImplementation(() => {
          throw new Error('broken node');
        });

      const rejection = expect(
        runScheduler([slow, gate, broken], makeCtx(), options)
      ).rejects.toThrow('broken node');
      await vi.advanceTimersByTimeAsync(1000);
      gate.resolve({ status: 'completed', result: {} });
      await rejection;
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('timeout timer cleanup (no late firing when run beats the timeout)', () => {
    it('does not abort the attempt signal when the node completes before the timeout fires', async () => {
      vi.useFakeTimers();

      const node = new DeferredNode({ id: 'fast_node', timeout: 5000 });

      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([node], makeCtx(), options);

      await node.started;
      node.resolve({ status: 'completed', result: { value: 'done' } });

      const result = await schedulerDone;

      expect(result.outcome).toBe('completed');
      expect(result.success).toBe(true);
      expect(completed).toHaveLength(1);
      expect(completed[0]!.nodeId).toBe('fast_node');

      const signal = node.capturedSignal!;
      expect(signal).toBeDefined();
      expect(signal.aborted).toBe(false);

      // Advance well past the original timeout — if the timer leaked, it would fire here
      // and call attemptController.abort(), making signal.aborted true.
      await vi.advanceTimersByTimeAsync(6000);

      expect(signal.aborted).toBe(false);

      expect(failed).toHaveLength(0);
      expect(cancelled).toHaveLength(0);
    });
  });

  describe('cancellation grace period', () => {
    it('resolves after CANCELLATION_GRACE_MS when an in-flight node never settles after abort', async () => {
      vi.useFakeTimers();

      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      nodeA.resolve({ status: 'exited', failure: false });

      await waitForEvent(emitter, 'node_cancelled', (e) => e.nodeId === 'nodeB');

      let settled = false;
      void schedulerDone.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

      const result = await schedulerDone;

      expect(result.outcome).toBe('exited');
      expect(result.success).toBe(true);
    });

    it('resolves promptly without waiting the grace period when the cancelled node settles quickly', async () => {
      vi.useFakeTimers();

      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });

      const schedulerDone = runScheduler([nodeA, nodeB], makeCtx(), options);

      await Promise.all([nodeA.started, nodeB.started]);

      nodeA.resolve({ status: 'exited', failure: false });

      await waitForEvent(emitter, 'node_cancelled', (e) => e.nodeId === 'nodeB');

      nodeB.resolve({ status: 'completed', result: {} });

      await vi.advanceTimersByTimeAsync(0);

      const result = await schedulerDone;

      expect(result.outcome).toBe('exited');
      expect(result.success).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('registered cleanup', () => {
    const GRACE_MS = 5 * 60 * 1000;

    beforeEach(() => {
      vi.useFakeTimers();
    });

    const makeCleanup = (body: NodeCleanup = () => Promise.resolve()): Mock<NodeCleanup> =>
      vi.fn<NodeCleanup>(body);

    const throwing = (error: unknown): NodeCleanup => {
      return () =>
        Promise.resolve().then(() => {
          throw error;
        });
    };

    const extending = (
      fields: NodeResult,
      after: Promise<void> = Promise.resolve()
    ): NodeCleanup => {
      return async (extendState) => {
        await after;
        extendState(fields);
      };
    };

    const collectLog = (): string[] => {
      const log: string[] = [];
      emitter.on('node_started', (e) => log.push(`started:${e.nodeId}`));
      emitter.on('node_cleanup_started', (e) => log.push(`cleanup_started:${e.nodeId}`));
      emitter.on('node_cleanup_completed', (e) => log.push(`cleanup_completed:${e.nodeId}`));
      emitter.on('node_cleanup_failed', (e) => log.push(`cleanup_failed:${e.nodeId}`));
      emitter.on('node_completed', (e) => log.push(`completed:${e.nodeId}`));
      emitter.on('node_failed', (e) => log.push(`failed:${e.nodeId}`));
      emitter.on('node_cancelled', (e) => log.push(`cancelled:${e.nodeId}`));
      emitter.on('workflow_exited', () => log.push('workflow_exited'));

      return log;
    };

    const lateRegistration = expect.objectContaining({
      code: 'ENGINE_NODE_CLEANUP_LATE',
      message: expect.stringContaining(
        'Cannot register a cleanup after the run has returned or cleanup has begun'
      ) as string,
    }) as Error;

    const succeeding: NodeCleanup = () => Promise.resolve();
    const completedRun: NodeRunResult = { status: 'completed', result: {} };

    const alone = (node: BaseNode): BaseNode[] => [node];
    const withSibling = (node: BaseNode, sibling: BaseNode): BaseNode[] => [node, sibling];

    it('runs once, after a run that completes', async () => {
      const cleanup = makeCleanup();
      const node = new CleanupNode({ id: 'worker' }, cleanup);

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cleanup).not.toHaveBeenCalled();

      node.resolve({ status: 'completed', result: {} });
      await schedulerDone;

      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    interface AbortCase {
      data: BaseNodeData;
      scheduled: (node: BaseNode, sibling: BaseNode) => BaseNode[];
      abort: (sibling: DeferredNode) => void;
      expected: { outcome: string; success: boolean; failure?: { cause: { code: string } } };
    }

    const abortCases: [string, AbortCase][] = [
      [
        'its timeout',
        {
          data: { id: 'worker', timeout: 1000 },
          scheduled: alone,
          abort: (): void => undefined,
          expected: {
            outcome: 'completed',
            success: false,
            failure: { cause: { code: 'ENGINE_NODE_TIMEOUT' } },
          },
        },
      ],
      [
        'a sibling exit',
        {
          data: { id: 'worker' },
          scheduled: withSibling,
          abort: (sibling): void => {
            sibling.resolve({ status: 'exited', failure: false });
          },
          expected: { outcome: 'exited', success: true },
        },
      ],
      [
        'a sibling break',
        {
          data: { id: 'worker' },
          scheduled: withSibling,
          abort: (sibling): void => {
            sibling.resolve({ status: 'break' });
          },
          expected: { outcome: 'broke', success: true },
        },
      ],
    ];

    describe.each<[string, NodeCleanup, number]>([
      ['extends the result', extending({ removed: true }), 0],
      ['throws', throwing(new Error('cleanup boom')), 1],
    ])('with a cleanup that %s', (_, body, failures) => {
      it.each(abortCases)(
        'waits for a run aborted by %s to stop, and keeps the outcome of the abort',
        async (_abortedBy, { data, scheduled, abort, expected }) => {
          const cleanup = makeCleanup(body);
          const node = new CleanupNode(data, cleanup);
          const sibling = new DeferredNode({ id: 'sibling' });
          const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
          const cleanupFailed = collectEvents(emitter, 'node_cleanup_failed');

          const schedulerDone = runScheduler(scheduled(node, sibling), makeCtx(), options);
          abort(sibling);
          await vi.advanceTimersByTimeAsync(60_000);
          expect(node.capturedSignal!.aborted).toBe(true);
          expect(cleanup).not.toHaveBeenCalled();

          node.resolve({ status: 'completed', result: { own: true } });
          const result = await schedulerDone;

          expect(cleanup).toHaveBeenCalledTimes(1);
          expect(cleanupFailed).toHaveLength(failures);
          expect(result).toMatchObject(expected);
          expect(completed).toHaveLength(0);
          expect(result.nodeResults.has('worker')).toBe(false);
        }
      );
    });

    interface AbandonCase {
      data: BaseNodeData;
      scheduled: (node: BaseNode, sibling: BaseNode) => BaseNode[];
      drain: (sibling: DeferredNode) => void;
      abandonedAfterMs: number;
      expected: { outcome: string; success: boolean; failure?: { cause: { code: string } } };
    }

    it.each<[string, AbandonCase]>([
      [
        'its timeout',
        {
          data: { id: 'stuck', timeout: 1000 },
          scheduled: alone,
          drain: (): void => undefined,
          abandonedAfterMs: 1000 + GRACE_MS,
          expected: {
            outcome: 'completed',
            success: false,
            failure: { cause: { code: 'ENGINE_NODE_TIMEOUT' } },
          },
        },
      ],
      [
        'the exit drain',
        {
          data: { id: 'stuck' },
          scheduled: withSibling,
          drain: (sibling): void => {
            sibling.resolve({ status: 'exited', failure: false });
          },
          abandonedAfterMs: GRACE_MS,
          expected: { outcome: 'exited', success: true },
        },
      ],
      [
        'the break drain',
        {
          data: { id: 'stuck' },
          scheduled: withSibling,
          drain: (sibling): void => {
            sibling.resolve({ status: 'break' });
          },
          abandonedAfterMs: GRACE_MS,
          expected: { outcome: 'broke', success: true },
        },
      ],
    ])(
      'runs for a run abandoned after %s, and is waited for before returning',
      async (_, { data, scheduled, drain, abandonedAfterMs, expected }) => {
        const held = Promise.withResolvers<void>();
        const cleanup = makeCleanup((extendState) => {
          extendState({ removed: true });

          return held.promise;
        });
        const node = new CleanupNode(data, cleanup);
        const sibling = new DeferredNode({ id: 'sibling' });
        const cleanupStarted = collectEvents(emitter, 'node_cleanup_started');
        const cleanupFailed = collectEvents(emitter, 'node_cleanup_failed');

        const schedulerDone = runScheduler(scheduled(node, sibling), makeCtx(), options);
        const hasReturned = trackSettled(schedulerDone);
        drain(sibling);

        await vi.advanceTimersByTimeAsync(abandonedAfterMs - 1);
        expect(cleanup).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(cleanup).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(hasReturned()).toBe(false);
        expect(() => {
          node.register(cleanup);
        }).toThrow(lateRegistration);

        held.reject(new Error('cleanup boom'));
        const result = await schedulerDone;

        expect(result).toMatchObject(expected);
        expect(result.nodeResults.has('stuck')).toBe(false);
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(cleanupStarted).toHaveLength(1);
        expect(cleanupFailed).toHaveLength(1);
      }
    );

    it('leaves no timer pending once the cleanup finishes', async () => {
      const node = new CleanupNode({ id: 'worker', timeout: 1000 }, makeCleanup());

      const schedulerDone = runScheduler([node], makeCtx(), options);
      node.resolve({ status: 'completed', result: {} });
      await schedulerDone;

      expect(vi.getTimerCount()).toBe(0);
    });

    it('runs several cleanups one at a time, last registered first', async () => {
      const started: string[] = [];
      const gates = {
        first: Promise.withResolvers<void>(),
        second: Promise.withResolvers<void>(),
        third: Promise.withResolvers<void>(),
      };
      const gated = (name: keyof typeof gates): NodeCleanup => {
        return () => {
          started.push(name);

          return gates[name].promise;
        };
      };
      const node = new CleanupNode({ id: 'worker' }, gated('first'), gated('second'));
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      node.register(gated('third'));
      node.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toEqual(['third']);

      gates.third.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toEqual(['third', 'second']);

      gates.second.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toEqual(['third', 'second', 'first']);
      expect(completed).toHaveLength(0);

      gates.first.resolve();
      await schedulerDone;
      expect(completed).toHaveLength(1);
    });

    const firstError = new Error('first cleanup boom');
    const earlierError = new Error('earlier cleanup boom');
    const laterError = new Error('later cleanup boom');

    const combined = (message: string, failedFirst: unknown): Error =>
      expect.objectContaining({
        message,
        cause: expect.objectContaining({ error: earlierError, suppressed: failedFirst }) as unknown,
      }) as Error;

    it.each<[string, NodeCleanup, NodeCleanup, unknown[], Error]>([
      ['one cleanup throws', succeeding, succeeding, [earlierError], earlierError],
      [
        'two cleanups throw',
        succeeding,
        throwing(laterError),
        [laterError, earlierError],
        combined('2 cleanups failed: later cleanup boom; earlier cleanup boom', laterError),
      ],
      [
        'three cleanups throw',
        throwing(firstError),
        throwing(laterError),
        [laterError, earlierError, firstError],
        expect.objectContaining({
          message:
            '3 cleanups failed: later cleanup boom; earlier cleanup boom; first cleanup boom',
        }) as Error,
      ],
      [
        'a cleanup throws a non-Error value beside another',
        succeeding,
        throwing('plain refusal'),
        ['plain refusal', earlierError],
        combined('2 cleanups failed: plain refusal; earlier cleanup boom', 'plain refusal'),
      ],
    ])(
      'runs every cleanup, reports each error and fails the node when %s',
      async (_, firstRegistered, lastRegistered, errors, cause) => {
        const first = makeCleanup(firstRegistered);
        const middle = makeCleanup(throwing(earlierError));
        const last = makeCleanup(lastRegistered);
        const node = new CleanupNode({ id: 'worker' }, first, middle, last);
        const cleanupFailed = collectEvents(emitter, 'node_cleanup_failed');
        const log = collectLog();

        const schedulerDone = runScheduler([node], makeCtx(), options);
        node.resolve({ status: 'completed', result: {} });
        const result = await schedulerDone;

        expect([first, middle, last].map((cleanup) => cleanup.mock.calls.length)).toEqual([
          1, 1, 1,
        ]);
        expect(cleanupFailed.map((e) => e.error)).toEqual(errors);
        expect(log).toEqual([
          'started:worker',
          'cleanup_started:worker',
          ...errors.map(() => 'cleanup_failed:worker'),
          'failed:worker',
        ]);
        expect(result.success).toBe(false);
        expect(result.failure?.cause).toEqual(cause);
      }
    );

    it('merges extendState fields over a completed result in call order, so the first registered cleanup wins a shared field', async () => {
      const node = new CleanupNode(
        { id: 'worker' },
        extending({ owner: 'first registered' }),
        (extendState) => {
          extendState({ owner: 'last registered', attempts: 1 });
          extendState({ attempts: 2 });

          return Promise.resolve();
        }
      );
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      node.resolve({ status: 'completed', result: { path: '/tmp/wt', owner: 'run' } });
      const result = await schedulerDone;

      const merged = { path: '/tmp/wt', owner: 'first registered', attempts: 2 };
      expect(completed.map((e) => e.result)).toEqual([merged]);
      expect(result.nodeResults.get('worker')).toEqual(merged);
    });

    it.each<[string, (node: BaseNode, sibling: BaseNode) => BaseNode[], boolean, string[]]>([
      ['the only node left', alone, true, []],
      ['beside a running sibling', withSibling, false, ['sibling']],
      [
        'ahead of a pending dependent',
        (node): BaseNode[] => [node, new StubNode({ id: 'dependent', depends_on: ['worker'] })],
        false,
        [],
      ],
    ])(
      'records a run already cleaning up at an external abort as completed, when it is %s',
      async (_, scheduled, success, cancelledIds) => {
        const held = Promise.withResolvers<void>();
        const node = new CleanupNode({ id: 'worker' }, extending({ removed: true }, held.promise));
        const sibling = new DeferredNode({ id: 'sibling' });
        const external = new AbortController();
        const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');
        const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
        const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

        const schedulerDone = runScheduler(
          scheduled(node, sibling),
          makeCtx(),
          makeOptions({ emitter, signal: external.signal })
        );
        node.resolve({ status: 'completed', result: { own: true } });
        await vi.advanceTimersByTimeAsync(0);
        external.abort();
        sibling.resolve(completedRun);
        held.resolve();
        const result = await schedulerDone;

        const merged = { own: true, removed: true };
        expect(completed.map((e) => e.result)).toEqual([merged]);
        expect(result.nodeResults.get('worker')).toEqual(merged);
        expect(cancelled.map((e) => e.nodeId)).toEqual(cancelledIds);
        expect(started.map((e) => e.nodeId)).not.toContain('dependent');
        expect(result.success).toBe(success);
      }
    );

    it('ignores extendState once the cleanup phase has finished', async () => {
      let extendLater!: (fields: NodeResult) => void;
      const node = new CleanupNode({ id: 'worker' }, (extendState) => {
        extendLater = extendState;

        return Promise.resolve();
      });
      const dependent = new StubNode({ id: 'dependent', depends_on: ['worker'] });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      emitter.on('node_completed', () => {
        extendLater({ path: 'changed', late: true });
      });

      const schedulerDone = runScheduler([node, dependent], makeCtx(), options);
      node.resolve({ status: 'completed', result: { path: '/tmp/wt' } });
      const result = await schedulerDone;
      extendLater({ path: 'changed again' });

      const recorded = { path: '/tmp/wt' };
      expect(completed[0]!.result).toEqual(recorded);
      expect(dependent.capturedOptions[0]!.ctx.needs.get('worker')).toEqual(recorded);
      expect(result.nodeResults.get('worker')).toEqual(recorded);
    });

    it('gives a retry its own cleanups and fields after an attempt whose run failed', async () => {
      const ran: string[] = [];
      const labelled = (label: string): NodeCleanup => {
        return (extendState) => {
          ran.push(label);
          extendState({ [label]: true });

          return Promise.resolve();
        };
      };
      const node = new SequencedCleanupNode(
        { id: 'worker', retries: { max_attempts: 1 } },
        [{ status: 'failed', error: new Error('first') }, completedRun],
        (attempt) => [labelled(`${attempt}:a`), labelled(`${attempt}:b`)]
      );

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.runAllTimersAsync();
      const result = await schedulerDone;

      expect(ran).toEqual(['1:b', '1:a', '2:b', '2:a']);
      expect(result.nodeResults.get('worker')).toEqual({ '2:a': true, '2:b': true });
    });

    it('keeps a failure returned before a sibling exit, and returns only after its cleanup ends', async () => {
      const held = Promise.withResolvers<void>();
      const failer = new CleanupNode({ id: 'failer' }, () => held.promise);
      const exiter = new DeferredNode({ id: 'exiter' });

      const schedulerDone = runScheduler([failer, exiter], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      failer.resolve({ status: 'failed', error: new Error('boom') });
      await vi.advanceTimersByTimeAsync(0);
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(hasReturned()).toBe(false);

      held.resolve();
      const result = await schedulerDone;

      expect(result).toMatchObject({
        outcome: 'exited',
        success: false,
        failure: { nodeId: 'failer' },
      });
    });

    it('halts new dispatches as soon as a run fails, while its cleanup is still running', async () => {
      const held = Promise.withResolvers<void>();
      const failer = new CleanupNode({ id: 'failer' }, () => held.promise);
      const blocker = new DeferredNode({ id: 'blocker' });
      const dependent = new StubNode({ id: 'dependent', depends_on: ['blocker'] });
      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const schedulerDone = runScheduler([failer, blocker, dependent], makeCtx(), options);
      failer.resolve({ status: 'failed', error: new Error('boom') });
      await vi.advanceTimersByTimeAsync(0);
      blocker.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(0);

      expect(failed.map((e) => e.nodeId)).toEqual(['failer']);
      expect(dependent.runCount).toBe(0);

      held.resolve();
      await schedulerDone;
    });

    it('records a failing exit when the run returns, cancelling siblings during its cleanup', async () => {
      const held = Promise.withResolvers<void>();
      const exiter = new CleanupNode({ id: 'exiter' }, () => held.promise);
      const sibling = new DeferredNode({ id: 'sibling' });
      const exited: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

      const schedulerDone = runScheduler([exiter, sibling], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      stopOnAbort(sibling);
      exiter.resolve({ status: 'exited', failure: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(exited).toHaveLength(1);
      expect(sibling.capturedSignal!.aborted).toBe(true);
      expect(hasReturned()).toBe(false);

      held.resolve();
      await schedulerDone;
    });

    it('starts no dependents of a sibling that completes after a failing exit is recorded', async () => {
      const exiterHeld = Promise.withResolvers<void>();
      const siblingHeld = Promise.withResolvers<void>();
      const sibling = new CleanupNode({ id: 'sibling' }, () => siblingHeld.promise);
      const exiter = new CleanupNode({ id: 'exiter' }, () => exiterHeld.promise);
      const dependent = new StubNode({ id: 'dependent', depends_on: ['sibling'] });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      const schedulerDone = runScheduler([sibling, exiter, dependent], makeCtx(), options);
      sibling.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(0);
      exiter.resolve({ status: 'exited', failure: true });
      await vi.advanceTimersByTimeAsync(0);
      siblingHeld.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(completed.map((e) => e.nodeId)).toEqual(['sibling']);
      expect(dependent.runCount).toBe(0);

      exiterHeld.resolve();
      await schedulerDone;
    });

    const successfulControlResults: [string, NodeRunResult, string][] = [
      ['exit', { status: 'exited', failure: false }, 'exited'],
      ['break', { status: 'break' }, 'broke'],
    ];

    describe.each<[string, (node: BaseNode, sibling: BaseNode, dependent: BaseNode) => BaseNode[]]>(
      [
        ['a sibling in flight', withSibling],
        ['a pending dependent', (node, _, dependent): BaseNode[] => [node, dependent]],
      ]
    )('with %s', (_, scheduled) => {
      it.each(successfulControlResults)(
        'reports an unsuccessful %s, leaving no timer, when an external abort lands during its cleanup',
        async (_name, runResult, outcome) => {
          const held = Promise.withResolvers<void>();
          const external = new AbortController();
          const node = new CleanupNode({ id: 'worker' }, () => held.promise);
          const sibling = new DeferredNode({ id: 'sibling' });
          const dependent = new StubNode({ id: 'dependent', depends_on: ['worker'] });

          const schedulerDone = runScheduler(
            scheduled(node, sibling, dependent),
            makeCtx(),
            makeOptions({ emitter, signal: external.signal })
          );
          node.resolve(runResult);
          await vi.advanceTimersByTimeAsync(0);
          external.abort();
          sibling.resolve({ status: 'completed', result: {} });
          await vi.advanceTimersByTimeAsync(0);
          held.resolve();
          const result = await schedulerDone;

          expect(result).toMatchObject({ outcome, success: false });
          expect(result.failure).toBeUndefined();
          expect(dependent.runCount).toBe(0);
          expect(vi.getTimerCount()).toBe(0);
        }
      );
    });

    it.each(successfulControlResults)(
      'reports a successful %s when an external abort finds only its cleanup still running',
      async (_, runResult, outcome) => {
        const held = Promise.withResolvers<void>();
        const external = new AbortController();
        const node = new CleanupNode({ id: 'worker' }, () => held.promise);

        const schedulerDone = runScheduler(
          [node],
          makeCtx(),
          makeOptions({ emitter, signal: external.signal })
        );
        node.resolve(runResult);
        await vi.advanceTimersByTimeAsync(0);
        external.abort();
        held.resolve();
        const result = await schedulerDone;

        expect(result).toMatchObject({ outcome, success: true });
      }
    );

    it('records a completed run when a sibling exits during its cleanup', async () => {
      const held = Promise.withResolvers<void>();
      const node = new CleanupNode({ id: 'worker' }, extending({ removed: true }, held.promise));
      const exiter = new DeferredNode({ id: 'exiter' });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([node, exiter], makeCtx(), options);
      node.resolve({ status: 'completed', result: { path: '/tmp/wt' } });
      await vi.advanceTimersByTimeAsync(0);
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(0);
      held.resolve();
      const result = await schedulerDone;

      const merged = { path: '/tmp/wt', removed: true };
      expect(completed.map((e) => e.result)).toEqual([merged]);
      expect(cancelled).toHaveLength(0);
      expect(result.nodeResults.get('worker')).toEqual(merged);
    });

    it('records a cleanup failure when a sibling exits during the cleanup', async () => {
      const held = Promise.withResolvers<void>();
      const node = new CleanupNode({ id: 'worker' }, () => held.promise);
      const exiter = new DeferredNode({ id: 'exiter' });
      const error = new Error('cleanup boom');

      const schedulerDone = runScheduler([node, exiter], makeCtx(), options);
      node.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(0);
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(0);
      held.reject(error);
      const result = await schedulerDone;

      expect(result).toMatchObject({ outcome: 'exited', success: false });
      expect(result.failure?.cause).toBe(error);
    });

    it.each<[string, NodeRunResult, { outcome: string; exitReason?: string }, string[]]>([
      [
        'exit',
        { status: 'exited', reason: 'recorded first', failure: false },
        { outcome: 'exited', exitReason: 'recorded first' },
        ['recorded first'],
      ],
      ['break', { status: 'break' }, { outcome: 'broke' }, []],
    ])(
      'drops the exit of a cleaning node when a sibling %s is recorded first',
      async (_, siblingResult, expected, exitReasons) => {
        const held = Promise.withResolvers<void>();
        const node = new CleanupNode({ id: 'worker' }, () => held.promise);
        const sibling = new DeferredNode({ id: 'sibling' });
        const exited: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

        const schedulerDone = runScheduler([node, sibling], makeCtx(), options);
        node.resolve({ status: 'exited', reason: 'held', failure: false });
        await vi.advanceTimersByTimeAsync(0);
        sibling.resolve(siblingResult);
        await vi.advanceTimersByTimeAsync(0);
        held.resolve();
        const result = await schedulerDone;

        expect(result).toMatchObject(expected);
        expect(exited.map((e) => e.reason)).toEqual(exitReasons);
      }
    );

    it.each(successfulControlResults)(
      'cleans up a second %s returned at the same instant as an exit, and records it cancelled',
      async (_, runResult) => {
        const winner = new DeferredNode({ id: 'winner' });
        const cleanup = makeCleanup();
        const loser = new CleanupNode({ id: 'loser' }, cleanup);
        const log = collectLog();

        const schedulerDone = runScheduler([winner, loser], makeCtx(), options);
        winner.resolve({ status: 'exited', reason: 'first', failure: false });
        loser.resolve(runResult);
        const result = await schedulerDone;

        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(log.filter((entry) => entry.endsWith(':loser'))).toEqual([
          'started:loser',
          'cleanup_started:loser',
          'cleanup_completed:loser',
          'cancelled:loser',
        ]);
        expect(result).toMatchObject({ outcome: 'exited', success: true, exitReason: 'first' });
      }
    );

    it.each<[string, NodeRunResult]>([
      ['a completed run', completedRun],
      ['an exit', { status: 'exited', failure: false }],
      ['a break', { status: 'break' }],
      ['a failure', { status: 'failed', error: new Error('own failure') }],
    ])(
      'discards %s returned after an external abort, and still cleans the node up',
      async (_, runResult) => {
        const external = new AbortController();
        const extend = makeCleanup(extending({ removed: true }));
        const node = new CleanupNode({ id: 'worker' }, extend, throwing(new Error('cleanup boom')));
        const log = collectLog();

        const schedulerDone = runScheduler(
          [node],
          makeCtx(),
          makeOptions({ emitter, signal: external.signal })
        );
        external.abort();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(log).toEqual(['started:worker', 'cancelled:worker']);

        node.resolve(runResult);
        const result = await schedulerDone;

        expect(extend).toHaveBeenCalledTimes(1);
        expect(log).toEqual([
          'started:worker',
          'cancelled:worker',
          'cleanup_started:worker',
          'cleanup_failed:worker',
        ]);
        expect(result).toMatchObject({ outcome: 'completed', success: false });
        expect(result.failure).toBeUndefined();
        expect(result.nodeResults.has('worker')).toBe(false);
      }
    );

    it('finishes before the node is reported completed or a dependent starts', async () => {
      const held = Promise.withResolvers<void>();
      const node = new CleanupNode({ id: 'worker' }, () => held.promise);
      const dependent = new StubNode({ id: 'dependent', depends_on: ['worker'] });
      const log = collectLog();

      const schedulerDone = runScheduler([node, dependent], makeCtx(), options);
      node.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(log).toEqual(['started:worker', 'cleanup_started:worker']);

      held.resolve();
      await schedulerDone;

      expect(log).toEqual([
        'started:worker',
        'cleanup_started:worker',
        'cleanup_completed:worker',
        'completed:worker',
        'started:dependent',
        'completed:dependent',
      ]);
    });

    it.each<[string, (node: DeferredNode) => void, string]>([
      [
        'returned a failure',
        (node): void => {
          node.resolve({ status: 'failed', error: new Error('own failure') });
        },
        'failed:worker',
      ],
      [
        'threw',
        (node): void => {
          node.reject(new Error('thrown'));
        },
        'failed:worker',
      ],
      [
        'returned a failing exit',
        (node): void => {
          node.resolve({ status: 'exited', failure: true });
        },
        'workflow_exited',
      ],
    ])('records a run that %s before starting its cleanup', async (_, stop, recorded) => {
      const cleanup = makeCleanup();
      const node = new CleanupNode({ id: 'worker' }, cleanup);
      const log = collectLog();

      const schedulerDone = runScheduler([node], makeCtx(), options);
      stop(node);
      await schedulerDone;

      expect(log).toEqual([
        'started:worker',
        recorded,
        'cleanup_started:worker',
        'cleanup_completed:worker',
      ]);
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('starts the drain grace period while a failing exit is still cleaning up', async () => {
      const held = Promise.withResolvers<void>();
      const exiter = new CleanupNode({ id: 'exiter' }, () => held.promise);
      const cleanup = makeCleanup();
      const stuck = new CleanupNode({ id: 'stuck' }, cleanup);

      const schedulerDone = runScheduler([exiter, stuck], makeCtx(), options);
      exiter.resolve({ status: 'exited', failure: true });
      await vi.advanceTimersByTimeAsync(60_000);
      held.resolve();

      await vi.advanceTimersByTimeAsync(GRACE_MS - 60_000 - 1);
      expect(cleanup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
      await schedulerDone;
    });

    it('does not restart the grace period when a cleaning exit settles after an external abort', async () => {
      const external = new AbortController();
      const held = Promise.withResolvers<void>();
      const exiter = new CleanupNode({ id: 'exiter' }, () => held.promise);
      const cleanup = makeCleanup();
      const stuck = new CleanupNode({ id: 'stuck' }, cleanup);

      const schedulerDone = runScheduler(
        [exiter, stuck],
        makeCtx(),
        makeOptions({ emitter, signal: external.signal })
      );
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(0);
      external.abort();
      await vi.advanceTimersByTimeAsync(60_000);
      held.resolve();

      await vi.advanceTimersByTimeAsync(GRACE_MS - 60_000 - 1);
      expect(cleanup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
      await schedulerDone;
    });

    it.each<[string, number]>([
      ['before its timeout fires', 0],
      ['while its timed-out run is stopping', 1000],
    ])(
      'cancels a node with a retry left when an external abort lands %s',
      async (_, abortAfterMs) => {
        const external = new AbortController();
        const node = new CleanupNode(
          { id: 'worker', timeout: 1000, retries: { max_attempts: 1 } },
          makeCleanup()
        );
        const runSpy = vi.spyOn(node, 'run');
        const log = collectLog();

        const schedulerDone = runScheduler(
          [node],
          makeCtx(),
          makeOptions({ emitter, signal: external.signal })
        );
        await vi.advanceTimersByTimeAsync(abortAfterMs);
        external.abort();
        await vi.advanceTimersByTimeAsync(1000);
        expect(log).toEqual(['started:worker', 'cancelled:worker']);

        node.resolve(completedRun);
        const result = await schedulerDone;

        expect(runSpy).toHaveBeenCalledTimes(1);
        expect(log).toEqual([
          'started:worker',
          'cancelled:worker',
          'cleanup_started:worker',
          'cleanup_completed:worker',
        ]);
        expect(result.success).toBe(false);
        expect(result.failure).toBeUndefined();
      }
    );

    it('emits cleanup events after node_failed when the final attempt times out', async () => {
      const node = new CleanupNode({ id: 'worker', timeout: 1000 }, makeCleanup());
      const log = collectLog();

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(1000);
      expect(log).toEqual(['started:worker', 'failed:worker']);

      node.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;

      expect(log).toEqual([
        'started:worker',
        'failed:worker',
        'cleanup_started:worker',
        'cleanup_completed:worker',
      ]);
      expect(result.failure?.cause).toMatchObject({ code: 'ENGINE_NODE_TIMEOUT' });
    });

    it.each<[string, NodeRunResult]>([
      ['completes', { status: 'completed', result: {} }],
      ['exits without failure', { status: 'exited', failure: false }],
      ['breaks', { status: 'break' }],
    ])(
      'fails a node whose run %s when its cleanup throws, without retrying',
      async (_, runResult) => {
        const error = new Error('cleanup boom');
        const node = new CleanupNode(
          { id: 'worker', retries: { max_attempts: 2 } },
          (extendState) => {
            extendState({ removed: true });

            return Promise.reject(error);
          }
        );
        const runSpy = vi.spyOn(node, 'run');
        const log = collectLog();
        const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');
        const exited: WorkflowExitedEvent[] = collectEvents(emitter, 'workflow_exited');

        const schedulerDone = runScheduler([node], makeCtx(), options);
        node.resolve(runResult);
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
        const result = await schedulerDone;

        expect(runSpy).toHaveBeenCalledTimes(1);
        expect(failed.map((e) => e.error)).toEqual([result.failure]);
        expect(result).toMatchObject({ outcome: 'completed', success: false });
        expect(result.failure?.cause).toBe(error);
        expect(result.nodeResults.has('worker')).toBe(false);
        expect(exited).toHaveLength(0);
        expect(log).toEqual([
          'started:worker',
          'cleanup_started:worker',
          'cleanup_failed:worker',
          'failed:worker',
        ]);
      }
    );

    const runError = new Error('own failure');

    it.each<[string, (node: DeferredNode) => void]>([
      [
        'returned a failure',
        (node): void => {
          node.resolve({ status: 'failed', error: runError });
        },
      ],
      [
        'threw',
        (node): void => {
          node.reject(runError);
        },
      ],
    ])('keeps the error of a run that %s when its cleanup also throws', async (_, stop) => {
      const node = new CleanupNode({ id: 'worker' }, throwing(new Error('cleanup boom')));
      const cleanupFailed = collectEvents(emitter, 'node_cleanup_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      stop(node);
      const result = await schedulerDone;

      expect(result.failure?.cause).toBe(runError);
      expect(cleanupFailed).toHaveLength(1);
    });

    it('lets a failing exit stand when its cleanup throws', async () => {
      const node = new CleanupNode({ id: 'worker' }, throwing(new Error('cleanup boom')));

      const schedulerDone = runScheduler([node], makeCtx(), options);
      node.resolve({ status: 'exited', reason: 'gave up', failure: true });
      const result = await schedulerDone;

      expect(result).toMatchObject({ outcome: 'exited', success: false, exitReason: 'gave up' });
      expect(result.failure).toBeUndefined();
    });

    it('finishes each attempt cleanup before retrying', async () => {
      const held = Promise.withResolvers<void>();
      const cleanup = makeCleanup(() => held.promise);
      const node = new SequencedCleanupNode(
        { id: 'worker', retries: { max_attempts: 1 } },
        [
          { status: 'failed', error: new Error('first') },
          { status: 'completed', result: {} },
        ],
        () => [cleanup]
      );

      const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(node.runCount).toBe(1);
      expect(failed).toHaveLength(0);

      held.resolve();
      await vi.runAllTimersAsync();
      const result = await schedulerDone;

      expect(node.runCount).toBe(2);
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(true);
    });

    it('cancels a node at an external abort during the cleanup of a failed attempt, without retrying', async () => {
      const held = Promise.withResolvers<void>();
      const external = new AbortController();
      const node = new SequencedCleanupNode(
        { id: 'worker', retries: { max_attempts: 1 } },
        [{ status: 'failed', error: new Error('own failure') }],
        () => [makeCleanup(() => held.promise)]
      );
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler(
        [node],
        makeCtx(),
        makeOptions({ emitter, signal: external.signal })
      );
      await vi.advanceTimersByTimeAsync(0);
      external.abort();
      expect(cancelled.map((e) => e.nodeId)).toEqual(['worker']);

      held.resolve();
      const result = await schedulerDone;

      expect(node.runCount).toBe(1);
      expect(result.success).toBe(false);
    });

    it('finishes a timed-out attempt cleanup before retrying', async () => {
      const held = Promise.withResolvers<void>();
      const node = new CleanupNode(
        { id: 'worker', timeout: 1000, retries: { max_attempts: 1 } },
        () => held.promise
      );
      const runSpy = vi.spyOn(node, 'run');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      stopOnAbort(node);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runSpy).toHaveBeenCalledTimes(1);

      held.resolve();
      await vi.runAllTimersAsync();
      await schedulerDone;

      expect(runSpy).toHaveBeenCalledTimes(2);
    });

    it('accepts a registration from a timed-out run that has not stopped yet', async () => {
      const node = new CleanupNode({ id: 'worker', timeout: 1000 });
      const cleanup = makeCleanup();

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(2000);
      node.register(cleanup);
      node.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(result.failure?.cause).toMatchObject({ code: 'ENGINE_NODE_TIMEOUT' });
    });

    it('throws on a registration made once the attempt cleanup has begun', async () => {
      const late = makeCleanup();
      const earlier = makeCleanup();
      const node: CleanupNode = new CleanupNode({ id: 'worker' }, earlier, () => {
        node.register(late);

        return Promise.resolve();
      });
      const cleanupFailed = collectEvents(emitter, 'node_cleanup_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      node.resolve({ status: 'completed', result: {} });
      await schedulerDone;

      expect(cleanupFailed.map((e) => e.error)).toEqual([lateRegistration]);
      expect(() => {
        node.register(late);
      }).toThrow(lateRegistration);
      expect(earlier).toHaveBeenCalledTimes(1);
      expect(late).not.toHaveBeenCalled();
    });

    it.each<
      [
        string,
        (cleanup: NodeCleanup) => NodeCleanup[],
        number,
        (node: CleanupNode) => void,
        'node_completed' | 'node_failed',
      ]
    >([
      [
        'completed with nothing registered',
        (): NodeCleanup[] => [],
        0,
        (node): void => {
          node.resolve({ status: 'completed', result: {} });
        },
        'node_completed',
      ],
      [
        'failed with a cleanup registered',
        (cleanup): NodeCleanup[] => [cleanup],
        1,
        (node): void => {
          node.resolve({ status: 'failed', error: new Error('own failure') });
        },
        'node_failed',
      ],
      [
        'times out and stops on abort',
        (): NodeCleanup[] => [],
        0,
        (node): void => {
          stopOnAbort(node);
        },
        'node_failed',
      ],
    ])(
      'throws on a registration made after a run that %s returns',
      async (_, registered, calls, drive, event) => {
        const existing = makeCleanup();
        const node = new CleanupNode({ id: 'worker', timeout: 1000 }, ...registered(existing));
        const late = makeCleanup();
        const onListenerError = vi.fn();
        const reporting = createEngineEmitter(onListenerError);
        reporting.on(event, () => {
          node.register(late);
        });

        const schedulerDone = runScheduler([node], makeCtx(), makeOptions({ emitter: reporting }));
        drive(node);
        await vi.advanceTimersByTimeAsync(1000);
        await schedulerDone;

        expect(onListenerError.mock.calls).toEqual([[lateRegistration]]);
        expect(existing).toHaveBeenCalledTimes(calls);
        expect(late).not.toHaveBeenCalled();
      }
    );

    it.each<[string, NodeRunResult, string]>([
      ['exit', { status: 'exited', failure: false }, 'exited'],
      ['break', { status: 'break' }, 'broke'],
    ])(
      'keeps the %s of a run whose cleanup succeeds, without starting dependents',
      async (_, runResult, outcome) => {
        const held = Promise.withResolvers<void>();
        const node = new CleanupNode({ id: 'worker' }, () => held.promise);
        const dependent = new StubNode({ id: 'dependent', depends_on: ['worker'] });

        const schedulerDone = runScheduler([node, dependent], makeCtx(), options);
        node.resolve(runResult);
        await vi.advanceTimersByTimeAsync(0);
        held.resolve();
        const result = await schedulerDone;

        expect(result.outcome).toBe(outcome);
        expect(dependent.runCount).toBe(0);
      }
    );

    it('records the retry of a failed run whose cleanup also threw', async () => {
      const cleanup = vi
        .fn<NodeCleanup>()
        .mockRejectedValueOnce(new Error('cleanup boom'))
        .mockResolvedValue();
      const node = new SequencedCleanupNode(
        { id: 'worker', retries: { max_attempts: 1 } },
        [
          { status: 'failed', error: new Error('own failure') },
          { status: 'completed', result: { attempt: 2 } },
        ],
        () => [cleanup]
      );

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.runAllTimersAsync();
      const result = await schedulerDone;

      expect(node.runCount).toBe(2);
      expect(result.success).toBe(true);
      expect(result.nodeResults.get('worker')).toEqual({ attempt: 2 });
    });

    it('still retries a timed-out attempt when its cleanup also throws', async () => {
      const node = new CleanupNode(
        { id: 'worker', timeout: 1000, retries: { max_attempts: 1 } },
        throwing(new Error('cleanup boom'))
      );
      const runSpy = vi.spyOn(node, 'run');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      stopOnAbort(node);
      await vi.runAllTimersAsync();
      await schedulerDone;

      expect(runSpy).toHaveBeenCalledTimes(2);
    });

    it('runs a failed attempt cleanup once when a sibling exits during the backoff', async () => {
      const cleanup = makeCleanup();
      const node = new SequencedCleanupNode(
        { id: 'worker', retries: { max_attempts: 1 } },
        [{ status: 'failed', error: new Error('own failure') }],
        () => [cleanup]
      );
      const exiter = new DeferredNode({ id: 'exiter' });
      const log = collectLog();

      const schedulerDone = runScheduler([node, exiter], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(0);
      exiter.resolve({ status: 'exited', failure: false });
      await schedulerDone;

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(log.filter((e) => e.startsWith('cleanup_'))).toEqual([
        'cleanup_started:worker',
        'cleanup_completed:worker',
      ]);
    });

    it('throws on a registration from an abandoned run that registered nothing', async () => {
      const node = new CleanupNode({ id: 'stuck', timeout: 1000 });

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(1000 + GRACE_MS);
      await schedulerDone;

      expect(() => {
        node.register(makeCleanup());
      }).toThrow(lateRegistration);
    });

    it.each<[string, number]>([
      ['no retries', 0],
      ['retries left', 2],
    ])(
      'records a timed-out run that never stops before cleaning it up, without retrying, with %s',
      async (_, maxAttempts) => {
        const held = Promise.withResolvers<void>();
        const node = new CleanupNode(
          { id: 'worker', timeout: 1000, retries: { max_attempts: maxAttempts } },
          () => held.promise
        );
        const runSpy = vi.spyOn(node, 'run');
        const log = collectLog();

        const schedulerDone = runScheduler([node], makeCtx(), options);
        await vi.advanceTimersByTimeAsync(1000 + GRACE_MS);
        expect(log).toEqual(['started:worker', 'failed:worker', 'cleanup_started:worker']);

        held.resolve();
        await vi.runAllTimersAsync();
        const result = await schedulerDone;

        expect(runSpy).toHaveBeenCalledTimes(1);
        expect(log).toEqual([
          'started:worker',
          'failed:worker',
          'cleanup_started:worker',
          'cleanup_completed:worker',
        ]);
        expect(result.failure?.cause).toMatchObject({ code: 'ENGINE_NODE_TIMEOUT' });
      }
    );

    it('does not cut short the cleanup of a returned run when the drain grace period expires', async () => {
      const held = Promise.withResolvers<void>();
      const node = new CleanupNode({ id: 'worker' }, extending({ removed: true }, held.promise));
      const exiter = new DeferredNode({ id: 'exiter' });
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');

      const schedulerDone = runScheduler([node, exiter], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      node.resolve({ status: 'completed', result: {} });
      await vi.advanceTimersByTimeAsync(0);
      exiter.resolve({ status: 'exited', failure: false });
      await vi.advanceTimersByTimeAsync(GRACE_MS + 60_000);

      expect(hasReturned()).toBe(false);
      expect(completed).toHaveLength(0);

      held.resolve();
      await schedulerDone;

      expect(completed.map((e) => e.result)).toEqual([{ removed: true }]);
    });

    it('waits for a cleanup that takes longer than five minutes', async () => {
      const held = Promise.withResolvers<void>();
      const node = new CleanupNode(
        { id: 'worker', timeout: 1000 },
        extending({ removed: true }, held.promise)
      );
      const completed: NodeCompletedEvent[] = collectEvents(emitter, 'node_completed');
      const cleanupFailed = collectEvents(emitter, 'node_cleanup_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      node.resolve({ status: 'completed', result: { path: '/tmp/wt' } });
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

      expect(hasReturned()).toBe(false);
      expect(cleanupFailed).toHaveLength(0);
      expect(completed).toHaveLength(0);

      held.resolve();
      const result = await schedulerDone;

      const merged = { path: '/tmp/wt', removed: true };
      expect(completed.map((e) => e.result)).toEqual([merged]);
      expect(result.nodeResults.get('worker')).toEqual(merged);
      expect(result.success).toBe(true);
    });

    const successLog = [
      'started:worker',
      'cleanup_started:worker',
      'cleanup_completed:worker',
      'completed:worker',
    ];

    it.each<[keyof EngineEventMap, NodeRunResult, NodeCleanup, boolean, string[]]>([
      ['node_started', completedRun, succeeding, true, successLog],
      ['node_completed', completedRun, succeeding, true, successLog],
      [
        'node_failed',
        { status: 'failed', error: new Error('own failure') },
        succeeding,
        false,
        ['started:worker', 'failed:worker', 'cleanup_started:worker', 'cleanup_completed:worker'],
      ],
      [
        'node_cleanup_failed',
        completedRun,
        throwing(new Error('cleanup boom')),
        false,
        ['started:worker', 'cleanup_started:worker', 'cleanup_failed:worker', 'failed:worker'],
      ],
    ])(
      'keeps the outcome and delivers every event when a %s listener throws',
      async (event, runResult, cleanup, success, expectedLog) => {
        emitter.on(event, () => {
          throw new Error('listener boom');
        });
        const log = collectLog();
        const node = new CleanupNode({ id: 'worker' }, cleanup);

        const schedulerDone = runScheduler([node], makeCtx(), options);
        node.resolve(runResult);
        const result = await schedulerDone;

        expect(result.success).toBe(success);
        expect(log).toEqual(expectedLog);
      }
    );

    it('identifies the node by id and display name when reporting a failed cleanup', async () => {
      const error = new Error('cleanup boom');
      const node = new CleanupNode({ id: 'worker', name: 'Worker Step' }, throwing(error));
      const cleanupFailed = collectEvents(emitter, 'node_cleanup_failed');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      node.resolve({ status: 'completed', result: {} });
      await schedulerDone;

      expect(cleanupFailed).toEqual([{ nodeId: 'worker', nodeName: 'Worker Step', error }]);
    });

    it('emits no cleanup events for a node that registers nothing', async () => {
      const log = collectLog();

      await runScheduler([new StubNode({ id: 'plain' })], makeCtx(), options);

      expect(log).toEqual(['started:plain', 'completed:plain']);
    });
    describe('across nested schedulers', () => {
      const heldCleanup = (): { cleanup: Mock<NodeCleanup>; release: () => void } => {
        const held = Promise.withResolvers<void>();

        return { cleanup: makeCleanup(() => held.promise), release: held.resolve };
      };

      const cleanupOrder = (log: string[]): string[] =>
        log.filter((entry) => entry.startsWith('cleanup_') || entry === 'returned');

      const exit = (node: DeferredNode): void => {
        node.resolve({ status: 'exited', failure: false });
      };

      interface Trigger {
        data: BaseNodeData;
        // How long until the composite node's run is aborted.
        abortAfterMs: number;
        siblings: (sibling: DeferredNode) => BaseNode[];
        abort: (sibling: DeferredNode, external: AbortController) => void;
        success: boolean;
      }

      const triggers: [string, Trigger][] = [
        [
          'a sibling exit',
          {
            data: { id: 'composite' },
            abortAfterMs: 0,
            siblings: (sibling): BaseNode[] => [sibling],
            abort: exit,
            success: true,
          },
        ],
        [
          'an external abort',
          {
            data: { id: 'composite' },
            abortAfterMs: 0,
            siblings: (): BaseNode[] => [],
            abort: (_, external): void => {
              external.abort();
            },
            success: false,
          },
        ],
        [
          'the composite node timing out',
          {
            data: { id: 'composite', timeout: 1000 },
            abortAfterMs: 1000,
            siblings: (): BaseNode[] => [],
            abort: (): void => undefined,
            success: false,
          },
        ],
      ];

      it.each(triggers)(
        'waits for a running body cleanup past the grace period, then cleans up the composite, after %s',
        async (_, { data, abortAfterMs, siblings, abort, success }) => {
          const external = new AbortController();
          const body = heldCleanup();
          const own = makeCleanup();
          const leaf = new CleanupNode({ id: 'body' }, body.cleanup);
          const composite = new CompositeNode(data, [leaf], own);
          const sibling = new DeferredNode({ id: 'sibling' });
          const log = collectLog();

          const schedulerDone = runScheduler([composite, ...siblings(sibling)], makeCtx(), {
            ...options,
            signal: external.signal,
          });
          void schedulerDone.then(() => log.push('returned'));
          leaf.resolve({ status: 'completed', result: {} });
          await vi.advanceTimersByTimeAsync(0);
          expect(body.cleanup).toHaveBeenCalledTimes(1);
          abort(sibling, external);
          await vi.advanceTimersByTimeAsync(abortAfterMs + GRACE_MS + 60_000);

          expect(own).not.toHaveBeenCalled();
          expect(log).not.toContain('returned');

          body.release();
          await expect(schedulerDone).resolves.toMatchObject({ success });

          expect(log.filter((entry) => /^(cleanup_|completed:body|returned)/.test(entry))).toEqual([
            'cleanup_started:body',
            'cleanup_completed:body',
            'completed:body',
            'cleanup_started:composite',
            'cleanup_completed:composite',
            'returned',
          ]);
        }
      );

      it.each(triggers)(
        'runs cleanups from the innermost outwards through two levels of runs that ignore the abort, after %s',
        async (_, { data, abortAfterMs, siblings, abort, success }) => {
          const external = new AbortController();
          const leaf = heldCleanup();
          const middle = heldCleanup();
          const outer = makeCleanup();
          const inner = new CompositeNode(
            { id: 'middle' },
            [new CleanupNode({ id: 'leaf' }, leaf.cleanup)],
            middle.cleanup
          );
          const node = new CompositeNode(data, [inner], outer);
          const sibling = new DeferredNode({ id: 'sibling' });
          const log = collectLog();

          const schedulerDone = runScheduler([node, ...siblings(sibling)], makeCtx(), {
            ...options,
            signal: external.signal,
          });
          void schedulerDone.then(() => log.push('returned'));
          abort(sibling, external);
          await vi.advanceTimersByTimeAsync(abortAfterMs + GRACE_MS);
          expect(leaf.cleanup).toHaveBeenCalledTimes(1);
          expect(middle.cleanup).not.toHaveBeenCalled();

          leaf.release();
          await vi.advanceTimersByTimeAsync(0);
          expect(middle.cleanup).toHaveBeenCalledTimes(1);
          expect(outer).not.toHaveBeenCalled();
          expect(log).not.toContain('returned');

          middle.release();
          await expect(schedulerDone).resolves.toMatchObject({ success });

          expect(cleanupOrder(log)).toEqual([
            'cleanup_started:leaf',
            'cleanup_completed:leaf',
            'cleanup_started:middle',
            'cleanup_completed:middle',
            'cleanup_started:composite',
            'cleanup_completed:composite',
            'returned',
          ]);
        }
      );

      it('waits for a body cleanup of a composite node that registered none', async () => {
        const body = heldCleanup();
        const leaf = new CleanupNode({ id: 'body' }, body.cleanup);
        const composite = new CompositeNode({ id: 'composite' }, [leaf]);
        const sibling = new DeferredNode({ id: 'sibling' });

        const schedulerDone = runScheduler([composite, sibling], makeCtx(), options);
        const hasReturned = trackSettled(schedulerDone);
        leaf.resolve({ status: 'completed', result: {} });
        await vi.advanceTimersByTimeAsync(0);
        exit(sibling);
        await vi.advanceTimersByTimeAsync(GRACE_MS + 60_000);

        expect(hasReturned()).toBe(false);
        body.release();
        await expect(schedulerDone).resolves.toMatchObject({ success: true });
      });

      it('fails the composite node, without hanging, when its body scheduler throws', async () => {
        const stuck = new StubNode({ id: 'stuck', depends_on: ['missing'] });
        const composite = new CompositeNode({ id: 'composite' }, [stuck]);

        const schedulerDone = runScheduler([composite], makeCtx(), options);
        const hasReturned = trackSettled(schedulerDone);
        await vi.advanceTimersByTimeAsync(0);

        expect(hasReturned()).toBe(true);
        const result = await schedulerDone;
        expect(result.failure?.nodeId).toBe('composite');
        expect(result.failure?.cause).toMatchObject({
          message: expect.stringContaining('deadlocked') as string,
        });
      });

      it('waits for a scheduler registered while the attempt is already waiting for another', async () => {
        const early = Promise.withResolvers<void>();
        const late = Promise.withResolvers<void>();
        let register!: NodeRunOptions['registerScheduler'];
        let registerCleanup!: NodeRunOptions['registerCleanup'];
        const own = makeCleanup();
        const node = new (class extends BaseNode {
          public override run(runOptions: NodeRunOptions): Promise<NodeRunResult> {
            register = runOptions.registerScheduler;
            ({ registerCleanup } = runOptions);
            registerCleanup(own);
            register(early.promise);

            return new Promise(() => undefined);
          }
        })({ id: 'worker' });
        const sibling = new DeferredNode({ id: 'sibling' });

        const schedulerDone = runScheduler([node, sibling], makeCtx(), options);
        const hasReturned = trackSettled(schedulerDone);
        exit(sibling);
        await vi.advanceTimersByTimeAsync(GRACE_MS);

        expect(() => {
          registerCleanup(makeCleanup());
        }).toThrow(lateRegistration);
        register(late.promise);
        early.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(own).not.toHaveBeenCalled();
        expect(hasReturned()).toBe(false);

        late.resolve();
        await schedulerDone;

        expect(own).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('external abort', () => {
    const GRACE_MS = 5 * 60 * 1000;
    let external: AbortController;

    beforeEach(() => {
      vi.useFakeTimers();
      external = new AbortController();
      options = makeOptions({ emitter, signal: external.signal });
    });

    it('cancels every in-flight node as the signal aborts, before any of them settles', () => {
      const nodeA = new DeferredNode({ id: 'nodeA' });
      const nodeB = new DeferredNode({ id: 'nodeB' });
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      void runScheduler([nodeA, nodeB], makeCtx(), options);
      external.abort();

      expect(cancelled.map((e) => e.nodeId)).toEqual(['nodeA', 'nodeB']);
      expect(nodeA.capturedSignal!.aborted).toBe(true);
      expect(nodeB.capturedSignal!.aborted).toBe(true);
    });

    it("abandons a run that ignores the abort on time while a sibling's cleanup is still running", async () => {
      const held = Promise.withResolvers<void>();
      const stuckCleanup = vi.fn<NodeCleanup>().mockResolvedValue();
      const stuck = new CleanupNode({ id: 'stuck' }, stuckCleanup);
      const slowToClean = new CleanupNode({ id: 'slow_to_clean' }, () => held.promise);

      const schedulerDone = runScheduler([stuck, slowToClean], makeCtx(), options);
      const hasReturned = trackSettled(schedulerDone);
      stopOnAbort(slowToClean);
      external.abort();

      await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
      expect(stuckCleanup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stuckCleanup).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(hasReturned()).toBe(false);

      held.resolve();
      await schedulerDone;
    });

    it.each<[string, BaseNodeData]>([
      ['with no timeout', { id: 'stuck' }],
      ['whose timeout fires during the grace period', { id: 'stuck', timeout: 1000 }],
    ])(
      'returns unsuccessfully once a lone node ignoring the abort is abandoned and cleaned up, %s',
      async (_, data) => {
        const held = Promise.withResolvers<void>();
        const cleanup = vi.fn<NodeCleanup>(() => held.promise);
        const node = new CleanupNode(data, cleanup);
        const dependent = new StubNode({ id: 'dependent', depends_on: ['stuck'] });
        const failed: NodeFailedEvent[] = collectEvents(emitter, 'node_failed');

        const schedulerDone = runScheduler([node, dependent], makeCtx(), options);
        const hasReturned = trackSettled(schedulerDone);
        external.abort();

        await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
        expect(cleanup).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(hasReturned()).toBe(false);

        held.resolve();
        const result = await schedulerDone;

        expect(result).toMatchObject({ outcome: 'completed', success: false });
        expect(result.failure).toBeUndefined();
        expect(failed).toHaveLength(0);
        expect(dependent.runCount).toBe(0);
      }
    );

    it.each<[string, BaseNode[], boolean]>([
      ['with nodes to run', [new StubNode({ id: 'nodeA' })], false],
      ['with an empty node list', [], true],
    ])('runs nothing when the signal is already aborted %s', async (_, nodes, success) => {
      const started: NodeStartedEvent[] = collectEvents(emitter, 'node_started');
      external.abort();

      const result = await runScheduler(nodes, makeCtx(), options);

      expect(started).toHaveLength(0);
      expect(result).toMatchObject({ outcome: 'completed', success });
      expect(result.failure).toBeUndefined();
    });

    it('is unsuccessful when the abort lands with only pending nodes left', async () => {
      const first = new StubNode({ id: 'first' });
      const second = new StubNode({ id: 'second', depends_on: ['first'] });
      emitter.on('node_completed', () => {
        external.abort();
      });

      const result = await runScheduler([first, second], makeCtx(), options);

      expect(second.runCount).toBe(0);
      expect(result.success).toBe(false);
      expect(result.failure).toBeUndefined();
    });

    it('cancels a node backing off before a retry, and returns without waiting out the delay', async () => {
      const node = new SequencedNode({ id: 'flaky', retries: { max_attempts: 1 } }, [
        { status: 'failed', error: new Error('own failure') },
      ]);
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      const schedulerDone = runScheduler([node], makeCtx(), options);
      await vi.advanceTimersByTimeAsync(0);
      external.abort();
      const result = await schedulerDone;

      expect(cancelled.map((e) => e.nodeId)).toEqual(['flaky']);
      expect(node.runCount).toBe(1);
      expect(result.success).toBe(false);
      expect(result.failure).toBeUndefined();
    });

    it.each<[string, NodeRunResult, string]>([
      ['exit', { status: 'exited', failure: false }, 'exited'],
      ['break', { status: 'break' }, 'broke'],
    ])('keeps a successful %s recorded before the abort', async (_, runResult, outcome) => {
      const stopper = new DeferredNode({ id: 'stopper' });
      const stuck = new DeferredNode({ id: 'stuck' });
      const dependent = new StubNode({ id: 'dependent', depends_on: ['stuck'] });

      const schedulerDone = runScheduler([stopper, stuck, dependent], makeCtx(), options);
      stopper.resolve(runResult);
      await vi.advanceTimersByTimeAsync(0);
      external.abort();
      stuck.resolve({ status: 'completed', result: {} });
      const result = await schedulerDone;

      expect(result).toMatchObject({ outcome, success: true });
      expect(dependent.runCount).toBe(0);
    });

    it.each<[string, () => BaseNode[], (run: Promise<unknown>) => Promise<void>]>([
      [
        'returns',
        (): BaseNode[] => [new StubNode({ id: 'nodeA' })],
        (run): Promise<void> => expect(run).resolves.toMatchObject({ success: true }),
      ],
      [
        'throws with a node in flight',
        (): BaseNode[] => {
          const broken = new StubNode({ id: 'broken' });
          vi.spyOn(broken, 'getDependencies').mockImplementation(() => {
            throw new Error('broken node');
          });

          return [new DeferredNode({ id: 'nodeA' }), broken];
        },
        (run): Promise<void> => expect(run).rejects.toThrow('broken node'),
      ],
    ])('ignores an abort after the scheduler %s', async (_, makeNodes, settles) => {
      const cancelled: NodeCancelledEvent[] = collectEvents(emitter, 'node_cancelled');

      await settles(runScheduler(makeNodes(), makeCtx(), options));
      external.abort();

      expect(cancelled).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('deadlock detection', () => {
    it('rejects with EngineError code ENGINE_SCHEDULER_DEADLOCK when two nodes depend on each other', async () => {
      const nodeA = new StubNode({ id: 'nodeA', depends_on: ['nodeB'] });
      const nodeB = new StubNode({ id: 'nodeB', depends_on: ['nodeA'] });

      await expect(runScheduler([nodeA, nodeB], makeCtx(), options)).rejects.toSatisfy(
        (err: unknown) => err instanceof EngineError && err.code === 'ENGINE_SCHEDULER_DEADLOCK'
      );
    });

    it('includes the pending node count in the deadlock error message', async () => {
      const nodeA = new StubNode({ id: 'nodeA', depends_on: ['nodeB'] });
      const nodeB = new StubNode({ id: 'nodeB', depends_on: ['nodeA'] });

      await expect(runScheduler([nodeA, nodeB], makeCtx(), options)).rejects.toThrow('2');
    });
  });
});
