import type { DatabaseSync } from "node:sqlite";

import { migrations } from "@/core/database/migrations/registry";
import { BudgetHistoryMigration } from "@/core/database/migrations/057_budget_history";

import type { BudgetChangeRequest } from "../repositories/budgetHistoryAtomic";

// ---------------------------------------------------------------------
// Phase B2 test helpers: a scratch in-memory database built from every
// registered migration up to and including 057, and a stand-in for the
// Rust command apply_budget_change_atomic that performs only its WRITES,
// in one SQLite transaction. The command's rules are covered by
// src-tauri/src/budget_history_tests.rs. Same approach as
// BudgetService.phaseB1.test.ts (a test file must not import another).
// ---------------------------------------------------------------------

function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

/** Every migration through 057, then `seed` (run before 057 backfills). */
export function scratchBudgetDb(Database: typeof DatabaseSync, seed: string): DatabaseSync {
    const db = new Database(":memory:", { enableForeignKeyConstraints: false });

    for (const migration of migrations.filter(m => m.version < BudgetHistoryMigration.version)) {
        for (const statement of statements(migration.sql)) {
            db.exec(statement);
        }
    }

    db.exec(seed);

    for (const statement of statements(BudgetHistoryMigration.sql)) {
        db.exec(statement);
    }

    return db;
}

function rowJson(db: DatabaseSync, id: string): string {
    const r = db.prepare("SELECT * FROM budgets WHERE id = ?").get(id) as Record<string, unknown>;

    return JSON.stringify({
        name: r.name,
        categoryId: r.category_id || null,
        businessEntityId: r.business_entity_id || null,
        currencyId: r.currency_id,
        periodType: r.period_type,
        startDate: r.start_date,
        endDate: r.end_date || null,
        isActive: Boolean(r.is_active),
    });
}

/** The Rust command's writes (update path), without its checks. */
export function applyBudgetChangeWrites(db: DatabaseSync, req: BudgetChangeRequest): void {
    if (req.create || req.successor || req.baseline) {
        throw new Error("the B2 stand-in handles edits of migrated budgets only");
    }

    const now = new Date().toISOString();

    db.exec("BEGIN");

    try {
        const seq = Number(
            (db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM budget_changes WHERE budget_id = ?").get(req.budgetId) as { s: number }).s
        );

        db.prepare(
            "INSERT INTO budget_changes (id, budget_id, seq, kind, effective_from, undoes_change_id, related_budget_id, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(
            req.change.id,
            req.budgetId,
            seq + 1,
            req.change.kind,
            req.change.effectiveFrom ?? null,
            req.change.undoesChangeId ?? null,
            req.change.relatedBudgetId ?? null,
            rowJson(db, req.budgetId),
            JSON.stringify(req.rowAfter),
            now
        );

        for (const id of req.supersedeVersionIds) {
            const result = db
                .prepare("UPDATE budget_versions SET superseded_by_change_id = ?, superseded_at = ? WHERE id = ? AND superseded_at IS NULL")
                .run(req.change.id, now, id);

            if (Number(result.changes) !== 1) {
                throw new Error(`version ${id} is not live`);
            }
        }

        const r = req.rowAfter;
        db.prepare(
            "UPDATE budgets SET name = ?, category_id = ?, business_entity_id = ?, currency_id = ?, period_type = ?, end_date = ?, is_active = ? WHERE id = ?"
        ).run(r.name, r.categoryId, r.businessEntityId, r.currencyId, r.periodType, r.endDate, r.isActive ? 1 : 0, req.budgetId);

        for (const v of req.insertVersions) {
            db.prepare(
                "INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
            ).run(v.id, req.budgetId, v.effectiveFrom, v.amount, v.alertThreshold, v.includeChildCategories ? 1 : 0, req.change.id);
        }

        db.prepare(
            `UPDATE budgets SET
                amount = (SELECT amount FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1),
                alert_threshold = (SELECT alert_threshold FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1),
                include_child_categories = (SELECT include_child_categories FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1)
             WHERE id = ?`
        ).run(req.budgetId);

        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}
