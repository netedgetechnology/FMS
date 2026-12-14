import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { BudgetIncludeChildCategoriesMigration as migration } from "./055_budget_include_child_categories";
import { migrations } from "./registry";

function run(db: DatabaseSync, sql: string): void {
    for (const statement of sql.split(";").map(part => part.trim()).filter(Boolean)) {
        if (!/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(statement)) db.exec(statement);
    }
}

// In-memory only: this never opens a file, let alone the live database.
function databaseBefore(): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
    for (const item of migrations) {
        if (item.version < migration.version) run(db, item.sql);
    }
    return db;
}

type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };

const budgetColumns = (db: DatabaseSync) =>
    db.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('budgets') ORDER BY cid").all() as ColumnInfo[];

function insertBudget(db: DatabaseSync, id: string, extra: { deleted?: boolean; active?: boolean } = {}): void {
    db.prepare(
        `INSERT INTO budgets (id, name, category_id, business_entity_id, amount, period_type, start_date, end_date, currency_id, alert_threshold, is_active, created_at, updated_at, deleted_at)
         VALUES (?, ?, NULL, NULL, 1000, 'MONTHLY', '2026-01-01', '2026-12-31', 'INR', 75, ?, '2026-01-01 00:00:00', '2026-01-02 00:00:00', ?)`
    ).run(id, `Synthetic ${id}`, extra.active === false ? 0 : 1, extra.deleted ? "2026-02-01 00:00:00" : null);
}

describe("migration 055 - budgets.include_child_categories", () => {
    it("is registered once, in order (after 054; 056 Refund links follows it)", () => {
        expect(migrations.filter(item => item.version === migration.version)).toEqual([migration]);
        const index = migrations.indexOf(migration);
        expect(migrations[index - 1]!.version).toBe(54);
        expect(migrations[index + 1]?.version).toBe(56);
    });

    it("is one statement the migration engine can run (no ';' inside it)", () => {
        const statements = migration.sql.split(";").map(part => part.trim()).filter(Boolean);
        expect(statements).toHaveLength(1);
        expect(statements[0]).toMatch(/^ALTER TABLE budgets\s+ADD COLUMN include_child_categories INTEGER NOT NULL DEFAULT 0\s+CHECK \(include_child_categories IN \(0, 1\)\)$/);
    });

    it("adds exactly one NOT NULL DEFAULT 0 column and leaves every other column as it was", () => {
        const db = databaseBefore();
        const before = budgetColumns(db);
        expect(before.map(column => column.name)).not.toContain("include_child_categories");

        run(db, migration.sql);

        const after = budgetColumns(db);
        expect(after.slice(0, before.length)).toEqual(before);
        expect(after.slice(before.length)).toEqual([
            { name: "include_child_categories", type: "INTEGER", notnull: 1, dflt_value: "0", pk: 0 },
        ]);
    });

    it("keeps every existing row's data and gives each one 0 (direct category only) - active, inactive and soft-deleted", () => {
        const db = databaseBefore();
        insertBudget(db, "active");
        insertBudget(db, "inactive", { active: false });
        insertBudget(db, "deleted", { deleted: true });
        const rowsBefore = db.prepare("SELECT * FROM budgets ORDER BY id").all();

        run(db, migration.sql);

        const rowsAfter = db.prepare("SELECT * FROM budgets ORDER BY id").all() as Array<Record<string, unknown>>;
        expect(rowsAfter.map(({ include_child_categories: _flag, ...rest }) => rest)).toEqual(rowsBefore);
        expect(rowsAfter.map(row => row.include_child_categories)).toEqual([0, 0, 0]);
    });

    it("changes no other table or index", () => {
        const db = databaseBefore();
        const shape = () => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name != 'budgets' ORDER BY type, name").all();
        const before = shape();

        run(db, migration.sql);

        expect(shape()).toEqual(before);
    });

    it("accepts 0 and 1, defaults an omitted value to 0, and rejects anything else", () => {
        const db = databaseBefore();
        run(db, migration.sql);
        insertBudget(db, "default");
        db.exec("UPDATE budgets SET include_child_categories = 1 WHERE id = 'default'");
        expect(db.prepare("SELECT include_child_categories AS flag FROM budgets").get()).toEqual({ flag: 1 });

        expect(() => db.exec("UPDATE budgets SET include_child_categories = 2")).toThrow(/CHECK constraint failed/);
        expect(() => db.exec("UPDATE budgets SET include_child_categories = -1")).toThrow(/CHECK constraint failed/);
        expect(() => db.exec("UPDATE budgets SET include_child_categories = NULL")).toThrow(/NOT NULL constraint failed/);
    });

    it("can be rolled back with DROP COLUMN, restoring the original columns and data", () => {
        const db = databaseBefore();
        insertBudget(db, "kept");
        const columnsBefore = budgetColumns(db);
        const rowsBefore = db.prepare("SELECT * FROM budgets").all();

        run(db, migration.sql);
        db.exec("ALTER TABLE budgets DROP COLUMN include_child_categories");

        expect(budgetColumns(db)).toEqual(columnsBefore);
        expect(db.prepare("SELECT * FROM budgets").all()).toEqual(rowsBefore);
    });
});
