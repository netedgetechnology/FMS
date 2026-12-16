import { IMigration } from "../types/IMigration";

// ---------------------------------------------------------------------
// Recurring Expenses (Phase 2) - schema
//
// Registered 2026-12-16 with the user's explicit approval (after a
// verified live-database backup), immediately before 060.
//
// Three tables. Recurring Expense history goes to the existing (so far
// unused) audit_log table, whose (entity_type, entity_id) lookups are
// already served by idx_audit_entity from migration 008 - 059 adds no
// index of its own there:
//
//   recurring_expenses              the definition - an expected
//                                   obligation, never a transaction
//   recurring_expense_occurrences   one row per due cycle (a schedule
//                                   record, never a transaction)
//   recurring_expense_payment_links which existing transactions pay
//                                   which occurrence
//
// Payment amounts and statuses are NOT stored anywhere: they are worked
// out from the live linked transactions every time they are read, so a
// transaction edit, status change, refund or soft delete is reflected
// without any synchronisation step. Nothing here references a
// transaction except through a link row, and nothing ever writes to the
// transactions table.
//
// Integrity, enforced by the database itself:
//  - ownership: PERSONAL has no entity, BUSINESS needs one (as 058, but
//    finance_type is required - a new record is never Unclassified)
//  - recurrence: the preset frequencies carry their fixed interval,
//    CUSTOM a whole-number interval within the Phase 1 bounds
//  - every date column holds a real calendar date (date(x) IS x refuses
//    2027-02-30, which SQLite would otherwise roll into March)
//  - the schedule's kept day of month matches its anchor date
//  - occurrences: one per (expense, sequence) - a restart can never
//    create a second one - and a link can only name an occurrence of its
//    own expense (composite foreign key)
//  - scheduled_due_date (from the schedule) and due_date (manually
//    adjustable) are separate columns
//  - a transaction has at most ONE live link (partial unique index);
//    unlinking keeps the row (unlinked_at), so link history survives
//
// Statements contain no semicolons apart from the separators: the
// migration engine splits the SQL on them.
// ---------------------------------------------------------------------
export const RecurringExpensesMigration: IMigration = {
    version: 59,
    name: "Recurring Expenses",
    sql: `
CREATE TABLE IF NOT EXISTS recurring_expenses (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    description TEXT,
    category_id TEXT,
    subcategory_id TEXT,
    expected_amount REAL NOT NULL
        CHECK (typeof(expected_amount) IN ('real', 'integer') AND expected_amount > 0),
    currency_id TEXT NOT NULL,
    finance_type TEXT NOT NULL CHECK (finance_type IN ('PERSONAL', 'BUSINESS')),
    business_entity_id TEXT,
    payment_account_id TEXT,
    notes TEXT,
    frequency TEXT NOT NULL
        CHECK (frequency IN ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY', 'CUSTOM')),
    interval_unit TEXT NOT NULL CHECK (interval_unit IN ('DAY', 'WEEK', 'MONTH', 'YEAR')),
    interval_value INTEGER NOT NULL CHECK (typeof(interval_value) = 'integer'),
    first_due_date TEXT NOT NULL CHECK (date(first_due_date) IS first_due_date),
    schedule_anchor_date TEXT NOT NULL CHECK (date(schedule_anchor_date) IS schedule_anchor_date),
    schedule_anchor_sequence INTEGER NOT NULL DEFAULT 1
        CHECK (typeof(schedule_anchor_sequence) = 'integer' AND schedule_anchor_sequence >= 1),
    schedule_anchor_day INTEGER,
    end_date TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'PAUSED', 'COMPLETED', 'DISCONTINUED')),
    paused_at TEXT,
    reminder_enabled INTEGER NOT NULL DEFAULT 1 CHECK (reminder_enabled IN (0, 1)),
    reminder_days_before INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT,
    CHECK (
        (finance_type IS 'BUSINESS' AND business_entity_id IS NOT NULL)
        OR (finance_type IS 'PERSONAL' AND business_entity_id IS NULL)
    ),
    CHECK (
        (frequency = 'MONTHLY' AND interval_unit = 'MONTH' AND interval_value = 1)
        OR (frequency = 'QUARTERLY' AND interval_unit = 'MONTH' AND interval_value = 3)
        OR (frequency = 'HALF_YEARLY' AND interval_unit = 'MONTH' AND interval_value = 6)
        OR (frequency = 'YEARLY' AND interval_unit = 'YEAR' AND interval_value = 1)
        OR (frequency = 'CUSTOM' AND (
            (interval_unit = 'DAY' AND interval_value BETWEEN 1 AND 18250)
            OR (interval_unit = 'WEEK' AND interval_value BETWEEN 1 AND 2600)
            OR (interval_unit = 'MONTH' AND interval_value BETWEEN 1 AND 600)
            OR (interval_unit = 'YEAR' AND interval_value BETWEEN 1 AND 50)
        ))
    ),
    CHECK (
        schedule_anchor_day IS NULL
        OR (
            typeof(schedule_anchor_day) = 'integer'
            AND interval_unit IN ('MONTH', 'YEAR')
            AND schedule_anchor_day BETWEEN 1 AND 31
            AND CAST(strftime('%d', schedule_anchor_date) AS INTEGER) = min(
                schedule_anchor_day,
                CAST(strftime('%d', date(schedule_anchor_date, 'start of month', '+1 month', '-1 day')) AS INTEGER)
            )
        )
    ),
    CHECK (
        end_date IS NULL
        OR (
            date(end_date) IS end_date
            AND end_date >= first_due_date
            AND end_date >= schedule_anchor_date
        )
    ),
    CHECK ((status IS 'PAUSED') = (paused_at IS NOT NULL)),
    CHECK (paused_at IS NULL OR date(paused_at) IS paused_at),
    CHECK (
        reminder_days_before IS NULL
        OR (typeof(reminder_days_before) = 'integer' AND reminder_days_before BETWEEN 1 AND 365)
    ),
    CHECK (reminder_enabled = 0 OR reminder_days_before IS NOT NULL),
    FOREIGN KEY (category_id) REFERENCES categories(id),
    FOREIGN KEY (subcategory_id) REFERENCES categories(id),
    FOREIGN KEY (currency_id) REFERENCES currencies(id),
    FOREIGN KEY (business_entity_id) REFERENCES business_entities(id),
    FOREIGN KEY (payment_account_id) REFERENCES accounts(id)
);

CREATE INDEX IF NOT EXISTS idx_recurring_expenses_live
ON recurring_expenses(deleted_at, status);

CREATE INDEX IF NOT EXISTS idx_recurring_expenses_ownership
ON recurring_expenses(finance_type, business_entity_id);

CREATE TABLE IF NOT EXISTS recurring_expense_occurrences (
    id TEXT PRIMARY KEY,
    recurring_expense_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (typeof(sequence) = 'integer' AND sequence >= 1),
    scheduled_due_date TEXT NOT NULL CHECK (date(scheduled_due_date) IS scheduled_due_date),
    due_date TEXT NOT NULL CHECK (date(due_date) IS due_date),
    expected_amount REAL NOT NULL
        CHECK (typeof(expected_amount) IN ('real', 'integer') AND expected_amount > 0),
    currency_id TEXT NOT NULL,
    resolution TEXT CHECK (resolution IS NULL OR resolution IN ('SKIPPED', 'SUPERSEDED')),
    resolved_at TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK ((resolution IS NULL) = (resolved_at IS NULL)),
    UNIQUE (recurring_expense_id, sequence),
    UNIQUE (id, recurring_expense_id),
    FOREIGN KEY (recurring_expense_id) REFERENCES recurring_expenses(id),
    FOREIGN KEY (currency_id) REFERENCES currencies(id)
);

CREATE INDEX IF NOT EXISTS idx_recurring_expense_occurrences_due
ON recurring_expense_occurrences(recurring_expense_id, due_date);

CREATE TABLE IF NOT EXISTS recurring_expense_payment_links (
    id TEXT PRIMARY KEY,
    recurring_expense_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL,
    transaction_id TEXT NOT NULL,
    linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    unlinked_at TEXT,
    unlink_reason TEXT CHECK (unlink_reason IS NULL OR unlink_reason IN ('USER')),
    CHECK ((unlinked_at IS NULL) = (unlink_reason IS NULL)),
    FOREIGN KEY (recurring_expense_id) REFERENCES recurring_expenses(id),
    FOREIGN KEY (occurrence_id, recurring_expense_id)
        REFERENCES recurring_expense_occurrences(id, recurring_expense_id),
    FOREIGN KEY (transaction_id) REFERENCES transactions(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_recurring_expense_payment_links_live
ON recurring_expense_payment_links(transaction_id)
WHERE unlinked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recurring_expense_payment_links_occurrence
ON recurring_expense_payment_links(occurrence_id)
`,
};
