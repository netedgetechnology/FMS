import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { BudgetChangeRequest } from "../repositories/budgetHistoryAtomic";
import type { BudgetUpdateHistoryOptions } from "../types";

import { BudgetService } from "./BudgetService";
import { applyBudgetChangeWrites, scratchBudgetDb } from "./budgetHistoryScratchDb.testutil";
import { calculateBudgetSpendingForView, type BudgetLedgerEntry } from "./budgetSpending";
import { currentBudgetValues, detectBudgetDrift } from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B2 - BudgetService, reporting and the Dashboard card with a
// change applied from a selected month, on a scratch database (every
// migration through 057). `invoke` performs the Rust command's writes.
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

const TODAY = "2026-07-15";
const CURRENCY = "cur-tst";

const SEED = `
    INSERT INTO currencies (id, code, name, symbol) VALUES ('${CURRENCY}', 'TST', 'Test', 'T');
    INSERT INTO categories (id, name, category_type) VALUES ('b2-food', 'Food', 'EXPENSE'), ('b2-fuel', 'Fuel', 'EXPENSE');
    INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, currency_id) VALUES ('m', 'Groceries', 'b2-food', 10000, 'MONTHLY', '2026-01-01', '${CURRENCY}');
    INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, currency_id) VALUES ('q', 'Fuel', 'b2-fuel', 30000, 'QUARTERLY', '2026-01-01', '${CURRENCY}');
`;

async function budget(service: BudgetService, id = "m") {
    const found = (await service.getAll()).find(b => b.id === id);

    if (!found) {
        throw new Error(`no budget ${id}`);
    }

    return found;
}

/** A save as Edit Budget makes it: the form holds today's values. */
async function request(service: BudgetService, id: string, changes: Record<string, unknown>, historyOptions: BudgetUpdateHistoryOptions = {}) {
    const b = await budget(service, id);
    const current = currentBudgetValues(b, TODAY);

    return {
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
    };
}

const versions = (id = "m") =>
    sqlite.db!
        .prepare("SELECT effective_from AS f, amount AS a, superseded_at IS NOT NULL AS gone FROM budget_versions WHERE budget_id = ? ORDER BY rowid")
        .all(id)
        .map(r => [r.f, r.a, Boolean(r.gone)]);

const live = (id = "m") => versions(id).filter(v => !v[2]).map(v => [v[0], v[1]]);

const changes = (id = "m") =>
    sqlite.db!
        .prepare("SELECT seq, kind, effective_from AS f FROM budget_changes WHERE budget_id = ? ORDER BY seq")
        .all(id)
        .map(r => [r.seq, r.kind, r.f]);

async function monthTotal(service: BudgetService, month: Date, ids = ["m"]) {
    return calculateBudgetSpendingForView({
        viewMode: "month",
        budgets: (await service.getAll()).filter(b => ids.includes(b.id)),
        transactions: [],
        month,
        currencyId: CURRENCY,
    }).totalBudgetAmount;
}

describe("B2 - BudgetService applies a change from a selected month", () => {
    beforeEach(() => {
        sqlite.db = scratchBudgetDb(DatabaseSync, SEED);
    });

    it("previews the resolved period, then saves it atomically with its audit record", async () => {
        const service = new BudgetService();
        const preview = await service.previewUpdate(await request(service, "m", { amount: 15000 }, { effectiveMonth: "2026-09" }));

        expect(preview?.kind).toBe("EDIT");
        expect(preview?.effectivePeriod?.period).toEqual({ start: "2026-09-01", end: "2026-09-30" });
        expect(preview?.blockedReason).toBeNull();
        expect(live()).toEqual([["2026-01-01", 10000]]); // a preview writes nothing

        await service.update(await request(service, "m", { amount: 15000 }, { effectiveMonth: "2026-09" }));

        expect(versions()).toEqual([["2026-01-01", 10000, false], ["2026-09-01", 15000, false]]);
        expect(changes()).toEqual([[1, "MIGRATED", null], [2, "EDIT", "2026-09-01"]]);

        const b = await budget(service);
        expect(detectBudgetDrift(b)).toBeNull();
        // The form for July still shows July's values.
        expect(currentBudgetValues(b, TODAY).amount).toBe(10000);
    });

    it("historical reporting and the Dashboard use the version in force each month", async () => {
        const service = new BudgetService();
        await service.update(await request(service, "m", { amount: 15000 }, { effectiveMonth: "2026-09" }));

        expect(await monthTotal(service, new Date(2026, 6, 15))).toBe(10000);
        expect(await monthTotal(service, new Date(2026, 7, 15))).toBe(10000);
        expect(await monthTotal(service, new Date(2026, 8, 15))).toBe(15000);
        expect(
            calculateBudgetSpendingForView({
                viewMode: "year",
                budgets: [await budget(service)],
                transactions: [],
                month: new Date(2026, 0, 15),
                currencyId: CURRENCY,
            }).totalBudgetAmount
        ).toBe(8 * 10000 + 4 * 15000);

        const spend: BudgetLedgerEntry[] = [
            { type: "expense", amount: 9000, transactionDate: "2026-08-10", categoryId: "b2-food", accountId: "acc" },
            { type: "expense", amount: 9000, transactionDate: "2026-09-10", categoryId: "b2-food", accountId: "acc" },
        ];
        const card = async (month: Date) =>
            computeDashboardBudgetOverview({
                budgets: [await budget(service)],
                transactions: spend,
                currencies: [{ id: CURRENCY, code: "TST", isDefault: true }],
                categoryNameById: new Map([["b2-food", "Food"]]),
                month,
                appDefaultCurrencyCode: "TST",
            });

        const august = await card(new Date(2026, 7, 15));
        expect([august.totalBudget, august.actualSpending, august.remaining]).toEqual([10000, 9000, 1000]);

        const september = await card(new Date(2026, 8, 15));
        expect([september.totalBudget, september.actualSpending, september.remaining]).toEqual([15000, 9000, 6000]);
    });

    it("a later change supersedes the scheduled version; undo restores it - history only grows", async () => {
        const service = new BudgetService();
        await service.update(await request(service, "m", { amount: 15000 }, { effectiveMonth: "2026-09" }));
        await service.update(await request(service, "m", { amount: 12000 }, { effectiveMonth: "2026-08" }));

        expect(live()).toEqual([["2026-01-01", 10000], ["2026-08-01", 12000], ["2026-09-01", 12000]]);
        expect(versions()).toContainEqual(["2026-09-01", 15000, true]);
        expect(await monthTotal(service, new Date(2026, 6, 15))).toBe(10000);

        await service.undoLastChange("m", { today: TODAY });
        expect(live()).toEqual([["2026-01-01", 10000], ["2026-09-01", 15000]]);

        expect(changes().map(c => c[1])).toEqual(["MIGRATED", "EDIT", "EDIT", "UNDO"]);
        // Jan, Sep 15k (superseded), Aug 12k and Sep 12k (both undone), and
        // the undo's copy of Sep 15k: every row is kept.
        expect(versions()).toEqual([
            ["2026-01-01", 10000, false],
            ["2026-09-01", 15000, true],
            ["2026-08-01", 12000, true],
            ["2026-09-01", 12000, true],
            ["2026-09-01", 15000, false],
        ]);
    });

    it("a Quarterly month resolves to its quarter start", async () => {
        const service = new BudgetService();
        await service.update(await request(service, "q", { amount: 36000 }, { effectiveMonth: "2026-11" }));

        expect(live("q")).toEqual([["2026-01-01", 30000], ["2026-10-01", 36000]]);
        expect(changes("q").slice(-1)).toEqual([[2, "EDIT", "2026-10-01"]]);
        expect(await monthTotal(service, new Date(2026, 8, 15), ["q"])).toBe(30000);
        expect(await monthTotal(service, new Date(2026, 10, 15), ["q"])).toBe(36000);
    });

    it("refuses a completed month without writing anything", async () => {
        const service = new BudgetService();

        await expect(service.update(await request(service, "m", { amount: 15000 }, { effectiveMonth: "2026-05" }))).rejects.toThrow(
            "is in a completed period"
        );
        expect(live()).toEqual([["2026-01-01", 10000]]);
        expect(changes()).toEqual([[1, "MIGRATED", null]]);
    });
});
