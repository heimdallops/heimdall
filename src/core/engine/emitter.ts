import { EventEmitter } from 'node:events';

import type { HeimdallEvent } from './events.ts';

export type NodeResult = Record<string, unknown>;

export interface NodeStartedEvent {
  nodeId: string;
  nodeName: string;
}

export interface NodeCompletedEvent {
  nodeId: string;
  nodeName: string;
  result: NodeResult;
}

export interface NodeSkippedEvent {
  nodeId: string;
  nodeName: string;
}

export interface NodeCancelledEvent {
  nodeId: string;
  nodeName: string;
}

export interface NodeFailedEvent {
  nodeId: string;
  nodeName: string;
  error: unknown;
}

export interface WorkflowExitedEvent {
  reason?: string | undefined;
  failure: boolean;
}

export interface WorkflowCompletedEvent {
  success: boolean;
}

export interface ApprovalResult {
  approved: boolean;
  feedback?: string | undefined;
}

export interface ApprovalRequestedEvent {
  nodeId: string;
  nodeName: string;
  message: string;
  enableFeedback: boolean;
  resolve: (result: ApprovalResult) => void;
}

export interface WorktreeRemovedEvent {
  nodeId: string;
  nodeName: string;
  path: string;
  branch: string;
}

/**
 * - `requested`: the node's cleanup is disabled.
 * - `dirty`: the worktree holds uncommitted changes.
 * - `failure`: the node failed.
 * - `aborted`: the node was cancelled or timed out before its body concluded.
 */
export type WorktreePreservationReason = 'requested' | 'dirty' | 'failure' | 'aborted';

export interface WorktreePreservedEvent {
  nodeId: string;
  nodeName: string;
  path: string;
  branch: string;
  reason: WorktreePreservationReason;
}

/** The worktree is assumed to still exist at `path`. */
export interface WorktreeCleanupFailedEvent {
  nodeId: string;
  nodeName: string;
  path: string;
  branch: string;
  error: unknown;
}

/** Emitted once per switch execution, before any body runs. `case` is `default` for the default entry. */
export type SwitchRoutedEvent =
  | { nodeId: string; nodeName: string; matched: true; case: string; index: number }
  | { nodeId: string; nodeName: string; matched: false };

export interface EngineEventMap {
  event: [HeimdallEvent];
  node_started: [NodeStartedEvent];
  node_completed: [NodeCompletedEvent];
  node_skipped: [NodeSkippedEvent];
  node_cancelled: [NodeCancelledEvent];
  node_failed: [NodeFailedEvent];
  workflow_exited: [WorkflowExitedEvent];
  workflow_completed: [WorkflowCompletedEvent];
  approval_requested: [ApprovalRequestedEvent];
  worktree_removed: [WorktreeRemovedEvent];
  worktree_preserved: [WorktreePreservedEvent];
  worktree_cleanup_failed: [WorktreeCleanupFailedEvent];
  switch_routed: [SwitchRoutedEvent];
}

export interface EngineEmitter extends EventEmitter {
  on<K extends keyof EngineEventMap>(
    event: K,
    listener: (...args: EngineEventMap[K]) => void
  ): this;
  once<K extends keyof EngineEventMap>(
    event: K,
    listener: (...args: EngineEventMap[K]) => void
  ): this;
  addListener<K extends keyof EngineEventMap>(
    event: K,
    listener: (...args: EngineEventMap[K]) => void
  ): this;
  prependListener<K extends keyof EngineEventMap>(
    event: K,
    listener: (...args: EngineEventMap[K]) => void
  ): this;
  prependOnceListener<K extends keyof EngineEventMap>(
    event: K,
    listener: (...args: EngineEventMap[K]) => void
  ): this;
  removeListener<K extends keyof EngineEventMap>(
    event: K,
    listener: (...args: EngineEventMap[K]) => void
  ): this;
  off<K extends keyof EngineEventMap>(
    event: K,
    listener: (...args: EngineEventMap[K]) => void
  ): this;
  emit<K extends keyof EngineEventMap>(event: K, ...args: EngineEventMap[K]): boolean;
}

export const createEngineEmitter = (): EngineEmitter => new EventEmitter() as EngineEmitter;
