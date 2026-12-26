/**
 * In-memory DriverAdapter double for the core unit tests (P1).
 * This is TEST INFRASTRUCTURE, not a vendor adapter: it records what the
 * core sends it, echoes OUT binds, and can be told to fail like a vendor
 * would. No network, no database, no vendor driver.
 */
import type {
  AdapterExecuteRequest,
  Capabilities,
  DriverAdapter,
  ResultSet,
} from '../../src/types.js';
import { CAPABILITY_MATRIX, type DriverName } from '../../src/capabilities.js';

export interface RecordedCall {
  request: AdapterExecuteRequest;
  /** Identity of the vendorOptions object the caller passed (passthrough proof). */
  vendorOptionsRef: unknown;
}

/** Default success shape, or a function computing a result per request. */
export type DoubleBehavior = ResultSet | ((request: AdapterExecuteRequest) => ResultSet);

export class MemoryAdapter implements DriverAdapter {
  readonly driver: string;
  readonly capabilities: Capabilities;

  /** One entry per roundtrip actually attempted. */
  readonly calls: RecordedCall[] = [];
  /** Successful roundtrips only (calls that did not throw). */
  roundTrips = 0;

  behavior: DoubleBehavior = { rowCount: 0 };
  /** When set, the next execute throws this and clears it. */
  failWith?: unknown;
  /** When set, close() throws this (close-path tests). */
  closeFailWith?: unknown;
  closed = 0;

  constructor(driver: DriverName | string = 'oracle', capabilities?: Capabilities) {
    this.driver = driver;
    this.capabilities = capabilities ?? CAPABILITY_MATRIX[driver as DriverName] ?? {
      outBinds: true,
      outBindsEmulated: false,
      packages: false,
      packageIntrospection: false,
      perRowBatchErrors: false,
      batchAbortOnFirstError: true,
      batchMechanism: 'prepared-loop',
      connectionTagging: false,
      namedBinds: true,
    };
  }

  get roundtripCount(): number {
    return this.calls.length;
  }

  /** Last recorded request, for assertions on the normalized contract surface. */
  lastRequest(): AdapterExecuteRequest {
    const call = this.calls[this.calls.length - 1];
    if (call === undefined) throw new Error('MemoryAdapter: no roundtrip recorded');
    return call.request;
  }

  async execute(request: AdapterExecuteRequest): Promise<ResultSet> {
    this.calls.push({ request, vendorOptionsRef: request.vendorOptions });
    if (this.failWith !== undefined) {
      const failure = this.failWith;
      this.failWith = undefined;
      throw failure;
    }
    this.roundTrips += 1;
    if (typeof this.behavior === 'function') return this.behavior(request);

    const result: ResultSet = { ...this.behavior };
    // Echo OUT/INOUT values so the outBinds normalization path is real:
    // INOUT returns val + marker, pure OUT returns a deterministic value.
    const outs = request.binds.filter((b) => b.dir !== 'in');
    if (outs.length > 0 && result.outBinds === undefined) {
      const outBinds: Record<string, unknown> = {};
      for (const bind of outs) {
        const key = bind.name ?? `$${(bind.index ?? 0) + 1}`;
        outBinds[key] = bind.dir === 'inout' ? `${String(bind.val)}!` : `OUT:${key}`;
      }
      result.outBinds = outBinds;
    }
    return result;
  }

  async close(): Promise<void> {
    this.closed += 1;
    if (this.closeFailWith !== undefined) throw this.closeFailWith;
  }
}
