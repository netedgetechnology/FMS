import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BudgetChangeRequest } from "../repositories/budgetHistoryAtomic";
import type { BudgetUpdateHistoryOptions } from "../types";

import { BudgetService } from "./BudgetService";
import { applyBudgetChangeWrites, scratchBudgetDb } from "./budgetHistoryScratchDb.testutil";
import type { BudgetLedgerEntry } from "./budgetSpending";
import { computeBudgetPeriodTrend, computeMonthlySpendingTrend } from "./budgetTrends";
import { currentBudgetValues } from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B5 - trends after real history changes (B2 selected-month edits,
// Correct All History, Undo, delete) made through BudgetService on a
// scratch database (every migration through 057). `invoke` performs the
// Rust command's writes. Trends themselves only read.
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
const SEP = new Date(2026, 8, 15);

const SEED = `
    INSERT INTO categories (id, name, category_type) VALUES ('b5-food', 'Food', 'EXPENSE');
    INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, currency_id, alert_threshold) VALUES ('m', 'Groceries', 'b5-food', 10000, 'MONTHLY', '2026-01-01', 'INR', 80);
`;

const ledger: BudgetLedgerEntry[] = [
    { type: "expense", amount: 7000, transactionDate: "2026-07-10", categoryId: "b5-food" },
    { type: "expense", amount: 8500, transactionDate: "2026-08-10", categoryId: "b5-food" },
    { type: "expense", amount: 9000, transactionDate: "2026-09-10", categoryId: "b5-food" },
];

/** [label, budget, threshold, status] for Jul - Sep. */
async function trend() {
    const budgets = await new BudgetService().getAll();

    return computeBudgetPeriodTrend({ budgets, transactions: ledger, budgetId: "m", endMonth: SEP, months: 3, currencyCode: "INR" }).map(p => [
        p.label,
        p.budgetAmount,
        p.alertThreshold,
        p.statusKey,
    ]);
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

const ORIGINAL = [
    ["Jul 2026", 10000, 80, "on-track"],
    ["Aug 2026", 10000, 80, "approaching"],
    ["Sep 2026", 10000, 80, "approaching"],
];

describe("B5 - trends follow budget history", () => {
    beforeEach(() => {
        sqlite.db = scratchBudgetDb(DatabaseSync, SEED);
    });

    it("a selected-month change (B2) only changes the trend from that month", async () => {
        expect(await trend()).toEqual(ORIGINAL);

        await edit({ amount: 15000, alertThreshold: 90 }, { effectiveMonth: "2026-09" });

        expect(await trend()).toEqual([
            ["Jul 2026", 10000, 80, "on-track"],
            ["Aug 2026", 10000, 80, "approaching"],
            ["Sep 2026", 15000, 90, "on-track"],
        ]);
    });

    it("Correct All History changes every period; Undo restores the trend", async () => {
        await edit({ amount: 12000 }, { mode: "correctAll", confirmHistoricalChange: true });
        expect(await trend()).toEqual([
            ["Jul 2026", 12000, 80, "on-track"],
            ["Aug 2026", 12000, 80, "on-track"],
            ["Sep 2026", 12000, 80, "on-track"],
        ]);

        await new BudgetService().undoLastChange("m", { today: TODAY, confirmHistoricalChange: true });
        expect(await trend()).toEqual(ORIGINAL);
    });

    it("a deleted budget has no trend and covers no spending; reading changes nothing", async () => {
        const before = sqlite.db!.prepare("SELECT COUNT(*) AS n FROM budget_changes").get();

        sqlite.db!.exec("UPDATE budgets SET deleted_at = CURRENT_TIMESTAMP WHERE id = 'm'");
        const budgets = await new BudgetService().getAll();

        expect(await trend()).toEqual([]);
        expect(
            computeMonthlySpendingTrend({ budgets, transactions: ledger, currencyId: "INR", currencyCode: "INR", endMonth: SEP, months: 1 })
        ).toEqual([{ month: "2026-09-01", label: "Sep 2026", covered: 0, notCovered: 9000, total: 9000 }]);
        expect(sqlite.db!.prepare("SELECT COUNT(*) AS n FROM budget_changes").get()).toEqual(before);
    });
});
