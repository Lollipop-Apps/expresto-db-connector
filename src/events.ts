/**
 * Event-hook payloads (roadmap.md section 4: "event hooks are the seam").
 * The core emits before/after/error per execution with masked SQL,
 * duration and rowCount; consumers (tracing, OTel, statistics) never
 * need adapter access. Bind values never appear in any payload (data
 * protection: values are exported only via explicit opt-in, roadmap 4).
 */
import type { ConnectorError } from './errors.js';
import type { ResolvedBindMode } from './types.js';

/** Fired before the adapter roundtrip, after all strictness checks. */
export interface BeforeExecuteEvent {
  /** Statement text with string literals masked out. */
  maskedSql: string;
  bindMode: ResolvedBindMode;
  /** Number of normalized binds going into the roundtrip (never their values). */
  bindCount: number;
  /** True when the execution carries OUT/INOUT binds. */
  hasOutBinds: boolean;
  /**
   * Row count of an `executeMany` batch (roadmap P6; `bindCount` counts
   * the binds of ONE row there). Undefined for single executions.
   */
  rowCount?: number;
}

/** Fired after a successful adapter roundtrip. */
export interface AfterExecuteEvent {
  maskedSql: string;
  /** Wall-clock duration of the adapter roundtrip in milliseconds. */
  durationMs: number;
  rowCount?: number;
}

/** Fired when an execution fails (contract errors included, before any roundtrip). */
export interface ExecuteErrorEvent {
  maskedSql: string;
  /** Milliseconds spent before the failure; 0 when it failed pre-roundtrip. */
  durationMs: number;
  /** Always a ConnectorError; raw vendor throwables are wrapped (roadmap 4). */
  error: ConnectorError;
}

/**
 * Non-fatal contract notices, e.g. the Oracle silent OUT default
 * (STRING/200) surfacing as a warning instead of a surprise (roadmap 3.1)
 * or emulated OUT semantics on a driver (roadmap 2.1).
 */
export interface ConnectorWarningEvent {
  code:
    | 'out-default-type'
    | 'out-default-size'
    | 'out-binds-emulated'
    | 'extra-binds-ignored';
  message: string;
  /** Bind name the warning refers to, when applicable. */
  bindName?: string;
}

/** Registry of all connection events and their payload types. */
export interface ConnectionEvents {
  'before-execute': BeforeExecuteEvent;
  'after-execute': AfterExecuteEvent;
  'error': ExecuteErrorEvent;
  'warning': ConnectorWarningEvent;
}

export type ConnectionEventName = keyof ConnectionEvents;
