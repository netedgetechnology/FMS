import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BudgetChangeRequest } from "../repositories/budgetHistoryAtomic";
import type { BudgetUpdateHistoryOptions } from "../types";

import { BudgetService } from "./BudgetService";
import {
    compareBudgetSpending,
    resolveBudgetComparisonSpans,
    type BudgetComparisonFigures,
    type BudgetComparisonMode,
} from "./budgetComparison";
import { applyBudgetChangeWrites, scratchBudgetDb } from "./budgetHistoryScratchDb.testutil";
import type { BudgetLedgerEntry } from "./budgetSpending";
import { currentBudgetValues } from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B4 - comparisons after real history changes (B2 selected-month
// edits, Correct All History, Undo, delete) made through BudgetService on
// a scratch database (every migration through 057). `invoke` performs
// the Rust command's writes.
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

        applyBudgetChangeWrites(sqlite.db!, args.request);
    },
}));

const TODAY = "2026-08-15";

// Groceries: 10,000 a month at 80% from January.
const SEED = `
    INSERT INTO categories (id, name, category_type) VALUES ('b4-food', 'Food', 'EXPENSE');
    INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, currency_id, alert_threshold) VALUES ('m', 'Groceries', 'b4-food', 10000, 'MONTHLY', '2026-01-01', 'INR', 80);
`;

const ledger: BudgetLedgerEntry[] = [
    { type: "expense", amount: 7000, transactionDate: "2026-07-10", categoryId: "b4-food" },
    { type: "expense", amount: 8500, transactionDate: "2026-08-10", categoryId: "b4-food" },
    { type: "expense", amount: 9000, transactionDate: "2026-09-10", categoryId: "b4-food" },
];

/** [[previous budget, actual, status], [current budget, actual, status]]. */
async function compareAt(anchor: Date, mode: BudgetComparisonMode = "month-vs-previous") {
    const budgets = await new BudgetService().getAll();
    const [result] = compareBudgetSpending({
        budgets,
        transactions: ledger,
        spans: resolveBudgetComparisonSpans(mode, anchor),
        currencies: [{ id: "INR", code: "INR", isDefault: true }],
        categoryNameById: new Map([["b4-food", "Food"]]),
    });

    if (!result) {
        return null;
    }

    const r = result.budgets.find(row => row.budgetId === "m");
    const side = (s: BudgetComparisonFigures | null) => (s ? [s.budgetAmount, s.actualAmount, s.statusKey] : null);

    return r ? [side(r.previous), side(r.current)] : null;
}

async function edit(changes: Record<string, unknown>, historyOptions: BudgetUpdateHistoryOptions = {}) {
    const service = new BudgetService();
    const b = (await service.getAll()).find(row => row.id === "m")!;
    const current = currentBudgetValues(b, TODAY);

    await service.update({
        id: b.id,
        name: b.name,
        categoryId: b.categoryId,
        businessEntityId: b.businessEntityId,
        amount: current.amount,
        periodType: b.periodType,
        startDate: b.startDate,
        endDate: b.endDate,
        currencyId: b.currencyId,
        alertThreshold: current.alertThreshold,
        isActive: b.isActive,
        includeChildCategories: current.includeChildCategories,
        ...changes,
        historyOptions: { today: TODAY, ...historyOptions },
    });
}

const AUG = new Date(2026, 7, 15);
const SEP = new Date(2026, 8, 15);

describe("B4 - comparisons follow budget history", () => {
    beforeEach(() => {
        sqlite.db = scratchBudgetDb(DatabaseSync, SEED);
    });

    it("a selected-month change (B2) leaves the earlier periods' figures alone", async () => {
        expect(await compareAt(SEP)).toEqual([
            [10000, 8500, "approaching"],
            [10000, 9000, "approaching"],
        ]);

        await edit({ amount: 15000, alertThreshold: 90 }, { effectiveMonth: "2026-09" });

        // August keeps 10,000 at 80%; September is 9,000 of 15,000 (60%).
        expect(await compareAt(SEP)).toEqual([
            [10000, 8500, "approaching"],
            [15000, 9000, "on-track"],
        ]);
        expect(await compareAt(AUG)).toEqual([
            [10000, 7000, "on-track"],
            [10000, 8500, "approaching"],
        ]);
        // The quarter adds Jul and Aug at 10,000 and Sep at 15,000.
        const [, quarter] = (await compareAt(SEP, "quarter-vs-previous"))!;
        expect(quarter).toEqual([35000, 24500, "on-track"]);
    });

    it("Correct All History changes every period; Undo restores them", async () => {
        await edit({ amount: 12000 }, { mode: "correctAll", confirmHistoricalChange: true });
        expect(await compareAt(SEP)).toEqual([
            [12000, 8500, "on-track"],
            [12000, 9000, "on-track"],
        ]);
        expect((await compareAt(SEP, "year-vs-previous"))![1]).toEqual([144000, 24500, "on-track"]);

        await new BudgetService().undoLastChange("m", { today: TODAY, confirmHistoricalChange: true });
        expect(await compareAt(SEP)).toEqual([
            [10000, 8500, "approaching"],
            [10000, 9000, "approaching"],
        ]);
        expect((await compareAt(SEP, "year-vs-previous"))![1]).toEqual([120000, 24500, "on-track"]);
    });

    it("an inactive budget stays a row; a deleted budget is gone from every comparison", async () => {
        sqlite.db!.exec("UPDATE budgets SET is_active = 0 WHERE id = 'm'");
        const budgets = await new BudgetService().getAll();
        const [inactive] = compareBudgetSpending({
            budgets,
            transactions: ledger,
            spans: resolveBudgetComparisonSpans("month-vs-previous", SEP),
            currencies: [{ id: "INR", code: "INR", isDefault: true }],
            categoryNameById: new Map(),
        });
        expect(inactive.budgets.map(r => [r.budgetId, r.isActive])).toEqual([["m", false]]);
        expect(inactive.total.current?.budgetAmount).toBe(0);

        sqlite.db!.exec("UPDATE budgets SET is_active = 1, deleted_at = CURRENT_TIMESTAMP WHERE id = 'm'");
        expect(await compareAt(SEP)).toBeNull();
    });
});
