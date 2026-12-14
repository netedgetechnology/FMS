import { describe, expect, it } from "vitest";

import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { Budget } from "../types";

import {
    calculateBudgetSpendingForView,
    type BudgetLedgerEntry,
    type BudgetSpendingSummary,
} from "./budgetSpending";
import { findConflictingBudget } from "./budgetValidation";
import { version, versioned } from "./budgetVersionFixtures.testutil";

// ---------------------------------------------------------------------
// Phase B1 - the spending engine prices every period at the version in
// force for that period. Actual spending still comes only from the
// transactions; nothing about it is stored.
//
// Worked example (the approved design): a Monthly Groceries budget from
// Jan 2026 at 10,000; on 15 Jul 2026 it is changed to 12,000 from the July
// period.
// ---------------------------------------------------------------------

const INR = "INR";

const groceries = versioned({}, [
    version("2026-01-01", 10000),
    version("2026-07-01", 12000),
]);

// 1,000 of Groceries spending on the 15th of every month, Jan - Nov 2026.
const ledger: BudgetLedgerEntry[] = Array.from({ length: 11 }, (_, i) => ({
    type: "expense",
    amount: 1000,
    transactionDate: `2026-${String(i + 1).padStart(2, "0")}-15`,
    categoryId: "cat-food",
}));

type View = "month" | "year" | "range" | "all";

function view(
    budgets: Budget[],
    mode: View,
    options: {
        month?: [number, number];
        range?: [[number, number], [number, number]];
        transactions?: BudgetLedgerEntry[];
        categoryParentById?: ReadonlyMap<string, string | null>;
    } = {}
): BudgetSpendingSummary {
    const [year, monthNumber] = options.month ?? [2026, 7];

    return calculateBudgetSpendingForView({
        viewMode: mode,
        budgets,
        transactions: options.transactions ?? ledger,
        month: new Date(year, monthNumber - 1, 15),
        range: options.range
            ? {
                  start: new Date(options.range[0][0], options.range[0][1] - 1, 1),
                  end: new Date(options.range[1][0], options.range[1][1] - 1, 1),
              }
            : null,
        currencyId: INR,
        asOf: new Date(2026, 10, 17),
        categoryParentById: options.categoryParentById,
    });
}

const line = (summary: BudgetSpendingSummary) => summary.lines[0];

describe("B1 - the worked example", () => {
    it("a historical month keeps its own amount", () => {
        const march = line(view([groceries], "month", { month: [2026, 3] }));

        expect(march.budgetAmount).toBe(10000);
        expect(march.actualAmount).toBe(1000);
        expect(march.versionCount).toBeUndefined();
    });

    it("the edited month and future months use the new amount", () => {
        expect(line(view([groceries], "month", { month: [2026, 7] })).budgetAmount).toBe(12000);
        expect(line(view([groceries], "month", { month: [2026, 12] })).budgetAmount).toBe(12000);
    });

    it("Year 2026 adds each month at its own amount: 6 x 10,000 + 6 x 12,000", () => {
        const summary = view([groceries], "year", { month: [2026, 1] });

        expect(line(summary).budgetAmount).toBe(132000);
        expect(line(summary).periodCount).toBe(12);
        expect(line(summary).periodAmount).toBe(12000);
        expect(line(summary).versionCount).toBe(2);
        expect(line(summary).actualAmount).toBe(11000);
        expect(summary.totalBudgetAmount).toBe(132000);
        expect(summary.totalRemaining).toBe(121000);
    });

    it("a range across the change: May - Aug is 44,000", () => {
        const summary = view([groceries], "range", { range: [[2026, 5], [2026, 8]] });

        expect(line(summary).budgetAmount).toBe(44000);
        expect(line(summary).actualAmount).toBe(4000);
        expect(line(summary).periodStart).toBe("2026-05-01");
        expect(line(summary).periodEnd).toBe("2026-08-31");
    });

    it("All Budgets through 17 Nov: 6 x 10,000 + 5 x 12,000", () => {
        const summary = view([groceries], "all");

        expect(line(summary).budgetAmount).toBe(120000);
        expect(line(summary).periodCount).toBe(11);
        expect(line(summary).actualAmount).toBe(11000);
    });

    it("actual spending is the same as without history - it comes from the transactions", () => {
        const flat = { ...groceries, amount: 12000, history: undefined };

        for (const mode of ["month", "year", "range", "all"] as View[]) {
            const options = { month: [2026, 3] as [number, number], range: [[2026, 2], [2026, 9]] as [[number, number], [number, number]] };

            expect(line(view([groceries], mode, options)).actualAmount).toBe(
                line(view([flat], mode, options)).actualAmount
            );
        }
    });
});

describe("B1 - A1-A4 are unchanged for a budget with one version", () => {
    const plain: Budget = {
        ...versioned({}, []),
        history: undefined,
    };
    const single = versioned({}, [version("2026-01-01", 10000)]);
    const quarterly = { ...plain, periodType: "QUARTERLY" as const, startDate: "2026-02-10" };
    const quarterlySingle = versioned({ periodType: "QUARTERLY", startDate: "2026-02-10" }, [version("2026-02-01", 10000)]);

    it.each([
        ["month", { month: [2026, 3] }],
        ["month", { month: [2026, 8] }],
        ["year", { month: [2026, 5] }],
        ["range", { range: [[2025, 11], [2026, 4]] }],
        ["all", {}],
    ] as [View, Parameters<typeof view>[2]][])("%s view %#", (mode, options) => {
        expect(view([single], mode, options)).toEqual(view([plain], mode, options));
        expect(view([quarterlySingle], mode, options)).toEqual(view([quarterly], mode, options));
    });
});

describe("B1 - Quarterly and Yearly versions", () => {
    it("a Quarterly change from the July quarter keeps Q1 and Q2", () => {
        const quarterly = versioned({ periodType: "QUARTERLY", amount: 36000 }, [
            version("2026-01-01", 30000),
            version("2026-07-01", 36000),
        ]);

        expect(line(view([quarterly], "year", { month: [2026, 1] })).budgetAmount).toBe(132000);

        const august = line(view([quarterly], "month", { month: [2026, 8] }));
        expect([august.periodStart, august.periodEnd, august.budgetAmount]).toEqual([
            "2026-07-01",
            "2026-09-30",
            36000,
        ]);

        const may = line(view([quarterly], "month", { month: [2026, 5] }));
        expect([may.periodStart, may.budgetAmount]).toEqual(["2026-04-01", 30000]);
    });

    it("a Yearly budget anchored to April prices each financial year separately", () => {
        const yearly = versioned({ periodType: "YEARLY", startDate: "2026-04-01" }, [
            version("2026-04-01", 120000),
            version("2027-04-01", 150000),
        ]);

        const span = line(view([yearly], "range", { range: [[2026, 1], [2027, 12]] }));

        expect(span.budgetAmount).toBe(270000);
        expect(span.periodCount).toBe(2);
        expect([span.periodStart, span.periodEnd]).toEqual(["2026-04-01", "2028-03-31"]);
    });
});

describe("B1 - include-subcategories and threshold are versioned too", () => {
    const parentMap = new Map<string, string | null>([
        ["cat-food", null],
        ["cat-snacks", "cat-food"],
    ]);
    const parent = versioned({ amount: 5000 }, [
        version("2026-01-01", 5000, { alertThreshold: 80 }),
        version("2026-07-01", 5000, { includeChildCategories: true, alertThreshold: 50 }),
    ]);
    const transactions: BudgetLedgerEntry[] = [
        { type: "expense", amount: 500, transactionDate: "2026-03-10", categoryId: "cat-snacks" },
        { type: "expense", amount: 700, transactionDate: "2026-08-10", categoryId: "cat-snacks" },
        { type: "expense", amount: 100, transactionDate: "2026-08-12", categoryId: "cat-food" },
    ];

    it("subcategory spending counts only while the version includes it", () => {
        const year = line(view([parent], "year", { month: [2026, 1], transactions, categoryParentById: parentMap }));

        expect(year.actualAmount).toBe(800);
        expect(year.includeChildCategories).toBe(true);

        const march = line(view([parent], "month", { month: [2026, 3], transactions, categoryParentById: parentMap }));
        expect(march.actualAmount).toBe(0);
        expect(march.includeChildCategories).toBe(false);
    });

    it("each month shows the threshold of its own version", () => {
        expect(line(view([parent], "month", { month: [2026, 3], transactions, categoryParentById: parentMap })).alertThreshold).toBe(80);
        expect(line(view([parent], "month", { month: [2026, 8], transactions, categoryParentById: parentMap })).alertThreshold).toBe(50);
    });

    it("duplicate detection checks each version's own months", () => {
        const childEarly = { id: null, categoryId: "cat-snacks", currencyId: INR, businessEntityId: null, startDate: "2026-01-01", endDate: "2026-06-30", periodType: "MONTHLY" };
        const childLate = { ...childEarly, startDate: "2026-08-01", endDate: null };

        expect(findConflictingBudget(childEarly, [parent], parentMap)).toBeNull();
        expect(findConflictingBudget(childLate, [parent], parentMap)?.id).toBe("b");
    });
});

describe("B1 - Dashboard stays consistent with the Budgets page", () => {
    it.each([[3, 10000], [7, 12000], [11, 12000]])("month %i shows %i on both", (monthNumber, amount) => {
        const card = computeDashboardBudgetOverview({
            budgets: [groceries],
            transactions: ledger,
            currencies: [{ id: INR, code: "INR", isDefault: true }],
            categoryNameById: new Map([["cat-food", "Food"]]),
            month: new Date(2026, monthNumber - 1, 15),
            appDefaultCurrencyCode: "INR",
        });
        const page = view([groceries], "month", { month: [2026, monthNumber] });

        expect(card.totalBudget).toBe(amount);
        expect(card.totalBudget).toBe(page.totalBudgetAmount);
        expect(card.actualSpending).toBe(page.budgetedActual);
    });
});
