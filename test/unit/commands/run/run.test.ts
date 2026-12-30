import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CliContext } from '../../../../src/cli/context.ts';
import type { RunInput } from '../../../../src/commands/run/run.ts';
import type { ApprovalResult, EngineEmitter } from '../../../../src/core/engine/emitter.ts';
import { EngineConfigError, EngineValidationError } from '../../../../src/core/engine/errors.ts';
import type { WorkflowResult } from '../../../../src/core/engine/workflow.ts';
import { CliError, ERROR_CODE, EXIT_CODE } from '../../../../src/errors/cli-error.ts';
import type { Printer } from '../../../../src/output/printer.ts';

// ---------------------------------------------------------------------------
// Module mocks — declared before any imports of the module under test
// ---------------------------------------------------------------------------

// Keep a module-level reference to the Workflow.from mock so we can configure
// it per-test without accessing an unbound static method in every test body.
// Typed to match the signature of Workflow.from (string => Promise<Workflow>).
const workflowFromMock = vi.fn<(yaml: string) => Promise<WorkflowResult>>();

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
}));

vi.mock('@inquirer/prompts', () => ({
  confirm: vi.fn(),
  input: vi.fn(),
  select: vi.fn(),
}));

vi.mock('../../../../src/core/engine/emitter.ts', () => ({
  createEngineEmitter: vi.fn(),
}));

vi.mock('../../../../src/core/engine/workflow.ts', () => ({
  Workflow: {
    from: workflowFromMock,
  },
}));

// Import the module under test AFTER mocks are declared.
const { run } = await import('../../../../src/commands/run/run.ts');

// Import the mocked modules so we can configure them.
const { readFile } = await import('node:fs/promises');
const { confirm, input, select } = await import('@inquirer/prompts');
const { createEngineEmitter } = await import('../../../../src/core/engine/emitter.ts');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type PrinterSpy = Mock<(message: string) => void>;

interface SpiedPrinter extends Printer {
  readonly info: PrinterSpy;
  readonly success: PrinterSpy;
  readonly warn: PrinterSpy;
  readonly error: PrinterSpy;
  readonly out: PrinterSpy;
  readonly verbose: PrinterSpy;
  readonly debug: PrinterSpy;
}

/**
 * A Workflow-like stub whose run() is controlled per-test.
 * Using Mock<...> for run() gives mockImplementation() its proper type so
 * Promise-returning implementations don't trigger @typescript-eslint/no-misused-promises.
 */
type InputType = 'string' | 'number' | 'integer' | 'boolean';

interface WorkflowStub {
  inputs: Map<string, { default?: string; type?: InputType }>;
  run: Mock<
    (options: { inputs: Record<string, string | number | boolean> }) => Promise<WorkflowResult>
  >;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal CliContext stub backed by vi.fn() spy methods on the printer.
 * stdout is a PassThrough so tests can inspect JSON output when needed.
 */
const makeCtx = (overrides: Partial<CliContext> = {}): CliContext & { printer: SpiedPrinter } => {
  // Default to an interactive stdout so approval prompts run; individual tests
  // override with a non-TTY stream to exercise the auto-decline path.
  const stdout = Object.assign(new PassThrough(), { isTTY: true });
  const printer: SpiedPrinter = {
    out: vi.fn<(message: string) => void>(),
    info: vi.fn<(message: string) => void>(),
    success: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
    error: vi.fn<(message: string) => void>(),
    verbose: vi.fn<(message: string) => void>(),
    debug: vi.fn<(message: string) => void>(),
  };

  return {
    cwd: '/test/cwd',
    config: { json: false, verbose: false, debug: false, quiet: false },
    printer,
    stdout,
    stderr: new PassThrough(),
    isTui: false,
    ...overrides,
  } as CliContext & { printer: SpiedPrinter };
};

/**
 * Build a minimal RunInput.
 */
const makeInput = (overrides: Partial<RunInput> = {}): RunInput => ({
  file: 'workflow.yaml',
  inputs: {},
  approve: false,
  ...overrides,
});

/**
 * Create an EventEmitter typed as EngineEmitter.
 */
const makeEmitter = (): EngineEmitter => new EventEmitter() as EngineEmitter;

/**
 * Build a minimal WorkflowStub with controllable inputs and run() behavior.
 */
const makeWorkflowStub = (
  inputDeclarations: Map<string, { default?: string; type?: InputType }> = new Map(),
  runResult: WorkflowResult = { success: true }
): WorkflowStub => ({
  inputs: inputDeclarations,
  run: vi
    .fn<
      (options: { inputs: Record<string, string | number | boolean> }) => Promise<WorkflowResult>
    >()
    .mockResolvedValue(runResult),
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('run command — run()', () => {
  let emitter: EngineEmitter;

  beforeEach(() => {
    vi.clearAllMocks();

    emitter = makeEmitter();
    vi.mocked(createEngineEmitter).mockReturnValue(emitter);

    // Default: readFile resolves with valid YAML content.
    // `as never` bypasses the overloaded readFile signature safely — this is the
    // correct pattern for mocking overloaded built-in functions with vi.fn().
    vi.mocked(readFile).mockResolvedValue('yaml content');

    // Default: Workflow.from() returns a stub with no inputs and success result.
    workflowFromMock.mockResolvedValue(makeWorkflowStub() as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // File I/O errors
  // -------------------------------------------------------------------------

  describe('file not found', () => {
    it('throws CliError with FILE_NOT_FOUND code when readFile rejects', async () => {
      const err = Object.assign(new Error('no such file'), { code: 'ENOENT' });
      vi.mocked(readFile).mockRejectedValue(err);

      const ctx = makeCtx();

      await expect(run(ctx, makeInput())).rejects.toMatchObject({
        code: ERROR_CODE.FILE_NOT_FOUND,
      });
    });

    it('wraps any readFile rejection in a CliError, not just ENOENT', async () => {
      vi.mocked(readFile).mockRejectedValue(new Error('EACCES: permission denied'));

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe(ERROR_CODE.WORKFLOW_CONFIG_ERROR);
      expect((err as CliError).exitCode).toBe(EXIT_CODE.WORKFLOW_CONFIG);
    });

    it('includes the user-supplied file path in the error message', async () => {
      const fsErr = Object.assign(new Error('no such file'), { code: 'ENOENT' });
      vi.mocked(readFile).mockRejectedValue(fsErr);

      const ctx = makeCtx({ cwd: '/my/cwd' });
      const err = await run(ctx, makeInput({ file: 'sub/workflow.yaml' })).catch((e: unknown) => e);

      expect((err as CliError).message).toContain('sub/workflow.yaml');
    });
  });

  // -------------------------------------------------------------------------
  // Workflow.from() errors
  // -------------------------------------------------------------------------

  describe('Workflow.from() — EngineValidationError', () => {
    it('throws CliError with WORKFLOW_INVALID code', async () => {
      workflowFromMock.mockRejectedValue(new EngineValidationError('Bad YAML'));

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe(ERROR_CODE.WORKFLOW_INVALID);
    });

    it('surfaces the engine error message in the CliError', async () => {
      const cause = new Error('unexpected token at line 3');
      workflowFromMock.mockRejectedValue(
        new EngineValidationError('Workflow failed schema validation', { cause })
      );

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect((err as CliError).message).toContain('Workflow failed schema validation');
      expect((err as CliError).message).toContain('unexpected token at line 3');
    });
  });

  describe('Workflow.from() — EngineConfigError', () => {
    it('throws CliError with WORKFLOW_CONFIG_ERROR code', async () => {
      workflowFromMock.mockRejectedValue(new EngineConfigError('Cycle detected'));

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe(ERROR_CODE.WORKFLOW_CONFIG_ERROR);
    });

    it('re-throws unexpected errors from Workflow.from() without wrapping', async () => {
      const unexpected = new TypeError('completely unexpected');
      workflowFromMock.mockRejectedValue(unexpected);

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect(err).toBe(unexpected);
    });
  });

  // -------------------------------------------------------------------------
  // Input validation — unknown key
  // -------------------------------------------------------------------------

  describe('unknown --input key', () => {
    it('throws CliError with UNKNOWN_INPUT code when a key is not declared', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map()) as never);

      const ctx = makeCtx();
      const err = await run(ctx, makeInput({ inputs: { ghost: 'value' } })).catch(
        (e: unknown) => e
      );

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe(ERROR_CODE.UNKNOWN_INPUT);
    });

    it('names the unknown key in the error message', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map()) as never);

      const ctx = makeCtx();
      const err = await run(ctx, makeInput({ inputs: { ghost: 'value' } })).catch(
        (e: unknown) => e
      );

      expect((err as CliError).message).toContain('ghost');
    });

    it('rejects the first unknown key seen even when the workflow declares other inputs', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map([['known', {}]])) as never);

      const ctx = makeCtx();
      const err = await run(ctx, makeInput({ inputs: { known: 'x', unknown_key: 'y' } })).catch(
        (e: unknown) => e
      );

      expect((err as CliError).code).toBe(ERROR_CODE.UNKNOWN_INPUT);
      expect((err as CliError).message).toContain('unknown_key');
    });
  });

  // -------------------------------------------------------------------------
  // Input validation — missing required inputs
  // -------------------------------------------------------------------------

  describe('missing required inputs', () => {
    it('throws CliError with MISSING_INPUTS code when a required input has no value', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map([['token', {}]])) as never);

      const ctx = makeCtx();
      const err = await run(ctx, makeInput({ inputs: {} })).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe(ERROR_CODE.MISSING_INPUTS);
    });

    it('lists all missing input names in the error message', async () => {
      workflowFromMock.mockResolvedValue(
        makeWorkflowStub(
          new Map([
            ['token', {}],
            ['region', {}],
          ])
        ) as never
      );

      const ctx = makeCtx();
      const err = await run(ctx, makeInput({ inputs: {} })).catch((e: unknown) => e);

      const { message } = err as CliError;
      expect(message).toContain('token');
      expect(message).toContain('region');
    });

    it('does not throw MISSING_INPUTS when the input has a default value', async () => {
      const workflowStub = makeWorkflowStub(new Map([['region', { default: 'us-east-1' }]]));
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();

      // No inputs provided — region has a default so it should be fine
      await expect(run(ctx, makeInput({ inputs: {} }))).resolves.toBeUndefined();
    });

    it('does not throw when all required inputs are provided', async () => {
      const workflowStub = makeWorkflowStub(new Map([['token', {}]]));
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();

      await expect(run(ctx, makeInput({ inputs: { token: 'abc' } }))).resolves.toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Input edge cases
  // -------------------------------------------------------------------------

  describe('input edge cases', () => {
    it('passes input values to workflow.run() unchanged, including "=" characters', async () => {
      // The RunInput.inputs map already merges duplicates (via parseInputFlag in command.ts).
      // Verify that the value passed through arrives intact in workflow.run().
      const workflowStub = makeWorkflowStub(new Map([['url', {}]]));
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput({ inputs: { url: 'https://x.com?a=1&b=2' } }));

      expect(workflowStub.run).toHaveBeenCalledWith(
        expect.objectContaining({ inputs: { url: 'https://x.com?a=1&b=2' } })
      );
    });
  });

  // -------------------------------------------------------------------------
  // Input coercion — typed inputs
  // -------------------------------------------------------------------------

  describe('input coercion', () => {
    const runWith = async (
      declarations: Map<string, { default?: string; type?: InputType }>,
      inputs: Record<string, string>
    ): Promise<WorkflowStub> => {
      const stub = makeWorkflowStub(declarations);
      workflowFromMock.mockResolvedValue(stub as never);
      await run(makeCtx(), makeInput({ inputs }));

      return stub;
    };

    it('coerces a number input to a real number before running', async () => {
      const stub = await runWith(new Map([['count', { type: 'number' }]]), { count: '5' });

      expect(stub.run).toHaveBeenCalledWith(expect.objectContaining({ inputs: { count: 5 } }));
    });

    it('coerces an integer input to a real number before running', async () => {
      const stub = await runWith(new Map([['n', { type: 'integer' }]]), { n: '42' });

      expect(stub.run).toHaveBeenCalledWith(expect.objectContaining({ inputs: { n: 42 } }));
    });

    it('coerces boolean inputs from "true"/"false"', async () => {
      const stub = await runWith(
        new Map([
          ['on', { type: 'boolean' }],
          ['off', { type: 'boolean' }],
        ]),
        { on: 'true', off: 'false' }
      );

      expect(stub.run).toHaveBeenCalledWith(
        expect.objectContaining({ inputs: { on: true, off: false } })
      );
    });

    it('leaves string inputs untouched', async () => {
      const stub = await runWith(new Map([['name', { type: 'string' }]]), { name: '5' });

      expect(stub.run).toHaveBeenCalledWith(expect.objectContaining({ inputs: { name: '5' } }));
    });

    it('throws INVALID_INPUT when a number input is not numeric', async () => {
      const stub = makeWorkflowStub(new Map([['count', { type: 'number' }]]));
      workflowFromMock.mockResolvedValue(stub as never);

      const err = await run(makeCtx(), makeInput({ inputs: { count: 'abc' } })).catch(
        (e: unknown) => e
      );

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe(ERROR_CODE.INVALID_INPUT);
      expect((err as CliError).exitCode).toBe(EXIT_CODE.USAGE);
      expect(stub.run).not.toHaveBeenCalled();
    });

    it('throws INVALID_INPUT when an integer input is a non-integer number', async () => {
      const stub = makeWorkflowStub(new Map([['n', { type: 'integer' }]]));
      workflowFromMock.mockResolvedValue(stub as never);

      const err = await run(makeCtx(), makeInput({ inputs: { n: '4.5' } })).catch(
        (e: unknown) => e
      );

      expect((err as CliError).code).toBe(ERROR_CODE.INVALID_INPUT);
    });

    it('throws INVALID_INPUT when a boolean input is neither true nor false', async () => {
      const stub = makeWorkflowStub(new Map([['flag', { type: 'boolean' }]]));
      workflowFromMock.mockResolvedValue(stub as never);

      const err = await run(makeCtx(), makeInput({ inputs: { flag: 'yes' } })).catch(
        (e: unknown) => e
      );

      expect((err as CliError).code).toBe(ERROR_CODE.INVALID_INPUT);
    });
  });

  // -------------------------------------------------------------------------
  // Engine event → printer method mapping
  // -------------------------------------------------------------------------

  describe('engine event listeners', () => {
    /**
     * Build a workflow stub whose run() emits the given events before resolving.
     * The run() implementation is a plain synchronous-returning function that
     * returns a resolved Promise — avoids the `no-misused-promises` rule.
     */
    const makeWorkflowWithEvents = (events: (() => void)[]): WorkflowStub => {
      const stub = makeWorkflowStub();

      stub.run.mockImplementation((): Promise<WorkflowResult> => {
        for (const emitFn of events) {
          emitFn();
        }

        return Promise.resolve({ success: true });
      });

      return stub;
    };

    it.each<[string, unknown, string]>([
      ['an Error', new Error('listener boom'), 'listener boom'],
      ['a non-Error value', 'string boom', 'string boom'],
    ])('warns when an event listener throws %s', async (_, error, message) => {
      const ctx = makeCtx();
      await run(ctx, makeInput());

      const [onListenerError] = vi.mocked(createEngineEmitter).mock.calls[0]!;
      onListenerError!(error);

      expect(ctx.printer.warn).toHaveBeenCalledWith(`Event listener failed: ${message}`);
    });

    it('calls printer.info when node_started fires', async () => {
      const workflowStub = makeWorkflowWithEvents([
        (): void => {
          emitter.emit('node_started', { nodeId: 'n1', nodeName: 'My Node' });
        },
      ]);
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(ctx.printer.info).toHaveBeenCalledWith(expect.stringContaining('My Node'));
    });

    it('calls printer.success when node_completed fires', async () => {
      const workflowStub = makeWorkflowWithEvents([
        (): void => {
          emitter.emit('node_completed', { nodeId: 'n1', nodeName: 'My Node', result: {} });
        },
      ]);
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(ctx.printer.success).toHaveBeenCalledWith(expect.stringContaining('My Node'));
    });

    it('calls printer.warn when node_skipped fires', async () => {
      const workflowStub = makeWorkflowWithEvents([
        (): void => {
          emitter.emit('node_skipped', { nodeId: 'n1', nodeName: 'My Node' });
        },
      ]);
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(ctx.printer.warn).toHaveBeenCalledWith(expect.stringContaining('My Node'));
    });

    it('calls printer.warn when node_cancelled fires', async () => {
      const workflowStub = makeWorkflowWithEvents([
        (): void => {
          emitter.emit('node_cancelled', { nodeId: 'n1', nodeName: 'My Node' });
        },
      ]);
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(ctx.printer.warn).toHaveBeenCalledWith(expect.stringContaining('My Node'));
    });

    it('calls printer.error when node_failed fires with an Error object', async () => {
      const workflowStub = makeWorkflowWithEvents([
        (): void => {
          emitter.emit('node_failed', {
            nodeId: 'n1',
            nodeName: 'My Node',
            error: new Error('boom'),
          });
        },
      ]);
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(ctx.printer.error).toHaveBeenCalledWith(expect.stringContaining('My Node'));
      expect(ctx.printer.error).toHaveBeenCalledWith(expect.stringContaining('boom'));
    });

    it('calls printer.error when node_failed fires with a non-Error value', async () => {
      const workflowStub = makeWorkflowWithEvents([
        (): void => {
          emitter.emit('node_failed', {
            nodeId: 'n1',
            nodeName: 'Fail Step',
            error: 'string error',
          });
        },
      ]);
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(ctx.printer.error).toHaveBeenCalledWith(expect.stringContaining('string error'));
    });

    it('prints the cause message when node_failed fires with a wrapped error', async () => {
      const workflowStub = makeWorkflowWithEvents([
        (): void => {
          emitter.emit('node_failed', {
            nodeId: 'n1',
            nodeName: 'Ask',
            error: new Error('Node failed (node: "Ask")', {
              cause: new Error('Native CLI binary for darwin-arm64 not found'),
            }),
          });
        },
      ]);
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(ctx.printer.error).toHaveBeenCalledWith(
        'Node failed: Ask — Native CLI binary for darwin-arm64 not found'
      );
    });
  });

  // -------------------------------------------------------------------------
  // Workflow result handling
  // -------------------------------------------------------------------------

  describe('workflow completion', () => {
    it('calls printer.success with a completion message when the workflow succeeds', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map(), { success: true }) as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      // At least one printer.success call should mention completion
      const calls = vi.mocked(ctx.printer.success).mock.calls.map(([msg]) => msg);
      expect(calls.some((m) => /complet/i.test(m))).toBe(true);
    });

    it('throws CliError when the workflow result has success:false', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map(), { success: false }) as never);

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(CliError);
    });

    it('includes the exitReason in the CliError message when the workflow fails with a reason', async () => {
      workflowFromMock.mockResolvedValue(
        makeWorkflowStub(new Map(), { success: false, exitReason: 'gate_rejected' }) as never
      );

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect((err as CliError).message).toContain('gate_rejected');
    });
  });

  describe('cancellation', () => {
    const runCancelled = async (ctx: CliContext, result: WorkflowResult): Promise<void> => {
      const controller = new AbortController();
      const workflowStub = makeWorkflowStub();
      workflowStub.run.mockImplementation((): Promise<WorkflowResult> => {
        controller.abort();

        return Promise.resolve(result);
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      await run(ctx, makeInput(), controller.signal);
    };

    it.each([
      { mode: 'human', json: false },
      { mode: 'JSON', json: true },
    ])(
      'rejects without reporting success in $mode mode when the workflow resolves successfully',
      async ({ json }) => {
        const ctx = makeCtx({ config: { json, verbose: false, debug: false, quiet: false } });

        await expect(runCancelled(ctx, { success: true })).rejects.toMatchObject({
          name: 'AbortError',
        });

        expect(ctx.printer.success).not.toHaveBeenCalled();
        expect(ctx.printer.out).not.toHaveBeenCalled();
      }
    );

    it('still writes the failed result in JSON mode', async () => {
      const ctx = makeCtx({ config: { json: true, verbose: false, debug: false, quiet: false } });

      await expect(runCancelled(ctx, { success: false })).rejects.toMatchObject({
        code: ERROR_CODE.WORKFLOW_FAILED,
      });

      expect(ctx.printer.out).toHaveBeenCalledWith(JSON.stringify({ success: false }));
    });
  });

  // -------------------------------------------------------------------------
  // JSON mode
  // -------------------------------------------------------------------------

  describe('--json flag', () => {
    it('prints {"success":true,...} via printer.out when the workflow succeeds in JSON mode', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map(), { success: true }) as never);

      const ctx = makeCtx({
        config: { json: true, verbose: false, debug: false, quiet: false },
      });
      await run(ctx, makeInput());

      expect(ctx.printer.out).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(ctx.printer.out.mock.calls[0]![0]) as Record<string, unknown>;
      expect(parsed['success']).toBe(true);
    });

    it('prints {"success":false,...} via printer.out when the workflow fails in JSON mode', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map(), { success: false }) as never);

      const ctx = makeCtx({
        config: { json: true, verbose: false, debug: false, quiet: false },
      });

      await run(ctx, makeInput()).catch((): void => {
        // failure path throws — that is expected; we still want to check the output
      });

      expect(ctx.printer.out).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(ctx.printer.out.mock.calls[0]![0]) as Record<string, unknown>;
      expect(parsed['success']).toBe(false);
    });

    it('does not call printer.success with a workflow-complete message in JSON mode', async () => {
      workflowFromMock.mockResolvedValue(makeWorkflowStub(new Map(), { success: true }) as never);

      const ctx = makeCtx({
        config: { json: true, verbose: false, debug: false, quiet: false },
      });
      await run(ctx, makeInput());

      // printer.success may be called for node events, but NOT for the workflow-level message
      const completionCalls = vi
        .mocked(ctx.printer.success)
        .mock.calls.filter(([msg]) => /workflow complet/i.test(msg));
      expect(completionCalls).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // approval_requested — non-JSON mode
  // -------------------------------------------------------------------------

  describe('approval_requested — interactive mode', () => {
    const makeApprovalWorkflowStub = (
      enableFeedback: boolean,
      onResolve: (result: ApprovalResult) => void
    ): WorkflowStub => {
      const stub = makeWorkflowStub();

      stub.run.mockImplementation((): Promise<WorkflowResult> => {
        emitter.emit('approval_requested', {
          nodeId: 'n1',
          nodeName: 'Gate',
          message: 'Continue?',
          enableFeedback,
          resolve: onResolve,
        });

        // Give the async prompt handler a chance to run before the workflow "completes".
        // Three chained microtask ticks cover the worst case of two sequential prompt
        // awaits (e.g. select + feedback) plus the async wrapper.
        return Promise.resolve()
          .then(() => Promise.resolve())
          .then(() => Promise.resolve())
          .then(() => ({ success: true }));
      });

      return stub;
    };

    it('confirms approval when the user approves (no feedback)', async () => {
      vi.mocked(confirm).mockResolvedValue(true);

      let resolvedResult: ApprovalResult | undefined;
      const workflowStub = makeApprovalWorkflowStub(false, (result): void => {
        resolvedResult = result;
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Gate') as string }),
        expect.anything()
      );
      expect(resolvedResult).toEqual({ approved: true });
    });

    it('calls resolve({approved:false}) when the user denies', async () => {
      vi.mocked(confirm).mockResolvedValue(false);

      let resolvedResult: ApprovalResult | undefined;
      const workflowStub = makeApprovalWorkflowStub(false, (result): void => {
        resolvedResult = result;
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(resolvedResult).toBeDefined();
      expect(resolvedResult!.approved).toBe(false);
    });

    it('treats feedback as a reject-with-guidance third choice (not a follow-up) when the user picks it', async () => {
      vi.mocked(select).mockResolvedValue('feedback');
      vi.mocked(input).mockResolvedValue('needs work');

      let resolvedResult: ApprovalResult | undefined;
      const workflowStub = makeApprovalWorkflowStub(true, (result): void => {
        resolvedResult = result;
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      // A single select with three choices, not a yes/no plus a separate question.
      expect(confirm).not.toHaveBeenCalled();
      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({
          choices: expect.arrayContaining([
            expect.objectContaining({ value: 'feedback' }),
          ]) as unknown,
        }),
        expect.anything()
      );
      // Feedback is a rejection that carries guidance, not an approval.
      expect(resolvedResult?.approved).toBe(false);
      expect(resolvedResult?.feedback).toBe('needs work');
    });

    it('does NOT prompt for feedback when the user rejects', async () => {
      vi.mocked(select).mockResolvedValue('reject');

      let resolvedResult: ApprovalResult | undefined;
      const workflowStub = makeApprovalWorkflowStub(true, (result): void => {
        resolvedResult = result;
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput());

      expect(input).not.toHaveBeenCalled();
      expect(resolvedResult).toEqual({ approved: false });
    });

    it('auto-declines without prompting when stdout is not a TTY', async () => {
      let resolvedResult: ApprovalResult | undefined;
      const workflowStub = makeApprovalWorkflowStub(false, (result): void => {
        resolvedResult = result;
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      // A piped/redirected stdout leaves isTTY undefined.
      const ctx = makeCtx({ stdout: new PassThrough() });
      await run(ctx, makeInput());

      expect(confirm).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(resolvedResult).toEqual({ approved: false });
    });

    it('auto-approves without prompting when --approve is set', async () => {
      let resolvedResult: ApprovalResult | undefined;
      const workflowStub = makeApprovalWorkflowStub(true, (result): void => {
        resolvedResult = result;
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      await run(ctx, makeInput({ approve: true }));

      expect(confirm).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
      expect(resolvedResult).toEqual({ approved: true });
    });

    const unansweredPrompt = new Promise<never>(() => undefined);

    it('closes an open approval prompt when the run is cancelled', async () => {
      vi.mocked(confirm).mockReturnValue(unansweredPrompt);
      workflowFromMock.mockResolvedValue(makeApprovalWorkflowStub(false, vi.fn()) as never);
      const controller = new AbortController();

      await run(makeCtx(), makeInput(), controller.signal);
      const promptSignal = vi.mocked(confirm).mock.calls[0]![1]?.signal;
      expect(promptSignal?.aborted).toBe(false);

      controller.abort();

      expect(promptSignal?.aborted).toBe(true);
    });

    it('closes the feedback prompt when the run is cancelled', async () => {
      vi.mocked(select).mockResolvedValue('feedback');
      vi.mocked(input).mockReturnValue(unansweredPrompt);
      workflowFromMock.mockResolvedValue(makeApprovalWorkflowStub(true, vi.fn()) as never);
      const controller = new AbortController();

      await run(makeCtx(), makeInput(), controller.signal);
      const selectSignal = vi.mocked(select).mock.calls[0]![1]?.signal;
      const inputSignal = vi.mocked(input).mock.calls[0]![1]?.signal;
      expect(selectSignal?.aborted).toBe(false);
      expect(inputSignal?.aborted).toBe(false);

      controller.abort();

      expect(selectSignal?.aborted).toBe(true);
      expect(inputSignal?.aborted).toBe(true);
    });

    it('closes an open approval prompt when another prompt fails', async () => {
      vi.mocked(confirm)
        .mockReturnValueOnce(unansweredPrompt)
        .mockRejectedValueOnce(new Error('tty closed'));
      const workflowStub = makeWorkflowStub();
      workflowStub.run.mockImplementation(async (): Promise<WorkflowResult> => {
        for (const nodeId of ['first', 'second']) {
          emitter.emit('approval_requested', {
            nodeId,
            nodeName: nodeId,
            message: 'Continue?',
            enableFeedback: false,
            resolve: vi.fn(),
          });
        }

        // Lets the rejected prompt be handled before the workflow settles.
        await new Promise((done) => setImmediate(done));

        return { success: true };
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      await expect(run(makeCtx(), makeInput())).rejects.toThrow('Approval prompt failed');

      expect(vi.mocked(confirm).mock.calls[0]![1]?.signal?.aborted).toBe(true);
    });

    it('fails the run when the approval prompt throws', async () => {
      vi.mocked(confirm).mockRejectedValue(new Error('tty closed'));

      const workflowStub = makeApprovalWorkflowStub(false, vi.fn());
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx();
      const err = await run(ctx, makeInput()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).message).toContain('Approval prompt failed');

      // The prompt failure must cancel the run via the abort signal rather than
      // resolving the gate as declined and letting the engine continue.
      const runOptions = workflowStub.run.mock.calls[0]![0] as { signal?: AbortSignal };
      expect(runOptions.signal?.aborted).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // approval_requested — JSON mode
  // -------------------------------------------------------------------------

  describe('approval_requested — JSON mode', () => {
    it('calls resolve({approved:false}) without prompting in JSON mode', async () => {
      let resolvedResult: ApprovalResult | undefined;

      const workflowStub = makeWorkflowStub();
      workflowStub.run.mockImplementation((): Promise<WorkflowResult> => {
        emitter.emit('approval_requested', {
          nodeId: 'n1',
          nodeName: 'Gate',
          message: 'Continue?',
          enableFeedback: false,
          resolve: (result): void => {
            resolvedResult = result;
          },
        });

        return Promise.resolve({ success: true });
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx({
        config: { json: true, verbose: false, debug: false, quiet: false },
      });
      await run(ctx, makeInput());

      expect(resolvedResult).toBeDefined();
      expect(resolvedResult!.approved).toBe(false);
      // No interactive prompt should be shown in JSON mode.
      expect(confirm).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
    });

    it('logs a plain warning via printer.warn (not a JSON event) in JSON mode', async () => {
      const workflowStub = makeWorkflowStub();
      workflowStub.run.mockImplementation((): Promise<WorkflowResult> => {
        emitter.emit('approval_requested', {
          nodeId: 'approval-node',
          nodeName: 'Gate',
          message: 'Please approve',
          enableFeedback: false,
          resolve: vi.fn(),
        });

        return Promise.resolve({ success: true });
      });
      workflowFromMock.mockResolvedValue(workflowStub as never);

      const ctx = makeCtx({
        config: { json: true, verbose: false, debug: false, quiet: false },
      });
      await run(ctx, makeInput());

      const warning = vi.mocked(ctx.printer.warn).mock.calls.find(([msg]) => msg.includes('Gate'));
      expect(warning).toBeDefined();
      // The message must be human-readable, not a serialized JSON event.
      expect(warning![0]).not.toContain('"event"');
    });
  });
});
