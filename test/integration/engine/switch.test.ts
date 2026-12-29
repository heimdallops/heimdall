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

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);

  return dir;
};

interface RunOutcome {
  result: WorkflowResult;
  completed: Map<string, NodeResult>;
  completions: { nodeId: string; result: NodeResult }[];
  failed: Map<string, unknown>;
  started: string[];
}

const runWorkflow = async (
  yaml: string,
  options: Partial<WorkflowRunOptions> = {}
): Promise<RunOutcome> => {
  const emitter = createEngineEmitter();
  const completed = new Map<string, NodeResult>();
  const completions: RunOutcome['completions'] = [];
  const failed = new Map<string, unknown>();
  const started: string[] = [];

  emitter.on('node_started', (event) => {
    started.push(event.nodeId);
  });
  emitter.on('node_completed', (event) => {
    completed.set(event.nodeId, event.result);
    completions.push({ nodeId: event.nodeId, result: event.result });
  });
  emitter.on('node_failed', (event) => failed.set(event.nodeId, event.error));

  const workflow = await Workflow.from(yaml);
  const result = await workflow.run({ inputs: {}, cwd: tmpdir(), emitter, ...options });

  return { result, completed, completions, failed, started };
};

/** Every engine error code along an error's cause chain, outermost first. */
const errorCodes = (error: unknown): string[] => {
  const codes: string[] = [];

  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof EngineError) {
      codes.push(current.code);
    }
  }

  return codes;
};

const outputOf = (outcome: RunOutcome, nodeId: string): unknown =>
  outcome.completed.get(nodeId)?.['output'];

const outputsOf = (outcome: RunOutcome, nodeId: string): unknown[] =>
  outcome.completions
    .filter((completion) => completion.nodeId === nodeId)
    .map((completion) => completion.result['output']);

const countStarted = (outcome: RunOutcome, nodeId: string): number =>
  outcome.started.filter((id) => id === nodeId).length;

describe('switch node (integration)', () => {
  beforeEach(async () => {
    tempDirs = [];

    vi.stubEnv('XDG_DATA_HOME', await makeTempDir('heimdall-switch-test-xdg-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  describe('data flow', () => {
    const routingYaml = `
name: dependency-routing
inputs:
  floor:
    type: integer
nodes:
  - id: prep
    bash: printf 5 > "$HEIMDALL_OUTPUT"
  - id: sw
    depends_on: [prep]
    switch:
      cases:
        - id: high
          case: int(self.needs.prep.output) > inputs.floor
          nodes:
            - id: in_high
              bash: 'true'
        - default: true
          nodes:
            - id: in_low
              bash: 'true'
`;

    it('routes on a workflow input and a bash dependency output', async () => {
      const outcome = await runWorkflow(routingYaml, { inputs: { floor: 3 } });

      expect(outcome.started.filter((id) => id.startsWith('in_'))).toEqual(['in_high']);
    }, 10_000);

    it('lets case body nodes read the switch dependencies through scopes', async () => {
      const yaml = `
name: scoped-needs
nodes:
  - id: prep
    bash: printf prepared > "$HEIMDALL_OUTPUT"
  - id: sw
    depends_on: [prep]
    switch:
      cases:
        - id: a
          case: "true"
          nodes:
            - id: reader
              bash: printf '%s' "\${{ scopes.sw.needs.prep.output }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml);

      expect(outputOf(outcome, 'reader')).toBe('prepared');
    }, 10_000);

    it('lets a dependent read the output contract built from a real body node', async () => {
      const yaml = `
name: contract
nodes:
  - id: sw
    switch:
      cases:
        - id: loud
          case: "true"
          nodes:
            - id: shout
              bash: printf SHOUT > "$HEIMDALL_OUTPUT"
          outputs:
            label: self.nodes.shout.output
      outputs:
        label: '"none"'
        detail: '"plain"'
  - id: read
    depends_on: [sw]
    bash: printf '%s|%s' "\${{ self.needs.sw.output.label }}" "\${{ self.needs.sw.output.detail }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml);

      expect(outputOf(outcome, 'read')).toBe('SHOUT|plain');
    }, 10_000);
  });

  describe('completion without a match', () => {
    const dependentReading = (field: string): string => `
name: no-match
nodes:
  - id: sw
    switch:
      cases:
        - id: only
          case: "false"
          nodes:
            - id: in_only
              bash: 'true'
  - id: after
    depends_on: [sw]
    bash: printf '%s' "\${{ self.needs.sw.${field} }}" > "$HEIMDALL_OUTPUT"
`;

    it('completes and lets a dependent read matched as false', async () => {
      const outcome = await runWorkflow(dependentReading('matched'));

      expect(outcome.result.success).toBe(true);
      expect(outcome.started).not.toContain('in_only');
      expect(outputOf(outcome, 'after')).toBe('false');
    }, 10_000);

    it('fails a dependent that reads case without guarding on matched', async () => {
      const outcome = await runWorkflow(dependentReading('case'));

      expect(outcome.result.success).toBe(false);
      expect(outcome.failed.has('after')).toBe(true);
      expect(errorCodes(outcome.failed.get('after'))).toContain('ENGINE_CEL_ERROR');
    }, 10_000);
  });

  describe('control flow', () => {
    it('propagates an exit from a case body to the workflow result', async () => {
      const yaml = `
name: exit-through
nodes:
  - id: sw
    switch:
      cases:
        - id: a
          case: "true"
          nodes:
            - id: bye
              exit:
                reason: leaving early
  - id: after
    depends_on: [sw]
    bash: 'true'
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result).toMatchObject({ success: true, exitReason: 'leaving early' });
      expect(outcome.started).not.toContain('after');
    }, 10_000);

    it('fails with a timeout when the case body outlives the switch timeout', async () => {
      const yaml = `
name: timeout
nodes:
  - id: sw
    timeout: 300
    switch:
      cases:
        - id: a
          case: "true"
          nodes:
            - id: slow
              bash: sleep 30
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result.success).toBe(false);
      expect(errorCodes(outcome.failed.get('sw'))).toContain('ENGINE_NODE_TIMEOUT');
    }, 20_000);

    it('stops the run when the signal fires while the body is in flight', async () => {
      const marker = join(await makeTempDir('heimdall-switch-test-marker-'), 'started');
      const yaml = `
name: cancel
nodes:
  - id: sw
    switch:
      cases:
        - id: a
          case: "true"
          nodes:
            - id: slow
              bash: |
                touch '${marker}'
                sleep 30
  - id: after
    depends_on: [sw]
    bash: 'true'
`;
      const controller = new AbortController();

      const running = runWorkflow(yaml, { signal: controller.signal });
      await vi.waitFor(
        async () => {
          await access(marker);
        },
        { timeout: 10_000 }
      );
      controller.abort();
      const outcome = await running;

      expect(outcome.result.success).toBe(false);
      expect(outcome.completed.has('sw')).toBe(false);
      expect(outcome.started).not.toContain('after');
    }, 20_000);
  });

  describe('inside a loop', () => {
    it('resolves the loop index in case bodies and ends only the switch on a body break', async () => {
      const yaml = `
name: break-in-switch
nodes:
  - id: lp
    loop:
      max_iterations: 3
      nodes:
        - id: sw
          switch:
            cases:
              - id: a
                case: "true"
                nodes:
                  - id: step
                    bash: printf '%s' "\${{ scopes.lp.index }}" > "$HEIMDALL_OUTPUT"
                  - id: stop
                    depends_on: [step]
                    break: null
                  - id: after_stop
                    depends_on: [stop]
                    bash: 'true'
        - id: tail
          depends_on: [sw]
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml);

      expect(outcome.result.success).toBe(true);
      expect(outputsOf(outcome, 'step')).toEqual(['0', '1', '2']);
      expect(countStarted(outcome, 'after_stop')).toBe(0);
      expect(countStarted(outcome, 'tail')).toBe(3);
    }, 20_000);
  });
});
