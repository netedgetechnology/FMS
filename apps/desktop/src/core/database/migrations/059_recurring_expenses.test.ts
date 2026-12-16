import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrations } from "@/core/database/migrations/registry";

import { RecurringExpensesMigration } from "./059_recurring_expenses";

// ---------------------------------------------------------------------
// Migration 059 - Recurring Expenses, on scratch in-memory databases
// built from every migration before 059 plus 059 (never the app's DB).
// ---------------------------------------------------------------------

/** Exactly how MigrationEngine.ts splits a migration. */
function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

function migratedDb(): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });

    for (const migration of [...migrations.filter(migration => migration.version < RecurringExpensesMigration.version), RecurringExpensesMigration]) {
        for (const statement of statements(migration.sql)) {
            db.exec(statement);
        }
    }

    db.exec(`
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('INR', 'INR', 'Indian Rupee', 'R');
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('USD', 'USD', 'US Dollar', '$');
        INSERT INTO business_entities (id, name, currency_id) VALUES ('ent-a', 'Entity A', 'INR');
        INSERT INTO accounts (id, currency_id, name, account_type) VALUES ('acc-inr', 'INR', 'Bank', 'BANK');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date)
            VALUES ('t-1', 'acc-inr', 'Insurer', 'expense', 10000, '2027-01-10');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date)
            VALUES ('t-2', 'acc-inr', 'Insurer', 'expense', 15000, '2027-01-12');
    `);

    return db;
}

const EXPENSE_DEFAULTS: Record<string, unknown> = {
    name: "Medical Insurance",
    expected_amount: 25000,
    currency_id: "INR",
    finance_type: "PERSONAL",
    business_entity_id: null,
    frequency: "YEARLY",
    interval_unit: "YEAR",
    interval_value: 1,
    first_due_date: "2027-01-15",
    schedule_anchor_date: "2027-01-15",
    schedule_anchor_sequence: 1,
    schedule_anchor_day: null,
    end_date: null,
    status: "ACTIVE",
    paused_at: null,
    reminder_enabled: 1,
    reminder_days_before: 7,
};

function insert(db: DatabaseSync, table: string, row: Record<string, unknown>): void {
    const columns = Object.keys(row);

    db.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
    ).run(...(Object.values(row) as never[]));
}

function addExpense(db: DatabaseSync, id: string, values: Record<string, unknown> = {}): void {
    insert(db, "recurring_expenses", { id, ...EXPENSE_DEFAULTS, ...values });
}

function addOccurrence(db: DatabaseSync, id: string, values: Record<string, unknown> = {}): void {
    insert(db, "recurring_expense_occurrences", {
        id,
        recurring_expense_id: "re-1",
        sequence: 1,
        scheduled_due_date: "2027-01-15",
        due_date: "2027-01-15",
        expected_amount: 25000,
        currency_id: "INR",
        ...values,
    });
}

function addLink(db: DatabaseSync, id: string, values: Record<string, unknown> = {}): void {
    insert(db, "recurring_expense_payment_links", {
        id,
        recurring_expense_id: "re-1",
        occurrence_id: "occ-1",
        transaction_id: "t-1",
        ...values,
    });
}

describe("migration 059 - registration", () => {
    it("is registered once, right after 058 and before 060 (approved 2026-12-16)", () => {
        expect(RecurringExpensesMigration.version).toBe(59);
        expect(migrations.filter(migration => migration.version === 59)).toEqual([RecurringExpensesMigration]);
        const index = migrations.indexOf(RecurringExpensesMigration);
        expect(migrations[index - 1]!.version).toBe(58);
        expect(migrations[index + 1]!.version).toBe(60);
    });

    it("splits into the intended statements and runs twice without error", () => {
        const parts = statements(RecurringExpensesMigration.sql);

        expect(parts.map(part => /^CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS \w+/.exec(part)?.[0])).toEqual([
            "CREATE TABLE IF NOT EXISTS recurring_expenses",
            "CREATE INDEX IF NOT EXISTS idx_recurring_expenses_live",
            "CREATE INDEX IF NOT EXISTS idx_recurring_expenses_ownership",
            "CREATE TABLE IF NOT EXISTS recurring_expense_occurrences",
            "CREATE INDEX IF NOT EXISTS idx_recurring_expense_occurrences_due",
            "CREATE TABLE IF NOT EXISTS recurring_expense_payment_links",
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_recurring_expense_payment_links_live",
            "CREATE INDEX IF NOT EXISTS idx_recurring_expense_payment_links_occurrence",
        ]);

        const db = migratedDb();

        for (const statement of parts) {
            db.exec(statement);
        }
    });

    it("changes no existing table and adds no index outside its own tables", () => {
        const before = new DatabaseSync(":memory:");
        const after = migratedDb();

        for (const migration of migrations.filter(migration => migration.version < RecurringExpensesMigration.version)) {
            for (const statement of statements(migration.sql)) {
                before.exec(statement);
            }
        }

        const columns = (db: DatabaseSync, table: string) =>
            db.prepare(`SELECT name, type, "notnull", dflt_value FROM pragma_table_info(?)`).all(table);

        const tables = before
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
            .all()
            .map(row => String((row as { name: string }).name));

        for (const table of tables) {
            expect(columns(after, table)).toEqual(columns(before, table));
        }

        const newIndexes = after
            .prepare(`SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' AND tbl_name NOT LIKE 'recurring_%'`)
            .all()
            .filter(row => !before.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get((row as { name: string }).name));

        // audit_log lookups use idx_audit_entity from migration 008.
        expect(newIndexes).toEqual([]);
    });
});

describe("recurring_expenses constraints", () => {
    it("accepts a valid Personal and a valid Business expense", () => {
        const db = migratedDb();

        addExpense(db, "re-1");
        addExpense(db, "re-2", { finance_type: "BUSINESS", business_entity_id: "ent-a" });

        expect(db.prepare("SELECT COUNT(*) AS n FROM recurring_expenses").get()).toEqual({ n: 2 });
    });

    it.each([
        ["Business without an entity", { finance_type: "BUSINESS", business_entity_id: null }],
        ["Personal with an entity", { finance_type: "PERSONAL", business_entity_id: "ent-a" }],
        ["Unclassified ownership", { finance_type: null }],
        ["an unknown finance type", { finance_type: "SHARED" }],
        ["a blank name", { name: "   " }],
        ["a zero amount", { expected_amount: 0 }],
        ["a negative amount", { expected_amount: -5 }],
        ["a text amount", { expected_amount: "lots" }],
        ["a preset with another interval", { frequency: "QUARTERLY", interval_unit: "MONTH", interval_value: 4 }],
        ["yearly as 12 months", { frequency: "YEARLY", interval_unit: "MONTH", interval_value: 12 }],
        ["a custom interval of 0", { frequency: "CUSTOM", interval_unit: "DAY", interval_value: 0 }],
        ["a fractional interval", { frequency: "CUSTOM", interval_unit: "MONTH", interval_value: 1.5 }],
        ["a custom interval above the cap", { frequency: "CUSTOM", interval_unit: "YEAR", interval_value: 51 }],
        ["an unknown unit", { frequency: "CUSTOM", interval_unit: "FORTNIGHT", interval_value: 1 }],
        ["an impossible first due date", { first_due_date: "2027-02-30" }],
        ["a non-ISO anchor date", { schedule_anchor_date: "15/01/2027" }],
        ["an end date before the first due date", { end_date: "2027-01-14" }],
        ["an impossible end date", { end_date: "2027-04-31" }],
        ["an anchor sequence of 0", { schedule_anchor_sequence: 0 }],
        ["a day of month on a day interval", { frequency: "CUSTOM", interval_unit: "DAY", interval_value: 10, schedule_anchor_day: 15 }],
        ["a day of month that doesn't match the anchor", { frequency: "MONTHLY", interval_unit: "MONTH", interval_value: 1, schedule_anchor_day: 31 }],
        ["PAUSED without paused_at", { status: "PAUSED" }],
        ["paused_at while ACTIVE", { paused_at: "2027-01-01" }],
        ["an unknown status", { status: "ARCHIVED" }],
        ["a reminder without a lead time", { reminder_enabled: 1, reminder_days_before: null }],
        ["a reminder lead time above 365", { reminder_days_before: 366 }],
        ["reminder_enabled other than 0 / 1", { reminder_enabled: 2 }],
    ])("refuses %s", (_label, values) => {
        const db = migratedDb();

        expect(() => addExpense(db, "re-x", values)).toThrow(/constraint failed/);
    });

    it("accepts a kept day of month that matches a clamped anchor (31st on 28 Feb)", () => {
        const db = migratedDb();

        addExpense(db, "re-1", {
            frequency: "MONTHLY",
            interval_unit: "MONTH",
            interval_value: 1,
            first_due_date: "2027-01-31",
            schedule_anchor_date: "2027-02-28",
            schedule_anchor_sequence: 2,
            schedule_anchor_day: 31,
        });
        addExpense(db, "re-2", {
            first_due_date: "2028-02-29",
            schedule_anchor_date: "2029-02-28",
            schedule_anchor_day: 29,
        });
    });

    it("accepts PAUSED with paused_at, and a disabled reminder without a lead time", () => {
        const db = migratedDb();

        addExpense(db, "re-1", { status: "PAUSED", paused_at: "2027-02-01" });
        addExpense(db, "re-2", { reminder_enabled: 0, reminder_days_before: null });
    });

    it("enforces foreign keys - currency, entity, category, account", () => {
        const db = migratedDb();

        expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
        expect(() => addExpense(db, "re-1", { currency_id: "XXX" })).toThrow(/FOREIGN KEY/);
        expect(() => addExpense(db, "re-2", { finance_type: "BUSINESS", business_entity_id: "no-such" })).toThrow(/FOREIGN KEY/);
        expect(() => addExpense(db, "re-3", { category_id: "no-such" })).toThrow(/FOREIGN KEY/);
        expect(() => addExpense(db, "re-4", { payment_account_id: "no-such" })).toThrow(/FOREIGN KEY/);
    });
});

describe("recurring_expense_occurrences constraints", () => {
    it("allows one occurrence per (expense, sequence) - no duplicate after a restart", () => {
        const db = migratedDb();

        addExpense(db, "re-1");
        addOccurrence(db, "occ-1");

        expect(() => addOccurrence(db, "occ-dup", { scheduled_due_date: "2027-01-15" })).toThrow(/UNIQUE/);

        addOccurrence(db, "occ-2", { sequence: 2, scheduled_due_date: "2028-01-15", due_date: "2028-01-15" });
    });

    it("keeps scheduled_due_date apart from the adjustable due_date", () => {
        const db = migratedDb();

        addExpense(db, "re-1");
        addOccurrence(db, "occ-1");
        db.exec("UPDATE recurring_expense_occurrences SET due_date = '2027-01-20' WHERE id = 'occ-1'");

        expect(db.prepare("SELECT scheduled_due_date, due_date FROM recurring_expense_occurrences").get())
            .toEqual({ scheduled_due_date: "2027-01-15", due_date: "2027-01-20" });
    });

    it.each([
        ["sequence 0", { sequence: 0 }],
        ["an impossible scheduled date", { scheduled_due_date: "2027-02-29" }],
        ["an impossible due date", { due_date: "2027-13-01" }],
        ["a zero amount", { expected_amount: 0 }],
        ["an unknown resolution", { resolution: "PAID", resolved_at: "2027-01-01" }],
        ["a resolution without resolved_at", { resolution: "SKIPPED" }],
        ["resolved_at without a resolution", { resolved_at: "2027-01-01" }],
    ])("refuses %s", (_label, values) => {
        const db = migratedDb();

        addExpense(db, "re-1");

        expect(() => addOccurrence(db, "occ-x", values)).toThrow(/constraint failed/);
    });

    it("refuses an occurrence of a missing expense or currency", () => {
        const db = migratedDb();

        expect(() => addOccurrence(db, "occ-x")).toThrow(/FOREIGN KEY/);

        addExpense(db, "re-1");

        expect(() => addOccurrence(db, "occ-y", { currency_id: "XXX" })).toThrow(/FOREIGN KEY/);
    });
});

describe("recurring_expense_payment_links constraints", () => {
    function linkedDb(): DatabaseSync {
        const db = migratedDb();

        addExpense(db, "re-1");
        addExpense(db, "re-2");
        addOccurrence(db, "occ-1");
        addOccurrence(db, "occ-2", { sequence: 2, scheduled_due_date: "2028-01-15", due_date: "2028-01-15" });
        addOccurrence(db, "occ-other", { recurring_expense_id: "re-2" });

        return db;
    }

    it("allows a transaction only one live link - same or another occurrence", () => {
        const db = linkedDb();

        addLink(db, "link-1");

        expect(() => addLink(db, "link-dup")).toThrow(/UNIQUE/);
        expect(() => addLink(db, "link-other", { occurrence_id: "occ-2" })).toThrow(/UNIQUE/);
    });

    it("keeps an unlinked row as history and allows linking again", () => {
        const db = linkedDb();

        addLink(db, "link-1");
        db.exec("UPDATE recurring_expense_payment_links SET unlinked_at = CURRENT_TIMESTAMP, unlink_reason = 'USER' WHERE id = 'link-1'");
        addLink(db, "link-2", { occurrence_id: "occ-2" });

        expect(db.prepare("SELECT id, unlinked_at IS NOT NULL AS unlinked FROM recurring_expense_payment_links ORDER BY id").all())
            .toEqual([{ id: "link-1", unlinked: 1 }, { id: "link-2", unlinked: 0 }]);
    });

    it("refuses a link naming an occurrence of a different expense", () => {
        const db = linkedDb();

        expect(() => addLink(db, "link-x", { occurrence_id: "occ-other" })).toThrow(/FOREIGN KEY/);
    });

    it("refuses a link to a missing transaction or occurrence", () => {
        const db = linkedDb();

        expect(() => addLink(db, "link-x", { transaction_id: "no-such" })).toThrow(/FOREIGN KEY/);
        expect(() => addLink(db, "link-y", { occurrence_id: "no-such" })).toThrow(/FOREIGN KEY/);
    });

    it("requires unlinked_at and unlink_reason together", () => {
        const db = linkedDb();

        expect(() => addLink(db, "link-x", { unlinked_at: "2027-01-01" })).toThrow(/constraint failed/);
        expect(() => addLink(db, "link-y", { unlink_reason: "USER" })).toThrow(/constraint failed/);
        expect(() => addLink(db, "link-z", { unlinked_at: "2027-01-01", unlink_reason: "OTHER" })).toThrow(/constraint failed/);
    });

    it("never touches the transaction when a link is added or removed", () => {
        const db = linkedDb();
        const read = () => db.prepare("SELECT * FROM transactions WHERE id = 't-1'").get();
        const before = read();

        addLink(db, "link-1");
        db.exec("UPDATE recurring_expense_payment_links SET unlinked_at = CURRENT_TIMESTAMP, unlink_reason = 'USER'");

        expect(read()).toEqual(before);
    });
});
