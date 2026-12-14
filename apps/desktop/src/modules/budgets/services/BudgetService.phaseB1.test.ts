import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { migrations } from "@/core/database/migrations/registry";

import { BudgetHistoryMigration } from "@/core/database/migrations/057_budget_history";
import type { BudgetChangeRequest } from "../repositories/budgetHistoryAtomic";

import { BudgetChangeConfirmationError, BudgetService } from "./BudgetService";
import { calculateBudgetSpendingForView } from "./budgetSpending";
import { detectBudgetDrift } from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B1 - BudgetService end to end on a scratch in-memory database
// built from every registered migration before 057, then (optionally)
// migration 057 itself.
//
// The Rust command cannot run under vitest, so `invoke` is replaced by a
// stand-in that performs only its WRITES (in one SQLite transaction) -
// every rule it enforces is covered by src-tauri/src/budget_history_tests.rs.
// This file checks that the app's plans, reads and the engine fit
// together: edits, repeated edits, undo, drift and successors.
// ---------------------------------------------------------------------

const sqlite = { db: null as DatabaseSync | null };

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: {
        getInstance: () => ({
            async select(sql: string, binds: unknown[] = []) {
                return sqlite.db!.prepare(sql).all(...(binds as never[]));
            },
            async execute(sql: string, binds: unknown[] = []) {
                sqlite.db!.prepare(sql).run(...(binds as never[]));
            },
        }),
    },
}));

vi.mock("@tauri-apps/api/core", () => ({
    invoke: async (command: string, args: { request: BudgetChangeRequest }) => {
        if (command !== "apply_budget_change_atomic") {
            throw new Error(`unexpected command ${command}`);
        }

        applyWrites(sqlite.db!, args.request);
    },
}));

const TODAY = "2026-07-15";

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

/** The Rust command's writes, without its checks. */
function applyWrites(db: DatabaseSync, req: BudgetChangeRequest): void {
    const now = new Date().toISOString();
    const insertChange = db.prepare(
        "INSERT INTO budget_changes (id, budget_id, seq, kind, effective_from, undoes_change_id, related_budget_id, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    const insertVersion = db.prepare(
        "INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    const insertBudget = (id: string, row: BudgetChangeRequest["rowAfter"], v: BudgetChangeRequest["insertVersions"][number]) =>
        db
            .prepare(
                "INSERT INTO budgets (id, name, category_id, business_entity_id, amount, period_type, start_date, end_date, currency_id, alert_threshold, is_active, include_child_categories) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            )
            .run(id, row.name, row.categoryId, row.businessEntityId, v.amount, row.periodType, row.startDate, row.endDate, row.currencyId, v.alertThreshold, row.isActive ? 1 : 0, v.includeChildCategories ? 1 : 0);
    const sync = (id: string) =>
        db
            .prepare(
                `UPDATE budgets SET
                    amount = (SELECT amount FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1),
                    alert_threshold = (SELECT alert_threshold FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1),
                    include_child_categories = (SELECT include_child_categories FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1)
                 WHERE id = ?`
            )
            .run(id);
    const version = (budgetId: string, changeId: string, v: BudgetChangeRequest["insertVersions"][number]) =>
        insertVersion.run(v.id, budgetId, v.effectiveFrom, v.amount, v.alertThreshold, v.includeChildCategories ? 1 : 0, changeId);

    db.exec("BEGIN");

    try {
        if (req.create) {
            insertBudget(req.budgetId, req.rowAfter, req.insertVersions[0]);
            insertChange.run(req.change.id, req.budgetId, 1, "CREATE", null, null, null, null, JSON.stringify(req.rowAfter), now);
            version(req.budgetId, req.change.id, req.insertVersions[0]);
        } else {
            let seq = Number((db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM budget_changes WHERE budget_id = ?").get(req.budgetId) as { s: number }).s);

            if (req.baseline) {
                const r = db.prepare("SELECT * FROM budgets WHERE id = ?").get(req.budgetId) as Record<string, number | string>;
                insertChange.run(req.baseline.changeId, req.budgetId, 1, "MIGRATED", null, null, null, null, rowJson(db, req.budgetId), now);
                insertVersion.run(req.baseline.versionId, req.budgetId, `${String(r.start_date).slice(0, 7)}-01`, r.amount, r.alert_threshold, r.include_child_categories, req.baseline.changeId);
                seq = 1;
            }

            if (req.successor) {
                insertBudget(req.successor.budgetId, req.successor.row, req.successor.version);
            }

            insertChange.run(req.change.id, req.budgetId, seq + 1, req.change.kind, req.change.effectiveFrom ?? null, req.change.undoesChangeId ?? null, req.change.relatedBudgetId ?? null, rowJson(db, req.budgetId), JSON.stringify(req.rowAfter), now);

            for (const id of req.supersedeVersionIds) {
                db.prepare("UPDATE budget_versions SET superseded_by_change_id = ?, superseded_at = ? WHERE id = ?").run(req.change.id, now, id);
            }

            const r = req.rowAfter;
            db.prepare("UPDATE budgets SET name = ?, category_id = ?, business_entity_id = ?, currency_id = ?, period_type = ?, end_date = ?, is_active = ? WHERE id = ?").run(
                r.name, r.categoryId, r.businessEntityId, r.currencyId, r.periodType, r.endDate, r.isActive ? 1 : 0, req.budgetId
            );

            for (const v of req.insertVersions) {
                version(req.budgetId, req.change.id, v);
            }

            sync(req.budgetId);

            if (req.successor) {
                insertChange.run(req.successor.changeId, req.successor.budgetId, 1, "CREATE", null, null, req.budgetId, null, JSON.stringify(req.successor.row), now);
                version(req.successor.budgetId, req.successor.changeId, req.successor.version);
                sync(req.successor.budgetId);
            }
        }

        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

function freshDb(with057: boolean): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });

    for (const migration of migrations.filter(m => m.version < BudgetHistoryMigration.version)) {
        for (const statement of statements(migration.sql)) {
            db.exec(statement);
        }
    }

    db.exec(`
        INSERT INTO currencies (id, code, name, symbol) VALUES ('cur-tst', 'TST', 'Test', 'T');
        INSERT INTO categories (id, name, category_type) VALUES ('b1-food', 'Food', 'EXPENSE'), ('b1-dining', 'Dining', 'EXPENSE');
        INSERT INTO categories (id, name, category_type, is_active) VALUES ('b1-old', 'Old', 'EXPENSE', 0);
        INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, currency_id) VALUES ('m', 'Groceries', 'b1-food', 10000, 'MONTHLY', '2026-01-01', 'cur-tst');
    `);

    if (with057) {
        for (const statement of statements(BudgetHistoryMigration.sql)) {
            db.exec(statement);
        }
    }

    return db;
}

async function budget(service: BudgetService, id = "m") {
    const found = (await service.getAll()).find(b => b.id === id);

    if (!found) {
        throw new Error(`no budget ${id}`);
    }

    return found;
}

async function edit(service: BudgetService, changes: Record<string, unknown>, historyOptions: Record<string, unknown> = {}) {
    const b = await budget(service);

    await service.update({
        id: b.id,
        name: b.name,
        categoryId: b.categoryId,
        businessEntityId: b.businessEntityId,
        amount: b.amount,
        periodType: b.periodType,
        startDate: b.startDate,
        endDate: b.endDate,
        currencyId: b.currencyId,
        alertThreshold: b.alertThreshold,
        isActive: b.isActive,
        includeChildCategories: b.includeChildCategories,
        ...changes,
        historyOptions: { today: TODAY, ...historyOptions },
    });
}

const versions = () =>
    sqlite.db!
        .prepare("SELECT effective_from AS f, amount AS a, superseded_at IS NOT NULL AS gone FROM budget_versions WHERE budget_id = 'm' ORDER BY rowid")
        .all()
        .map(r => [r.f, r.a, Boolean(r.gone)]);

const live = () => versions().filter(v => !v[2]).map(v => [v[0], v[1]]);

function year2026(budgets: Awaited<ReturnType<BudgetService["getAll"]>>) {
    return calculateBudgetSpendingForView({
        viewMode: "year",
        budgets,
        transactions: [],
        month: new Date(2026, 0, 15),
        currencyId: "cur-tst",
    }).totalBudgetAmount;
}

describe("B1 - BudgetService with history (scratch database, migration 057 applied)", () => {
    beforeEach(() => {
        sqlite.db = freshDb(true);
    });

    it("loads every budget with its migrated history and no drift", async () => {
        const b = await budget(new BudgetService());

        expect(b.history?.lastSeq).toBe(1);
        expect(b.history?.versions.map(v => [v.effectiveFrom, v.amount])).toEqual([["2026-01-01", 10000]]);
        expect(b.history?.latestSnapshot?.name).toBe("Groceries");
        expect(detectBudgetDrift(b)).toBeNull();
    });

    it("edits, repeats and undoes - history is only ever added to", async () => {
        const service = new BudgetService();

        await edit(service, { amount: 12000 });
        expect(live()).toEqual([["2026-01-01", 10000], ["2026-07-01", 12000]]);
        expect(year2026(await service.getAll())).toBe(132000);

        await edit(service, { amount: 11000 });
        expect(live()).toEqual([["2026-01-01", 10000], ["2026-07-01", 11000]]);

        await service.undoLastChange("m", { today: TODAY });
        expect(live()).toEqual([["2026-01-01", 10000], ["2026-07-01", 12000]]);

        await service.undoLastChange("m", { today: TODAY });
        expect(live()).toEqual([["2026-01-01", 10000]]);
        expect(year2026(await service.getAll())).toBe(120000);

        await expect(service.undoLastChange("m", { today: TODAY })).rejects.toThrow("no change to undo");

        const history = await service.getHistory("m");
        expect(history.changes.map(c => c.kind)).toEqual(["MIGRATED", "EDIT", "EDIT", "UNDO", "UNDO"]);
        // Jan, Jul 12,000, Jul 11,000 and the undo's copy of Jul 12,000 -
        // every row kept; the last undo only superseded the copy.
        expect(versions()).toEqual([
            ["2026-01-01", 10000, false],
            ["2026-07-01", 12000, true],
            ["2026-07-01", 11000, true],
            ["2026-07-01", 12000, true],
        ]);
        expect((await budget(service)).amount).toBe(10000);
    });

    it("previews the effective period before saving", async () => {
        const service = new BudgetService();
        const b = await budget(service);
        const preview = await service.previewUpdate({ ...b, amount: 12000, historyOptions: { today: TODAY } });

        expect(preview?.kind).toBe("EDIT");
        expect(preview?.effectiveSummary).toContain("Jul 2026");
        expect(live()).toEqual([["2026-01-01", 10000]]);
    });

    it("asks for confirmations instead of saving", async () => {
        const service = new BudgetService();

        await expect(edit(service, { name: "Food" })).rejects.toBeInstanceOf(BudgetChangeConfirmationError);
        await edit(service, { name: "Food" }, { confirmRename: true });
        expect((await budget(service)).name).toBe("Food");

        await expect(edit(service, { categoryId: "b1-dining" })).rejects.toThrow("Choose how to apply");
        await expect(edit(service, { amount: 1 }, { mode: "correctAll" })).rejects.toMatchObject({ missing: ["historical"] });
    });

    it("an identity correction still validates the new category", async () => {
        const service = new BudgetService();

        await expect(
            edit(service, { categoryId: "b1-old" }, { identityMode: "correct", confirmHistoricalChange: true })
        ).rejects.toThrow(/inactive|not active|unavailable/i);

        await edit(service, { categoryId: "b1-dining" }, { identityMode: "correct", confirmHistoricalChange: true });
        expect((await budget(service)).categoryId).toBe("b1-dining");
        expect((await service.getHistory("m")).changes.slice(-1)[0]?.kind).toBe("IDENTITY_CORRECTION");
    });

    it("ends the budget and starts a linked successor", async () => {
        const service = new BudgetService();

        await edit(service, { categoryId: "b1-dining", name: "Dining", amount: 7000 }, { identityMode: "successor" });

        const all = await service.getAll();
        const old = all.find(b => b.id === "m")!;
        const successor = all.find(b => b.id !== "m")!;

        expect(old.endDate).toBe("2026-07-31");
        expect(old.categoryId).toBe("b1-food");
        expect([successor.name, successor.startDate, successor.categoryId, successor.amount]).toEqual(["Dining", "2026-08-01", "b1-dining", 7000]);
        expect((await service.getHistory(successor.id)).changes[0]).toMatchObject({ kind: "CREATE", relatedBudgetId: "m" });
        await expect(service.undoLastChange("m", { today: TODAY })).rejects.toThrow("successor");
    });

    it("creates a budget with its first version", async () => {
        const service = new BudgetService();
        const id = await service.create({ name: "Fuel", categoryId: "b1-dining", amount: 3000, periodType: "QUARTERLY", startDate: "2026-02-10", endDate: "2026-12-15", currencyId: "cur-tst" });
        const created = await budget(service, id);

        expect(created.endDate).toBe("2026-12-15");
        expect(created.history?.versions.map(v => [v.effectiveFrom, v.amount])).toEqual([["2026-02-01", 3000]]);
    });

    describe("drift - a change written outside version history", () => {
        beforeEach(() => {
            sqlite.db!.exec("UPDATE budgets SET amount = 15000 WHERE id = 'm'");
        });

        it("is detected and blocks every ordinary change", async () => {
            const service = new BudgetService();

            expect(detectBudgetDrift(await budget(service))?.versionFields).toEqual(["amount"]);
            await expect(edit(service, { amount: 15000 })).rejects.toThrow("outside its version history");
            await expect(service.undoLastChange("m")).rejects.toThrow();
        });

        it("apply from the current period", async () => {
            const service = new BudgetService();

            await service.resolveDrift("m", "applyFromCurrent", { today: TODAY });
            expect(live()).toEqual([["2026-01-01", 10000], ["2026-07-01", 15000]]);
            expect(detectBudgetDrift(await budget(service))).toBeNull();
        });

        it("correct all history, confirmed", async () => {
            const service = new BudgetService();

            await expect(service.resolveDrift("m", "correctAll", { today: TODAY })).rejects.toBeInstanceOf(BudgetChangeConfirmationError);
            await service.resolveDrift("m", "correctAll", { today: TODAY, confirmHistoricalChange: true });
            expect(live()).toEqual([["2026-01-01", 15000]]);
        });

        it("discard restores the copy columns from the latest version", async () => {
            const service = new BudgetService();

            await service.resolveDrift("m", "discard", { today: TODAY });
            expect(live()).toEqual([["2026-01-01", 10000]]);
            expect((await budget(service)).amount).toBe(10000);
            expect((await service.getHistory("m")).changes.slice(-1)[0]?.kind).toBe("DRIFT_DISCARDED");
        });
    });
});

describe("B1 - before migration 057 nothing changes", () => {
    beforeEach(() => {
        sqlite.db = freshDb(false);
    });

    it("budgets carry no history and edits stay in place (the A1-A4 behaviour)", async () => {
        const service = new BudgetService();

        expect(await service.isHistoryAvailable()).toBe(false);
        expect((await budget(service)).history).toBeUndefined();
        expect(await service.previewUpdate({ ...(await budget(service)), amount: 1 })).toBeNull();

        await edit(service, { amount: 12000, name: "Food" });

        const b = await budget(service);
        expect([b.amount, b.name]).toEqual([12000, "Food"]);
        expect(year2026([b])).toBe(144000);
        expect(
            sqlite.db!.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('budget_changes', 'budget_versions')").get()
        ).toEqual({ n: 0 });
    });
});
