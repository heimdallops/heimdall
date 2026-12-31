import '../../../../../src/core/engine/nodes/bash.ts';
import '../../../../../src/core/engine/nodes/break.ts';
import '../../../../../src/core/engine/nodes/exit.ts';
import '../../../../../src/core/engine/nodes/switch.ts';

import { describe, expect, it, vi } from 'vitest';

import { validateNodeIds } from '../../../../../src/core/engine/dag-utils.ts';
import type { NodeResult, TryCaughtEvent } from '../../../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../../../src/core/engine/emitter.ts';
import { EngineError, NodeError } from '../../../../../src/core/engine/errors.ts';
import type {
  BaseNodeData,
  CatchScopeEntry,
  ExecutionContext,
  NodeCleanup,
  NodeRunOptions,
  NodeRunResult,
  PlatformRuntime,
} from '../../../../../src/core/engine/nodes/base.ts';
import { BaseNode } from '../../../../../src/core/engine/nodes/base.ts';
import { BreakNode } from '../../../../../src/core/engine/nodes/break.ts';
import { TryNode } from '../../../../../src/core/engine/nodes/try.ts';
import { PlatformError } from '../../../../../src/core/platform/index.ts';

const makeCtx = (overrides: Partial<ExecutionContext> = {}): ExecutionContext => ({
  inputs: {},
  vars: {},
  needs: new Map(),
  cwd: '/tmp/work',
  heimdall: { run_cwd: '/tmp/work', session_dir: '/tmp/session' },
  scopes: new Map(),
  ...overrides,
});

type Handler = (options: NodeRunOptions) => NodeRunResult | Promise<NodeRunResult>;

class StubNode extends BaseNode {
  public readonly runs: NodeRunOptions[] = [];
  private readonly handler: Handler;

  public constructor(
    data: BaseNodeData,
    handler: Handler = () => ({ status: 'completed', result: {} })
  ) {
    super(data);
    this.handler = handler;
  }

  public override async run(options: NodeRunOptions): Promise<NodeRunResult> {
    this.runs.push(options);

    return this.handler(options);
  }
}

const completing =
  (output: unknown): Handler =>
  () => ({ status: 'completed', result: { output } });

const failing =
  (error: unknown = new Error('boom')): Handler =>
  () => ({ status: 'failed', error });

const exiting =
  (failure: boolean): Handler =>
  () => ({ status: 'exited', reason: 'enough', failure });

const makeTry = (bodies: {
  name?: string;
  tryNodes: BaseNode[];
  catchNodes?: BaseNode[];
  finallyNodes?: BaseNode[];
  outputs?: Record<string, string>;
  depends_on?: string[];
}): TryNode =>
  new TryNode({
    id: 'tc',
    ...(bodies.name !== undefined ? { name: bodies.name } : {}),
    ...(bodies.depends_on !== undefined ? { depends_on: bodies.depends_on } : {}),
    tryNodes: bodies.tryNodes,
    catchNodes: bodies.catchNodes,
    finallyNodes: bodies.finallyNodes,
    outputs: bodies.outputs ?? {},
  });

interface TryRun {
  outcome: Promise<NodeRunResult>;
  cleanups: NodeCleanup[];
  caught: TryCaughtEvent[];
  failed: unknown[];
}

const startTry = (node: TryNode, options: Partial<NodeRunOptions> = {}): TryRun => {
  const cleanups: NodeCleanup[] = [];
  const caught: TryCaughtEvent[] = [];
  const emitter = createEngineEmitter();
  emitter.on('try_caught', (event) => caught.push(event));
  const failed: unknown[] = [];
  emitter.on('node_failed', (event) => failed.push(event.error));

  const outcome = node.run({
    ctx: makeCtx(),
    emitter,
    signal: new AbortController().signal,
    registerCleanup: (cleanup) => {
      cleanups.push(cleanup);
    },
    registerScheduler: () => undefined,
    runId: 'run-1',
    instancePath: ['tc'],
    ...options,
  });

  return { outcome, cleanups, caught, failed };
};

// Stands in for the scheduler's cleanup phase.
const runCleanups = async (cleanups: NodeCleanup[]): Promise<void> => {
  const extensions: NodeResult[] = [];

  for (const cleanup of cleanups) {
    await cleanup((fields) => {
      extensions.push(fields);
    });
  }

  // A finally body adds no fields to the node's result.
  expect(extensions).toEqual([]);
};

const resultOf = (result: NodeRunResult): Record<string, unknown> => {
  if (result.status !== 'completed') {
    throw new Error(`expected a completed run, got ${result.status}`);
  }

  return result.result;
};

const errorOf = (result: NodeRunResult): EngineError => {
  if (result.status !== 'failed' || !(result.error instanceof EngineError)) {
    throw new Error(`expected a failed run with an error, got ${result.status}`);
  }

  return result.error;
};

const abortingRun =
  (controller: AbortController): Handler =>
  ({ signal }) =>
    new Promise<NodeRunResult>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve({ status: 'completed', result: {} });
        },
        { once: true }
      );
      controller.abort();
    });

describe('TryNode', () => {
  describe('parse', () => {
    it('carries name, depends_on and if from the raw node', () => {
      const node = TryNode.parse({
        id: 'tc',
        name: 'Guarded',
        depends_on: ['prep'],
        if: 'inputs.go',
        try: [{ id: 'x', bash: 'true' }],
        catch: [{ id: 'y', bash: 'true' }],
      });

      expect(node.displayName()).toBe('Guarded');
      expect(node.getDependencies()).toEqual(['prep']);
      expect(node.evaluateIf(makeCtx({ inputs: { go: false } }))).toBe(false);
    });
  });

  describe('validate', () => {
    const leaf = { id: 'ok', bash: 'true' };

    const parseBodies = (bodies: Record<string, unknown[]>): TryNode =>
      TryNode.parse({ id: 'tc', try: [leaf], catch: [{ id: 'ok2', bash: 'true' }], ...bodies });

    it.each(['try', 'catch', 'finally'])(
      'rejects a depends_on in the %s body that points outside that body',
      (segment) => {
        const node = parseBodies({
          [segment]: [{ id: 'x', depends_on: ['elsewhere'], bash: 'true' }],
        });

        expect(() => {
          node.validate();
        }).toThrow("Node 'x' has unknown depends_on reference: 'elsewhere'");
      }
    );

    it('rejects a dependency cycle inside a body', () => {
      const node = parseBodies({
        try: [
          { id: 'x', depends_on: ['y'], bash: 'true' },
          { id: 'y', depends_on: ['x'], bash: 'true' },
        ],
      });

      expect(() => {
        node.validate();
      }).toThrow('Cycle detected');
    });

    it.each(['try', 'catch', 'finally'])('validates the nodes nested in the %s body', (segment) => {
      const node = parseBodies({
        [segment]: [
          { id: 'inner', try: [{ id: 'a', bash: 'true' }], finally: [{ id: 'stop', exit: {} }] },
        ],
      });

      expect(() => {
        node.validate();
      }).toThrow("Node 'stop' has type 'ExitNode' which is not allowed here");
    });

    it('rejects exit as a direct member of the finally body', () => {
      const node = parseBodies({ finally: [{ id: 'stop', exit: {} }] });

      expect(() => {
        node.validate();
      }).toThrow("Node 'stop' has type 'ExitNode' which is not allowed here");
    });

    it.each(['try', 'catch'])('accepts exit and break in the %s body', (segment) => {
      const node = parseBodies({
        [segment]: [
          { id: 'quit', if: 'false', exit: {} },
          { id: 'stop', break: null },
        ],
      });

      expect(() => {
        node.validate();
      }).not.toThrow();
    });

    it('accepts an exit nested inside a switch in the finally body', () => {
      const node = parseBodies({
        finally: [
          {
            id: 'sw',
            switch: { cases: [{ id: 'a', case: 'true', nodes: [{ id: 'quit', exit: {} }] }] },
          },
        ],
      });

      expect(() => {
        node.validate();
      }).not.toThrow();
    });
  });

  describe('validateIds', () => {
    it.each([
      ['try', 'catch'],
      ['try', 'finally'],
      ['catch', 'finally'],
    ])('rejects one id used in both the %s and %s bodies', (first, second) => {
      const node = TryNode.parse({
        id: 'tc',
        try: [{ id: 'a', bash: 'true' }],
        catch: [{ id: 'b', bash: 'true' }],
        finally: [{ id: 'c', bash: 'true' }],
        [first]: [{ id: 'x', bash: 'true' }],
        [second]: [{ id: 'x', bash: 'true' }],
      });

      expect(() => {
        validateNodeIds([node]);
      }).toThrow("Duplicate node id: 'x'");
    });

    it('rejects a finally body node that reuses the try node own id', () => {
      const node = TryNode.parse({
        id: 'tc',
        try: [{ id: 'a', bash: 'true' }],
        finally: [{ id: 'tc', bash: 'true' }],
      });

      expect(() => {
        validateNodeIds([node]);
      }).toThrow("Duplicate node id: 'tc'");
    });
  });

  describe('try body succeeds', () => {
    it('completes as not caught, with no error key, catch run or caught event', async () => {
      const handler = new StubNode({ id: 'h' });
      const node = makeTry({ tryNodes: [new StubNode({ id: 'x' })], catchNodes: [handler] });

      const run = startTry(node);

      expect(resultOf(await run.outcome)).toStrictEqual({ caught: false, output: {} });
      expect(handler.runs).toHaveLength(0);
      expect(run.caught).toHaveLength(0);
    });
  });

  describe('try body fails', () => {
    const bashFailure = new NodeError('Script broke', 'ENGINE_BASH_NONZERO_EXIT', 'x', {
      cause: new Error('status 3'),
    });

    // The scheduler's wrapper around whatever failed node `x`.
    const wrapping = (cause: Record<string, unknown>): Record<string, unknown> => ({
      message: 'Node failed (node: "x")',
      code: 'ENGINE_NODE_FAILED',
      node_id: 'x',
      cause,
    });

    const expectedError = wrapping({
      message: 'Script broke (node: "x")',
      code: 'ENGINE_BASH_NONZERO_EXIT',
      node_id: 'x',
      cause: { message: 'status 3' },
    });

    const cyclicError = (): Error => {
      const first = new Error('first');
      first.cause = new Error('second', { cause: first });

      return first;
    };

    it('completes as caught, reporting each level of the cause chain', async () => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing(bashFailure))],
        catchNodes: [new StubNode({ id: 'h' })],
      });

      const result = resultOf(await startTry(node).outcome);

      expect(result).toStrictEqual({ caught: true, error: expectedError, output: {} });
    });

    it.each([
      [
        'a plain Error without code or node_id',
        new Error('outer', { cause: new Error('inner') }),
        { message: 'outer', cause: { message: 'inner' } },
      ],
      [
        'an EngineError with a code but no node_id',
        new EngineError('bad expression', 'ENGINE_CEL_ERROR'),
        { message: 'bad expression', code: 'ENGINE_CEL_ERROR' },
      ],
      [
        'a PlatformError with its platform code',
        new PlatformError('PLATFORM_ERROR', 'api down'),
        { message: 'api down', code: 'PLATFORM_ERROR' },
      ],
      [
        'any other Error without its own string code',
        Object.assign(new Error('no such file'), { code: 'ENOENT' }),
        { message: 'no such file' },
      ],
      ['a non-Error as its string form', 42, { message: '42' }],
      [
        'a cyclic cause chain cut where it repeats',
        cyclicError(),
        { message: 'first', cause: { message: 'second' } },
      ],
    ])('reports %s', async (_label, thrown, cause) => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing(thrown))],
        catchNodes: [new StubNode({ id: 'h' })],
      });

      const result = resultOf(await startTry(node).outcome);

      expect(result['error']).toStrictEqual(wrapping(cause));
    });

    it('emits one try_caught event before the catch body starts', async () => {
      let seenWhenCatchStarted: TryCaughtEvent[] = [];
      const handler = new StubNode({ id: 'h' }, () => {
        seenWhenCatchStarted = [...run.caught];

        return { status: 'completed', result: {} };
      });
      const node = makeTry({
        name: 'Guarded',
        tryNodes: [new StubNode({ id: 'x' }, failing(bashFailure))],
        catchNodes: [handler],
      });

      const run: TryRun = startTry(node);
      await run.outcome;

      expect(run.caught).toHaveLength(1);
      expect(seenWhenCatchStarted).toHaveLength(1);
      const event = seenWhenCatchStarted[0]!;
      expect(event).toMatchObject({ nodeId: 'tc', nodeName: 'Guarded' });
      expect(event.error).toBe(run.failed[0]);
      expect(event.error).toMatchObject({ code: 'ENGINE_NODE_FAILED', nodeId: 'x' });
      expect((event.error as NodeError).cause).toBe(bashFailure);
    });

    it('does not start catch until in-flight try siblings have finished', async () => {
      const held = Promise.withResolvers<NodeRunResult>();
      const sibling = new StubNode({ id: 'slow' }, () => held.promise);
      const handler = new StubNode({ id: 'h' });
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing()), sibling],
        catchNodes: [handler],
      });

      const run = startTry(node);
      await new Promise(setImmediate);

      expect(sibling.runs).toHaveLength(1);
      expect(handler.runs).toHaveLength(0);

      held.resolve({ status: 'completed', result: {} });
      await run.outcome;

      expect(handler.runs).toHaveLength(1);
    });

    it('fails with the body failure as cause when there is no catch', async () => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing())],
        finallyNodes: [new StubNode({ id: 'f' })],
      });

      const run = startTry(node);
      const error = errorOf(await run.outcome);

      expect(error.code).toBe('ENGINE_TRY_BODY_FAILED');
      expect(error.cause).toMatchObject({ nodeId: 'x', cause: { message: 'boom' } });
      expect(run.caught).toHaveLength(0);
    });

    it('fails with the catch failure as cause when the catch body fails', async () => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing())],
        catchNodes: [new StubNode({ id: 'h' }, failing(new Error('handler broke')))],
      });

      const error = errorOf(await startTry(node).outcome);

      expect(error.code).toBe('ENGINE_TRY_CATCH_FAILED');
      expect(error.cause).toMatchObject({ nodeId: 'h', cause: { message: 'handler broke' } });
    });
  });

  describe('scope visibility', () => {
    const outerEntry = { needs: new Map<string, NodeResult>() };
    const platform: PlatformRuntime = {
      factory: () => Promise.reject(new Error('unused')),
      defaultPlatform: 'claude',
    };
    const ctx = makeCtx({
      inputs: { target: 'main' },
      vars: { mode: 'fast' },
      needs: new Map<string, NodeResult>([
        ['prep', { output: 'p' }],
        ['unrelated', { output: 'u' }],
      ]),
      scopes: new Map([['outer', outerEntry]]),
    });

    const runAllBodies = async (): Promise<{
      stubs: Record<'early' | 'x' | 'h' | 'f', StubNode>;
      result: Record<string, unknown>;
    }> => {
      const stubs = {
        early: new StubNode({ id: 'early' }, completing('partial')),
        x: new StubNode({ id: 'x', depends_on: ['early'] }, failing()),
        h: new StubNode({ id: 'h' }),
        f: new StubNode({ id: 'f' }),
      };
      const node = makeTry({
        tryNodes: [stubs.early, stubs.x],
        catchNodes: [stubs.h],
        finallyNodes: [stubs.f],
        depends_on: ['prep'],
      });

      const run = startTry(node, { ctx, platform });
      const result = resultOf(await run.outcome);
      await runCleanups(run.cleanups);

      return { stubs, result };
    };

    it.each([
      ['try', 'x', ['needs']],
      ['catch', 'h', ['needs', 'error']],
      ['finally', 'f', ['needs']],
    ] as const)('gives the %s body its own scope entry', async (_segment, id, keys) => {
      const { stubs } = await runAllBodies();
      const bodyCtx = stubs[id].runs[0]!.ctx;
      const entry = bodyCtx.scopes.get('tc')!;

      expect(Object.keys(entry)).toEqual(keys);
      expect([...entry.needs]).toEqual([['prep', { output: 'p' }]]);
      expect(bodyCtx.scopes.get('outer')).toBe(outerEntry);
      expect(bodyCtx.needs.has('prep')).toBe(false);
    });

    it.each([
      ['try', 'x'],
      ['catch', 'h'],
      ['finally', 'f'],
    ] as const)('passes its own context and platform to the %s body', async (_segment, id) => {
      const { stubs } = await runAllBodies();
      const bodyRun = stubs[id].runs[0]!;

      expect(bodyRun.ctx.inputs).toBe(ctx.inputs);
      expect(bodyRun.ctx.vars).toBe(ctx.vars);
      expect(bodyRun.ctx.cwd).toBe(ctx.cwd);
      expect(bodyRun.ctx.heimdall).toBe(ctx.heimdall);
      expect(bodyRun.platform).toBe(platform);
    });

    it.each([
      ['catch', 'h'],
      ['finally', 'f'],
    ] as const)('hides completed try body results from the %s body', async (_segment, id) => {
      const { stubs } = await runAllBodies();

      expect(stubs.early.runs).toHaveLength(1);
      expect(stubs[id].runs[0]!.ctx.needs.has('early')).toBe(false);
    });

    it('hands catch the same error it reports in the result', async () => {
      const { stubs, result } = await runAllBodies();
      const entry = stubs.h.runs[0]!.ctx.scopes.get('tc') as CatchScopeEntry;

      expect(result['error']).toBeDefined();
      expect(entry.error).toStrictEqual(result['error']);
    });

    it('places each body under its own instance path segment', async () => {
      const stubs = {
        x: new StubNode({ id: 'x' }, failing()),
        h: new StubNode({ id: 'h' }),
        f: new StubNode({ id: 'f' }),
      };
      const node = makeTry({
        tryNodes: [stubs.x],
        catchNodes: [stubs.h],
        finallyNodes: [stubs.f],
      });

      const run = startTry(node, { instancePath: ['lp[2]', 'tc'], runId: 'run-9' });
      await run.outcome;
      await runCleanups(run.cleanups);

      expect(stubs.x.runs[0]).toMatchObject({
        instancePath: ['lp[2]', 'tc[try]', 'x'],
        runId: 'run-9',
      });
      expect(stubs.h.runs[0]).toMatchObject({ instancePath: ['lp[2]', 'tc[catch]', 'h'] });
      expect(stubs.f.runs[0]).toMatchObject({ instancePath: ['lp[2]', 'tc[finally]', 'f'] });
    });
  });

  describe('outputs', () => {
    it('reads completed try and catch nodes, the error and dependencies after a caught failure', async () => {
      const node = makeTry({
        tryNodes: [
          new StubNode({ id: 'early' }, completing('partial')),
          new StubNode({ id: 'x', depends_on: ['early'] }, failing()),
        ],
        catchNodes: [new StubNode({ id: 'h' }, completing('recovered'))],
        outputs: {
          early: 'self.nodes.early.output',
          handled: 'self.nodes.h.output',
          caught: 'self.caught',
          failed: 'self.error.node_id',
          dep: 'self.needs.prep.output',
        },
        depends_on: ['prep'],
      });
      const ctx = makeCtx({ needs: new Map<string, NodeResult>([['prep', { output: 'p' }]]) });

      const result = resultOf(await startTry(node, { ctx }).outcome);

      expect(result['output']).toStrictEqual({
        early: 'partial',
        handled: 'recovered',
        caught: true,
        failed: 'x',
        dep: 'p',
      });
    });

    it('offers no self.error when nothing was caught', async () => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' })],
        catchNodes: [new StubNode({ id: 'h' })],
        outputs: { caught: 'self.caught', hasError: 'has(self.error)' },
      });

      const result = resultOf(await startTry(node).outcome);

      expect(result['output']).toStrictEqual({ caught: false, hasError: false });
    });

    it('cannot read finally body results, since they do not exist yet', async () => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' })],
        finallyNodes: [new StubNode({ id: 'f' }, completing('late'))],
        outputs: { v: 'self.nodes.f.output' },
      });

      await expect(startTry(node).outcome).rejects.toMatchObject({
        code: 'ENGINE_CEL_ERROR',
        message: `Failed to evaluate output 'v' (node: "tc")`,
        cause: expect.objectContaining({ code: 'ENGINE_CEL_ERROR' }) as Error,
      });
    });
  });

  describe('control flow', () => {
    it('completes as not caught, with outputs, when a try body break ends it early', async () => {
      const late = new StubNode({ id: 'late', depends_on: ['stop'] });
      const handler = new StubNode({ id: 'h' });
      const node = makeTry({
        tryNodes: [
          new StubNode({ id: 'early' }, completing('partial')),
          new BreakNode({ id: 'stop', depends_on: ['early'] }),
          late,
        ],
        catchNodes: [handler],
        outputs: { v: 'self.nodes.early.output' },
      });

      const outcome = await startTry(node).outcome;

      expect(resultOf(outcome)).toStrictEqual({ caught: false, output: { v: 'partial' } });
      expect(late.runs).toHaveLength(0);
      expect(handler.runs).toHaveLength(0);
    });

    it('completes as caught, with outputs, when a catch body break ends it early', async () => {
      const late = new StubNode({ id: 'late', depends_on: ['stop'] });
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing())],
        catchNodes: [
          new StubNode({ id: 'h' }, completing('recovered')),
          new BreakNode({ id: 'stop', depends_on: ['h'] }),
          late,
        ],
        outputs: { v: 'self.nodes.h.output' },
      });

      const outcome = await startTry(node).outcome;

      expect(resultOf(outcome)).toMatchObject({ caught: true, output: { v: 'recovered' } });
      expect(late.runs).toHaveLength(0);
    });

    it.each([true, false])(
      'propagates a try body exit with failure %s, skipping catch and outputs',
      async (failure) => {
        const handler = new StubNode({ id: 'h' });
        const node = makeTry({
          tryNodes: [new StubNode({ id: 'quit' }, exiting(failure))],
          catchNodes: [handler],
          // Would raise if resolved.
          outputs: { v: 'self.needs.missing.output' },
        });

        const run = startTry(node);

        expect(await run.outcome).toStrictEqual({ status: 'exited', reason: 'enough', failure });
        expect(handler.runs).toHaveLength(0);
        expect(run.caught).toHaveLength(0);
      }
    );

    it.each([true])('propagates a catch body exit with failure %s', async (failure) => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing())],
        catchNodes: [new StubNode({ id: 'quit' }, exiting(failure))],
      });

      expect(await startTry(node).outcome).toStrictEqual({
        status: 'exited',
        reason: 'enough',
        failure,
      });
    });

    it('lets an exit in the try body win over a sibling failure, as a failed exit', async () => {
      const held = Promise.withResolvers<NodeRunResult>();
      const quit = new StubNode({ id: 'quit' }, () => held.promise);
      const handler = new StubNode({ id: 'h' });
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing()), quit],
        catchNodes: [handler],
      });

      const run = startTry(node);
      await new Promise(setImmediate);
      expect(quit.runs).toHaveLength(1);
      held.resolve({ status: 'exited', reason: 'enough', failure: false });

      expect(await run.outcome).toStrictEqual({
        status: 'exited',
        reason: 'enough',
        failure: true,
      });
      expect(handler.runs).toHaveLength(0);
      expect(run.caught).toHaveLength(0);
    });

    it('catches a sibling failure even when a try body break arrives after it', async () => {
      const held = Promise.withResolvers<NodeRunResult>();
      const stop = new StubNode({ id: 'stop' }, () => held.promise);
      const handler = new StubNode({ id: 'h' });
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing()), stop],
        catchNodes: [handler],
      });

      const run = startTry(node);
      await new Promise(setImmediate);
      expect(stop.runs).toHaveLength(1);
      held.resolve({ status: 'break' });

      expect(resultOf(await run.outcome)).toMatchObject({ caught: true });
      expect(handler.runs).toHaveLength(1);
    });

    it('fails on a catch body failure even when a catch body break arrives after it', async () => {
      const held = Promise.withResolvers<NodeRunResult>();
      const stop = new StubNode({ id: 'stop' }, () => held.promise);
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing())],
        catchNodes: [new StubNode({ id: 'h' }, failing()), stop],
      });

      const run = startTry(node);
      await new Promise(setImmediate);
      expect(stop.runs).toHaveLength(1);
      held.resolve({ status: 'break' });

      expect(errorOf(await run.outcome).code).toBe('ENGINE_TRY_CATCH_FAILED');
    });
  });

  describe('cancellation', () => {
    it('runs no body and registers no finally when the signal is already aborted', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeTry({ tryNodes: [body], finallyNodes: [new StubNode({ id: 'f' })] });

      const run = startTry(node, { signal: AbortSignal.abort() });

      expect(errorOf(await run.outcome).code).toBe('ENGINE_NODE_CANCELLED');
      expect(body.runs).toHaveLength(0);
      expect(run.cleanups).toHaveLength(0);
    });

    it('does not run catch when aborted after a try body node has already failed', async () => {
      const controller = new AbortController();
      const sibling = new StubNode(
        { id: 'slow' },
        ({ signal }) =>
          new Promise<NodeRunResult>((resolve) => {
            signal.addEventListener('abort', () => {
              resolve({ status: 'completed', result: {} });
            });
          })
      );
      const handler = new StubNode({ id: 'h' });
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing()), sibling],
        catchNodes: [handler],
      });

      const run = startTry(node, { signal: controller.signal });
      await new Promise(setImmediate);
      expect(sibling.runs).toHaveLength(1);
      controller.abort();

      expect(errorOf(await run.outcome).code).toBe('ENGINE_NODE_CANCELLED');
      expect(handler.runs).toHaveLength(0);
      expect(run.caught).toHaveLength(0);
    });

    it('reports cancellation, not completion, when aborted while catch is in flight', async () => {
      const controller = new AbortController();
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' }, failing())],
        catchNodes: [new StubNode({ id: 'h' }, abortingRun(controller))],
      });

      const run = startTry(node, { signal: controller.signal });

      expect(errorOf(await run.outcome).code).toBe('ENGINE_NODE_CANCELLED');
    });
  });

  describe('finally cleanup', () => {
    it('is registered before the try body finishes and is not run by run() itself', async () => {
      const final = new StubNode({ id: 'f' });
      let registeredAtStart = -1;
      const body = new StubNode({ id: 'x' }, async () => {
        await Promise.resolve();
        registeredAtStart = run.cleanups.length;

        return { status: 'completed', result: {} };
      });

      const run: TryRun = startTry(makeTry({ tryNodes: [body], finallyNodes: [final] }));
      await run.outcome;

      expect(registeredAtStart).toBe(1);
      expect(run.cleanups).toHaveLength(1);
      expect(final.runs).toHaveLength(0);
    });

    it('registers no cleanup when there is no finally body', async () => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' })],
        catchNodes: [new StubNode({ id: 'h' })],
      });

      const run = startTry(node);
      await run.outcome;

      expect(run.cleanups).toHaveLength(0);
    });

    it('registers try and catch schedulers that stay pending while their body runs', async () => {
      const heldTry = Promise.withResolvers<NodeRunResult>();
      const heldCatch = Promise.withResolvers<NodeRunResult>();
      const body = new StubNode({ id: 'x' }, () => heldTry.promise);
      const handler = new StubNode({ id: 'h' }, () => heldCatch.promise);
      const registered: Promise<void>[] = [];
      const node = makeTry({ tryNodes: [body], catchNodes: [handler] });
      // A settled promise wins the race over the sentinel listed after it.
      const stateOf = (promise: Promise<void>): Promise<unknown> =>
        Promise.race([promise, Promise.resolve('pending')]);

      const run = startTry(node, {
        registerScheduler: (returned) => {
          registered.push(returned);
        },
      });
      await new Promise(setImmediate);

      expect(body.runs).toHaveLength(1);
      expect(registered).toHaveLength(1);
      await expect(stateOf(registered[0]!)).resolves.toBe('pending');

      heldTry.resolve({ status: 'failed', error: new Error('boom') });
      await registered[0];
      await new Promise(setImmediate);

      expect(handler.runs).toHaveLength(1);
      expect(registered).toHaveLength(2);
      await expect(stateOf(registered[1]!)).resolves.toBe('pending');

      heldCatch.resolve({ status: 'completed', result: {} });
      await registered[1];
      await run.outcome;
    });

    it.each([
      [
        'a body node fails',
        failing(new Error('tidy broke')),
        {
          message: 'Finally body failed (node: "tc")',
          cause: { nodeId: 'f', cause: { message: 'tidy broke' } },
        },
      ],
      [
        'a finally body node exits with a reason',
        exiting(false),
        { message: 'Finally body exited (enough) (node: "tc")' },
      ],
      [
        'a finally body node exits without a reason',
        (): NodeRunResult => ({ status: 'exited', reason: undefined, failure: false }),
        { message: 'Finally body exited (node: "tc")' },
      ],
    ])('rejects when %s', async (_label, handler, expected) => {
      const node = makeTry({
        tryNodes: [new StubNode({ id: 'x' })],
        finallyNodes: [new StubNode({ id: 'f' }, handler)],
      });

      const run = startTry(node);
      await run.outcome;

      await expect(runCleanups(run.cleanups)).rejects.toMatchObject(expected);
    });

    it('rejects on a finally body failure even when a finally body break arrives after it', async () => {
      const held = Promise.withResolvers<NodeRunResult>();
      const stop = new StubNode({ id: 'stop' }, () => held.promise);
      const run = startTry(
        makeTry({
          tryNodes: [new StubNode({ id: 'x' })],
          finallyNodes: [new StubNode({ id: 'f' }, failing()), stop],
        })
      );
      await run.outcome;

      const cleaning = runCleanups(run.cleanups);
      await new Promise(setImmediate);
      expect(stop.runs).toHaveLength(1);
      held.resolve({ status: 'break' });

      await expect(cleaning).rejects.toMatchObject({
        code: 'ENGINE_TRY_FINALLY_FAILED',
        cause: { nodeId: 'f' },
      });
    });

    it('waits for the finally body before settling the cleanup', async () => {
      const held = Promise.withResolvers<NodeRunResult>();
      const final = new StubNode({ id: 'f' }, () => held.promise);
      const run = startTry(
        makeTry({ tryNodes: [new StubNode({ id: 'x' })], finallyNodes: [final] })
      );
      await run.outcome;
      const settled = vi.fn();

      const cleaning = runCleanups(run.cleanups).then(settled);
      await new Promise(setImmediate);

      expect(final.runs).toHaveLength(1);
      expect(settled).not.toHaveBeenCalled();

      held.resolve({ status: 'completed', result: {} });
      await cleaning;

      expect(settled).toHaveBeenCalledOnce();
    });
  });
});
