import { IMigration } from "../types/IMigration";

// ---------------------------------------------------------------------
// Notifications (Recurring Expenses Phase 5) - a general, persistent
// in-app notification store.
//
// Registered 2026-12-16 with the user's explicit approval, immediately
// after 059.
//
//   notifications        one row per notification condition. dedup_key is
//                        UNIQUE: a condition can only ever have one row, so
//                        repeated checks, concurrent checks and restarts can
//                        never create a duplicate. A row is never deleted:
//                        when its condition no longer applies it is
//                        RESOLVED (resolved_at + resolution_reason) and kept
//                        as history; if the condition comes back the same
//                        row is reactivated (unread again).
//   notification_events  append-only history of each row: CREATED,
//                        REACTIVATED, RESOLVED (with reason), READ.
//
// Every write goes through the atomic Rust command
// apply_notification_changes_atomic (src-tauri/src/notifications.rs).
// Notifications describe conditions only - nothing here references a
// financial row by foreign key and nothing here writes to one.
//
// Timestamps (*_at) are UTC instants in ISO-8601 with a "Z" suffix, so the
// UI converts them to local time unambiguously. condition_date is a LOCAL
// calendar date (YYYY-MM-DD), like every due date in the app.
//
// Budget Alerts are NOT stored here: they stay derived (Phase B3).
//
// Statements contain no semicolons apart from the separators: the
// migration engine splits the SQL on them.
// ---------------------------------------------------------------------
export const NotificationsMigration: IMigration = {
    version: 60,
    name: "Notifications",
    sql: `
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (length(trim(source)) > 0),
    kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
    dedup_key TEXT NOT NULL UNIQUE CHECK (length(trim(dedup_key)) > 0),
    severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    message TEXT NOT NULL,
    entity_type TEXT,
    entity_id TEXT,
    group_id TEXT,
    link_path TEXT,
    condition_date TEXT CHECK (condition_date IS NULL OR date(condition_date) IS condition_date),
    payload TEXT CHECK (payload IS NULL OR json_valid(payload)),
    activation_count INTEGER NOT NULL DEFAULT 1
        CHECK (typeof(activation_count) = 'integer' AND activation_count >= 1),
    first_triggered_at TEXT NOT NULL,
    last_triggered_at TEXT NOT NULL,
    read_at TEXT,
    resolved_at TEXT,
    resolution_reason TEXT CHECK (resolution_reason IS NULL OR length(trim(resolution_reason)) > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((resolved_at IS NULL) = (resolution_reason IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_notifications_state
    ON notifications (resolved_at, read_at);

CREATE INDEX IF NOT EXISTS idx_notifications_source_entity
    ON notifications (source, entity_id);

CREATE TABLE IF NOT EXISTS notification_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    notification_id TEXT NOT NULL,
    event TEXT NOT NULL CHECK (event IN ('CREATED', 'REACTIVATED', 'RESOLVED', 'READ')),
    reason TEXT,
    occurred_at TEXT NOT NULL,
    FOREIGN KEY (notification_id) REFERENCES notifications(id)
);

CREATE INDEX IF NOT EXISTS idx_notification_events_notification
    ON notification_events (notification_id, id)
`,
};
