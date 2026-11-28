import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createKnexInstance, getPostgresTimeouts } from "../../db/knex.js";

// Postgres-only contract: createKnexInstance ALWAYS returns the knex "pg"
// branch (client "pg", timeout knobs from PG_TIMEOUT_DEFAULTS / DB_* env).
describe("Knex DB Connection Factory", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.DB_CLIENT;
    delete process.env.POSTGRES_URL;
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test("creates a postgres knex instance (client 'pg') with the timeout knobs", () => {
    process.env.DB_CLIENT = "postgres";
    process.env.POSTGRES_URL = "postgres://postgres@127.0.0.1:5433/postgres";
    const timeouts = getPostgresTimeouts();

    const instance = createKnexInstance();
    expect(instance.client.config.client).toBe("pg");
    expect(instance.client.config.useNullAsDefault).toBe(true);
    // Timeout hardening (v1.1.0-dev.10): statement / idle-in-transaction
    // timeouts ride on the node-pg connection config; pool + acquire knobs
    // on the knex/pool config.
    expect(instance.client.config.connection.statement_timeout).toBe(
      timeouts.statementTimeoutMs,
    );
    expect(
      instance.client.config.connection.idle_in_transaction_session_timeout,
    ).toBe(timeouts.idleInTransactionTimeoutMs);
    expect(instance.client.config.connection.connectionTimeoutMillis).toBe(
      timeouts.connectionTimeoutMs,
    );
    expect(instance.client.config.pool.createTimeoutMillis).toBe(
      timeouts.poolCreateTimeoutMs,
    );
    expect(instance.client.config.pool.acquireTimeoutMillis).toBe(
      timeouts.acquireTimeoutMs,
    );
    expect(instance.client.config.acquireConnectionTimeout).toBe(
      timeouts.acquireTimeoutMs,
    );
    instance.destroy();
  });

  test("POSTGRES_URL without DB_CLIENT selects the PG branch", () => {
    process.env.POSTGRES_URL = "postgres://postgres@127.0.0.1:5433/postgres";
    const instance = createKnexInstance();
    expect(instance.client.config.client).toBe("pg");
    instance.destroy();
  });

  // The legacy fallback driver was stripped: with no env vars at all
  // createKnexInstance() must STILL return a client-"pg" instance (the PG
  // branch is unconditional).
  test("no env vars → client pg (the PG branch is unconditional)", () => {
    const instance = createKnexInstance();
    expect(instance.client.config.client).toBe("pg");
    instance.destroy();
  });
});
