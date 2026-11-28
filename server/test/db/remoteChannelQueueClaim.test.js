import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// Remote-channel queue claim semantics (Stage 2 HIGH data review #2 + #6).
//
// The claim used to return the SELECT snapshot even when the claim UPDATE
// ("... AND status IN ('pending','retry')") affected 0 rows — another
// instance's overlapping tick could mirror the same Telegram post twice.
// The UPDATE is now treated as the actual claim: 0 affected rows → null.
// The timestamp compares are dialect-specific; this suite pins the Postgres
// behaviour end-to-end against a real database (timestamptz compares, ISO
// next_attempt_at / locked_at / processed_at values). The generated-SQL
// dialect branches are pinned separately
// (remoteChannelQueuePostgresDialect.test.js).
// ─────────────────────────────────────────────────────────────────────────────

// Isolated Postgres database so claim assertions can't collide with other
// suites running in parallel workers.
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
const __pgDb = await setupPgTestDb("queueClaim");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatdesk-queue-claim-"));

const {
  run,
  getRow,
  createChat,
  claimNextRemoteChannelQueueItem,
  releaseStaleRemoteChannelQueueItems,
  markRemoteChannelQueueItemRetry,
  markRemoteChannelQueueItemDone,
  purgeOldRemoteChannelQueueItems,
} = await import("../../db.js");

let seq = 0;

async function seedChannelWithQueueItem({
  status = "pending",
  nextAttemptAt = null,
  createdAt = null,
}) {
  seq += 1;
  const chatId = await createChat(`Queue Claim Test ${Date.now()} ${seq}`, "channel");
  await run(
    `INSERT INTO remote_channel_sources
       (chat_id, provider, source_raw, source_chat_id, source_username, source_title,
        source_version, enabled, paused)
     VALUES (?, 'telegram', 'raw', 'src', 'src_user', 'Src Title', 1, 1, 0)`,
    [chatId],
  );
  const source = await getRow(
    "SELECT id FROM remote_channel_sources WHERE chat_id = ?",
    [chatId],
  );

  const createdAtValue =
    createdAt || new Date(Date.now() - 60_000).toISOString();
  await run(
    `INSERT INTO remote_channel_queue
       (source_id, provider, source_version, payload_json, status, next_attempt_at, created_at)
     VALUES (?, 'telegram', 1, '{}', ?, ?, ?)`,
    [source.id, status, nextAttemptAt, createdAtValue],
  );
  const item = await getRow(
    "SELECT id FROM remote_channel_queue WHERE source_id = ? ORDER BY id DESC LIMIT 1",
    [source.id],
  );
  return { chatId, sourceId: source.id, itemId: item.id };
}

describe("claimNextRemoteChannelQueueItem (Postgres)", () => {
  test("claims a pending item and flips it to processing", async () => {
    const { itemId } = await seedChannelWithQueueItem({ status: "pending" });

    const claimed = await claimNextRemoteChannelQueueItem("worker-a");

    expect(claimed).toBeTruthy();
    expect(Number(claimed.id)).toBe(Number(itemId));
    expect(claimed.status).toBe("processing");
    expect(claimed.lock_owner).toBe("worker-a");
    expect(claimed.locked_at).toBeTruthy();

    const row = await getRow(
      "SELECT status, lock_owner FROM remote_channel_queue WHERE id = ?",
      [Number(itemId)],
    );
    expect(row.status).toBe("processing");
    expect(row.lock_owner).toBe("worker-a");
  });

  test("a claimed item is never handed out twice (no double mirroring)", async () => {
    await seedChannelWithQueueItem({ status: "pending" });

    const first = await claimNextRemoteChannelQueueItem("worker-a");
    expect(first).toBeTruthy();

    // No other pending/retry rows exist in this isolated DB → the second
    // overlapping tick must get null, not the same snapshot again.
    const second = await claimNextRemoteChannelQueueItem("worker-b");
    expect(second).toBeNull();
  });

  test("retry items with a past next_attempt_at are due again", async () => {
    const { itemId } = await seedChannelWithQueueItem({
      status: "retry",
      nextAttemptAt: new Date(Date.now() - 5_000).toISOString(),
    });

    const claimed = await claimNextRemoteChannelQueueItem("worker-a");
    expect(claimed).toBeTruthy();
    expect(Number(claimed.id)).toBe(Number(itemId));
  });

  test("items with a future next_attempt_at are not due", async () => {
    await seedChannelWithQueueItem({
      status: "retry",
      nextAttemptAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });

    const claimed = await claimNextRemoteChannelQueueItem("worker-a");
    expect(claimed).toBeNull();
  });

  test("releaseStale flips stale processing items back to retry", async () => {
    const { itemId } = await seedChannelWithQueueItem({ status: "pending" });
    const lockedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await run(
      `UPDATE remote_channel_queue
       SET status = 'processing', locked_at = ?, lock_owner = 'ghost-worker'
       WHERE id = ?`,
      [lockedAt, Number(itemId)],
    );

    await releaseStaleRemoteChannelQueueItems(
      new Date(Date.now() - 60_000).toISOString(),
    );

    const row = await getRow(
      "SELECT status, locked_at, next_attempt_at FROM remote_channel_queue WHERE id = ?",
      [Number(itemId)],
    );
    expect(row.status).toBe("retry");
    expect(row.locked_at).toBeNull();
    expect(row.next_attempt_at).toBeTruthy();
  });

  test("releaseStale leaves freshly locked items alone", async () => {
    const { itemId } = await seedChannelWithQueueItem({ status: "pending" });
    const freshLock = new Date().toISOString();
    await run(
      `UPDATE remote_channel_queue
       SET status = 'processing', locked_at = ?, lock_owner = 'live-worker'
       WHERE id = ?`,
      [freshLock, Number(itemId)],
    );

    await releaseStaleRemoteChannelQueueItems(
      new Date(Date.now() - 60_000).toISOString(),
    );

    const row = await getRow("SELECT status FROM remote_channel_queue WHERE id = ?", [
      Number(itemId),
    ]);
    expect(row.status).toBe("processing");
  });

  test("markRemoteChannelQueueItemRetry + claim keeps the retry cycle working", async () => {
    const { itemId } = await seedChannelWithQueueItem({ status: "pending" });
    const first = await claimNextRemoteChannelQueueItem("worker-a");
    expect(first).toBeTruthy();

    await markRemoteChannelQueueItemRetry(Number(itemId), {
      nextAttemptAt: new Date(Date.now() - 1_000).toISOString(),
      error: "boom",
    });

    const second = await claimNextRemoteChannelQueueItem("worker-b");
    expect(second).toBeTruthy();
    expect(Number(second.id)).toBe(Number(itemId));
    expect(second.lock_owner).toBe("worker-b");
  });

  test("purgeOldRemoteChannelQueueItems deletes only old finished rows", async () => {
    const { itemId } = await seedChannelWithQueueItem({ status: "pending" });
    await claimNextRemoteChannelQueueItem("worker-a");
    await markRemoteChannelQueueItemDone(Number(itemId), "msg-1");

    // Old cutoff (ISO, 'T'-separated): processed_at (written as
    // CURRENT_TIMESTAMP::text) sorts AFTER the year-2000 ISO prefix → row
    // must survive. Both sides are cast to ::timestamptz on Postgres.
    await purgeOldRemoteChannelQueueItems("2000-01-01T00:00:00.000Z");
    expect(
      await getRow("SELECT id FROM remote_channel_queue WHERE id = ?", [
        Number(itemId),
      ]),
    ).toBeTruthy();

    // Far-future cutoff → row must be purged.
    await purgeOldRemoteChannelQueueItems("9999-12-31T23:59:59.000Z");
    expect(
      await getRow("SELECT id FROM remote_channel_queue WHERE id = ?", [
        Number(itemId),
      ]),
    ).toBeNull();
  });
});
