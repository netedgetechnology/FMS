import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrations } from "@/core/database/migrations/registry";

import { FinancialPlanOwnershipMigration } from "./058_financial_plan_ownership";

// ---------------------------------------------------------------------
// Migration 058 - Financial Plan ownership, on scratch in-memory
// databases built from every registered migration (never the app's DB).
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
    for (const migration of migrations.filter(m => m.version < FinancialPlanOwnershipMigration.version)) {
        for (const statement of statements(migration.sql)) {
            db.exec(statement);
        }
    }
    db.exec(`
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('INR', 'INR', 'Indian Rupee', 'R');
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('USD', 'USD', 'US Dollar', '$');
        INSERT INTO business_entities (id, name, currency_id) VALUES ('ent-a', 'Entity A', 'INR');
        INSERT INTO goals (id, name, goal_type, target_amount, currency_id) VALUES ('goal-1', 'Goal', 'SAVINGS', 500, 'INR');
    `);
    return db;
}

function addPlan(db: DatabaseSync, id: string, values: Record<string, unknown> = {}): void {
    const row = {
        name: `Plan ${id}`,
        plan_type: "ACCUMULATION",
        plan_category: "CORE_PERSONAL_FINANCE",
        plan_subcategory: "SAVINGS",
        period_type: "MONTHLY",
        start_date: "2026-01-01",
        end_date: null,
        currency_id: "INR",
        target_amount: 1000,
        goal_id: null,
        notes: null,
        status: "ACTIVE",
        deleted_at: null,
        ...values,
    };
    const columns = Object.keys(row);
    db.prepare(
        `INSERT INTO financial_plans (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`
    ).run(id, ...(Object.values(row) as never[]));
}

function migrate(db: DatabaseSync): void {
    for (const statement of statements(FinancialPlanOwnershipMigration.sql)) {
        db.exec(statement);
    }
}

const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Record<string, unknown>[];

describe("migration 058 - financial plan ownership", () => {
    it("is registered once, right after 057 and before 059 (approved 2026-12-14)", () => {
        expect(FinancialPlanOwnershipMigration.version).toBe(58);
        expect(migrations.filter(m => m.version === 58)).toEqual([FinancialPlanOwnershipMigration]);
        const index = migrations.indexOf(FinancialPlanOwnershipMigration);
        expect(migrations[index - 1]!.version).toBe(57);
        expect(migrations[index + 1]!.version).toBe(59);
    });

    it("adds the two nullable columns and the ownership index", () => {
        const db = schemaDb();
        migrate(db);
        const columns = rows(db, "PRAGMA table_info(financial_plans)");
        const financeType = columns.find(c => c.name === "finance_type");
        const entity = columns.find(c => c.name === "business_entity_id");
        expect(financeType).toMatchObject({ notnull: 0, dflt_value: null });
        expect(entity).toMatchObject({ notnull: 0, dflt_value: null });
        expect(rows(db, "PRAGMA index_list(financial_plans)").map(i => i.name)).toContain(
            "idx_financial_plans_ownership"
        );
    });

    it("leaves every existing row - including soft-deleted ones - Unclassified and otherwise byte-identical", () => {
        const db = schemaDb();
        addPlan(db, "p-live", { goal_id: "goal-1", target_amount: 5000000 });
        addPlan(db, "p-business-category", { plan_category: "BUSINESS_PROFESSIONAL", plan_subcategory: "BUSINESS_EXPANSION", currency_id: "USD" });
        addPlan(db, "p-deleted", { deleted_at: "2026-09-12 20:25:07" });
        const before = rows(db, "SELECT * FROM financial_plans ORDER BY id");

        migrate(db);

        const after = rows(db, "SELECT * FROM financial_plans ORDER BY id");
        expect(after).toHaveLength(3);
        for (const [index, row] of after.entries()) {
            const { finance_type, business_entity_id, ...rest } = row;
            expect(finance_type).toBeNull();
            expect(business_entity_id).toBeNull();
            expect(rest).toEqual(before[index]);
        }
    });

    it("enforces the ownership pairing at the database level", () => {
        const db = schemaDb();
        migrate(db);

        addPlan(db, "personal", { finance_type: "PERSONAL" });
        addPlan(db, "business", { finance_type: "BUSINESS", business_entity_id: "ent-a" });
        addPlan(db, "unclassified");

        expect(() => addPlan(db, "bad-type", { finance_type: "FAMILY" })).toThrow(/CHECK/i);
        expect(() => addPlan(db, "business-no-entity", { finance_type: "BUSINESS" })).toThrow(/CHECK/i);
        expect(() =>
            addPlan(db, "personal-with-entity", { finance_type: "PERSONAL", business_entity_id: "ent-a" })
        ).toThrow(/CHECK/i);
        expect(() => addPlan(db, "unclassified-with-entity", { business_entity_id: "ent-a" })).toThrow(/CHECK/i);
        expect(() =>
            addPlan(db, "unknown-entity", { finance_type: "BUSINESS", business_entity_id: "ent-missing" })
        ).toThrow(/FOREIGN KEY/i);

        expect(rows(db, "SELECT id, finance_type, business_entity_id FROM financial_plans ORDER BY id")).toEqual([
            { id: "business", finance_type: "BUSINESS", business_entity_id: "ent-a" },
            { id: "personal", finance_type: "PERSONAL", business_entity_id: null },
            { id: "unclassified", finance_type: null, business_entity_id: null },
        ]);
    });

    it("lets an Unclassified row be assigned (and a Business row move to Personal) in one UPDATE", () => {
        const db = schemaDb();
        addPlan(db, "legacy");
        migrate(db);

        db.exec("UPDATE financial_plans SET finance_type = 'BUSINESS', business_entity_id = 'ent-a' WHERE id = 'legacy'");
        db.exec("UPDATE financial_plans SET finance_type = 'PERSONAL', business_entity_id = NULL WHERE id = 'legacy'");
        expect(rows(db, "SELECT finance_type, business_entity_id FROM financial_plans")).toEqual([
            { finance_type: "PERSONAL", business_entity_id: null },
        ]);
    });
});
