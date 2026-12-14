import { describe, expect, it } from "vitest";

import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { Budget } from "../types";

import { toMinorUnits } from "./budgetMoney";
import {
    calculateBudgetSpendingForView,
    type BudgetLedgerEntry,
    type BudgetSpendingLine,
} from "./budgetSpending";
import { version, versioned } from "./budgetVersionFixtures.testutil";

// ---------------------------------------------------------------------
// Phase B1 - historical alert thresholds.
//
// Every version's periods are held to that version's OWN alert
// threshold. A line spanning several versions (Range, Year, All Budgets)
// is "approaching" when its actual reaches the aggregate alert limit:
// the sum of each version's budget times its own threshold. A later
// threshold change never re-judges history. `alertThreshold` on the line
// stays the latest version's, for display only.
// ---------------------------------------------------------------------

type View = "month" | "year" | "range" | "all";

const INR = "INR";

function spent(entries: [string, number][]): BudgetLedgerEntry[] {
    return entries.map(([transactionDate, amount]) => ({
        type: "expense",
        amount,
        transactionDate,
        categoryId: "cat-food",
    }));
}

function monthly(amount: number, months: string[]): [string, number][] {
    return months.map(month => [`2026-${month}-10`, amount]);
}

function lineFor(
    budget: Budget,
    transactions: BudgetLedgerEntry[],
    mode: View,
    month: [number, number] = [2026, 1],
    range?: [[number, number], [number, number]]
): BudgetSpendingLine {
    return calculateBudgetSpendingForView({
        viewMode: mode,
        budgets: [budget],
        transactions,
        month: new Date(month[0], month[1] - 1, 15),
        range: range
            ? {
                  start: new Date(range[0][0], range[0][1] - 1, 1),
                  end: new Date(range[1][0], range[1][1] - 1, 1),
              }
            : null,
        currencyId: INR,
        asOf: new Date(2026, 10, 17),
    }).lines[0];
}

describe("B1 thresholds - Monthly versions", () => {
    // Jan - Jun: 10,000 at 80%. From Jul: 10,000 at 50%.
    const budget = versioned({}, [
        version("2026-01-01", 10000, { alertThreshold: 80 }),
        version("2026-07-01", 10000, { alertThreshold: 50 }),
    ]);

    it("the reported Jan - Jul example: history within its own 80% stays ok", () => {
        // 6,500 a month Jan - Jun (65%, inside 80%), nothing in July.
        const ledger = spent(monthly(6500, ["01", "02", "03", "04", "05", "06"]));
        const line = lineFor(budget, ledger, "range", undefined, [[2026, 1], [2026, 7]]);

        // Aggregate limit: 6 x 8,000 + 5,000 = 53,000; actual 39,000.
        expect(line.budgetAmount).toBe(70000);
        expect(line.actualAmount).toBe(39000);
        expect(line.thresholdState).toBe("ok");
        // Displayed threshold: the latest version's, unchanged.
        expect(line.alertThreshold).toBe(50);
        expect(line.versionCount).toBe(2);
    });

    it("Month views use each month's own threshold", () => {
        const ledger = spent([["2026-03-10", 6500], ["2026-08-10", 6500]]);

        expect(lineFor(budget, ledger, "month", [2026, 3])).toMatchObject({ alertThreshold: 80, thresholdState: "ok" });
        expect(lineFor(budget, ledger, "month", [2026, 8])).toMatchObject({ alertThreshold: 50, thresholdState: "approaching" });
    });

    it("history that exceeded its own threshold still shows in the aggregate", () => {
        // Jan - Jun at 50%, from Jul at 90%; 6,000 every month Jan - Jul.
        const tightThenLoose = versioned({}, [
            version("2026-01-01", 10000, { alertThreshold: 50 }),
            version("2026-07-01", 10000, { alertThreshold: 90 }),
        ]);
        const ledger = spent(monthly(6000, ["01", "02", "03", "04", "05", "06", "07"]));
        const line = lineFor(tightThenLoose, ledger, "range", undefined, [[2026, 1], [2026, 7]]);

        // Limit 6 x 5,000 + 9,000 = 39,000; actual 42,000 -> approaching.
        // (The latest 90% alone - 63,000 - would have hidden it.)
        expect(line.actualAmount).toBe(42000);
        expect(line.thresholdState).toBe("approaching");
        expect(line.alertThreshold).toBe(90);
    });

    it("Year and All Budgets do not let a later threshold re-judge history", () => {
        // From Jul a 20% threshold; 7,500 a month Jan - Jun (75%, inside 80%).
        const strictLater = versioned({}, [
            version("2026-01-01", 10000, { alertThreshold: 80 }),
            version("2026-07-01", 10000, { alertThreshold: 20 }),
        ]);
        const ledger = spent(monthly(7500, ["01", "02", "03", "04", "05", "06"]));

        // All Budgets, Jan - Nov: limit 6 x 8,000 + 5 x 2,000 = 58,000; actual 45,000.
        // (20% of 110,000 = 22,000 would have flagged it.)
        const all = lineFor(strictLater, ledger, "all");
        expect([all.budgetAmount, all.actualAmount, all.thresholdState]).toEqual([110000, 45000, "ok"]);

        // Year 2026: limit 6 x 8,000 + 6 x 2,000 = 60,000; actual 45,000.
        const year = lineFor(strictLater, ledger, "year");
        expect([year.budgetAmount, year.thresholdState]).toEqual([120000, "ok"]);
    });
});

describe("B1 thresholds - Quarterly and Yearly versions", () => {
    it("Quarterly: Q1 - Q2 at 90%, Q3 at 50%", () => {
        const budget = versioned({ periodType: "QUARTERLY" }, [
            version("2026-01-01", 30000, { alertThreshold: 90 }),
            version("2026-07-01", 30000, { alertThreshold: 50 }),
        ]);
        // 25,000 in each of Q1 and Q2 (83%, inside 90%).
        const ledger = spent([["2026-02-10", 25000], ["2026-05-10", 25000]]);

        // Jan - Sep: limit 27,000 + 27,000 + 15,000 = 69,000; actual 50,000.
        // (50% of 90,000 = 45,000 would have flagged it.)
        const span = lineFor(budget, ledger, "range", undefined, [[2026, 1], [2026, 9]]);
        expect([span.budgetAmount, span.actualAmount, span.thresholdState]).toEqual([90000, 50000, "ok"]);

        expect(lineFor(budget, ledger, "month", [2026, 5])).toMatchObject({ alertThreshold: 90, thresholdState: "ok" });
        expect(lineFor(budget, spent([["2026-08-10", 16000]]), "month", [2026, 8])).toMatchObject({
            alertThreshold: 50,
            thresholdState: "approaching",
        });
    });

    it("Yearly: 2026 at 90%, 2027 at 40%", () => {
        const budget = versioned({ periodType: "YEARLY" }, [
            version("2026-01-01", 100000, { alertThreshold: 90 }),
            version("2027-01-01", 100000, { alertThreshold: 40 }),
        ]);
        // 85,000 in 2026 (85%, inside 90%).
        const ledger = spent([["2026-03-10", 85000]]);

        // 2026 - 2027: limit 90,000 + 40,000 = 130,000; actual 85,000.
        // (40% of 200,000 = 80,000 would have flagged it.)
        const span = lineFor(budget, ledger, "range", undefined, [[2026, 1], [2027, 12]]);
        expect([span.budgetAmount, span.thresholdState, span.alertThreshold]).toEqual([200000, "ok", 40]);

        expect(lineFor(budget, ledger, "month", [2026, 3])).toMatchObject({ alertThreshold: 90, thresholdState: "ok" });
    });
});

describe("B1 thresholds - single-version results are unchanged", () => {
    // The pre-B1 rule, computed independently: approaching when
    // actual x 100 >= threshold x budget (minor units), with spending.
    function preB1State(line: BudgetSpendingLine, threshold: number) {
        const actual = toMinorUnits(line.actualAmount, 2);
        const budget = toMinorUnits(line.budgetAmount, 2);

        if (actual > budget) {
            return "over";
        }

        return actual > 0 && actual * 100 >= threshold * budget ? "approaching" : "ok";
    }

    const thresholds = [0, 33.3, 57.3, 75, 80, 99.99, 100];
    const spends = [0, 1, 2864.99, 5730, 5730.01, 7999.99, 8000, 10000, 10000.01];

    it.each(["month", "year", "range", "all"] as View[])("%s view", mode => {
        for (const threshold of thresholds) {
            for (const amount of spends) {
                const ledger = spent([["2026-02-10", amount]]);
                const single = versioned({ amount: 10000, alertThreshold: threshold }, [
                    version("2026-01-01", 10000, { alertThreshold: threshold }),
                ]);
                const plain: Budget = { ...single, history: undefined };
                const range: [[number, number], [number, number]] = [[2026, 1], [2026, 3]];

                const versionedLine = lineFor(single, ledger, mode, [2026, 2], range);
                const plainLine = lineFor(plain, ledger, mode, [2026, 2], range);

                expect(versionedLine).toEqual(plainLine);
                expect(plainLine.thresholdState).toBe(preB1State(plainLine, threshold));
                expect(plainLine.alertThreshold).toBe(threshold);
            }
        }
    });
});

describe("B1 thresholds - Dashboard uses the current period's threshold", () => {
    const budget = versioned({}, [
        version("2026-01-01", 10000, { alertThreshold: 80 }),
        version("2026-07-01", 10000, { alertThreshold: 50 }),
    ]);
    const ledger = spent(monthly(6000, ["03", "07"]));

    it.each([
        [3, "on-track"],
        [7, "approaching"],
    ] as const)("month %i is %s", (monthNumber, status) => {
        const card = computeDashboardBudgetOverview({
            budgets: [budget],
            transactions: ledger,
            currencies: [{ id: INR, code: "INR", isDefault: true }],
            categoryNameById: new Map([["cat-food", "Food"]]),
            month: new Date(2026, monthNumber - 1, 15),
            appDefaultCurrencyCode: "INR",
        });

        expect(card.categories[0].statusKey).toBe(status);
        expect(card.categories[0].percentageUsed).toBe(60);
    });
});
