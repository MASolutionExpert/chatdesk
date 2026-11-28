/**
 * Database card tests for the admin ServicesTab.
 *
 * ChatDesk is PostgreSQL-only: the Database card always describes the
 * PostgreSQL connection (latency, reachability) and stays disabled when the
 * server reports the database as not configured.
 */
import { describe, test, expect } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import ServicesTab from "../../../src/components/admin/ServicesTab.jsx";

function makeData(database) {
  return {
    mediaWorker: { configured: false, reachable: false, latencyMs: null },
    remoteChannel: { enabled: false },
    storage: { driver: "local", reachable: true, latencyMs: 3 },
    database,
  };
}

describe("ServicesTab database card", () => {
  test("renders an enabled Database card with latency", async () => {
    render(
      <ServicesTab
        data={makeData({
          client: "postgres",
          configured: true,
          reachable: true,
          latencyMs: 12,
        })}
      />,
    );
    const card = page.getByRole("button", { name: /database/i });
    await expect.element(card).toBeInTheDocument();
    await expect.element(card).toBeEnabled();
    await expect
      .element(card.getByText("PostgreSQL · 12ms"))
      .toBeInTheDocument();
    await expect
      .element(card.getByText("Active", { exact: true }))
      .toBeInTheDocument();
  });

  test("renders the plain PostgreSQL description without latency", async () => {
    render(
      <ServicesTab
        data={makeData({
          client: "postgres",
          configured: true,
          reachable: true,
          latencyMs: null,
        })}
      />,
    );
    const card = page.getByRole("button", { name: /database/i });
    await expect.element(card).toBeInTheDocument();
    await expect.element(card).toBeEnabled();
    await expect.element(card.getByText("PostgreSQL")).toBeInTheDocument();
    await expect
      .element(card.getByText("Active", { exact: true }))
      .toBeInTheDocument();
  });

  test("unreachable PostgreSQL reports Unreachable", async () => {
    render(
      <ServicesTab
        data={makeData({
          client: "postgres",
          configured: true,
          reachable: false,
          latencyMs: 3001,
        })}
      />,
    );
    const card = page.getByRole("button", { name: /database/i });
    await expect.element(card).toBeInTheDocument();
    await expect.element(card).toBeEnabled();
    await expect
      .element(card.getByText("PostgreSQL configured but unreachable."))
      .toBeInTheDocument();
    await expect
      .element(card.getByText("Unreachable", { exact: true }))
      .toBeInTheDocument();
  });

  test("not configured renders a disabled Database card", async () => {
    render(
      <ServicesTab
        data={makeData({
          client: "postgres",
          configured: false,
          reachable: null,
          latencyMs: null,
        })}
      />,
    );
    const card = page.getByRole("button", { name: /database/i });
    await expect.element(card).toBeInTheDocument();
    await expect.element(card).toBeDisabled();
    await expect
      .element(card.getByText("Database disabled."))
      .toBeInTheDocument();
    await expect
      .element(card.getByText("Disabled", { exact: true }))
      .toBeInTheDocument();
  });
});
