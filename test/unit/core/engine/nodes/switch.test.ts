import '../../../../../src/core/engine/nodes/bash.ts';
import '../../../../../src/core/engine/nodes/break.ts';

import { describe, expect, it, vi } from 'vitest';

import { validateNodeIds } from '../../../../../src/core/engine/dag-utils.ts';
import type {
  NodeResult,
  SwitchRoutedEvent,
  WorkflowExitedEvent,
} from '../../../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../../../src/core/engine/emitter.ts';
import { EngineError } from '../../../../../src/core/engine/errors.ts';
import type {
  BaseNodeData,
  ExecutionContext,
  NodeRunOptions,
  NodeRunResult,
} from '../../../../../src/core/engine/nodes/base.ts';
import { BaseNode } from '../../../../../src/core/engine/nodes/base.ts';
import { BreakNode } from '../../../../../src/core/engine/nodes/break.ts';
import { SwitchNode } from '../../../../../src/core/engine/nodes/switch.ts';
import { runScheduler } from '../../../../../src/core/engine/scheduler.ts';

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

// Records every run so a test can assert whether, how often and in what context a body node ran.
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
  (output: unknown = 'ok'): Handler =>
  () => ({
    status: 'completed',
    result: { output },
  });

interface Arm {
  id: string;
  condition?: string;
  bodyNodes: BaseNode[];
  outputs?: Record<string, string>;
}

const makeSwitch = (
  arms: Arm[],
  extra: { outputs?: Record<string, string>; depends_on?: string[] } = {}
): SwitchNode =>
  new SwitchNode({
    id: 'sw',
    ...(extra.depends_on !== undefined ? { depends_on: extra.depends_on } : {}),
    arms: arms.map((arm) => ({
      id: arm.id,
      condition: arm.condition,
      bodyNodes: arm.bodyNodes,
      outputs: arm.outputs ?? {},
    })),
    outputs: extra.outputs ?? {},
  });

const runSwitch = (
  node: SwitchNode,
  options: Partial<NodeRunOptions> = {}
): Promise<NodeRunResult> =>
  node.run({
    ctx: makeCtx(),
    emitter: createEngineEmitter(),
    signal: new AbortController().signal,
    registerCleanup: () => undefined,
    registerScheduler: () => undefined,
    runId: 'run-1',
    instancePath: ['sw'],
    ...options,
  });

const resultOf = (result: NodeRunResult): Record<string, unknown> => {
  if (result.status !== 'completed') {
    throw new Error(`expected a completed run, got ${result.status}`);
  }

  return result.result;
};

const failureOf = (result: NodeRunResult): { code: string; message: string } => {
  if (result.status !== 'failed' || !(result.error instanceof EngineError)) {
    throw new Error(`expected a failed run with an error, got ${result.status}`);
  }

  return { code: result.error.code, message: result.error.message };
};

describe('SwitchNode', () => {
  describe('matches', () => {
    it('returns true when the raw node has a switch key', () => {
      expect(SwitchNode.matches({ id: 'sw', switch: { cases: [] } })).toBe(true);
    });

    it('returns false when the raw node has no switch key', () => {
      expect(SwitchNode.matches({ id: 'sw', bash: 'true' })).toBe(false);
    });
  });

  describe('parse', () => {
    it('carries name, depends_on and if from the raw node', () => {
      const node = SwitchNode.parse({
        id: 'sw',
        name: 'Router',
        depends_on: ['prep'],
        if: 'inputs.go',
        switch: { cases: [{ id: 'a', case: 'true', nodes: [{ id: 'x', bash: 'true' }] }] },
      });

      expect(node.displayName()).toBe('Router');
      expect(node.getDependencies()).toEqual(['prep']);
      expect(node.evaluateIf(makeCtx({ inputs: { go: true } }))).toBe(true);
      expect(node.evaluateIf(makeCtx({ inputs: { go: false } }))).toBe(false);
    });
  });

  describe('validate', () => {
    const parseSwitch = (cases: unknown[]): SwitchNode =>
      SwitchNode.parse({ id: 'sw', switch: { cases } });

    it('rejects a body node that depends on a node outside its own case body', () => {
      const node = parseSwitch([
        { id: 'a', case: 'true', nodes: [{ id: 'x', bash: 'true' }] },
        { id: 'b', case: 'true', nodes: [{ id: 'y', depends_on: ['x'], bash: 'true' }] },
      ]);

      expect(() => {
        node.validate();
      }).toThrow("Node 'y' has unknown depends_on reference: 'x'");
    });

    it('rejects a body node that depends on a node outside the switch', () => {
      const node = parseSwitch([
        { id: 'a', case: 'true', nodes: [{ id: 'x', depends_on: ['outside'], bash: 'true' }] },
      ]);

      expect(() => {
        node.validate();
      }).toThrow("Node 'x' has unknown depends_on reference: 'outside'");
    });

    it('rejects a dependency cycle inside the default body', () => {
      const node = parseSwitch([
        {
          default: true,
          nodes: [
            { id: 'x', depends_on: ['y'], bash: 'true' },
            { id: 'y', depends_on: ['x'], bash: 'true' },
          ],
        },
      ]);

      expect(() => {
        node.validate();
      }).toThrow('Cycle detected');
    });

    it('accepts a break as a direct member of a case body', () => {
      const node = parseSwitch([
        {
          id: 'a',
          case: 'true',
          nodes: [
            { id: 'x', bash: 'true' },
            { id: 'stop', depends_on: ['x'], break: null },
          ],
        },
      ]);

      expect(() => {
        node.validate();
      }).not.toThrow();
    });

    it('rejects an invalid body nested inside an inner switch', () => {
      const node = parseSwitch([
        {
          id: 'a',
          case: 'true',
          nodes: [
            {
              id: 'inner',
              switch: {
                cases: [
                  {
                    id: 'b',
                    case: 'true',
                    nodes: [{ id: 'x', depends_on: ['nope'], bash: 'true' }],
                  },
                ],
              },
            },
          ],
        },
      ]);

      expect(() => {
        node.validate();
      }).toThrow("Node 'x' has unknown depends_on reference: 'nope'");
    });
  });

  describe('validateIds', () => {
    it('rejects the same node id used in two different case bodies', () => {
      const node = SwitchNode.parse({
        id: 'sw',
        switch: {
          cases: [
            { id: 'a', case: 'true', nodes: [{ id: 'x', bash: 'true' }] },
            { id: 'b', case: 'true', nodes: [{ id: 'x', bash: 'true' }] },
          ],
        },
      });

      expect(() => {
        validateNodeIds([node]);
      }).toThrow("Duplicate node id: 'x'");
    });

    it('rejects a body node whose id is already used outside the switch', () => {
      const outside = SwitchNode.parse({
        id: 'other',
        switch: { cases: [{ id: 'a', case: 'true', nodes: [{ id: 'x', bash: 'true' }] }] },
      });
      const node = SwitchNode.parse({
        id: 'sw',
        switch: { cases: [{ id: 'a', case: 'true', nodes: [{ id: 'x', bash: 'true' }] }] },
      });

      expect(() => {
        validateNodeIds([outside, node]);
      }).toThrow("Duplicate node id: 'x'");
    });

    it('rejects a body node that reuses the switch own id', () => {
      const node = SwitchNode.parse({
        id: 'sw',
        switch: { cases: [{ id: 'a', case: 'true', nodes: [{ id: 'sw', bash: 'true' }] }] },
      });

      expect(() => {
        validateNodeIds([node]);
      }).toThrow("Duplicate node id: 'sw'");
    });

    it('rejects a body node whose id is reserved', () => {
      const node = SwitchNode.parse({
        id: 'sw',
        switch: { cases: [{ id: 'a', case: 'true', nodes: [{ id: 'prev', bash: 'true' }] }] },
      });

      expect(() => {
        validateNodeIds([node]);
      }).toThrow("Node id 'prev' is reserved");
    });

    it('accepts a case id that equals a node id', () => {
      const node = SwitchNode.parse({
        id: 'sw',
        switch: {
          cases: [
            { id: 'x', case: 'true', nodes: [{ id: 'x', bash: 'true' }] },
            { id: 'sw', case: 'true', nodes: [{ id: 'y', bash: 'true' }] },
          ],
        },
      });

      expect(() => {
        validateNodeIds([node]);
      }).not.toThrow();
    });
  });

  describe('routing', () => {
    it('runs only the first matching case and never evaluates the cases after it', async () => {
      const bodies = [1, 2, 3].map((n) => new StubNode({ id: `x${n}` }));
      const node = makeSwitch([
        { id: 'a', condition: 'false', bodyNodes: [bodies[0]!] },
        { id: 'b', condition: 'true', bodyNodes: [bodies[1]!] },
        // Evaluating this would raise: the reference cannot resolve.
        { id: 'c', condition: 'self.needs.missing.output.x == 1', bodyNodes: [bodies[2]!] },
      ]);

      const result = await runSwitch(node);

      expect(bodies.map((body) => body.runs.length)).toEqual([0, 1, 0]);
      expect(resultOf(result)).toMatchObject({ matched: true, case: 'b' });
    });

    it('reports the case id rather than its position', async () => {
      const make = (order: string[]): SwitchNode =>
        makeSwitch(
          order.map((id) => ({
            id,
            condition: id === 'fast' ? 'true' : 'false',
            bodyNodes: [new StubNode({ id: `body_${id}` })],
          }))
        );

      const first = resultOf(await runSwitch(make(['fast', 'slow', 'idle'])));
      const last = resultOf(await runSwitch(make(['idle', 'slow', 'fast'])));

      expect(first['case']).toBe('fast');
      expect(last['case']).toBe('fast');
    });

    it('runs the default body under the reserved id when no case matches', async () => {
      const caseBody = new StubNode({ id: 'x' });
      const defaultBody = new StubNode({ id: 'y' });
      const node = makeSwitch([
        { id: 'a', condition: 'false', bodyNodes: [caseBody] },
        { id: 'default', bodyNodes: [defaultBody] },
      ]);

      const result = resultOf(await runSwitch(node));

      expect(result).toMatchObject({ matched: true, case: 'default' });
      expect(caseBody.runs).toHaveLength(0);
      expect(defaultBody.runs).toHaveLength(1);
    });

    it('does not run the default body when a case matches', async () => {
      const defaultBody = new StubNode({ id: 'y' });
      const node = makeSwitch([
        { id: 'a', condition: 'true', bodyNodes: [new StubNode({ id: 'x' })] },
        { id: 'default', bodyNodes: [defaultBody] },
      ]);

      const result = resultOf(await runSwitch(node));

      expect(result['case']).toBe('a');
      expect(defaultBody.runs).toHaveLength(0);
    });

    it('completes with matched false, no case key and an empty output when nothing matches and there is no default', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch([{ id: 'a', condition: 'false', bodyNodes: [body] }]);

      const outcome = await runSwitch(node);

      expect(outcome.status).toBe('completed');
      expect(resultOf(outcome)).toStrictEqual({ matched: false, output: {} });
      expect(body.runs).toHaveLength(0);
    });

    it('evaluates cases against the switch declared dependencies', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch(
        [{ id: 'a', condition: 'self.needs.prep.output == "go"', bodyNodes: [body] }],
        { depends_on: ['prep'] }
      );
      const ctx = makeCtx({ needs: new Map<string, NodeResult>([['prep', { output: 'go' }]]) });

      const result = resultOf(await runSwitch(node, { ctx }));

      expect(result['matched']).toBe(true);
      expect(body.runs).toHaveLength(1);
    });

    it.each([
      [3, 'high'],
      [9, 'default'],
    ])(
      'routes on a workflow input and a dependency output when floor is %i',
      async (floor, expected) => {
        const node = makeSwitch(
          [
            {
              id: 'high',
              condition: 'int(self.needs.prep.output) > inputs.floor',
              bodyNodes: [new StubNode({ id: 'x' })],
            },
            { id: 'default', bodyNodes: [new StubNode({ id: 'y' })] },
          ],
          { depends_on: ['prep'] }
        );
        const ctx = makeCtx({
          inputs: { floor },
          needs: new Map<string, NodeResult>([['prep', { output: '5' }]]),
        });

        const result = resultOf(await runSwitch(node, { ctx }));

        expect(result['case']).toBe(expected);
      }
    );

    it('fails naming the case when its expression does not evaluate to a boolean', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch([{ id: 'fast', condition: '"yes"', bodyNodes: [body] }]);

      await expect(runSwitch(node)).rejects.toThrow("case 'fast' must evaluate to a boolean");
      expect(body.runs).toHaveLength(0);
    });

    it('fails naming the case when its expression raises an evaluation error', async () => {
      const node = makeSwitch([
        {
          id: 'broken',
          condition: 'self.needs.missing.output.x == 1',
          bodyNodes: [new StubNode({ id: 'x' })],
        },
      ]);

      await expect(runSwitch(node)).rejects.toThrow("Failed to evaluate case 'broken'");
    });
  });

  describe('body execution', () => {
    it('gives body nodes a scope entry keyed by the switch id carrying its declared dependencies', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch([{ id: 'a', condition: 'true', bodyNodes: [body] }], {
        depends_on: ['prep'],
      });
      const ctx = makeCtx({
        needs: new Map<string, NodeResult>([
          ['prep', { output: 'p' }],
          ['unrelated', { output: 'u' }],
        ]),
      });

      await runSwitch(node, { ctx });

      const entry = body.runs[0]?.ctx.scopes.get('sw');
      expect([...(entry?.needs ?? [])]).toEqual([['prep', { output: 'p' }]]);
    });

    it('registers its body scheduler with the enclosing attempt while the body runs', async () => {
      const held = Promise.withResolvers<NodeRunResult>();
      const body = new StubNode({ id: 'x' }, () => held.promise);
      const node = makeSwitch([{ id: 'a', condition: 'true', bodyNodes: [body] }]);
      const registered: Promise<void>[] = [];

      const done = runSwitch(node, {
        registerScheduler: (returned) => {
          registered.push(returned);
        },
      });

      await vi.waitFor(() => {
        expect(body.runs).toHaveLength(1);
      });
      expect(registered).toHaveLength(1);
      await expect(Promise.race([registered[0]!, Promise.resolve('pending')])).resolves.toBe(
        'pending'
      );

      held.resolve({ status: 'completed', result: {} });
      await done;
    });

    it('passes enclosing scope entries through unchanged', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch([{ id: 'a', condition: 'true', bodyNodes: [body] }]);
      const outer = { needs: new Map<string, NodeResult>(), index: 3n, prev: new Map() };
      const ctx = makeCtx({ scopes: new Map([['outer_loop', outer]]) });

      await runSwitch(node, { ctx });

      const scopes = body.runs[0]?.ctx.scopes;
      expect(scopes?.get('outer_loop')).toBe(outer);
      expect([...(scopes?.keys() ?? [])]).toEqual(['outer_loop', 'sw']);
    });

    it('does not expose the switch own scope entry to the switch case expressions', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch(
        [{ id: 'a', condition: 'scopes.sw.needs.prep.output == "p"', bodyNodes: [body] }],
        { depends_on: ['prep'] }
      );
      const ctx = makeCtx({ needs: new Map<string, NodeResult>([['prep', { output: 'p' }]]) });

      await expect(runSwitch(node, { ctx })).rejects.toThrow("Failed to evaluate case 'a'");
      expect(body.runs).toHaveLength(0);
    });

    it('gives body nodes an empty needs map so only declared edges are visible', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch([{ id: 'a', condition: 'true', bodyNodes: [body] }]);
      const ctx = makeCtx({ needs: new Map<string, NodeResult>([['prep', { output: 'p' }]]) });

      await runSwitch(node, { ctx });

      expect(body.runs[0]?.ctx.needs.has('prep')).toBe(false);
    });

    it('scopes body nodes under the selected arm in the instance path', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch([{ id: 'a', condition: 'true', bodyNodes: [body] }]);

      await runSwitch(node, { instancePath: ['lp[2]', 'sw'], runId: 'run-9' });

      expect(body.runs[0]).toMatchObject({
        instancePath: ['lp[2]', 'sw[a]', 'x'],
        runId: 'run-9',
      });
    });

    it('scopes body nodes of the default arm under sw[default]', async () => {
      const body = new StubNode({ id: 'x' });
      const node = makeSwitch([
        { id: 'a', condition: 'false', bodyNodes: [new StubNode({ id: 'y' })] },
        { id: 'default', bodyNodes: [body] },
      ]);

      await runSwitch(node, { instancePath: ['sw'] });

      expect(body.runs[0]).toMatchObject({ instancePath: ['sw[default]', 'x'] });
    });

    it('runs body nodes in dependency order', async () => {
      const order: string[] = [];
      const record =
        (id: string): Handler =>
        () => {
          order.push(id);

          return { status: 'completed', result: {} };
        };
      const node = makeSwitch([
        {
          id: 'a',
          condition: 'true',
          bodyNodes: [
            new StubNode({ id: 'second', depends_on: ['first'] }, record('second')),
            new StubNode({ id: 'first' }, record('first')),
          ],
        },
      ]);

      await runSwitch(node);

      expect(order).toEqual(['first', 'second']);
    });
  });

  describe('output contract', () => {
    const contract = { kept: '"default-kept"', swapped: '"default-swapped"' };

    it('resolves every key from the node-level default when the arm declares no outputs', async () => {
      const node = makeSwitch(
        [{ id: 'a', condition: 'true', bodyNodes: [new StubNode({ id: 'x' })] }],
        { outputs: contract }
      );

      const result = resultOf(await runSwitch(node));

      expect(result['output']).toStrictEqual({
        kept: 'default-kept',
        swapped: 'default-swapped',
      });
    });

    it('lets the executed arm override a subset of keys, reading completed body nodes through self.nodes', async () => {
      const node = makeSwitch(
        [
          {
            id: 'a',
            condition: 'true',
            bodyNodes: [new StubNode({ id: 'x' }, completing('from-body'))],
            outputs: { swapped: 'self.nodes.x.output' },
          },
        ],
        { outputs: contract }
      );

      const result = resultOf(await runSwitch(node));

      expect(result['output']).toStrictEqual({ kept: 'default-kept', swapped: 'from-body' });
    });

    it('holds exactly the contract keys when the default arm runs', async () => {
      const node = makeSwitch(
        [
          {
            id: 'a',
            condition: 'false',
            bodyNodes: [new StubNode({ id: 'x' })],
            outputs: { kept: '"a"' },
          },
          {
            id: 'default',
            bodyNodes: [new StubNode({ id: 'y' })],
            outputs: { kept: '"from-default-arm"' },
          },
        ],
        { outputs: contract }
      );

      const result = resultOf(await runSwitch(node));

      expect(result['output']).toStrictEqual({
        kept: 'from-default-arm',
        swapped: 'default-swapped',
      });
    });

    it('holds every contract key at its default when nothing matches', async () => {
      const node = makeSwitch(
        [
          {
            id: 'a',
            condition: 'false',
            bodyNodes: [new StubNode({ id: 'x' })],
            outputs: { kept: '"never"' },
          },
        ],
        { outputs: contract }
      );

      const result = resultOf(await runSwitch(node));

      expect(result).toStrictEqual({
        matched: false,
        output: { kept: 'default-kept', swapped: 'default-swapped' },
      });
    });

    it('never evaluates the default expression of a key the arm overrides', async () => {
      const node = makeSwitch(
        [
          {
            id: 'a',
            condition: 'true',
            bodyNodes: [new StubNode({ id: 'x' })],
            outputs: { only: '"override"' },
          },
        ],
        // The default cannot resolve: nothing named missing is in scope.
        { outputs: { only: 'self.needs.missing.output.x' } }
      );

      const result = resultOf(await runSwitch(node));

      expect(result['output']).toStrictEqual({ only: 'override' });
    });

    it('evaluates node-level defaults against the switch dependencies', async () => {
      const node = makeSwitch(
        [{ id: 'a', condition: 'false', bodyNodes: [new StubNode({ id: 'x' })] }],
        { outputs: { seen: 'self.needs.prep.output' }, depends_on: ['prep'] }
      );
      const ctx = makeCtx({ needs: new Map<string, NodeResult>([['prep', { output: 'p' }]]) });

      const result = resultOf(await runSwitch(node, { ctx }));

      expect(result['output']).toStrictEqual({ seen: 'p' });
    });

    it('fails when an output expression cannot be evaluated', async () => {
      const node = makeSwitch(
        [{ id: 'a', condition: 'true', bodyNodes: [new StubNode({ id: 'x' })] }],
        { outputs: { bad: 'self.needs.missing.output.x' } }
      );

      await expect(runSwitch(node)).rejects.toThrow("Failed to evaluate output 'bad'");
    });

    it('does not offer self.nodes to node-level default expressions', async () => {
      const node = makeSwitch(
        [{ id: 'a', condition: 'true', bodyNodes: [new StubNode({ id: 'x' }, completing())] }],
        { outputs: { bad: 'self.nodes.x.output' } }
      );

      await expect(runSwitch(node)).rejects.toThrow("Failed to evaluate output 'bad'");
    });
  });

  describe('control flow', () => {
    it('completes as matched when a body break ends the case body early', async () => {
      const late = new StubNode({ id: 'late', depends_on: ['stop'] });
      const node = makeSwitch([
        {
          id: 'a',
          condition: 'true',
          bodyNodes: [new BreakNode({ id: 'stop' }), late],
        },
      ]);

      const outcome = await runSwitch(node);

      expect(outcome.status).toBe('completed');
      expect(resultOf(outcome)).toMatchObject({ matched: true, case: 'a' });
      expect(late.runs).toHaveLength(0);
    });

    it('limits self.nodes to the body nodes that completed before a break', async () => {
      const node = makeSwitch(
        [
          {
            id: 'a',
            condition: 'true',
            bodyNodes: [
              new BreakNode({ id: 'stop' }),
              new StubNode({ id: 'late', depends_on: ['stop'] }, completing()),
            ],
            outputs: { v: 'self.nodes.late.output' },
          },
        ],
        { outputs: { v: '"default"' } }
      );

      await expect(runSwitch(node)).rejects.toThrow("Failed to evaluate output 'v' of case 'a'");
    });

    it.each([true, false])(
      'returns exited with the reason and failure %s when a body node exits',
      async (failure) => {
        const node = makeSwitch([
          {
            id: 'a',
            condition: 'true',
            bodyNodes: [
              new StubNode({ id: 'quit' }, () => ({ status: 'exited', reason: 'enough', failure })),
            ],
          },
        ]);

        expect(await runSwitch(node)).toStrictEqual({
          status: 'exited',
          reason: 'enough',
          failure,
        });
      }
    );

    it('announces the exit once when the switch runs under a top-level scheduler', async () => {
      const node = makeSwitch([
        {
          id: 'a',
          condition: 'true',
          bodyNodes: [
            new StubNode({ id: 'quit' }, () => ({
              status: 'exited',
              reason: 'enough',
              failure: false,
            })),
          ],
        },
      ]);
      const emitter = createEngineEmitter();
      const exitEvents: WorkflowExitedEvent[] = [];
      emitter.on('workflow_exited', (event) => exitEvents.push(event));

      const result = await runScheduler([node], makeCtx(), {
        emitter,
        runId: 'run-1',
        scopePath: [],
        registerScheduler: undefined,
      });

      expect(result.outcome).toBe('exited');
      expect(exitEvents).toEqual([{ reason: 'enough', failure: false }]);
    });

    it('fails naming the case when a body node fails, without resolving outputs', async () => {
      const node = makeSwitch(
        [
          {
            id: 'a',
            condition: 'true',
            bodyNodes: [
              new StubNode({ id: 'bad' }, () => ({ status: 'failed', error: new Error('boom') })),
            ],
          },
        ],
        // Would raise if resolved; the body failure must be what is reported.
        { outputs: { v: 'self.needs.missing.output.x' } }
      );

      const outcome = await runSwitch(node);

      const failure = failureOf(outcome);
      expect(failure.code).toBe('ENGINE_SWITCH_BODY_FAILED');
      expect(failure.message).toContain("Switch body of case 'a' failed");
      expect((outcome as { error: Error }).error.cause).toMatchObject({
        code: 'ENGINE_NODE_FAILED',
        nodeId: 'bad',
        cause: { message: 'boom' },
      });
    });

    it('reports cancellation when the run is aborted while the body is in flight', async () => {
      const controller = new AbortController();
      const waiting = new StubNode(
        { id: 'wait' },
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
          })
      );
      const node = makeSwitch([{ id: 'a', condition: 'true', bodyNodes: [waiting] }]);

      const outcome = await runSwitch(node, { signal: controller.signal });

      const failure = failureOf(outcome);
      expect(failure.code).toBe('ENGINE_NODE_CANCELLED');
      expect(failure.message).toContain('Switch node cancelled');
    });

    it('reports cancellation without evaluating a case, routing, or running a body when the signal is already aborted', async () => {
      const emitter = createEngineEmitter();
      const routed: SwitchRoutedEvent[] = [];
      emitter.on('switch_routed', (event) => routed.push(event));
      const body = new StubNode({ id: 'x' });
      // Evaluating this would raise: the reference cannot resolve.
      const node = makeSwitch([
        { id: 'a', condition: 'self.needs.missing.output.x == 1', bodyNodes: [body] },
      ]);

      const outcome = await runSwitch(node, { emitter, signal: AbortSignal.abort() });

      const failure = failureOf(outcome);
      expect(failure.code).toBe('ENGINE_NODE_CANCELLED');
      expect(failure.message).toContain('Switch node cancelled');
      expect(body.runs).toHaveLength(0);
      expect(routed).toHaveLength(0);
    });
  });

  describe('routing event', () => {
    const collect = (): {
      events: SwitchRoutedEvent[];
      emitter: ReturnType<typeof createEngineEmitter>;
    } => {
      const emitter = createEngineEmitter();
      const events: SwitchRoutedEvent[] = [];
      emitter.on('switch_routed', (event) => events.push(event));

      return { events, emitter };
    };

    it('reports the chosen case id and its zero-based index once', async () => {
      const { events, emitter } = collect();
      const node = makeSwitch([
        { id: 'a', condition: 'false', bodyNodes: [new StubNode({ id: 'x' })] },
        { id: 'b', condition: 'true', bodyNodes: [new StubNode({ id: 'y' })] },
      ]);

      await runSwitch(node, { emitter });

      expect(events).toStrictEqual([
        { nodeId: 'sw', nodeName: 'sw', matched: true, case: 'b', index: 1 },
      ]);
    });

    it('reports the default arm with the index after the last case', async () => {
      const { events, emitter } = collect();
      const node = makeSwitch([
        { id: 'a', condition: 'false', bodyNodes: [new StubNode({ id: 'x' })] },
        { id: 'b', condition: 'false', bodyNodes: [new StubNode({ id: 'y' })] },
        { id: 'default', bodyNodes: [new StubNode({ id: 'z' })] },
      ]);

      await runSwitch(node, { emitter });

      expect(events).toMatchObject([{ matched: true, case: 'default', index: 2 }]);
    });

    it('reports an unmatched switch without a case or index', async () => {
      const { events, emitter } = collect();
      const node = makeSwitch([
        { id: 'a', condition: 'false', bodyNodes: [new StubNode({ id: 'x' })] },
      ]);

      await runSwitch(node, { emitter });

      expect(events).toStrictEqual([{ nodeId: 'sw', nodeName: 'sw', matched: false }]);
    });

    it('fires before the body starts', async () => {
      const { events, emitter } = collect();
      let seenWhenBodyStarted = -1;
      const body = new StubNode({ id: 'x' }, () => {
        seenWhenBodyStarted = events.length;

        return { status: 'completed', result: {} };
      });
      const node = makeSwitch([{ id: 'a', condition: 'true', bodyNodes: [body] }]);

      await runSwitch(node, { emitter });

      expect(seenWhenBodyStarted).toBe(1);
    });

    it('does not fire when a case expression fails', async () => {
      const { events, emitter } = collect();
      const node = makeSwitch([
        { id: 'a', condition: '"nope"', bodyNodes: [new StubNode({ id: 'x' })] },
      ]);

      await expect(runSwitch(node, { emitter })).rejects.toThrow();
      expect(events).toHaveLength(0);
    });
  });
});
