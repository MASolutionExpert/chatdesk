/**
 * Migration 049: Restore push_subscriptions.message_preview.
 *
 * Migration 036's original table-rebuild path (removed from the engine since)
 * rebuilt push_subscriptions WITHOUT the message_preview column that
 * migration 028 had added, silently dropping it on every rebuilt install so
 * web push broke completely. 036 itself is fixed and its rebuild path is
 * gone; this migration self-heals any install whose 036 already ran with the
 * old code. The guarded ADD is a no-op when the column already exists.
 *
 * Idempotency: guarded ALTER; safe to re-run.
 */
export const migration049PushMessagePreviewRestore = {
  version: 49,
  up: async ({ db, tableExists, hasColumn }) => {
    if (
      tableExists("push_subscriptions") &&
      !hasColumn("push_subscriptions", "message_preview")
    ) {
      await db.run(
        "ALTER TABLE push_subscriptions ADD COLUMN message_preview INTEGER NOT NULL DEFAULT 1",
      );
    }
  },
};
