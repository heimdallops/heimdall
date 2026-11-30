import { EventEmitter } from 'node:events';

import type { HeimdallEvent } from './events.ts';

export type NodeResult = Record<string, unknown>;

export interface WorktreeDirtyEvent {
  worktreePath: string;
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

// `event` carries every run event, stamped by the EventPublisher. The other channels are the
// interactive approval handshake, whose callback can't be serialized, and the worktree_dirty notice.
export interface EngineEventMap {
  event: [HeimdallEvent];
  worktree_dirty: [WorktreeDirtyEvent];
  approval_requested: [ApprovalRequestedEvent];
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
