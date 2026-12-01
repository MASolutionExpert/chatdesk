import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { readDbConfig } from "../../settings/env.js";

// Postgres-only contract: readDbConfig ALWAYS resolves to the postgres client.
// There is no legacy fallback client — DB_CLIENT is either a Postgres alias
// (postgres/postgresql/pg) or ignored entirely, and POSTGRES_URL/DATABASE_URL
// presence only ever affects the connection target, never the client choice.
describe("readDbConfig (Postgres-only)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Fresh env per test. NOTE: the host sandbox leaks its own DATABASE_URL
    // (a file: URL) into every process — it MUST be deleted here so "no env
    // vars" really means no env vars.
    process.env = { ...originalEnv };
    delete process.env.DATABASE_URL;
    delete process.env.DB_CLIENT;
    delete process.env.POSTGRES_URL;
    delete process.env.POSTGRES_HOST;
    delete process.env.POSTGRES_PORT;
    delete process.env.POSTGRES_DB;
    delete process.env.POSTGRES_USER;
    delete process.env.POSTGRES_PASSWORD;
    delete process.env.POSTGRES_SSL;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test("with no env vars → client is postgres with default PG connection parts", () => {
    const config = readDbConfig();
    expect(config.client).toBe("postgres");
    expect(config.postgres).toMatchObject({
      host: "127.0.0.1",
      port: 5432,
      user: "postgres",
      database: "chatdesk",
      url: null,
    });
  });

  test.each(["postgres", "postgresql", "pg"])(
    "DB_CLIENT=%s → postgres (connection parts respected)",
    (alias) => {
      process.env.DB_CLIENT = alias;
      process.env.POSTGRES_HOST = "db.example.com";
      process.env.POSTGRES_PORT = "5433";
      process.env.POSTGRES_DB = "chatdesk_prod";

      const config = readDbConfig();
      expect(config.client).toBe("postgres");
      expect(config.postgres.host).toBe("db.example.com");
      expect(config.postgres.port).toBe(5433);
      expect(config.postgres.database).toBe("chatdesk_prod");
    },
  );

  test("POSTGRES_URL presence does not change the client (still postgres)", () => {
    process.env.POSTGRES_URL = "postgres://user:pw@pg.internal:6543/chatdesk";
    const config = readDbConfig();
    expect(config.client).toBe("postgres");
    expect(config.postgres.url).toBe("postgres://user:pw@pg.internal:6543/chatdesk");
  });

  test("DATABASE_URL presence does not change the client (still postgres)", () => {
    process.env.DATABASE_URL = "postgres://user:pw@pg.internal:6543/chatdesk";
    const config = readDbConfig();
    expect(config.client).toBe("postgres");
    expect(config.postgres.url).toBe("postgres://user:pw@pg.internal:6543/chatdesk");
  });

  test("non-PG DB_CLIENT garbage is ignored — client is always postgres", () => {
    process.env.DB_CLIENT = "sqlite3";
    expect(readDbConfig().client).toBe("postgres");

    process.env.DB_CLIENT = "mysql";
    expect(readDbConfig().client).toBe("postgres");

    process.env.DB_CLIENT = "GARBAGE";
    expect(readDbConfig().client).toBe("postgres");
  });
});
