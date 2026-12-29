import { evalCel } from '../cel.ts';
import { validateBody, validateBodyIds } from '../dag-utils.ts';
import type { EngineEmitter } from '../emitter.ts';
import { NodeError } from '../errors.ts';
import type { CelContext } from '../expression-context.ts';
import {
  buildCheckpointContext,
  buildEntryContext,
  extendScope,
  selectDeclaredNeeds,
} from '../expression-context.ts';
import { runScheduler } from '../scheduler.ts';
import { SwitchNodeSchema } from '../schema.ts';
import type {
  BaseNodeData,
  ExecutionContext,
  NodeRunCompleted,
  NodeRunExited,
  NodeRunFailed,
  NodeRunOptions,
  ScopeEntryBase,
} from './base.ts';
import { BaseNode } from './base.ts';
import { nodeRegistry } from './registry.ts';

interface SwitchArm {
  readonly id: string;
  readonly condition: string | undefined;
  readonly bodyNodes: BaseNode[];
  readonly outputs: Readonly<Record<string, string>>;
}

interface SelectedArm {
  readonly arm: SwitchArm;
  readonly index: number;
}

interface ExecutedArm {
  readonly arm: SwitchArm;
  readonly checkpointCtx: CelContext;
}

interface SwitchNodeData extends BaseNodeData {
  arms: SwitchArm[];
  outputs: Readonly<Record<string, string>>;
}

/** `case` is present only when an arm matched; `output` holds exactly the node-level `outputs` keys in every outcome. */
type SwitchResult =
  | { matched: true; case: string; output: Record<string, unknown> }
  | { matched: false; output: Record<string, unknown> };

export class SwitchNode extends BaseNode<NodeRunCompleted | NodeRunExited | NodeRunFailed> {
  private readonly arms: SwitchArm[];
  private readonly outputs: Readonly<Record<string, string>>;

  public static override readonly type = 'switch';

  public static matches(raw: Record<string, unknown>): boolean {
    return 'switch' in raw;
  }

  public static parse(raw: Record<string, unknown>): SwitchNode {
    const data = SwitchNodeSchema.parse(raw);
    const arms = data.switch.cases.map(
      (entry): SwitchArm => ({
        id: entry.default === true ? 'default' : entry.id,
        condition: entry.default === true ? undefined : entry.case,
        bodyNodes: entry.nodes.map((node) => nodeRegistry.parseNode(node)),
        outputs: entry.outputs ?? {},
      })
    );

    return new SwitchNode({
      id: data.id,
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.depends_on !== undefined ? { depends_on: data.depends_on } : {}),
      ...(data.if !== undefined ? { if: data.if } : {}),
      ...(data.timeout !== undefined ? { timeout: data.timeout } : {}),
      arms,
      outputs: data.switch.outputs ?? {},
    });
  }

  public constructor(data: SwitchNodeData) {
    super(data);
    this.arms = data.arms;
    this.outputs = data.outputs;
  }

  public override validate(): void {
    for (const arm of this.arms) {
      validateBody(arm.bodyNodes);
    }
  }

  public override validateIds(seen: Set<string>): Set<string> {
    let claimed = super.validateIds(seen);

    for (const arm of this.arms) {
      claimed = validateBodyIds(claimed, arm.bodyNodes);
    }

    return claimed;
  }

  public override async run(
    options: NodeRunOptions
  ): Promise<NodeRunCompleted | NodeRunExited | NodeRunFailed> {
    const { ctx, platform, emitter, signal, runId, instancePath } = options;

    if (signal.aborted) {
      return {
        status: 'failed',
        error: this.error('Switch node cancelled', 'ENGINE_NODE_CANCELLED'),
      };
    }

    const dependencies = this.getDependencies();
    const entryCtx = buildEntryContext(ctx, dependencies);

    const selected = this.route(entryCtx);
    this.emitRouted(emitter, selected);

    if (selected === undefined) {
      return this.completed({ matched: false, output: this.resolveOutputs(entryCtx) });
    }

    const bodyCtx: ExecutionContext = {
      inputs: ctx.inputs,
      vars: ctx.vars,
      needs: new Map(),
      cwd: ctx.cwd,
      heimdall: ctx.heimdall,
      scopes: extendScope(ctx.scopes, this.id, {
        needs: selectDeclaredNeeds(ctx.needs, dependencies),
      } satisfies ScopeEntryBase),
    };

    const body = await runScheduler(selected.arm.bodyNodes, bodyCtx, {
      platform,
      emitter,
      signal,
      runId,
      scopePath: [...instancePath.slice(0, -1), `${this.id}[${selected.arm.id}]`],
    });

    if (signal.aborted) {
      return {
        status: 'failed',
        error: this.error('Switch node cancelled', 'ENGINE_NODE_CANCELLED'),
      };
    }

    if (body.outcome === 'exited') {
      return { status: 'exited', reason: body.exitReason, failure: !body.success };
    }

    if (!body.success) {
      return {
        status: 'failed',
        error: this.error(
          `Switch body of case '${selected.arm.id}' failed`,
          'ENGINE_SWITCH_BODY_FAILED',
          body.failure
        ),
      };
    }

    const output = this.resolveOutputs(entryCtx, {
      arm: selected.arm,
      checkpointCtx: buildCheckpointContext(ctx, dependencies, body.nodeResults),
    });

    return this.completed({ matched: true, case: selected.arm.id, output });
  }

  private route(entryCtx: CelContext): SelectedArm | undefined {
    for (const [index, arm] of this.arms.entries()) {
      if (arm.condition === undefined || this.evaluateCase(arm.id, arm.condition, entryCtx)) {
        return { arm, index };
      }
    }

    return undefined;
  }

  private evaluateCase(caseId: string, condition: string, entryCtx: CelContext): boolean {
    let result: unknown;
    try {
      result = evalCel(condition, entryCtx);
    } catch (err) {
      throw this.error(`Failed to evaluate case '${caseId}'`, 'ENGINE_CEL_ERROR', err);
    }

    if (typeof result !== 'boolean') {
      throw this.error(
        `case '${caseId}' must evaluate to a boolean, got ${typeof result}`,
        'ENGINE_CEL_ERROR'
      );
    }

    return result;
  }

  private emitRouted(emitter: EngineEmitter, selected: SelectedArm | undefined): void {
    const node = { nodeId: this.id, nodeName: this.displayName() };

    emitter.emit(
      'switch_routed',
      selected === undefined
        ? { ...node, matched: false }
        : { ...node, matched: true, case: selected.arm.id, index: selected.index }
    );
  }

  // Only the expression whose value is used is evaluated: an overridden key's default never is.
  private resolveOutputs(entryCtx: CelContext, executed?: ExecutedArm): Record<string, unknown> {
    const output: Record<string, unknown> = {};

    for (const [key, defaultExpr] of Object.entries(this.outputs)) {
      if (executed !== undefined && Object.hasOwn(executed.arm.outputs, key)) {
        output[key] = this.evaluateOutput(
          `output '${key}' of case '${executed.arm.id}'`,
          executed.arm.outputs[key]!,
          executed.checkpointCtx
        );
      } else {
        output[key] = this.evaluateOutput(`output '${key}'`, defaultExpr, entryCtx);
      }
    }

    return output;
  }

  private evaluateOutput(label: string, expr: string, evalCtx: CelContext): unknown {
    try {
      return evalCel(expr, evalCtx);
    } catch (err) {
      throw this.error(`Failed to evaluate ${label}`, 'ENGINE_CEL_ERROR', err);
    }
  }

  private completed(result: SwitchResult): NodeRunCompleted {
    return { status: 'completed', result };
  }

  private error(message: string, code: string, cause?: unknown): NodeError {
    return new NodeError(message, code, this.id, { nodeName: this.name, cause });
  }
}

nodeRegistry.register(SwitchNode);
