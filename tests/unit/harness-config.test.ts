import { describe, expect, it } from 'vitest';
import { resolveTarget } from '../harness/config';

type Env = Record<string, string | undefined>;

const FULL_PG: Env = {
  DBCONN_PG_HOST: 'test host.lan',
  DBCONN_PG_USER: 'connector_test',
  DBCONN_PG_PASSWORD: 'secret',
  DBCONN_PG_DBNAME: 'connector_test',
};

describe('harness target resolution', () => {
  it('skips cleanly with a reason when no host is configured', () => {
    const { target, skipReason } = resolveTarget('pg', {});
    expect(target).toBeUndefined();
    expect(skipReason).toContain('DBCONN_PG_HOST is not set');
    expect(skipReason).toContain('docs/testing.md');
  });

  it('treats an empty or blank host as unconfigured', () => {
    expect(resolveTarget('pg', { DBCONN_PG_HOST: '' }).target).toBeUndefined();
    expect(resolveTarget('pg', { DBCONN_PG_HOST: '   ' }).target).toBeUndefined();
  });

  it('resolves a full pg target with protocol defaults', () => {
    const { target, skipReason } = resolveTarget('pg', FULL_PG);
    expect(skipReason).toBeUndefined();
    expect(target).toEqual({
      driver: 'pg',
      host: 'test host.lan',
      port: 5432,
      user: 'connector_test',
      password: 'secret',
      database: 'connector_test',
      tls: 'disable',
    });
  });

  it('uses vendor default ports per driver', () => {
    const oracle = resolveTarget('oracle', {
      DBCONN_ORACLE_HOST: 'h',
      DBCONN_ORACLE_USER: 'u',
      DBCONN_ORACLE_PASSWORD: 'p',
      DBCONN_ORACLE_SERVICE: 'FREEPDB1',
    }).target;
    expect(oracle?.port).toBe(1521);
    expect(oracle?.database).toBe('FREEPDB1');

    const mariadb = resolveTarget('mariadb', {
      DBCONN_MARIADB_HOST: 'h',
      DBCONN_MARIADB_USER: 'u',
      DBCONN_MARIADB_PASSWORD: 'p',
      DBCONN_MARIADB_DATABASE: 'd',
    }).target;
    expect(mariadb?.port).toBe(3306);
  });

  it('honors explicit port and TLS mode', () => {
    const { target } = resolveTarget('pg', {
      ...FULL_PG,
      DBCONN_PG_PORT: '5433',
      DBCONN_PG_TLS: 'verify-full',
    });
    expect(target?.port).toBe(5433);
    expect(target?.tls).toBe('verify-full');
  });

  it('accepts an explicitly empty password', () => {
    const { target } = resolveTarget('pg', { ...FULL_PG, DBCONN_PG_PASSWORD: '' });
    expect(target?.password).toBe('');
  });

  it('fails loudly on a half-configured target instead of skipping', () => {
    const { DBCONN_PG_USER: _omitted, ...partial } = FULL_PG;
    expect(() => resolveTarget('pg', partial)).toThrow(/half-configured/);
    expect(() => resolveTarget('pg', partial)).toThrow(/DBCONN_PG_USER/);
  });

  it('lists every missing variable in the config error', () => {
    expect(() => resolveTarget('mariadb', { DBCONN_MARIADB_HOST: 'h' })).toThrow(
      /DBCONN_MARIADB_USER, DBCONN_MARIADB_PASSWORD, DBCONN_MARIADB_DATABASE are missing/,
    );
  });

  it('rejects invalid ports', () => {
    for (const bad of ['0', '65536', 'not-a-port', '5432.5']) {
      expect(() => resolveTarget('pg', { ...FULL_PG, DBCONN_PG_PORT: bad })).toThrow(
        /DBCONN_PG_PORT/,
      );
    }
  });

  it('rejects unknown TLS modes', () => {
    expect(() => resolveTarget('pg', { ...FULL_PG, DBCONN_PG_TLS: 'trust' })).toThrow(
      /DBCONN_PG_TLS must be one of disable, require, verify-ca, verify-full/,
    );
  });
});
