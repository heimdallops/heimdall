import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { ZodError } from 'zod';

import {
  ApprovalNodeSchema,
  BashNodeSchema,
  ExitNodeSchema,
  InputDeclarationSchema,
  LoopNodeSchema,
  NodeSchema,
  PromptNodeSchema,
  SwitchNodeSchema,
  TryNodeSchema,
  WorkflowDefinitionSchema,
  WorktreeNodeSchema,
} from '../../../../src/core/engine/schema.ts';

const baseWorkflow = {
  name: 'My Workflow',
  nodes: [{ id: 'step1', bash: 'echo hello' }],
};

describe('WorkflowDefinitionSchema', () => {
  describe('valid workflows', () => {
    it('accepts a minimal workflow with name and one node', () => {
      const result = WorkflowDefinitionSchema.safeParse(baseWorkflow);

      expect(result.success).toBe(true);
    });

    it('accepts optional top-level fields', () => {
      const result = WorkflowDefinitionSchema.safeParse({
        ...baseWorkflow,
        version: '1.0.0',
        description: 'A test workflow',
        platform: 'claude',
      });

      expect(result.success).toBe(true);
    });
  });

  describe('required fields', () => {
    it('rejects when name is absent', () => {
      const result = WorkflowDefinitionSchema.safeParse({ nodes: baseWorkflow.nodes });

      expect(result.success).toBe(false);
    });

    it('rejects when name is an empty string', () => {
      const result = WorkflowDefinitionSchema.safeParse({ ...baseWorkflow, name: '' });

      expect(result.success).toBe(false);
    });

    it('rejects when nodes is absent', () => {
      const result = WorkflowDefinitionSchema.safeParse({ name: 'My Workflow' });

      expect(result.success).toBe(false);
    });

    it('rejects when nodes array is empty', () => {
      const result = WorkflowDefinitionSchema.safeParse({ ...baseWorkflow, nodes: [] });

      expect(result.success).toBe(false);
    });
  });

  describe('node id validation', () => {
    const node = (id: string): { id: string; bash: string } => ({ id, bash: 'echo hi' });

    it.each([
      ['a hyphen', 'my-node'],
      ['a space', 'my node'],
      ['a dot', 'my.node'],
      ['an empty string', ''],
      ['a leading digit', '123build'],
      ['only digits', '123'],
      ['the sanitizer-blocked id __proto__', '__proto__'],
      ['the sanitizer-blocked id constructor', 'constructor'],
      ['the sanitizer-blocked id prototype', 'prototype'],
    ])('rejects a workflow whose node id contains %s, before execution', (_label, id) => {
      const result = WorkflowDefinitionSchema.safeParse({
        ...baseWorkflow,
        nodes: [node(id)],
      });

      expect(result.success).toBe(false);
    });

    it.each([
      ['only letters', 'stepone'],
      ['letters, digits, and underscores', 'step_1_final'],
      ['a leading underscore', '_internal'],
      ['mixed case', 'MixedCase_1'],
    ])('accepts a node id with %s', (_label, id) => {
      const result = WorkflowDefinitionSchema.safeParse({
        ...baseWorkflow,
        nodes: [node(id)],
      });

      expect(result.success).toBe(true);
    });
  });

  describe('node types', () => {
    const workflow = (nodeFields: object): object => ({
      ...baseWorkflow,
      nodes: [{ id: 'n1', ...nodeFields }],
    });

    it.each([
      ['bash', { bash: 'echo hi' }],
      ['agent', { agent: 'my-agent' }],
      ['prompt', { prompt: 'Do something' }],
      ['prompt_file', { prompt_file: './prompt.md' }],
      ['approval', { approval: { message: 'Approve?' } }],
      ['exit', { exit: {} }],
      ['break', { break: true }],
      [
        'loop with max_iterations',
        { loop: { max_iterations: 3, nodes: [{ id: 'inner', bash: 'echo loop' }] } },
      ],
      [
        'loop with until',
        { loop: { until: 'self.iterations == 3', nodes: [{ id: 'inner', bash: 'echo loop' }] } },
      ],
    ])('accepts a %s node', (_label, nodeFields) => {
      const result = WorkflowDefinitionSchema.safeParse(workflow(nodeFields));

      expect(result.success).toBe(true);
    });
  });

  describe('inputs', () => {
    it('parses declared inputs and preserves their fields', () => {
      const result = WorkflowDefinitionSchema.safeParse({
        ...baseWorkflow,
        inputs: {
          env: { type: 'string', description: 'Environment name', default: 'production' },
          count: { type: 'integer' },
        },
      });

      expect(result.success).toBe(true);
      if (!result.success) {
        return;
      }

      expect(result.data.inputs?.['env']).toEqual({
        type: 'string',
        description: 'Environment name',
        default: 'production',
      });
      expect(result.data.inputs?.['count']).toEqual({ type: 'integer' });
    });
  });
});

describe('NodeSchema', () => {
  it('accepts any extra fields alongside a valid id (passthrough)', () => {
    const result = NodeSchema.safeParse({
      id: 'my_node',
      unknown_field: 'hello',
      nested: { x: 1 },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    // passthrough: extra keys must be preserved in the parsed output
    expect(result.data['unknown_field']).toBe('hello');
    expect(result.data['nested']).toEqual({ x: 1 });
  });

  it('rejects a node missing the id field entirely', () => {
    const result = NodeSchema.safeParse({ bash: 'echo hi' });

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    const paths = result.error.issues.map((i) => i.path.join('.'));
    expect(paths).toContain('id');
  });

  describe('id validation', () => {
    it.each([
      ['contains a hyphen', 'bad-id'],
      ['starts with a digit', '1abc'],
      ['is all digits', '123'],
    ])('rejects an id that %s, flagging the grammar rule', (_label, id) => {
      const result = NodeSchema.safeParse({ id, bash: 'echo hi' });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }

      const issue = result.error.issues.find((i) => i.path.includes('id'));
      expect(issue).toBeDefined();
      expect(issue?.message).toMatch(/Node id must match/);
    });

    it.each(['__proto__', 'constructor', 'prototype'])(
      'rejects the sanitizer-blocked id %s, flagging the blocked-word rule',
      (id) => {
        const result = NodeSchema.safeParse({ id, bash: 'echo hi' });

        expect(result.success).toBe(false);
        if (result.success) {
          return;
        }

        const issue = result.error.issues.find((i) => i.path.includes('id'));
        expect(issue).toBeDefined();
        expect(issue?.message).toMatch(/must not be one of/);
      }
    );
  });
});

describe('BashNodeSchema', () => {
  it.each([
    ['starts with a digit', '123build'],
    ['is all digits', '123'],
  ])('rejects a bash node whose id %s, flagging the grammar rule', (_label, id) => {
    const result = BashNodeSchema.safeParse({ id, bash: 'true' });

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    const issue = result.error.issues.find((i) => i.path.includes('id'));
    expect(issue).toBeDefined();
    expect(issue?.message).toMatch(/Node id must match/);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'rejects a bash node with the sanitizer-blocked id %s',
    (id) => {
      const result = BashNodeSchema.safeParse({ id, bash: 'true' });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }

      const issue = result.error.issues.find((i) => i.path.includes('id'));
      expect(issue).toBeDefined();
      expect(issue?.message).toMatch(/must not be one of/);
    }
  );

  describe('depends_on', () => {
    it('rejects a depends_on entry that starts with a digit, at its array index path', () => {
      const result = BashNodeSchema.safeParse({
        id: 'valid_id',
        bash: 'true',
        depends_on: ['123build'],
      });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }

      const issue = result.error.issues.find((i) => i.path.join('.') === 'depends_on.0');
      expect(issue).toBeDefined();
      expect(issue?.message).toMatch(/Node id must match/);
    });

    it('rejects a depends_on entry that is a sanitizer-blocked id, at its array index path', () => {
      const result = BashNodeSchema.safeParse({
        id: 'valid_id',
        bash: 'true',
        depends_on: ['__proto__'],
      });

      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }

      const issue = result.error.issues.find((i) => i.path.join('.') === 'depends_on.0');
      expect(issue).toBeDefined();
      expect(issue?.message).toMatch(/must not be one of/);
    });

    it('accepts a depends_on array of grammatically valid, non-blocked ids', () => {
      const result = BashNodeSchema.safeParse({
        id: 'valid_id',
        bash: 'true',
        depends_on: ['other_step', '_internal'],
      });

      expect(result.success).toBe(true);
    });
  });
});

describe('retries on a node that runs other nodes', () => {
  it('rejects retries on a loop node, pointing the author at the nodes inside it', () => {
    const result = LoopNodeSchema.safeParse({
      id: 'l1',
      retries: { max_attempts: 1 },
      loop: { max_iterations: 1, nodes: [{ id: 's', bash: 'true' }] },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject([
      {
        path: ['retries'],
        message: 'retries is not supported on a loop node; set retries on the nodes inside it',
      },
    ]);
  });

  it('rejects retries on a worktree node, pointing the author at the nodes inside it', () => {
    const result = WorktreeNodeSchema.safeParse({
      id: 'wt',
      retries: { max_attempts: 1 },
      worktree: { branch: 'feature/x', nodes: [{ id: 's', bash: 'true' }] },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject([
      {
        path: ['retries'],
        message: 'retries is not supported on a worktree node; set retries on the nodes inside it',
      },
    ]);
  });
});

it('rejects retries on a switch node, pointing the author at the nodes inside it', () => {
  const result = SwitchNodeSchema.safeParse({
    id: 'sw',
    retries: { max_attempts: 1 },
    switch: { cases: [{ id: 'a', case: 'true', nodes: [{ id: 's', bash: 'true' }] }] },
  });

  expect(result.success).toBe(false);
  expect(result.error?.issues).toMatchObject([
    {
      path: ['retries'],
      message: 'retries is not supported on a switch node; set retries on the nodes inside it',
    },
  ]);
});

describe('TryNodeSchema', () => {
  const body = [{ id: 's', bash: 'true' }];
  const parse = (fields: object): ReturnType<typeof TryNodeSchema.safeParse> =>
    TryNodeSchema.safeParse({ id: 't', ...fields });

  it.each<[string, object]>([
    ['catch', { try: body, catch: body }],
    ['finally', { try: body, finally: body }],
    ['catch, finally and outputs', { try: body, catch: body, finally: body, outputs: { v: '1' } }],
  ])('accepts a try body with %s as top-level siblings', (_label, fields) => {
    expect(parse(fields).success).toBe(true);
  });

  it('rejects a try body with neither catch nor finally', () => {
    const result = parse({ try: body });

    expect(result.error?.issues).toMatchObject([
      { message: 'a try node must specify at least one of: catch, finally' },
    ]);
  });

  it.each<[string, object, string]>([
    ['an empty try body', { try: [], catch: body }, 'try'],
    ['an empty catch body', { try: body, catch: [] }, 'catch'],
    ['an empty finally body', { try: body, finally: [] }, 'finally'],
    ['a try body wrapped in an object', { try: { nodes: body }, catch: body }, 'try'],
    ['a catch body wrapped in an object', { try: body, catch: { nodes: body } }, 'catch'],
  ])('rejects %s', (_label, fields, key) => {
    const result = parse(fields);

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual([key]);
  });

  it('rejects retries, pointing the author at the nodes inside it', () => {
    const result = parse({ retries: { max_attempts: 1 }, try: body, catch: body });

    expect(result.error?.issues).toMatchObject([
      {
        path: ['retries'],
        message: 'retries is not supported on a try node; set retries on the nodes inside it',
      },
    ]);
  });
});

describe('SwitchNodeSchema', () => {
  const body = [{ id: 's', bash: 'true' }];
  const caseEntry = (id: string, extra: object = {}): object => ({
    id,
    case: 'true',
    nodes: body,
    ...extra,
  });
  const parse = (sw: object): ReturnType<typeof SwitchNodeSchema.safeParse> =>
    SwitchNodeSchema.safeParse({ id: 'sw', switch: sw });

  it('accepts cases followed by a default entry, with a node-level output contract', () => {
    const result = parse({
      cases: [
        caseEntry('a', { outputs: { v: '"x"' } }),
        { default: true, nodes: body, outputs: { v: '"y"' } },
      ],
      outputs: { v: '"z"' },
    });

    expect(result.success).toBe(true);
  });

  it('accepts a switch with only a default entry', () => {
    expect(parse({ cases: [{ default: true, nodes: body }] }).success).toBe(true);
  });

  const bothMessage = 'a switch entry is either a case or a default, not both';
  const defaultIdMessage = "the default entry takes no id; its identity is 'default'";
  const entryPath = ['switch', 'cases', 0];
  it.each([
    [
      'an empty cases list',
      { cases: [] },
      [{ message: 'Too small: expected array to have >=1 items' }],
    ],
    ['no cases key', {}, [{ message: 'Invalid input: expected array, received undefined' }]],
    [
      'an entry with an empty body',
      { cases: [caseEntry('a', { nodes: [] })] },
      [{ message: 'Too small: expected array to have >=1 items' }],
    ],
    [
      'an entry with no body',
      { cases: [{ id: 'a', case: 'true' }] },
      [{ code: 'invalid_type', path: [...entryPath, 'nodes'] }],
    ],
    [
      'a case entry with no id',
      { cases: [{ case: 'true', nodes: body }] },
      [{ code: 'invalid_type', path: [...entryPath, 'id'] }],
    ],
    [
      'a case entry with no expression',
      { cases: [{ id: 'a', nodes: body }] },
      [{ code: 'invalid_type', path: [...entryPath, 'case'] }],
    ],
    [
      'a case entry that is also a default',
      { cases: [caseEntry('a', { default: true })] },
      [
        { path: [...entryPath, 'id'], message: defaultIdMessage },
        { path: [...entryPath, 'case'], message: bothMessage },
      ],
    ],
    [
      'a default entry that has an expression',
      { cases: [{ default: true, case: 'true', nodes: body }] },
      [{ path: [...entryPath, 'case'], message: bothMessage }],
    ],
    [
      'a default entry that has an id',
      { cases: [{ default: true, id: 'x', nodes: body }] },
      [{ path: [...entryPath, 'id'], message: defaultIdMessage }],
    ],
    [
      'default set to false',
      { cases: [{ default: false, nodes: body }] },
      [
        {
          path: [...entryPath, 'default'],
          message: 'default must be true; omit it on a case entry',
        },
      ],
    ],
    [
      'a case id reserved for the default entry',
      { cases: [caseEntry('default')] },
      [{ message: "case id 'default' is reserved for the default entry" }],
    ],
    [
      'a case id that is not a valid identifier',
      { cases: [caseEntry('not valid!')] },
      [{ message: 'Node id must match ^[A-Za-z_][A-Za-z0-9_]*$' }],
    ],
  ])('rejects %s with the expected issues', (_label, sw, expectedIssues) => {
    const result = parse(sw);

    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject(expectedIssues);
    expect(result.error?.issues).toHaveLength(expectedIssues.length);
  });

  it('rejects a default entry that is not last, pointing at the entry', () => {
    const result = parse({ cases: [{ default: true, nodes: body }, caseEntry('a')] });

    expect(result.error?.issues).toMatchObject([
      {
        path: ['switch', 'cases', 0, 'default'],
        message: 'a switch allows one default entry, and it must be the last entry',
      },
    ]);
  });

  it('rejects duplicate case ids, pointing at the repeated entry', () => {
    const result = parse({ cases: [caseEntry('a'), caseEntry('a')] });

    expect(result.error?.issues).toMatchObject([
      { path: ['switch', 'cases', 1, 'id'], message: "Duplicate case id: 'a'" },
    ]);
  });

  it('rejects an arm output key that is not in the node-level contract', () => {
    const result = parse({
      cases: [caseEntry('a', { outputs: { extra: '"x"' } })],
      outputs: { v: '"z"' },
    });

    expect(result.error?.issues).toMatchObject([
      {
        path: ['switch', 'cases', 0, 'outputs', 'extra'],
        message: "output 'extra' is not declared in the switch's outputs",
      },
    ]);
  });

  const undeclaredOutput = {
    path: ['switch', 'cases', 0, 'outputs', 'v'],
    message: "output 'v' is not declared in the switch's outputs",
  };
  it.each([
    ['the contract is absent', {}],
    ['the contract is empty', { outputs: {} }],
  ])('rejects arm outputs when %s', (_label, contract) => {
    const result = parse({ cases: [caseEntry('a', { outputs: { v: '"x"' } })], ...contract });

    expect(result.error?.issues).toMatchObject([undeclaredOutput]);
  });

  it('rejects two default entries, pointing at the first', () => {
    const result = parse({
      cases: [
        { default: true, nodes: body },
        { default: true, nodes: body },
      ],
    });

    expect(result.error?.issues).toMatchObject([
      {
        path: ['switch', 'cases', 0, 'default'],
        message: 'a switch allows one default entry, and it must be the last entry',
      },
    ]);
  });
});

describe('LoopNodeSchema', () => {
  const baseLoop = (loop: object): { id: string; loop: object } => ({
    id: 'loop1',
    loop,
  });

  it('rejects a loop node with none of until, while, or max_iterations', () => {
    const result = LoopNodeSchema.safeParse(
      baseLoop({ nodes: [{ id: 'inner', bash: 'echo loop' }] })
    );

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    // The error names every option that satisfies the requirement, so all three are listed.
    const messages = result.error.issues.map((i) => i.message);
    expect(
      messages.some(
        (m) => m.includes('until') && m.includes('while') && m.includes('max_iterations')
      )
    ).toBe(true);
  });

  it('rejects a loop node with an empty inner nodes array', () => {
    const result = LoopNodeSchema.safeParse(baseLoop({ max_iterations: 3, nodes: [] }));

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    const issue = result.error.issues.find((i) => i.path.includes('nodes'));
    expect(issue).toBeDefined();
  });

  it('rejects a loop body node whose id starts with a digit', () => {
    const result = LoopNodeSchema.safeParse(
      baseLoop({ max_iterations: 3, nodes: [{ id: '123build', bash: 'echo loop' }] })
    );

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    const issue = result.error.issues.find((i) => i.path.join('.') === 'loop.nodes.0.id');
    expect(issue).toBeDefined();
    expect(issue?.message).toMatch(/Node id must match/);
  });

  it('rejects a loop body node with a sanitizer-blocked id', () => {
    const result = LoopNodeSchema.safeParse(
      baseLoop({ max_iterations: 3, nodes: [{ id: '__proto__', bash: 'echo loop' }] })
    );

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    const issue = result.error.issues.find((i) => i.path.join('.') === 'loop.nodes.0.id');
    expect(issue).toBeDefined();
    expect(issue?.message).toMatch(/must not be one of/);
  });

  it('accepts a loop node with max_iterations and at least one inner node', () => {
    const result = LoopNodeSchema.safeParse(
      baseLoop({ max_iterations: 3, nodes: [{ id: 'inner', bash: 'echo loop' }] })
    );

    expect(result.success).toBe(true);
  });

  it('accepts a loop node with until and at least one inner node', () => {
    const result = LoopNodeSchema.safeParse(
      baseLoop({
        until: 'self.iterations == 3',
        nodes: [{ id: 'inner', bash: 'echo loop' }],
      })
    );

    expect(result.success).toBe(true);
  });

  it('accepts a loop node with only while and at least one inner node', () => {
    const result = LoopNodeSchema.safeParse(
      baseLoop({
        while: 'self.iterations < 3',
        nodes: [{ id: 'inner', bash: 'echo loop' }],
      })
    );

    expect(result.success).toBe(true);
  });

  it('rejects a loop node that specifies both until and while', () => {
    const result = LoopNodeSchema.safeParse(
      baseLoop({
        until: 'self.iterations >= 3',
        while: 'self.iterations < 3',
        nodes: [{ id: 'inner', bash: 'echo loop' }],
      })
    );

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    const messages = result.error.issues.map((i) => i.message);
    expect(messages.some((m) => m.includes('cannot specify both until and while'))).toBe(true);
  });

  it('rejects a non-integer max_iterations (e.g. 2.5) with a ZodError', () => {
    expect(() =>
      LoopNodeSchema.parse(
        baseLoop({ max_iterations: 2.5, nodes: [{ id: 'inner', bash: 'echo loop' }] })
      )
    ).toThrow(ZodError);
  });

  it('rejects max_iterations of 0 (must be >= 1) with a ZodError', () => {
    expect(() =>
      LoopNodeSchema.parse(
        baseLoop({ max_iterations: 0, nodes: [{ id: 'inner', bash: 'echo loop' }] })
      )
    ).toThrow(ZodError);
  });
});

describe('outputs keys the expression sanitizer drops', () => {
  const body = [{ id: 's', bash: 'true' }];
  // JSON.parse yields an own __proto__ key, as the YAML loader does; an object literal would not.
  const outputsWith = (key: string): Record<string, string> =>
    JSON.parse(`{ "${key}": "\\"x\\"" }`) as Record<string, string>;

  // Entry outputs must be declared in the switch's own outputs.
  const contract = { result: '"x"' };
  const blockedMessage = 'Output key must not be one of: __proto__, constructor, prototype';

  interface Issue {
    path: string;
    message: string;
  }
  type Validate = (outputs: Record<string, string>) => { success: boolean; issues: Issue[] };

  const toOutcome = (
    result: { success: true } | { success: false; error: ZodError }
  ): ReturnType<Validate> => ({
    success: result.success,
    issues: result.success
      ? []
      : result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  });

  const locations: [string, Validate, string][] = [
    [
      'a loop node',
      (outputs): ReturnType<Validate> =>
        toOutcome(
          LoopNodeSchema.safeParse({ id: 'n', loop: { max_iterations: 1, nodes: body, outputs } })
        ),
      'loop.outputs',
    ],
    [
      'a worktree node',
      (outputs): ReturnType<Validate> =>
        toOutcome(
          WorktreeNodeSchema.safeParse({ id: 'n', worktree: { branch: 'b', nodes: body, outputs } })
        ),
      'worktree.outputs',
    ],
    [
      'a switch node',
      (outputs): ReturnType<Validate> =>
        toOutcome(
          SwitchNodeSchema.safeParse({
            id: 'n',
            switch: { cases: [{ default: true, nodes: body }], outputs },
          })
        ),
      'switch.outputs',
    ],
    [
      'a try node',
      (outputs): ReturnType<Validate> =>
        toOutcome(TryNodeSchema.safeParse({ id: 'n', try: body, catch: body, outputs })),
      'outputs',
    ],
    [
      'a switch case entry',
      (outputs): ReturnType<Validate> =>
        toOutcome(
          SwitchNodeSchema.safeParse({
            id: 'n',
            switch: { cases: [{ id: 'a', case: 'true', nodes: body, outputs }], outputs: contract },
          })
        ),
      'switch.cases.0.outputs',
    ],
    [
      'a switch default entry',
      (outputs): ReturnType<Validate> =>
        toOutcome(
          SwitchNodeSchema.safeParse({
            id: 'n',
            switch: { cases: [{ default: true, nodes: body, outputs }], outputs: contract },
          })
        ),
      'switch.cases.0.outputs',
    ],
  ];

  describe.each(['__proto__', 'constructor', 'prototype'])('key %s', (key) => {
    it.each(locations)('is rejected in the outputs of %s', (_name, validate, path) => {
      const outcome = validate(outputsWith(key));

      expect(outcome.success).toBe(false);
      expect(outcome.issues).toContainEqual({ path: `${path}.${key}`, message: blockedMessage });
    });
  });

  it.each(locations)('accepts an ordinary output key in the outputs of %s', (_name, validate) => {
    expect(validate(contract)).toEqual({ success: true, issues: [] });
  });
});

describe('ApprovalNodeSchema', () => {
  it('rejects an approval node missing approval.message', () => {
    const result = ApprovalNodeSchema.safeParse({ id: 'a1', approval: { exit_on_no: true } });

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }

    const issue = result.error.issues.find((i) => i.path.includes('message'));
    expect(issue).toBeDefined();
  });

  it('accepts an approval node with only the required message field', () => {
    const result = ApprovalNodeSchema.safeParse({ id: 'a1', approval: { message: 'Approve?' } });

    expect(result.success).toBe(true);
  });
});

describe('InputDeclarationSchema', () => {
  describe('type validation', () => {
    it.each(['string', 'number', 'integer', 'boolean'] as const)('accepts type %s', (type) => {
      const result = InputDeclarationSchema.safeParse({ type });

      expect(result.success).toBe(true);
    });

    it('rejects an unrecognised type', () => {
      const result = InputDeclarationSchema.safeParse({ type: 'object' });

      expect(result.success).toBe(false);
    });
  });

  describe('default type matching', () => {
    it('accepts a string default for type string', () => {
      const result = InputDeclarationSchema.safeParse({ type: 'string', default: 'hello' });

      expect(result.success).toBe(true);
    });

    it('accepts a number default for type number', () => {
      const result = InputDeclarationSchema.safeParse({ type: 'number', default: 3.14 });

      expect(result.success).toBe(true);
    });

    it('accepts an integer default for type integer', () => {
      const result = InputDeclarationSchema.safeParse({ type: 'integer', default: 42 });

      expect(result.success).toBe(true);
    });

    it('accepts a boolean default for type boolean', () => {
      const result = InputDeclarationSchema.safeParse({ type: 'boolean', default: false });

      expect(result.success).toBe(true);
    });

    it('rejects a non-integer number default for type integer', () => {
      const result = InputDeclarationSchema.safeParse({ type: 'integer', default: 1.5 });

      expect(result.success).toBe(false);
    });

    it('rejects a mismatched default type', () => {
      const result = InputDeclarationSchema.safeParse({ type: 'boolean', default: 42 });

      expect(result.success).toBe(false);
    });
  });
});

describe('unknown keys', () => {
  const body = [{ id: 's', bash: 'true' }];
  const unrecognizedKey = (key: string, path: (string | number)[]): object => ({
    code: 'unrecognized_keys',
    keys: [key],
    path,
    message: `Unrecognized key: "${key}"`,
  });

  describe('are rejected, naming the key and its location', () => {
    it.each<[string, ZodType, unknown, string, (string | number)[]]>([
      [
        'the workflow',
        WorkflowDefinitionSchema,
        { ...baseWorkflow, descripton: 'typo' },
        'descripton',
        [],
      ],
      ['a bash node', BashNodeSchema, { id: 'b', bash: 'true', enviroment: {} }, 'enviroment', []],
      [
        'an input declaration',
        InputDeclarationSchema,
        { type: 'string', required: true },
        'required',
        [],
      ],
      [
        'a retries policy',
        BashNodeSchema,
        { id: 'b', bash: 'true', retries: { max_attempt: 3 } },
        'max_attempt',
        ['retries'],
      ],
      [
        'an approval object',
        ApprovalNodeSchema,
        {
          id: 'a',
          approval: { message: 'ok?', exit_on_yes: true },
        },
        'exit_on_yes',
        ['approval'],
      ],
      [
        'an exit object',
        ExitNodeSchema,
        { id: 'e', exit: { reasons: 'because' } },
        'reasons',
        ['exit'],
      ],
      [
        'a loop object',
        LoopNodeSchema,
        {
          id: 'l',
          loop: { max_iterations: 1, nodes: body, outptus: {} },
        },
        'outptus',
        ['loop'],
      ],
      [
        'a worktree object',
        WorktreeNodeSchema,
        {
          id: 'w',
          worktree: { branch: 'feature/x', nodes: body, cleanup_on_fail: true },
        },
        'cleanup_on_fail',
        ['worktree'],
      ],
      [
        'a try node',
        TryNodeSchema,
        { id: 't', try: body, catch: body, finaly: body },
        'finaly',
        [],
      ],
      [
        'a switch object',
        SwitchNodeSchema,
        {
          id: 'sw',
          switch: { cases: [{ default: true, nodes: body }], fallthrough: true },
        },
        'fallthrough',
        ['switch'],
      ],
      [
        'a switch case entry',
        SwitchNodeSchema,
        {
          id: 'sw',
          switch: { cases: [{ id: 'a', case: 'true', nodes: body, fallthrough: true }] },
        },
        'fallthrough',
        ['switch', 'cases', 0],
      ],
      [
        'a switch default entry',
        SwitchNodeSchema,
        {
          id: 'sw',
          switch: { cases: [{ default: true, nodes: body, fallthrough: true }] },
        },
        'fallthrough',
        ['switch', 'cases', 0],
      ],
    ])('on %s', (_label, schema, input, key, path) => {
      const result = schema.safeParse(input);

      expect(result.success).toBe(false);
      expect(result.error?.issues).toMatchObject([unrecognizedKey(key, path)]);
    });
  });

  describe('are still accepted where the shape is open', () => {
    it('on the first-pass NodeSchema, preserving the key', () => {
      const result = NodeSchema.safeParse({ id: 'n', anything: 1 });

      expect(result.data).toEqual({ id: 'n', anything: 1 });
    });

    it.each<[string, ZodType, object, object]>([
      [
        'env',
        BashNodeSchema,
        { id: 'b', bash: 'true', env: { ANY_KEY: 'v' } },
        { env: { ANY_KEY: 'v' } },
      ],
      [
        'platform_options',
        PromptNodeSchema,
        { id: 'p', prompt: 'hi', platform_options: { anything: { nested: true } } },
        { platform_options: { anything: { nested: true } } },
      ],
      [
        'agentic output_format',
        PromptNodeSchema,
        { id: 'p', prompt: 'hi', output_format: { any_shape: 'object' } },
        { output_format: { any_shape: 'object' } },
      ],
      [
        'workflow vars',
        WorkflowDefinitionSchema,
        { ...baseWorkflow, vars: { any_var: 'x' } },
        { vars: { any_var: 'x' } },
      ],
      [
        'workflow inputs',
        WorkflowDefinitionSchema,
        { ...baseWorkflow, inputs: { any_input: { type: 'string' } } },
        { inputs: { any_input: { type: 'string' } } },
      ],
      [
        'a loop outputs map',
        LoopNodeSchema,
        { id: 'l', loop: { max_iterations: 1, nodes: body, outputs: { any_key: '"x"' } } },
        { loop: { outputs: { any_key: '"x"' } } },
      ],
    ])('as arbitrary keys in %s', (_label, schema, input, expected) => {
      const result = schema.safeParse(input);

      expect(result.data).toMatchObject(expected);
    });
  });
});
