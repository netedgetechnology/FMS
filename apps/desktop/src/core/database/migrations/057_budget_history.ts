import type { IMigration } from "@/core/database/types/IMigration";

// ---------------------------------------------------------------------
// Budgets Phase B1 - budget versioning and effective-dated history.
//
// Registered 2026-11-18 (user-authorized, after the B1 safety
// checkpoint). It was developed outside this directory and moved here
// unchanged; the live database had it applied in one controlled
// transaction with the app closed (backup:
// pre-migration-backups/financeos-before-057-20261118-004409.db).
//
// Two additive tables; the budgets table, its rows and every other table
// are untouched.
//
// budget_changes - one row per change to a budget, in per-budget `seq`
//   order (never timestamps). `kind` says what the change was;
//   before_json / after_json are snapshots of the budget's fixed ("row")
//   fields; undoes_change_id links an UNDO to the change it reverses (a
//   change is undone at most once - partial unique index);
//   related_budget_id links a budget ended for a successor and that
//   successor.
// budget_versions - the effective-dated amount, alert threshold and
//   include-subcategories setting. A row is never edited: a change marks
//   the rows it replaces superseded (superseded_by_change_id + _at) and
//   inserts new ones. One LIVE row per budget and effective_from (partial
//   unique index); effective_from is always a first-of-month period
//   start.
//
// Backfill: every budget - active, inactive and soft-deleted - gets one
// MIGRATED change (seq 1) and one version from its start month with its
// current values. Values from before this migration cannot be recovered:
// a budget's history starts as "values as of migration 057".
//
// Re-runnable: MigrationEngine runs these statements one by one (split on
// ";", no transaction) and records the version only after the last, so a
// failure part-way is retried from the top on the next start. Every
// statement is therefore idempotent: IF NOT EXISTS DDL, and inserts
// guarded by NOT EXISTS with deterministic ids ('b1-mig-c-' / 'b1-mig-v-'
// + budget id). A budget that already has history rows is never touched,
// so re-running can never duplicate or overwrite user-created history.
// No ";" may appear inside the SQL below except as a statement separator.
//
// Rows that would break a constraint (a start date that is not
// YYYY-MM-DD, a negative amount, a threshold outside 0-100) are skipped,
// not fixed: such a budget keeps the pre-B1 row-only measurement and its
// first B1 save writes its baseline (budget_history.rs).
//
// Rollback = revert the code; LEAVE BOTH TABLES IN PLACE. Older code never
// reads them, and budgets are never hard-deleted, so they block nothing.
// Dropping them destroys user-created history - only ever with an
// explicit decision and a verified backup.
// ---------------------------------------------------------------------

export const BudgetHistoryMigration: IMigration = {
    version: 57,
    name: "budget_history",
    sql: `
CREATE TABLE IF NOT EXISTS budget_changes (
    id TEXT PRIMARY KEY,
    budget_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    kind TEXT NOT NULL CHECK (kind IN ('MIGRATED', 'CREATE', 'EDIT', 'PERIOD_CORRECTION', 'CORRECT_ALL', 'END_DATE', 'IDENTITY_CORRECTION', 'RENAME', 'STATUS', 'ENDED_FOR_SUCCESSOR', 'UNDO', 'DRIFT_APPLIED', 'DRIFT_CORRECTED', 'DRIFT_DISCARDED')),
    effective_from TEXT CHECK (effective_from IS NULL OR effective_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-01'),
    undoes_change_id TEXT,
    related_budget_id TEXT,
    before_json TEXT,
    after_json TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL,
    CHECK ((kind = 'UNDO') = (undoes_change_id IS NOT NULL)),
    UNIQUE (budget_id, seq),
    FOREIGN KEY (budget_id) REFERENCES budgets(id),
    FOREIGN KEY (undoes_change_id) REFERENCES budget_changes(id),
    FOREIGN KEY (related_budget_id) REFERENCES budgets(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_budget_changes_undoes
ON budget_changes(undoes_change_id)
WHERE undoes_change_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS budget_versions (
    id TEXT PRIMARY KEY,
    budget_id TEXT NOT NULL,
    effective_from TEXT NOT NULL CHECK (effective_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-01'),
    amount REAL NOT NULL CHECK (amount >= 0),
    alert_threshold REAL NOT NULL CHECK (alert_threshold >= 0 AND alert_threshold <= 100),
    include_child_categories INTEGER NOT NULL CHECK (include_child_categories IN (0, 1)),
    created_by_change_id TEXT NOT NULL,
    superseded_by_change_id TEXT,
    superseded_at TEXT,
    CHECK ((superseded_by_change_id IS NULL) = (superseded_at IS NULL)),
    FOREIGN KEY (budget_id) REFERENCES budgets(id),
    FOREIGN KEY (created_by_change_id) REFERENCES budget_changes(id),
    FOREIGN KEY (superseded_by_change_id) REFERENCES budget_changes(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_budget_versions_live
ON budget_versions(budget_id, effective_from)
WHERE superseded_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_budget_versions_budget
ON budget_versions(budget_id, effective_from);

INSERT INTO budget_changes (id, budget_id, seq, kind, after_json, reason, created_at)
SELECT
    'b1-mig-c-' || b.id,
    b.id,
    1,
    'MIGRATED',
    json_object(
        'name', b.name,
        'categoryId', b.category_id,
        'businessEntityId', b.business_entity_id,
        'currencyId', b.currency_id,
        'periodType', b.period_type,
        'startDate', b.start_date,
        'endDate', b.end_date,
        'isActive', CASE WHEN b.is_active THEN json('true') ELSE json('false') END
    ),
    'Values as of migration 057 - earlier values were not recorded',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM budgets b
WHERE b.start_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]*'
  AND b.amount >= 0
  AND b.alert_threshold >= 0
  AND b.alert_threshold <= 100
  AND NOT EXISTS (SELECT 1 FROM budget_changes c WHERE c.budget_id = b.id)
  AND NOT EXISTS (SELECT 1 FROM budget_versions v WHERE v.budget_id = b.id);

INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id)
SELECT
    'b1-mig-v-' || b.id,
    b.id,
    substr(b.start_date, 1, 7) || '-01',
    b.amount,
    b.alert_threshold,
    b.include_child_categories,
    'b1-mig-c-' || b.id
FROM budgets b
WHERE EXISTS (SELECT 1 FROM budget_changes c WHERE c.id = 'b1-mig-c-' || b.id)
  AND NOT EXISTS (SELECT 1 FROM budget_versions v WHERE v.budget_id = b.id)
`,
};
