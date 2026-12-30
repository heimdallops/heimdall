import { describe, expect, it } from 'vitest';

import {
  topologicalSort,
  validateBody,
  validateBodyIds,
  validateDependencyReferences,
  validateNodeIds,
  validateNoNodeTypes,
} from '../../../../src/core/engine/dag-utils.ts';
import { EngineConfigError } from '../../../../src/core/engine/errors.ts';
import type { NodeRunOptions, NodeRunResult } from '../../../../src/core/engine/nodes/base.ts';
import { BaseNode, RESERVED_IDS } from '../../../../src/core/engine/nodes/base.ts';

class StubNode extends BaseNode {
  public override readonly type = 'stub';
  public run(_options: NodeRunOptions): Promise<NodeRunResult> {
    return Promise.resolve({ status: 'completed', result: {} });
  }
}

class BreakLikeNode extends BaseNode {
  public override readonly type = 'stub';
  public run(_options: NodeRunOptions): Promise<NodeRunResult> {
    return Promise.resolve({ status: 'completed', result: {} });
  }
}

class ApprovalLikeNode extends BaseNode {
  public override readonly type = 'stub';
  public run(_options: NodeRunOptions): Promise<NodeRunResult> {
    return Promise.resolve({ status: 'completed', result: {} });
  }
}

describe('validateNodeIds', () => {
  it('does not throw when the node list is empty', () => {
    expect(() => {
      validateNodeIds([]);
    }).not.toThrow();
  });

  it('does not throw when every id is distinct', () => {
    const nodes = [new StubNode({ id: 'alpha' }), new StubNode({ id: 'beta' })];

    expect(() => {
      validateNodeIds(nodes);
    }).not.toThrow();
  });

  it('does not throw when ids merely resemble reserved words', () => {
    const nodes = [new StubNode({ id: 'loop_body' }), new StubNode({ id: 'my_switch' })];

    expect(() => {
      validateNodeIds(nodes);
    }).not.toThrow();
  });

  it.each([...RESERVED_IDS])(
    'throws EngineConfigError naming the id when a node uses the reserved word %s',
    (id) => {
      let thrown: unknown;
      try {
        validateNodeIds([new StubNode({ id })]);
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeInstanceOf(EngineConfigError);
      expect((thrown as Error).message).toContain(`Node id '${id}' is reserved`);
    }
  );

  it('throws EngineConfigError naming the id when two nodes in the list share an id', () => {
    const nodes = [
      new StubNode({ id: 'unique' }),
      new StubNode({ id: 'dup' }),
      new StubNode({ id: 'dup' }),
    ];

    let thrown: unknown;
    try {
      validateNodeIds(nodes);
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(EngineConfigError);
    expect((thrown as Error).message).toBe(
      "Duplicate node id: 'dup'; node ids must be unique across the entire workflow"
    );
  });
});

describe('validateDependencyReferences', () => {
  it('includes the referencing node id and missing dependency id in the error message', () => {
    const nodes = [new StubNode({ id: 'B', depends_on: ['ghost'] })];

    let thrown: unknown;
    try {
      validateDependencyReferences(nodes);
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(EngineConfigError);
    expect((thrown as Error).message).toBe("Node 'B' has unknown depends_on reference: 'ghost'");
  });

  it('throws even when some dependencies are valid and one is not', () => {
    const nodes = [
      new StubNode({ id: 'A' }),
      new StubNode({ id: 'B', depends_on: ['A', 'missing'] }),
    ];

    expect(() => {
      validateDependencyReferences(nodes);
    }).toThrow("unknown depends_on reference: 'missing'");
  });

  it('does not throw when all dependency references are valid', () => {
    const nodes = [new StubNode({ id: 'A' }), new StubNode({ id: 'B', depends_on: ['A'] })];

    expect(() => {
      validateDependencyReferences(nodes);
    }).not.toThrow();
  });

  it('does not throw when nodes have no dependencies', () => {
    const nodes = [new StubNode({ id: 'X' }), new StubNode({ id: 'Y' })];

    expect(() => {
      validateDependencyReferences(nodes);
    }).not.toThrow();
  });
});

class ValidatingNode extends StubNode {
  public validated = 0;

  public override validate(): void {
    this.validated += 1;
  }
}

class RejectingNode extends StubNode {
  public override validate(): void {
    throw new EngineConfigError(`Node '${this.id}' is invalid`);
  }
}

describe('validateBody', () => {
  it('calls validate on every node in the list', () => {
    const nodes = [new ValidatingNode({ id: 'A' }), new ValidatingNode({ id: 'B' })];

    validateBody(nodes);

    expect(nodes.map((node) => node.validated)).toEqual([1, 1]);
  });

  it('propagates the error a node throws from validate', () => {
    expect(() => {
      validateBody([new StubNode({ id: 'A' }), new RejectingNode({ id: 'B' })]);
    }).toThrow("Node 'B' is invalid");
  });

  it('rejects a depends_on that points outside the list it validates', () => {
    const first = [new StubNode({ id: 'A' })];
    const second = [new StubNode({ id: 'B', depends_on: ['A'] })];

    expect(() => {
      validateBody(first);
    }).not.toThrow();
    expect(() => {
      validateBody(second);
    }).toThrow("Node 'B' has unknown depends_on reference: 'A'");
  });

  it('rejects a dependency cycle within the list', () => {
    const nodes = [
      new StubNode({ id: 'A', depends_on: ['B'] }),
      new StubNode({ id: 'B', depends_on: ['A'] }),
    ];

    expect(() => {
      validateBody(nodes);
    }).toThrow(EngineConfigError);
  });

  it('does not call node validate when dependency references are invalid', () => {
    const node = new ValidatingNode({ id: 'A', depends_on: ['ghost'] });

    expect(() => {
      validateBody([node]);
    }).toThrow("unknown depends_on reference: 'ghost'");
    expect(node.validated).toBe(0);
  });
});

describe('validateBodyIds', () => {
  it('returns the seen set extended with every node id', () => {
    const result = validateBodyIds(new Set(['outer']), [
      new StubNode({ id: 'A' }),
      new StubNode({ id: 'B' }),
    ]);

    expect([...result].sort()).toEqual(['A', 'B', 'outer']);
  });

  it('returns the seen set unchanged for an empty list', () => {
    expect([...validateBodyIds(new Set(['outer']), [])]).toEqual(['outer']);
  });

  it('rejects an id already claimed in the seen set', () => {
    expect(() => {
      validateBodyIds(new Set(['A']), [new StubNode({ id: 'A' })]);
    }).toThrow("Duplicate node id: 'A'");
  });

  it('rejects a duplicate id within the list', () => {
    expect(() => {
      validateBodyIds(new Set(), [new StubNode({ id: 'A' }), new StubNode({ id: 'A' })]);
    }).toThrow("Duplicate node id: 'A'");
  });

  it('rejects a reserved id', () => {
    const reserved = 'loop';

    expect(() => {
      validateBodyIds(new Set(), [new StubNode({ id: reserved })]);
    }).toThrow(`Node id '${reserved}' is reserved`);
  });

  it('rejects an id repeated across two lists when the set is threaded through both', () => {
    const afterFirst = validateBodyIds(new Set(), [new StubNode({ id: 'A' })]);

    expect(() => {
      validateBodyIds(afterFirst, [new StubNode({ id: 'A' })]);
    }).toThrow("Duplicate node id: 'A'");
  });

  it('accepts distinct ids across two lists and returns the union', () => {
    const afterFirst = validateBodyIds(new Set(), [new StubNode({ id: 'A' })]);
    const afterSecond = validateBodyIds(afterFirst, [new StubNode({ id: 'B' })]);

    expect([...afterSecond].sort()).toEqual(['A', 'B']);
  });
});

describe('topologicalSort', () => {
  it('includes the cycle participant ids and message in the error', () => {
    const nodes = [
      new StubNode({ id: 'X', depends_on: ['Y'] }),
      new StubNode({ id: 'Y', depends_on: ['X'] }),
    ];

    let thrown: unknown;
    try {
      topologicalSort(nodes);
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(EngineConfigError);
    expect((thrown as Error).message).toContain("'X'");
    expect((thrown as Error).message).toContain("'Y'");
  });

  it('throws for a three-node cycle', () => {
    const nodes = [
      new StubNode({ id: 'A', depends_on: ['C'] }),
      new StubNode({ id: 'B', depends_on: ['A'] }),
      new StubNode({ id: 'C', depends_on: ['B'] }),
    ];

    expect(() => topologicalSort(nodes)).toThrow('Cycle detected in workflow graph');
  });

  it('returns a topologically ordered array for a valid linear chain', () => {
    const nodeA = new StubNode({ id: 'A' });
    const nodeB = new StubNode({ id: 'B', depends_on: ['A'] });
    const nodeC = new StubNode({ id: 'C', depends_on: ['B'] });

    const result = topologicalSort([nodeA, nodeB, nodeC]);

    const ids = result.map((n) => n.id);
    expect(ids.indexOf('A')).toBeLessThan(ids.indexOf('B'));
    expect(ids.indexOf('B')).toBeLessThan(ids.indexOf('C'));
  });

  it('returns all input nodes when the graph is acyclic', () => {
    const nodes = [new StubNode({ id: 'X' }), new StubNode({ id: 'Y' }), new StubNode({ id: 'Z' })];

    const result = topologicalSort(nodes);

    expect(result).toHaveLength(3);
    expect(result.map((n) => n.id)).toEqual(expect.arrayContaining(['X', 'Y', 'Z']));
  });
});

describe('validateNoNodeTypes', () => {
  it('does not throw when disallowedClasses is empty, even with nodes present', () => {
    const nodes = [new BreakLikeNode({ id: 'node-a' }), new ApprovalLikeNode({ id: 'node-b' })];

    expect(() => {
      validateNoNodeTypes(nodes, []);
    }).not.toThrow();
  });

  it('does not throw when nodes array is empty', () => {
    expect(() => {
      validateNoNodeTypes([], [BreakLikeNode, ApprovalLikeNode]);
    }).not.toThrow();
  });

  it('does not throw when no node is an instance of any disallowed class', () => {
    const nodes = [new StubNode({ id: 'step-1' }), new StubNode({ id: 'step-2' })];

    expect(() => {
      validateNoNodeTypes(nodes, [BreakLikeNode, ApprovalLikeNode]);
    }).not.toThrow();
  });

  it('includes the node id, matched class name, and disallowed class names in the error message when a node is disallowed', () => {
    const nodes = [new BreakLikeNode({ id: 'offending-node' })];

    expect(() => {
      validateNoNodeTypes(nodes, [BreakLikeNode]);
    }).toThrow(
      "Node 'offending-node' has type 'BreakLikeNode' which is not allowed here; disallowed types: ['BreakLikeNode']"
    );
  });

  it('throws when a node matches any class in a multi-entry disallowed list', () => {
    const nodes = [new ApprovalLikeNode({ id: 'gate-node' })];

    expect(() => {
      validateNoNodeTypes(nodes, [BreakLikeNode, ApprovalLikeNode]);
    }).toThrow(
      "Node 'gate-node' has type 'ApprovalLikeNode' which is not allowed here; disallowed types: ['BreakLikeNode', 'ApprovalLikeNode']"
    );
  });

  it('throws on the first matching node, not the last', () => {
    const nodes = [
      new StubNode({ id: 'allowed-1' }),
      new BreakLikeNode({ id: 'first-bad' }),
      new ApprovalLikeNode({ id: 'second-bad' }),
    ];

    expect(() => {
      validateNoNodeTypes(nodes, [BreakLikeNode, ApprovalLikeNode]);
    }).toThrow(
      "Node 'first-bad' has type 'BreakLikeNode' which is not allowed here; disallowed types: ['BreakLikeNode', 'ApprovalLikeNode']"
    );
  });

  it('throws when a node is an instance of a disallowed superclass, even if the subclass itself is not listed', () => {
    class BreakLikeSubNode extends BreakLikeNode {}
    const nodes = [new BreakLikeSubNode({ id: 'node-y' })];

    expect(() => {
      validateNoNodeTypes(nodes, [BreakLikeNode]);
    }).toThrow(
      "Node 'node-y' has type 'BreakLikeSubNode' which is not allowed here; disallowed types: ['BreakLikeNode']"
    );
  });
});
