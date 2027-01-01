import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NodeResult } from '../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../src/core/engine/emitter.ts';
import { EngineError } from '../../../src/core/engine/errors.ts';
import type { WorkflowResult, WorkflowRunOptions } from '../../../src/core/engine/workflow.ts';
import { Workflow } from '../../../src/core/engine/workflow.ts';

let tempDirs: string[] = [];
let markerDir: string;

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);

  return dir;
};

interface RunOutcome {
  result: WorkflowResult;
  completions: { nodeId: string; result: NodeResult }[];
  failed: Map<string, unknown>;
  cleanupFailed: Map<string, unknown>;
  started: string[];
  cancelled: string[];
}

const runWorkflow = async (
  yaml: string,
  options: Partial<WorkflowRunOptions> = {}
): Promise<RunOutcome> => {
  const emitter = createEngineEmitter();
  const completions: RunOutcome['completions'] = [];
  const failed = new Map<string, unknown>();
  const cleanupFailed = new Map<string, unknown>();
  const started: string[] = [];
  const cancelled: string[] = [];

  emitter.on('node_started', (event) => {
    started.push(event.nodeId);
  });
  emitter.on('node_completed', (event) => {
    completions.push({ nodeId: event.nodeId, result: event.result });
  });
  emitter.on('node_failed', (event) => failed.set(event.nodeId, event.error));
  emitter.on('node_cleanup_failed', (event) => cleanupFailed.set(event.nodeId, event.error));
  emitter.on('node_cancelled', (event) => {
    cancelled.push(event.nodeId);
  });

  const workflow = await Workflow.from(yaml);
  const result = await workflow.run({ inputs: {}, cwd: markerDir, emitter, ...options });

  return { result, completions, failed, cleanupFailed, started, cancelled };
};

const errorCodes = (error: unknown): string[] => {
  const codes: string[] = [];

  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof EngineError) {
      codes.push(current.code);
    }
  }

  return codes;
};

const resultsOf = (outcome: RunOutcome, nodeId: string): NodeResult[] =>
  outcome.completions
    .filter((completion) => completion.nodeId === nodeId)
    .map((completion) => completion.result);

const outputsOf = (outcome: RunOutcome, nodeId: string): unknown[] =>
  resultsOf(outcome, nodeId).map((result) => result['output']);

const completedIds = (outcome: RunOutcome): string[] =>
  outcome.completions.map((completion) => completion.nodeId);

// Holds a sibling back until the try body is running; fails the step after about 10 seconds.
const awaitMarker = (name: string): string =>
  `until [ -e ${name} ] || ((SECONDS >= 10)); do sleep 0.02; done; [ -e ${name} ] || exit 1`;

const block = (marker: string): string => `touch ${marker}; exec sleep 30`;

describe('try node (integration)', () => {
  beforeEach(async () => {
    tempDirs = [];
    markerDir = await makeTempDir('heimdall-try-test-cwd-');

    vi.stubEnv('XDG_DATA_HOME', await makeTempDir('heimdall-try-test-xdg-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  describe('catch', () => {
    it('lets the workflow survive a try body failure, with dependents reading the caught result', async () => {
      const yaml = `
name: survive
nodes:
  - id: tc
    try:
      - id: boom
        bash: exit 3
    catch:
      - id: recover
        env:
          ROOT_CODE: \${{ rootError(scopes.tc.error).code }}
          ROOT_MESSAGE: \${{ rootError(scopes.tc.error).message }}
        bash: printf '%s|%s' "$ROOT_CODE" "$ROOT_MESSAGE" > "$HEIMDALL_OUTPUT"
    finally:
      - id: tidy
        bash: 'true'
    outputs:
      seen: self.nodes.recover.output
  - id: after
    depends_on: [tc]
    bash: printf '%s|%s|%s|%s' "\${{ self.needs.tc.caught }}" "\${{ self.needs.tc.error.node_id }}" "\${{ self.needs.tc.error.code }}" '\${{ self.needs.tc.output.seen }}' > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result.success).toBe(true);
      expect(errorCodes(outcome.failed.get('boom'))).toContain('ENGINE_BASH_NONZERO_EXIT');
      expect(outputsOf(outcome, 'after')).toEqual([
        'true|boom|ENGINE_NODE_FAILED|ENGINE_BASH_NONZERO_EXIT|Bash script exited with code 3 (node: "boom")',
      ]);
      expect(completedIds(outcome)).toContain('tidy');
    }, 10_000);

    it('gives dependents caught false and the outputs when the try body succeeds', async () => {
      const yaml = `
name: success
nodes:
  - id: tc
    try:
      - id: work
        bash: printf done > "$HEIMDALL_OUTPUT"
    catch:
      - id: recover
        bash: 'true'
    finally:
      - id: tidy
        bash: 'true'
    outputs:
      v: self.nodes.work.output
  - id: after
    depends_on: [tc]
    bash: printf '%s|%s' "\${{ self.needs.tc.caught }}" "\${{ self.needs.tc.output.v }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml);

      expect(outputsOf(outcome, 'after')).toEqual(['false|done']);
      expect(outcome.started).not.toContain('recover');
      expect(completedIds(outcome)).toEqual(['work', 'tidy', 'tc', 'after']);
    }, 10_000);

    it.each([
      ['there is no catch', '', 'ENGINE_TRY_BODY_FAILED'],
      [
        'catch fails too',
        `
    catch:
      - id: recover
        bash: exit 1`,
        'ENGINE_TRY_CATCH_FAILED',
      ],
    ])(
      'fails the node, after running finally, when %s',
      async (_label, catchBody, code) => {
        const yaml = `
name: unrecovered
nodes:
  - id: tc
    try:
      - id: boom
        bash: exit 1${catchBody}
    finally:
      - id: tidy
        bash: 'true'
  - id: after
    depends_on: [tc]
    bash: 'true'
`;

        const outcome = await runWorkflow(yaml);

        expect(outcome.result.success).toBe(false);
        expect(errorCodes(outcome.failed.get('tc'))).toContain(code);
        expect(completedIds(outcome)).toContain('tidy');
        expect(outcome.started).not.toContain('after');
      },
      10_000
    );
  });

  describe('exit and break', () => {
    const exitYaml = (segment: 'try' | 'catch', failure: boolean): string => `
name: exit-from-${segment}
nodes:
  - id: tc
    try:
      - id: ${segment === 'try' ? 'bye' : 'boom'}
        ${segment === 'try' ? `exit: { reason: leaving, failure: ${failure} }` : 'bash: exit 1'}
    catch:
      - id: ${segment === 'catch' ? 'bye' : 'recover'}
        ${segment === 'catch' ? `exit: { reason: leaving, failure: ${failure} }` : "bash: 'true'"}
    finally:
      - id: tidy
        bash: 'true'
  - id: after
    depends_on: [tc]
    bash: 'true'
`;

    it.each([
      ['try', true, ['recover', 'after']],
      ['catch', false, ['after']],
    ] as const)(
      'runs finally, then ends the workflow, on a %s body exit with failure %s',
      async (segment, failure, unreached) => {
        const outcome = await runWorkflow(exitYaml(segment, failure));

        expect(outcome.result).toEqual({ success: !failure, exitReason: 'leaving' });
        expect(completedIds(outcome)).toContain('tidy');
        for (const nodeId of unreached) {
          expect(outcome.started).not.toContain(nodeId);
        }
      },
      10_000
    );

    it('ends only the try node on a break inside a loop, running finally every iteration', async () => {
      const yaml = `
name: break-in-try
nodes:
  - id: lp
    loop:
      max_iterations: 3
      nodes:
        - id: tc
          try:
            - id: stop
              break: null
            - id: skipped_work
              depends_on: [stop]
              bash: 'true'
          finally:
            - id: tidy
              bash: printf '%s' "\${{ scopes.lp.index }}" > "$HEIMDALL_OUTPUT"
        - id: tail
          depends_on: [tc]
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result.success).toBe(true);
      expect(outputsOf(outcome, 'tidy')).toEqual(['0', '1', '2']);
      expect(resultsOf(outcome, 'tail')).toHaveLength(3);
      expect(outcome.started).not.toContain('skipped_work');
    }, 20_000);

    it('ends only the finally body on a break in finally, leaving the try node completed', async () => {
      const yaml = `
name: break-in-finally
nodes:
  - id: tc
    try:
      - id: work
        bash: printf done > "$HEIMDALL_OUTPUT"
    finally:
      - id: stop
        break: null
      - id: skipped_tidy
        depends_on: [stop]
        bash: 'true'
    outputs:
      v: self.nodes.work.output
  - id: after
    depends_on: [tc]
    bash: printf '%s' "\${{ self.needs.tc.output.v }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result.success).toBe(true);
      expect(outputsOf(outcome, 'after')).toEqual(['done']);
      expect(outcome.started).toContain('stop');
      expect(outcome.started).not.toContain('skipped_tidy');
      expect(outcome.cleanupFailed.size).toBe(0);
    }, 10_000);
  });

  describe('cancellation', () => {
    const blockedTry = (extra = ''): string => `
  - id: tc${extra}
    try:
      - id: slow
        bash: ${block('running')}
    catch:
      - id: recover
        bash: 'true'
    finally:
      - id: tidy
        bash: 'true'
`;

    it('runs finally and not catch when the run is aborted', async () => {
      const controller = new AbortController();

      const running = runWorkflow(`name: abort\nnodes:${blockedTry()}`, {
        signal: controller.signal,
      });
      await vi.waitFor(() => access(join(markerDir, 'running')), { timeout: 10_000 });
      controller.abort();
      const outcome = await running;

      expect(outcome.result.success).toBe(false);
      expect(completedIds(outcome)).toEqual(['tidy']);
      expect(outcome.cancelled).toContain('tc');
      expect(outcome.started).not.toContain('recover');
    }, 20_000);

    it('runs finally when a sibling exit aborts the try node', async () => {
      const yaml = `
name: sibling-exit
nodes:${blockedTry()}
  - id: gate
    bash: ${awaitMarker('running')}
  - id: bye
    depends_on: [gate]
    exit:
      reason: leaving
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result).toEqual({ success: true, exitReason: 'leaving' });
      expect(completedIds(outcome)).toEqual(['gate', 'tidy']);
      expect(outcome.cancelled).toContain('tc');
      expect(outcome.started).not.toContain('recover');
    }, 20_000);

    it('runs finally and not catch when the try node times out', async () => {
      const outcome = await runWorkflow(`name: timeout\nnodes:${blockedTry('\n    timeout: 500')}`);

      expect(errorCodes(outcome.failed.get('tc'))).toContain('ENGINE_NODE_TIMEOUT');
      expect(completedIds(outcome)).toEqual(['tidy']);
      expect(outcome.started).not.toContain('recover');
    }, 20_000);
  });

  describe('finally failure', () => {
    it('fails a node whose try body succeeded', async () => {
      const yaml = `
name: finally-fails
nodes:
  - id: tc
    try:
      - id: work
        bash: 'true'
    finally:
      - id: tidy
        bash: exit 1
  - id: after
    depends_on: [tc]
    bash: 'true'
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result.success).toBe(false);
      expect(errorCodes(outcome.failed.get('tc'))).toContain('ENGINE_TRY_FINALLY_FAILED');
      expect(outcome.started).not.toContain('after');
    }, 10_000);

    it('replaces a clean exit with a node failure', async () => {
      const yaml = `
name: finally-fails-after-exit
nodes:
  - id: tc
    try:
      - id: bye
        exit:
          reason: leaving
    finally:
      - id: tidy
        bash: exit 1
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result).toEqual({ success: false, exitReason: undefined });
      expect(errorCodes(outcome.failed.get('tc'))).toContain('ENGINE_TRY_FINALLY_FAILED');
    }, 10_000);

    it('is dropped when finally runs because the run was aborted', async () => {
      const controller = new AbortController();
      const yaml = `
name: dropped-on-abort
nodes:
  - id: tc
    try:
      - id: slow
        bash: ${block('running')}
    finally:
      - id: tidy
        bash: exit 1
`;

      const running = runWorkflow(yaml, { signal: controller.signal });
      await vi.waitFor(() => access(join(markerDir, 'running')), { timeout: 10_000 });
      controller.abort();
      const outcome = await running;

      expect(outcome.result.success).toBe(false);
      expect(outcome.cancelled).toContain('tc');
      expect(outcome.failed.has('tc')).toBe(false);
      expect(errorCodes(outcome.cleanupFailed.get('tc'))).toContain('ENGINE_TRY_FINALLY_FAILED');
    }, 20_000);

    it('is dropped when finally runs because a sibling exit cancelled the node', async () => {
      const yaml = `
name: dropped-on-exit
nodes:
  - id: tc
    try:
      - id: slow
        bash: ${block('running')}
    finally:
      - id: tidy
        bash: exit 1
  - id: gate
    bash: ${awaitMarker('running')}
  - id: bye
    depends_on: [gate]
    exit:
      reason: leaving
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result).toEqual({ success: true, exitReason: 'leaving' });
      expect(errorCodes(outcome.cleanupFailed.get('tc'))).toContain('ENGINE_TRY_FINALLY_FAILED');
      expect(outcome.failed.has('tc')).toBe(false);
      expect(outcome.failed.has('tidy')).toBe(true);
    }, 20_000);

    it('is dropped when finally runs because the node timed out', async () => {
      const yaml = `
name: dropped-on-timeout
nodes:
  - id: tc
    timeout: 500
    try:
      - id: slow
        bash: exec sleep 30
    finally:
      - id: tidy
        bash: exit 1
`;

      const outcome = await runWorkflow(yaml);

      expect(errorCodes(outcome.failed.get('tc'))).toContain('ENGINE_NODE_TIMEOUT');
      expect(errorCodes(outcome.failed.get('tc'))).not.toContain('ENGINE_TRY_FINALLY_FAILED');
      expect(errorCodes(outcome.cleanupFailed.get('tc'))).toContain('ENGINE_TRY_FINALLY_FAILED');
    }, 20_000);
  });
});
