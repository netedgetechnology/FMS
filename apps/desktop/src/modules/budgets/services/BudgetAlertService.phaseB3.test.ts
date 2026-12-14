import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BudgetChangeRequest } from "../repositories/budgetHistoryAtomic";
import type { BudgetUpdateHistoryOptions } from "../types";

import { BudgetAlertService } from "./BudgetAlertService";
import { BudgetService } from "./BudgetService";
import { applyBudgetChangeWrites, scratchBudgetDb } from "./budgetHistoryScratchDb.testutil";
import { currentBudgetValues } from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B3 - BudgetAlertService end to end on a scratch database (every
// migration through 057): the rows it loads, and the alerts after B2
// selected-month changes, Correct All History and Undo made through the
// real BudgetService. `invoke` performs the Rust command's writes.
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

// Groceries: 10,000 a month at 80%, from January. Spending: Aug 7,000;
// Sep 6,500 cleared plus 5,000 PENDING; Oct 17,000.
const SEED = `
    INSERT INTO categories (id, name, category_type) VALUES ('b3-food', 'Food', 'EXPENSE');
    INSERT INTO accounts (id, currency_id, name, account_type) VALUES ('b3-acc', 'INR', 'Bank', 'SAVINGS');
    INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, currency_id, alert_threshold) VALUES ('m', 'Groceries', 'b3-food', 10000, 'MONTHLY', '2026-01-01', 'INR', 80);
    INSERT INTO transactions (id, account_id, category_id, payee, type, amount, transaction_date, status) VALUES
        ('t-aug', 'b3-acc', 'b3-food', 'Shop', 'expense', 7000, '2026-08-10', 'CLEARED'),
        ('t-sep', 'b3-acc', 'b3-food', 'Shop', 'expense', 6500, '2026-09-10', 'CLEARED'),
        ('t-sep-pending', 'b3-acc', 'b3-food', 'Shop', 'expense', 5000, '2026-09-12', 'PENDING'),
        ('t-oct', 'b3-acc', 'b3-food', 'Shop', 'expense', 17000, '2026-10-10', 'CLEARED');
`;

const AUG = new Date(2026, 7, 15);
const SEP = new Date(2026, 8, 15);
const OCT = new Date(2026, 9, 15);

async function alertsIn(month: Date) {
    return (await new BudgetAlertService().getAlerts({ month, defaultCurrencyCode: "INR" })).map(alert => [
        alert.periodLabel,
        alert.state,
        alert.alertThreshold,
        alert.actualAmount,
        alert.budgetAmount,
    ]);
}

const liveVersions = () =>
    sqlite.db!
        .prepare(
            "SELECT effective_from AS f, amount AS a, alert_threshold AS t FROM budget_versions WHERE budget_id = 'm' AND superseded_at IS NULL ORDER BY effective_from"
        )
        .all()
        .map(r => [r.f, r.a, r.t]);

const changeLog = () =>
    sqlite.db!
        .prepare("SELECT seq, kind, effective_from AS f FROM budget_changes WHERE budget_id = 'm' ORDER BY seq")
        .all()
        .map(r => [r.seq, r.kind, r.f]);

/** A save as Edit Budget makes it: the form holds today's values. */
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

describe("B3 - BudgetAlertService", () => {
    beforeEach(() => {
        sqlite.db = scratchBudgetDb(DatabaseSync, SEED);
    });

    it("loads the ledger as the engine expects - pending rows are not spending", async () => {
        expect(await alertsIn(AUG)).toEqual([]); // 70%
        expect(await alertsIn(SEP)).toEqual([]); // 65% (the pending 5,000 not counted)
        expect(await alertsIn(OCT)).toEqual([["Oct 2026", "over", 80, 17000, 10000]]);
    });

    it("a change from a selected month (B2) alerts from that period only", async () => {
        await edit({ alertThreshold: 60 }, { effectiveMonth: "2026-09" });

        // August keeps 80% - 70% is still no alert.
        expect(await alertsIn(AUG)).toEqual([]);
        expect(await alertsIn(SEP)).toEqual([["Sep 2026", "approaching", 60, 6500, 10000]]);
    });

    it("a later scheduled version keeps its own threshold", async () => {
        // Scheduled: from October, 20,000 at 90%.
        await edit({ amount: 20000, alertThreshold: 90 }, { effectiveMonth: "2026-10" });
        // Then an amount-only change from September: October's 90% stays.
        await edit({ amount: 18000 }, { effectiveMonth: "2026-09" });

        expect(await alertsIn(SEP)).toEqual([]); // 6,500 of 18,000
        // 17,000 of 18,000 is 94.4% - at October's own 90%.
        expect(await alertsIn(OCT)).toEqual([["Oct 2026", "approaching", 90, 17000, 18000]]);
    });

    it("a threshold change from a selected month leaves a later version's threshold - and its alerts - alone", async () => {
        // Scheduled: from October, 20,000 at 90%.
        await edit({ amount: 20000, alertThreshold: 90 }, { effectiveMonth: "2026-10" });
        expect(await alertsIn(OCT)).toEqual([]); // 17,000 of 20,000 is 85%

        await edit({ alertThreshold: 60 }, { effectiveMonth: "2026-09" });

        expect(await alertsIn(AUG)).toEqual([]); // still 80%: 70% is no alert
        expect(await alertsIn(SEP)).toEqual([["Sep 2026", "approaching", 60, 6500, 10000]]);
        // October keeps its own 90% - at 60% it would be approaching.
        expect(await alertsIn(OCT)).toEqual([]);

        expect(liveVersions()).toEqual([
            ["2026-01-01", 10000, 80],
            ["2026-09-01", 10000, 60],
            ["2026-10-01", 20000, 90],
        ]);
        expect(changeLog()).toEqual([
            [1, "MIGRATED", null],
            [2, "EDIT", "2026-10-01"],
            [3, "EDIT", "2026-09-01"],
        ]);

        await new BudgetService().undoLastChange("m", { today: TODAY });

        expect(await alertsIn(SEP)).toEqual([]);
        expect(await alertsIn(OCT)).toEqual([]);
        expect(liveVersions()).toEqual([
            ["2026-01-01", 10000, 80],
            ["2026-10-01", 20000, 90],
        ]);
        expect(changeLog().map(c => c[1])).toEqual(["MIGRATED", "EDIT", "EDIT", "UNDO"]);
    });

    it("Correct All History re-judges every period; Undo restores the earlier alerts", async () => {
        await edit({ alertThreshold: 60 }, { mode: "correctAll", confirmHistoricalChange: true });

        expect(await alertsIn(AUG)).toEqual([["Aug 2026", "approaching", 60, 7000, 10000]]);
        expect(await alertsIn(SEP)).toEqual([["Sep 2026", "approaching", 60, 6500, 10000]]);

        await new BudgetService().undoLastChange("m", { today: TODAY, confirmHistoricalChange: true });

        expect(await alertsIn(AUG)).toEqual([]);
        expect(await alertsIn(SEP)).toEqual([]);
        expect(await alertsIn(OCT)).toEqual([["Oct 2026", "over", 80, 17000, 10000]]);
    });

    it("an inactive or deleted budget never alerts", async () => {
        sqlite.db!.exec("UPDATE budgets SET is_active = 0 WHERE id = 'm'");
        expect(await alertsIn(OCT)).toEqual([]);

        sqlite.db!.exec("UPDATE budgets SET is_active = 1, deleted_at = CURRENT_TIMESTAMP WHERE id = 'm'");
        expect(await alertsIn(OCT)).toEqual([]);
    });
});
