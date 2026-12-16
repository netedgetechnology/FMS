import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrations } from "@/core/database/migrations/registry";

import { RecurringExpensesMigration } from "./059_recurring_expenses";
import { NotificationsMigration } from "./060_notifications";

// ---------------------------------------------------------------------
// Migration 060 - Notifications, on scratch in-memory databases built
// from every migration before 059 plus 059 and 060 (never the app's DB).
// ---------------------------------------------------------------------

function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

function migratedDb(): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });

    for (const migration of [...migrations.filter(migration => migration.version < RecurringExpensesMigration.version), RecurringExpensesMigration, NotificationsMigration]) {
        for (const statement of statements(migration.sql)) {
            db.exec(statement);
        }
    }

    return db;
}

const ROW = {
    id: "n1",
    source: "RECURRING_EXPENSE",
    kind: "OVERDUE",
    dedup_key: "recurring-expense:occ-1:OVERDUE",
    severity: "CRITICAL",
    title: "Car Insurance - Overdue",
    message: "m",
    condition_date: "2027-01-15",
    payload: '{"a":1}',
    first_triggered_at: "2027-01-16T00:00:00.000Z",
    last_triggered_at: "2027-01-16T00:00:00.000Z",
    created_at: "2027-01-16T00:00:00.000Z",
    updated_at: "2027-01-16T00:00:00.000Z",
};

function insert(db: DatabaseSync, row: Record<string, unknown>) {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO notifications (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...(Object.values(row) as never[]));
}

describe("migration 060 - registration", () => {
    it("is registered once, as the last migration, right after 059 (approved 2026-12-16)", () => {
        expect(NotificationsMigration.version).toBe(60);
        expect(migrations.filter(migration => migration.version === 60)).toEqual([NotificationsMigration]);
        expect(migrations[migrations.length - 1]).toBe(NotificationsMigration);
        expect(migrations[migrations.length - 2]).toBe(RecurringExpensesMigration);
    });

    it("runs twice without error and touches no existing table", () => {
        const db = migratedDb();
        const before = (db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'notification%' AND name NOT LIKE 'idx_notification%' ORDER BY name").all());

        for (const statement of statements(NotificationsMigration.sql)) {
            db.exec(statement);
        }

        expect(db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'notification%' AND name NOT LIKE 'idx_notification%' ORDER BY name").all()).toEqual(before);
        expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'notification%' ORDER BY name").all() as { name: string }[]).map(r => r.name)).toEqual([
            "notification_events",
            "notifications",
        ]);
    });
});

describe("notifications constraints", () => {
    it("12. one row per dedup key - a duplicate condition is refused by the database itself", () => {
        const db = migratedDb();
        insert(db, ROW);

        expect(() => insert(db, { ...ROW, id: "n2" })).toThrow(/UNIQUE/);
        expect(() => db.prepare("INSERT INTO notifications (id, source, kind, dedup_key, severity, title, message, first_triggered_at, last_triggered_at, created_at, updated_at) VALUES ('n3', 's', 'k', ?, 'INFO', 't', 'm', 'x', 'x', 'x', 'x') ON CONFLICT(dedup_key) DO NOTHING").run(ROW.dedup_key)).not.toThrow();
        expect((db.prepare("SELECT COUNT(*) n FROM notifications").get() as { n: number }).n).toBe(1);
    });

    it("refuses bad severity, dates, JSON, blank keys, and resolution without a reason", () => {
        const db = migratedDb();

        expect(() => insert(db, { ...ROW, severity: "LOUD" })).toThrow();
        expect(() => insert(db, { ...ROW, condition_date: "2027-02-30" })).toThrow();
        expect(() => insert(db, { ...ROW, payload: "{oops" })).toThrow();
        expect(() => insert(db, { ...ROW, dedup_key: "  " })).toThrow();
        expect(() => insert(db, { ...ROW, resolved_at: "x" })).toThrow();
        expect(() => insert(db, { ...ROW, resolution_reason: "PAID" })).toThrow();
        expect(() => insert(db, { ...ROW, resolved_at: "x", resolution_reason: "PAID" })).not.toThrow();
    });

    it("events must name an existing notification and a known event", () => {
        const db = migratedDb();
        insert(db, ROW);
        const add = (id: string, event: string) =>
            db.prepare("INSERT INTO notification_events (notification_id, event, occurred_at) VALUES (?, ?, 'x')").run(id, event);

        expect(() => add("n1", "CREATED")).not.toThrow();
        expect(() => add("n1", "DELETED")).toThrow();
        expect(() => add("missing", "READ")).toThrow(/FOREIGN KEY/);
    });
});
