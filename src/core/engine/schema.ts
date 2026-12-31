import { z } from 'zod';

import { platformSchema } from '../platform/index.ts';

export const RetryPolicySchema = z.strictObject({
  max_attempts: z.number().min(0).optional(),
  initial_delay_ms: z.number().min(0).optional(),
  max_delay_ms: z.number().min(0).optional(),
});

export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

export const InputDeclarationSchema = z
  .strictObject({
    type: z.enum(['string', 'number', 'integer', 'boolean']),
    description: z.string().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.default === undefined) {
      return;
    }

    const expectedJsType = data.type === 'integer' ? 'number' : data.type;

    if (typeof data.default !== expectedJsType) {
      ctx.addIssue({
        code: 'invalid_type',
        path: ['default'],
        expected: data.type === 'integer' ? 'int' : data.type,
        input: data.default,
      });
    }

    if (
      data.type === 'integer' &&
      typeof data.default === 'number' &&
      !Number.isInteger(data.default)
    ) {
      ctx.addIssue({
        code: 'invalid_type',
        path: ['default'],
        expected: 'int',
        input: data.default,
        message: 'default must be an integer',
      });
    }
  });

export type InputDeclaration = z.infer<typeof InputDeclarationSchema>;

const idPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The CEL context sanitizer drops these keys from every expression context.
const blockedKeys = new Set(['__proto__', 'constructor', 'prototype']);

const NodeIdSchema = z
  .string()
  .regex(idPattern, `Node id must match ${idPattern.source}`)
  .refine((id) => !blockedKeys.has(id), {
    message: `Node id must not be one of: ${[...blockedKeys].join(', ')}`,
  });

// Checked on the raw input because z.record skips a __proto__ key without validating it.
const OutputsSchema = z
  .unknown()
  .superRefine((outputs, ctx) => {
    if (typeof outputs !== 'object' || outputs === null) {
      return;
    }

    for (const key of blockedKeys) {
      if (Object.hasOwn(outputs, key)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Output key must not be one of: ${[...blockedKeys].join(', ')}`,
        });
      }
    }
  })
  .pipe(z.record(z.string(), z.string()));

const BaseNodeSchema = z.strictObject({
  id: NodeIdSchema,
  name: z.string().optional(),
  depends_on: z.array(NodeIdSchema).optional(),
  if: z.string().optional(),
  timeout: z.number().min(0).optional(),
  retries: RetryPolicySchema.optional(),
});

export const BashNodeSchema = BaseNodeSchema.extend({
  bash: z.string(),
  env: z.record(z.string(), z.string()).optional(),
  output_format: z.enum(['text', 'json']).optional(),
});

export const AgenticBaseNodeSchema = BaseNodeSchema.extend({
  platform: platformSchema.optional(),
  platform_options: z.record(z.string(), z.unknown()).optional(),
  session: z.string().optional(),
  output_format: z.record(z.string(), z.unknown()).optional(),
});

export const AgentNodeSchema = AgenticBaseNodeSchema.extend({
  agent: z.string().min(1, 'agent must not be empty'),
  instructions: z.string().optional(),
});

export const PromptNodeSchema = AgenticBaseNodeSchema.extend({
  prompt: z.string(),
});

export const PromptFileNodeSchema = AgenticBaseNodeSchema.extend({
  prompt_file: z.string(),
});

export const ApprovalNodeSchema = BaseNodeSchema.extend({
  approval: z.strictObject({
    message: z.string(),
    exit_on_no: z.boolean().default(false),
    enable_feedback: z.boolean().default(false),
  }),
});

export const ExitNodeSchema = BaseNodeSchema.extend({
  exit: z.strictObject({
    reason: z.string().optional(),
    failure: z.boolean().optional(),
  }),
});

export const BreakNodeSchema = BaseNodeSchema.extend({
  break: z.unknown(),
}).superRefine((data, ctx) => {
  if (!('break' in data)) {
    ctx.addIssue({ code: 'custom', path: ['break'], message: "'break' field is required" });
  }
});

// Any node: `id` is the only universally-required field. Type-specific fields are validated
// by each node's own schema (run via the registry's parseNode()), not here — so the registry
// is the single place that recognizes node types, rather than a closed union this schema
// would have to enumerate. Loop bodies are likewise validated by LoopNode.validate(), not
// recursively here.
export const NodeSchema = z.object({ id: NodeIdSchema }).loose();

export type Node = z.infer<typeof NodeSchema>;

export type LoopNode = z.infer<typeof BaseNodeSchema> & {
  loop: {
    until?: string | undefined;
    while?: string | undefined;
    max_iterations?: number | undefined;
    nodes: Node[];
    outputs?: Record<string, string> | undefined;
  };
};

// A node that runs other nodes is never retried as a whole; its body nodes carry their own retries.
const unsupportedRetries = (nodeType: string): z.ZodOptional<z.ZodNever> =>
  z
    .never({
      error: `retries is not supported on a ${nodeType} node; set retries on the nodes inside it`,
    })
    .optional();

export const LoopNodeSchema = BaseNodeSchema.extend({
  retries: unsupportedRetries('loop'),
  loop: z
    .strictObject({
      // An empty expression is normalized to unset so it cannot satisfy the bound refine below
      // and produce a loop that LoopNode then runs unconditionally.
      until: z
        .string()
        .optional()
        .transform((value) => (value === '' ? undefined : value)),
      while: z
        .string()
        .optional()
        .transform((value) => (value === '' ? undefined : value)),
      max_iterations: z.number().int().min(1).optional(),
      nodes: z.array(NodeSchema).min(1),
      outputs: OutputsSchema.optional(),
    })
    .refine(
      (data) =>
        data.until !== undefined || data.while !== undefined || data.max_iterations !== undefined,
      { message: 'loop must specify at least one of: until, while, max_iterations' }
    )
    .refine((data) => !(data.until !== undefined && data.while !== undefined), {
      message: 'loop cannot specify both until and while',
    }),
});

export const WorktreeNodeSchema = BaseNodeSchema.extend({
  retries: unsupportedRetries('worktree'),
  worktree: z.strictObject({
    branch: z.string(),
    base_ref: z.string().optional(),
    name: z.string().optional(),
    dir: z.string().optional(),
    cleanup: z.union([z.boolean(), z.string()]).optional(),
    force_cleanup: z.union([z.boolean(), z.string()]).optional(),
    cleanup_on_failure: z.union([z.boolean(), z.string()]).optional(),
    nodes: z.array(NodeSchema).min(1),
    outputs: OutputsSchema.optional(),
  }),
});

const SwitchCaseEntrySchema = z.strictObject({
  id: NodeIdSchema.refine((id) => id !== 'default', {
    message: "case id 'default' is reserved for the default entry",
  }),
  case: z.string(),
  default: z.undefined().optional(),
  nodes: z.array(NodeSchema).min(1),
  outputs: OutputsSchema.optional(),
});

const SwitchDefaultEntrySchema = z.strictObject({
  id: z.never({ error: "the default entry takes no id; its identity is 'default'" }).optional(),
  case: z.never({ error: 'a switch entry is either a case or a default, not both' }).optional(),
  default: z.literal(true),
  nodes: z.array(NodeSchema).min(1),
  outputs: OutputsSchema.optional(),
});

export const SwitchNodeSchema = BaseNodeSchema.extend({
  retries: unsupportedRetries('switch'),
  switch: z
    .strictObject({
      cases: z
        .array(
          z.discriminatedUnion('default', [SwitchCaseEntrySchema, SwitchDefaultEntrySchema], {
            error: (issue) =>
              issue.code === 'invalid_union'
                ? 'default must be true; omit it on a case entry'
                : undefined,
          })
        )
        .min(1)
        .superRefine((cases, ctx) => {
          const caseIds = new Set<string>();

          cases.forEach((entry, index) => {
            if (entry.default === true) {
              if (index !== cases.length - 1) {
                ctx.addIssue({
                  code: 'custom',
                  path: [index, 'default'],
                  message: 'a switch allows one default entry, and it must be the last entry',
                });
              }

              return;
            }

            if (caseIds.has(entry.id)) {
              ctx.addIssue({
                code: 'custom',
                path: [index, 'id'],
                message: `Duplicate case id: '${entry.id}'`,
              });
            }

            caseIds.add(entry.id);
          });
        }),
      outputs: OutputsSchema.optional(),
    })
    .superRefine((data, ctx) => {
      const contract = new Set(Object.keys(data.outputs ?? {}));

      data.cases.forEach((entry, index) => {
        for (const key of Object.keys(entry.outputs ?? {})) {
          if (!contract.has(key)) {
            ctx.addIssue({
              code: 'custom',
              path: ['cases', index, 'outputs', key],
              message: `output '${key}' is not declared in the switch's outputs`,
            });
          }
        }
      });
    }),
});

export const TryNodeSchema = BaseNodeSchema.extend({
  retries: unsupportedRetries('try'),
  try: z.array(NodeSchema).min(1),
  catch: z.array(NodeSchema).min(1).optional(),
  finally: z.array(NodeSchema).min(1).optional(),
  outputs: OutputsSchema.optional(),
}).refine((data) => data.catch !== undefined || data.finally !== undefined, {
  message: 'a try node must specify at least one of: catch, finally',
});

export type BashNode = z.infer<typeof BashNodeSchema>;
export type AgenticBaseNode = z.infer<typeof AgenticBaseNodeSchema>;
export type AgentNode = z.infer<typeof AgentNodeSchema>;
export type PromptNode = z.infer<typeof PromptNodeSchema>;
export type PromptFileNode = z.infer<typeof PromptFileNodeSchema>;
export type ApprovalNode = z.infer<typeof ApprovalNodeSchema>;
export type ExitNode = z.infer<typeof ExitNodeSchema>;
export type BreakNode = z.infer<typeof BreakNodeSchema>;

export const WorkflowDefinitionSchema = z.strictObject({
  name: z.string().min(1),
  version: z.string().optional(),
  description: z.string().optional(),
  platform: platformSchema.optional(),
  platform_options: z.record(z.string(), z.unknown()).optional(),
  inputs: z.record(z.string(), InputDeclarationSchema).optional(),
  vars: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  nodes: z.array(NodeSchema).min(1),
});

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;
