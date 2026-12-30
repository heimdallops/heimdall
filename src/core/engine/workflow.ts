// Side-effect imports: each node module self-registers into the global node
// registry on load. Removing them would leave the registry unable to build
// those node types.
import './nodes/agentic.ts';
import './nodes/approval.ts';
import './nodes/bash.ts';
import './nodes/exit.ts';
import './nodes/loop.ts';
import './nodes/switch.ts';
import './nodes/worktree.ts';

import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { load as loadYaml } from 'js-yaml';

import { DEFAULT_PLATFORM } from '../platform/index.ts';
import { createAdapterFactory } from './adapter-factory.ts';
import {
  topologicalSort,
  validateDependencyReferences,
  validateNodeIds,
  validateNoNodeTypes,
} from './dag-utils.ts';
import { heimdallDataDir } from './data-dir.ts';
import type { EngineEmitter } from './emitter.ts';
import { createEngineEmitter } from './emitter.ts';
import { EngineConfigError, EngineError, EngineValidationError } from './errors.ts';
import type { WorkflowEvents } from './event-translator.ts';
import { createEventTranslator } from './event-translator.ts';
import type { AdapterFactory, BaseNode, ExecutionContext } from './nodes/base.ts';
import { BreakNode } from './nodes/break.ts';
import { nodeRegistry } from './nodes/registry.ts';
import { runScheduler } from './scheduler.ts';
import type { InputDeclaration, WorkflowDefinition } from './schema.ts';
import { WorkflowDefinitionSchema } from './schema.ts';

export interface WorkflowRunOptions {
  readonly inputs: Record<string, string | number | bigint | boolean>;
  // The engine's internal events. Needed to answer approvals; to observe a run, use `Workflow.events`.
  readonly emitter?: EngineEmitter | undefined;
  readonly cwd?: string | undefined;
  readonly adapterFactory?: AdapterFactory | undefined;
  // External cancellation signal. When it fires, the scheduler stops dispatching,
  // drains in-flight nodes through the grace period, and aborts node runs.
  readonly signal?: AbortSignal | undefined;
}

export interface WorkflowResult {
  readonly success: boolean;
  readonly exitReason?: string | undefined;
}

// CEL reads a JS number as a double and a BigInt as an int, and rejects arithmetic mixing the
// two — so `integer` inputs are bound as BigInt to keep `inputs.count - 1` working.
const coerceDeclaredInteger = (
  name: string,
  value: string | number | bigint | boolean,
  type: InputDeclaration['type']
): string | number | bigint | boolean => {
  if (type !== 'integer' || typeof value !== 'number') {
    return value;
  }

  if (!Number.isInteger(value)) {
    throw new EngineConfigError(`Input '${name}' is declared as an integer but received ${value}`);
  }

  return BigInt(value);
};

/**
 * A parsed, validated workflow ready to execute.
 *
 * The two-step API (parse via {@link Workflow.from}, then {@link Workflow.run})
 * lets callers inspect required inputs and collect values before committing to a
 * run.
 */
export class Workflow {
  private readonly definition: WorkflowDefinition;
  private readonly sortedNodes: BaseNode[];
  private readonly translator = createEventTranslator();

  private started = false;

  private constructor(definition: WorkflowDefinition, sortedNodes: BaseNode[]) {
    this.definition = definition;
    this.sortedNodes = sortedNodes;
  }

  /**
   * Parse and validate a workflow YAML string into an executable {@link Workflow}.
   *
   * @throws {EngineValidationError} when the YAML is malformed or fails schema validation.
   * @throws {EngineConfigError} when the workflow graph is structurally invalid.
   */
  public static async from(yaml: string): Promise<Workflow> {
    const raw = Workflow.parseYaml(yaml);
    const definition = Workflow.validateDefinition(raw);
    const nodes = Workflow.buildNodes(definition);
    const sortedNodes = Workflow.validateGraph(nodes);

    return new Workflow(definition, sortedNodes);
  }

  /**
   * The declared inputs from the workflow definition, keyed by input name.
   * Empty when the workflow declares no inputs.
   */
  public get inputs(): ReadonlyMap<string, InputDeclaration> {
    return new Map(Object.entries(this.definition.inputs ?? {}));
  }

  /** The run's events. Subscribe before calling {@link Workflow.run}. */
  public get events(): WorkflowEvents {
    return this.translator;
  }

  /**
   * Execute the workflow with the supplied runtime inputs and options.
   *
   * @throws {EngineError} when called more than once on the same instance.
   * @throws {EngineConfigError} when a required input is missing and has no default.
   */
  public async run(options: WorkflowRunOptions): Promise<WorkflowResult> {
    if (this.started) {
      throw new EngineError(
        'Workflow.run() may only be called once per instance',
        'ENGINE_ALREADY_RUN'
      );
    }

    // Resolve inputs before burning the instance: a missing-input failure is a
    // recoverable pre-flight error that commits no side effects, so the caller
    // may retry. Setting `started` synchronously (before the first await) still
    // prevents two concurrent run() calls from both proceeding.
    const resolvedInputs = this.resolveInputs(options.inputs);
    this.started = true;

    const emitter = options.emitter ?? createEngineEmitter();
    const cwd = options.cwd ?? process.cwd();
    const adapterFactory = options.adapterFactory ?? createAdapterFactory();

    const runId = randomUUID();
    const runDir = join(heimdallDataDir(), 'runs', runId);
    const sessionDir = join(runDir, 'session');

    let result: WorkflowResult | undefined;
    let error: unknown;

    this.translator.attach(emitter, runId);

    try {
      emitter.emit('workflow_started', {
        workflow: this.definition.name,
        cwd,
        runDirectory: runDir,
      });
      await mkdir(sessionDir, { recursive: true });

      const ctx: ExecutionContext = {
        inputs: resolvedInputs,
        vars: this.definition.vars ?? {},
        needs: new Map(),
        cwd,
        heimdall: { run_cwd: cwd, session_dir: sessionDir },
        scopes: new Map(),
      };

      result = await runScheduler(this.sortedNodes, ctx, {
        platform: {
          factory: adapterFactory,
          defaultPlatform: this.definition.platform ?? DEFAULT_PLATFORM,
          defaultPlatformOptions: this.definition.platform_options,
        },
        emitter,
        signal: options.signal,
        runId,
        scopePath: [],
      });

      // Preserve the run dir on failure so session artifacts remain available
      // for post-mortem debugging; remove it only on success.
      if (result.success) {
        await rm(runDir, { recursive: true, force: true });
      }

      return { success: result.success, exitReason: result.exitReason };
    } catch (err) {
      error = err;
      throw err;
    } finally {
      // workflow_completed must always be the terminal event, even when mkdir,
      // the scheduler, or teardown throw. `result?.success ?? false` reports
      // failure when we never reached a scheduler result.
      emitter.emit('workflow_completed', {
        success: error === undefined && (result?.success ?? false),
        exitReason: result?.exitReason,
        error,
      });
    }
  }

  private resolveInputs(
    runtimeInputs: Record<string, string | number | bigint | boolean>
  ): Record<string, string | number | bigint | boolean> {
    const declared = this.definition.inputs ?? {};
    const resolved: Record<string, string | number | bigint | boolean> = {};
    const missing: string[] = [];

    for (const [name, declaration] of Object.entries(declared)) {
      if (name in runtimeInputs) {
        resolved[name] = coerceDeclaredInteger(name, runtimeInputs[name]!, declaration.type);
      } else if (declaration.default !== undefined) {
        resolved[name] = coerceDeclaredInteger(name, declaration.default, declaration.type);
      } else {
        missing.push(name);
      }
    }

    if (missing.length > 0) {
      throw new EngineConfigError(
        `Missing required input(s): ${missing.map((name) => `'${name}'`).join(', ')}`
      );
    }

    return resolved;
  }

  private static parseYaml(yaml: string): unknown {
    try {
      return loadYaml(yaml);
    } catch (err) {
      throw new EngineValidationError('Failed to parse workflow YAML', { cause: err });
    }
  }

  private static validateDefinition(raw: unknown): WorkflowDefinition {
    const result = WorkflowDefinitionSchema.safeParse(raw);

    if (!result.success) {
      throw new EngineValidationError('Workflow failed schema validation', { cause: result.error });
    }

    return result.data;
  }

  private static buildNodes(definition: WorkflowDefinition): BaseNode[] {
    return definition.nodes.map((node) => nodeRegistry.parseNode(node));
  }

  private static validateGraph(nodes: BaseNode[]): BaseNode[] {
    validateNodeIds(nodes);
    validateDependencyReferences(nodes);
    const sortedNodes = topologicalSort(nodes);
    // BreakNode is only meaningful inside a loop body; at top level there is no
    // loop to break, so its presence is a workflow authoring error.
    validateNoNodeTypes(nodes, [BreakNode]);

    for (const node of nodes) {
      node.validate();
    }

    return sortedNodes;
  }
}
