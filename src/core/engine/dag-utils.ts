import { EngineConfigError } from './errors.ts';
import type { BaseNode } from './nodes/base.ts';

// Ids are unique across the whole workflow, not merely among siblings, so one accumulating set
// spans every root node and everything beneath them. Purely structural: no expression is parsed
// or evaluated.
export const validateNodeIds = (nodes: readonly BaseNode[]): void => {
  let seen = new Set<string>();

  for (const node of nodes) {
    seen = node.validateIds(seen);
  }
};

export const validateDependencyReferences = (nodes: BaseNode[]): void => {
  const knownIds = new Set(nodes.map((n) => n.id));

  for (const node of nodes) {
    for (const dep of node.getDependencies()) {
      if (!knownIds.has(dep)) {
        throw new EngineConfigError(`Node '${node.id}' has unknown depends_on reference: '${dep}'`);
      }
    }
  }
};

export const validateNoNodeTypes = (
  nodes: BaseNode[],
  disallowedClasses: readonly (abstract new (...args: never[]) => BaseNode)[]
): void => {
  const unique = [...new Set(disallowedClasses)];
  for (const node of nodes) {
    if (unique.some((cls) => node instanceof cls)) {
      throw new EngineConfigError(
        `Node '${node.id}' has type '${node.constructor.name}' which is not allowed here; disallowed types: [${unique.map((cls) => `'${cls.name}'`).join(', ')}]`
      );
    }
  }
};

export const topologicalSort = (nodes: BaseNode[]): BaseNode[] => {
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  const nodeById = new Map<string, BaseNode>();

  for (const node of nodes) {
    inDegree.set(node.id, 0);
    adjacency.set(node.id, []);
    nodeById.set(node.id, node);
  }

  for (const node of nodes) {
    for (const dep of node.getDependencies()) {
      const successors = adjacency.get(dep);
      if (!successors) {
        throw new EngineConfigError(`Node '${node.id}' has unknown depends_on reference: '${dep}'`);
      }

      successors.push(node.id);
      inDegree.set(node.id, inDegree.get(node.id)! + 1);
    }
  }

  // Kahn's algorithm. `head` advances rather than shifting elements out of
  // `queue` to keep the overall sort at O(V+E); Array.shift() is O(n) per call.
  const queue: string[] = [];
  let head = 0;
  for (const [id, degree] of inDegree) {
    if (degree === 0) {
      queue.push(id);
    }
  }

  const order: string[] = [];
  while (head < queue.length) {
    const id = queue[head++]!;
    order.push(id);

    for (const successor of adjacency.get(id)!) {
      const newDegree = inDegree.get(successor)! - 1;
      inDegree.set(successor, newDegree);
      if (newDegree === 0) {
        queue.push(successor);
      }
    }
  }

  if (order.length !== nodes.length) {
    const orderedSet = new Set(order);
    const remaining = nodes.filter((n) => !orderedSet.has(n.id)).map((n) => n.id);
    throw new EngineConfigError(
      `Cycle detected in workflow graph involving nodes: [${remaining.map((id) => `'${id}'`).join(', ')}]`
    );
  }

  return order.map((id) => nodeById.get(id)!);
};

// depends_on references and cycles are scoped to the body list, so a body node cannot reference a
// node outside it.
export const validateBody = (nodes: BaseNode[]): void => {
  validateDependencyReferences(nodes);
  topologicalSort(nodes);

  for (const node of nodes) {
    node.validate();
  }
};

export const validateBodyIds = (seen: Set<string>, nodes: readonly BaseNode[]): Set<string> => {
  let claimed = seen;

  for (const node of nodes) {
    claimed = node.validateIds(claimed);
  }

  return claimed;
};
