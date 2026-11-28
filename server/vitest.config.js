import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      // Postgres-only: every DB-backed test provisions a fresh database via
      // TEST_POSTGRES_URL (see test/helpers/pgTestDb.js). DB_CLIENT is always
      // postgres — sqlite3 no longer exists as a runtime mode.
      DB_CLIENT: "postgres",
      TEST_POSTGRES_URL:
        process.env.TEST_POSTGRES_URL ||
        "postgres://postgres@127.0.0.1:5433/postgres",
    },
    environment: "node",
    globalSetup: "test/globalSetup.js",
    include: ["test/**/*.test.{js,mjs,cjs}"],
    reporters: ["default"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "html"],
      include: [
        "api/**/*.js",
        "lib/**/*.js",
        "settings/**/*.js",
        "db/**/*.js",
        "db.js",
        "index.js",
        "migrations/**/*.js",
      ],
      exclude: [
        "node_modules/**",
        "coverage/**",
        "dist/**",
        "test/**",
        "scripts/**",
        "data/**",
        "**/*.test.{js,mjs,cjs}",
        "**/*.spec.{js,mjs,cjs}",
        "vitest.config.js",
      ],
    },
  },
  benchmark: {
    include: ["test/bench/**/*.bench.js"],
  },
});
