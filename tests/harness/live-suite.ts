/**
 * Shared primitives for the live integration suites (P2 adapter suite,
 * T1 shop corpus). Both suites need the same two guards, so they live in
 * exactly one place: the error-family capture and the drop-before-create
 * DDL execution that tolerates "object does not exist" vendor codes.
 */
import { expect } from 'vitest';
import { isConnectorError } from '../../src/errors';
import type { ConnectorError } from '../../src/errors';
import type { Connection } from '../../src/types';

/**
 * Run the action and require it to fail as a ConnectorError (raw vendor
 * errors must never cross the boundary); returns the captured error and
 * fails the test when the action resolved.
 */
export async function captureError(action: () => Promise<unknown>): Promise<ConnectorError> {
  try {
    await action();
  } catch (error) {
    expect(isConnectorError(error), 'raw vendor error must never cross the boundary').toBe(true);
    return error as ConnectorError;
  }
  throw new Error('expected the action to fail, but it resolved');
}

/**
 * Execute one DDL statement, tolerating exactly the given "object does
 * not exist" vendor codes (drop-before-create); every other failure
 * propagates unchanged.
 */
export async function tryExecute(
  conn: Connection,
  sql: string,
  missingCodes: readonly string[],
): Promise<void> {
  try {
    await conn.execute(sql);
  } catch (error) {
    const code = isConnectorError(error) ? error.vendorCode : undefined;
    if (code === undefined || !missingCodes.includes(code)) throw error;
  }
}
