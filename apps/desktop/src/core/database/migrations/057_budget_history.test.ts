import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrations } from "@/core/database/migrations/registry";
import type { Budget } from "@/modules/budgets/types";
import type { BudgetViewMode } from "@/modules/budgets/services/budgetPeriod";
import { calculateBudgetSpendingForView } from "@/modules/budgets/services/budgetSpending";

import { BudgetHistoryMigration } from "./057_budget_history";

// ---------------------------------------------------------------------
// Phase B1 - migration 057 on scratch databases built from every
// earlier migration (never the app's database).
// ---------------------------------------------------------------------

/** Exactly how MigrationEngine.ts splits a migration. */
function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

function schemaDb(): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });

    for (const migration of migrations.filter(m => m.version < BudgetHistoryMigration.version)) {
        for (const statement of statements(migration.sql)) {
            db.exec(statement);
        }
    }

    db.exec(`
        INSERT INTO currencies (id, code, name, symbol) VALUES ('cur-tst', 'TST', 'Test', 'T');
        INSERT INTO categories (id, name, category_type) VALUES ('b1-food', 'Food', 'EXPENSE');
    `);

    return db;
}

function addBudget(db: DatabaseSync, id: string, values: Record<string, unknown> = {}): void {
    const row = {
        name: `Budget ${id}`,
        category_id: "b1-food",
        amount: 10000,
        period_type: "MONTHLY",
        start_date: "2026-01-01",
        end_date: null,
        currency_id: "cur-tst",
        alert_threshold: 80,
        is_active: 1,
        include_child_categories: 0,
        deleted_at: null,
        ...values,
    };
    const columns = Object.keys(row);

    db.prepare(`INSERT INTO budgets (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`).run(
        id,
        ...(Object.values(row) as never[])
    );
}

function migrate(db: DatabaseSync, count = Number.POSITIVE_INFINITY): void {
    statements(BudgetHistoryMigration.sql)
        .slice(0, count)
        .forEach(statement => db.exec(statement));
}

const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all();

describe("migration 057 - budget history (pending)", () => {
    it("is registered once, right after 056 and before 058 (approved 2026-11-18)", () => {
        expect(BudgetHistoryMigration.version).toBe(57);
        expect(migrations.filter(m => m.version === 57)).toEqual([BudgetHistoryMigration]);
        const index = migrations.indexOf(BudgetHistoryMigration);
        expect(migrations[index - 1]!.version).toBe(56);
        expect(migrations[index + 1]!.version).toBe(58);

        const dir = join(process.cwd(), "src/core/database/migrations");
        expect(existsSync(join(dir, "057_budget_history.ts"))).toBe(true);
        expect(readdirSync(dir).filter(name => name.startsWith("057"))).toEqual(["057_budget_history.test.ts", "057_budget_history.ts"]);
    });

    it("splits into exactly the seven intended statements", () => {
        const parts = statements(BudgetHistoryMigration.sql);

        expect(parts).toHaveLength(7);
        expect(parts.map(p => p.split(/\s+/).slice(0, 3).join(" "))).toEqual([
            "CREATE TABLE IF",
            "CREATE UNIQUE INDEX",
            "CREATE TABLE IF",
            "CREATE UNIQUE INDEX",
            "CREATE INDEX IF",
            "INSERT INTO budget_changes",
            "INSERT INTO budget_versions",
        ]);
    });

    it("backfills active, inactive and soft-deleted budgets once, skipping invalid rows", () => {
        const db = schemaDb();
        addBudget(db, "active", { start_date: "2026-03-19", include_child_categories: 1 });
        addBudget(db, "inactive", { period_type: "YEARLY", start_date: "2026-04-01", is_active: 0 });
        addBudget(db, "deleted", { period_type: "CUSTOM", start_date: "2026-10-01", end_date: "2026-10-31", deleted_at: "2026-10-05" });
        addBudget(db, "with-time", { start_date: "2026-05-01T10:00:00" });
        addBudget(db, "bad-date", { start_date: "19/03/2026" });
        addBudget(db, "bad-amount", { amount: -5 });
        const budgetsBefore = rows(db, "SELECT * FROM budgets ORDER BY id");
        const tableBefore = rows(db, "SELECT sql FROM sqlite_master WHERE name = 'budgets'");

        migrate(db);

        expect(
            rows(db, "SELECT c.budget_id AS b, c.kind AS k, c.seq AS s, v.effective_from AS f, v.amount AS a, v.include_child_categories AS i FROM budget_changes c JOIN budget_versions v ON v.created_by_change_id = c.id ORDER BY c.budget_id")
        ).toEqual([
            { b: "active", k: "MIGRATED", s: 1, f: "2026-03-01", a: 10000, i: 1 },
            { b: "deleted", k: "MIGRATED", s: 1, f: "2026-10-01", a: 10000, i: 0 },
            { b: "inactive", k: "MIGRATED", s: 1, f: "2026-04-01", a: 10000, i: 0 },
            { b: "with-time", k: "MIGRATED", s: 1, f: "2026-05-01", a: 10000, i: 0 },
        ]);

        const snapshot = JSON.parse(
            (db.prepare("SELECT after_json AS j FROM budget_changes WHERE budget_id = 'inactive'").get() as { j: string }).j
        );
        expect(snapshot).toMatchObject({ isActive: false, periodType: "YEARLY", categoryId: "b1-food", endDate: null });

        // The budgets table - schema and rows - is untouched.
        expect(rows(db, "SELECT * FROM budgets ORDER BY id")).toEqual(budgetsBefore);
        expect(rows(db, "SELECT sql FROM sqlite_master WHERE name = 'budgets'")).toEqual(tableBefore);

        // Re-running changes nothing.
        const after = [rows(db, "SELECT * FROM budget_changes ORDER BY id"), rows(db, "SELECT * FROM budget_versions ORDER BY id")];
        migrate(db);
        expect([rows(db, "SELECT * FROM budget_changes ORDER BY id"), rows(db, "SELECT * FROM budget_versions ORDER BY id")]).toEqual(after);
    });

    it("recovers when a previous run stopped part-way", () => {
        for (let stop = 1; stop < 7; stop += 1) {
            const db = schemaDb();
            addBudget(db, "a");
            addBudget(db, "b", { period_type: "QUARTERLY", start_date: "2026-02-01" });

            migrate(db, stop);
            migrate(db);

            expect(
                rows(db, "SELECT c.budget_id AS b FROM budget_changes c JOIN budget_versions v ON v.created_by_change_id = c.id ORDER BY 1"),
                `stopped after statement ${stop}`
            ).toEqual([{ b: "a" }, { b: "b" }]);
        }
    });

    it("never touches a budget that already has history", () => {
        const db = schemaDb();
        addBudget(db, "a");
        migrate(db, 5);
        db.exec(`
            INSERT INTO budget_changes (id, budget_id, seq, kind, after_json, created_at) VALUES ('user-c', 'a', 1, 'MIGRATED', '{}', 'x');
            INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id) VALUES ('user-v', 'a', '2026-01-01', 1, 80, 0, 'user-c');
        `);

        migrate(db);

        expect(rows(db, "SELECT id FROM budget_changes")).toEqual([{ id: "user-c" }]);
        expect(rows(db, "SELECT id FROM budget_versions")).toEqual([{ id: "user-v" }]);
    });

    it("enforces one live version per period and an undo at most once", () => {
        const db = schemaDb();
        addBudget(db, "a");
        migrate(db);

        expect(() =>
            db.exec("INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id) VALUES ('dup', 'a', '2026-01-01', 1, 80, 0, 'b1-mig-c-a')")
        ).toThrow(/UNIQUE/);
        expect(() =>
            db.exec("INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id) VALUES ('mid', 'a', '2026-01-15', 1, 80, 0, 'b1-mig-c-a')")
        ).toThrow(/CHECK/);

        db.exec("INSERT INTO budget_changes (id, budget_id, seq, kind, undoes_change_id, after_json, created_at) VALUES ('u1', 'a', 2, 'UNDO', 'b1-mig-c-a', '{}', 'x')");
        expect(() =>
            db.exec("INSERT INTO budget_changes (id, budget_id, seq, kind, undoes_change_id, after_json, created_at) VALUES ('u2', 'a', 3, 'UNDO', 'b1-mig-c-a', '{}', 'x')")
        ).toThrow(/UNIQUE/);
        expect(() =>
            db.exec("INSERT INTO budget_changes (id, budget_id, seq, kind, after_json, created_at) VALUES ('u3', 'a', 4, 'UNDO', '{}', 'x')")
        ).toThrow(/CHECK/);
    });

    it("leaves every report identical: one migrated version equals the pre-B1 row", () => {
        const db = schemaDb();
        addBudget(db, "m", { amount: 12500.5, alert_threshold: 75 });
        addBudget(db, "q", { period_type: "QUARTERLY", start_date: "2026-02-10", amount: 30000 });
        addBudget(db, "y", { period_type: "YEARLY", start_date: "2026-04-01", amount: 120000, end_date: "2027-03-31" });
        addBudget(db, "c", { period_type: "CUSTOM", start_date: "2026-10-01", end_date: "2026-10-31", amount: 5000, is_active: 0 });

        const plain = rows(db, "SELECT id, name, category_id AS categoryId, business_entity_id AS businessEntityId, amount, period_type AS periodType, start_date AS startDate, end_date AS endDate, currency_id AS currencyId, alert_threshold AS alertThreshold, is_active AS isActive, include_child_categories AS includeChildCategories FROM budgets ORDER BY id")
            .map(r => ({ ...r, isActive: Boolean(r.isActive), includeChildCategories: Boolean(r.includeChildCategories), createdAt: "", updatedAt: "" })) as unknown as Budget[];

        migrate(db);

        const migrated: Budget[] = plain.map(b => ({
            ...b,
            history: {
                versions: (rows(db, `SELECT id, budget_id AS budgetId, effective_from AS effectiveFrom, amount, alert_threshold AS alertThreshold, include_child_categories AS includeChildCategories, created_by_change_id AS createdByChangeId, superseded_by_change_id AS supersededByChangeId, superseded_at AS supersededAt FROM budget_versions WHERE budget_id = '${b.id}'`) as never[]),
                lastSeq: 1,
                latestSnapshot: null,
            },
        }));

        const transactions = Array.from({ length: 14 }, (_, i) => ({
            type: "expense" as const,
            amount: 900 + i,
            transactionDate: `${2026 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-10`,
            categoryId: "b1-food",
        }));

        for (const viewMode of ["month", "year", "range", "all"] as BudgetViewMode[]) {
            for (const monthIndex of [0, 3, 7, 9]) {
                const input = {
                    viewMode,
                    transactions,
                    month: new Date(2026, monthIndex, 15),
                    range: { start: new Date(2026, monthIndex, 1), end: new Date(2027, 1, 1) },
                    currencyId: "cur-tst",
                    asOf: new Date(2026, 10, 17),
                };

                expect(calculateBudgetSpendingForView({ ...input, budgets: migrated })).toEqual(
                    calculateBudgetSpendingForView({ ...input, budgets: plain })
                );
            }
        }
    });
});
