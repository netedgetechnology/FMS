import { describe, expect, it } from "vitest";

import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { Budget } from "../types";

import { buildCategoryParentMap } from "./budgetCategoryScope";
import {
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    buildRefundLinkMap,
    calculateBudgetSpendingForView,
    type BudgetLedgerEntry,
} from "./budgetSpending";
import {
    budgetTrendMonths,
    budgetTrendWindow,
    computeBudgetPeriodTrend,
    computeMonthlySpendingTrend,
    filterBudgetsForTrend,
    type BudgetPeriodTrendPoint,
} from "./budgetTrends";
import { version, versioned } from "./budgetVersionFixtures.testutil";

// ---------------------------------------------------------------------
// Phase B5 - trends and charts: a budget's period trend and the monthly
// spending trend, both read off the shared engine's Month view.
// ---------------------------------------------------------------------

const INR = "INR";
const USD = "USD";
const JPY = "JPY";

const ACCOUNTS = [
    { id: "acc-personal", currencyId: INR, businessEntityId: null },
    { id: "acc-biz", currencyId: INR, businessEntityId: "ent-biz" },
    { id: "acc-usd", currencyId: USD, businessEntityId: null },
    { id: "acc-jpy", currencyId: JPY, businessEntityId: null },
];

const maps = {
    accountCurrencyById: buildAccountCurrencyMap(ACCOUNTS),
    accountEntityById: buildAccountEntityMap(ACCOUNTS),
};

const NOV = new Date(2026, 10, 15);

function budget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food",
        name: "Groceries",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
        periodType: "MONTHLY",
        startDate: "2026-01-01",
        endDate: null,
        currencyId: INR,
        alertThreshold: 80,
        isActive: true,
        includeChildCategories: false,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

const spend = (amount: number, transactionDate: string, overrides: Partial<BudgetLedgerEntry> = {}): BudgetLedgerEntry => ({
    type: "expense",
    amount,
    transactionDate,
    categoryId: "cat-food",
    accountId: "acc-personal",
    ...overrides,
});

function periods(budgets: Budget[], transactions: BudgetLedgerEntry[], months = 6, budgetId = budgets[0].id, extra = {}) {
    return computeBudgetPeriodTrend({
        budgets,
        transactions,
        budgetId,
        endMonth: NOV,
        months,
        currencyCode: budgets.find(b => b.id === budgetId)?.currencyId ?? null,
        ...maps,
        ...extra,
    });
}

const compact = (points: BudgetPeriodTrendPoint[]) =>
    points.map(p => [p.label, p.budgetAmount, p.actualAmount, p.alertThreshold, p.statusKey]);

function monthly(budgets: Budget[], transactions: BudgetLedgerEntry[], months = 3, currencyId = INR, extra = {}) {
    return computeMonthlySpendingTrend({
        budgets,
        transactions,
        currencyId,
        currencyCode: currencyId,
        endMonth: NOV,
        months,
        ...maps,
        ...extra,
    }).map(p => [p.label, p.covered, p.notCovered, p.total]);
}

describe("B5 - the trend window", () => {
    it("is `months` whole months ending with the end month, oldest first", () => {
        expect(budgetTrendMonths(NOV, 3).map(m => [m.getFullYear(), m.getMonth() + 1, m.getDate()])).toEqual([
            [2026, 9, 1],
            [2026, 10, 1],
            [2026, 11, 1],
        ]);
        const year = budgetTrendWindow(new Date(2026, 1, 10), 12);
        expect([year.start.getFullYear(), year.start.getMonth(), year.end.getMonth()]).toEqual([2025, 2, 1]);
        expect(budgetTrendMonths(NOV, 0)).toHaveLength(1);
    });
});

describe("B5 - a budget's period trend", () => {
    it("Monthly: one point per month, with remaining, utilization, alert amount and status", () => {
        const points = periods([budget()], [spend(5000, "2026-09-10"), spend(8500, "2026-10-10"), spend(12000, "2026-11-10")], 3);

        expect(compact(points)).toEqual([
            ["Sep 2026", 10000, 5000, 80, "on-track"],
            ["Oct 2026", 10000, 8500, 80, "approaching"],
            ["Nov 2026", 10000, 12000, 80, "over"],
        ]);
        expect(points[2]).toMatchObject({ remainingAmount: -2000, percentageUsed: 120, alertAmount: 8000, overBudget: true, statusLabel: "Over budget" });
    });

    it("Quarterly anchored off-calendar: one point per whole anchored quarter", () => {
        const quarterly = budget({ id: "q", periodType: "QUARTERLY", amount: 30000, startDate: "2026-02-01" });
        const points = periods([quarterly], [spend(10000, "2026-06-10"), spend(5000, "2026-08-20")], 6);

        // Jun – Nov reaches May – Jul, Aug – Oct and Nov – Jan, each whole.
        expect(compact(points)).toEqual([
            ["May – Jul 2026", 30000, 10000, 80, "on-track"],
            ["Aug – Oct 2026", 30000, 5000, 80, "on-track"],
            ["Nov 2026 – Jan 2027", 30000, 0, 80, "no-spending"],
        ]);
    });

    it("Yearly and Custom: their own periods", () => {
        const yearly = budget({ id: "y", periodType: "YEARLY", amount: 120000, startDate: "2025-04-01" });
        expect(compact(periods([yearly], [spend(100000, "2026-05-10")], 12))).toEqual([
            ["Apr 2025 – Mar 2026", 120000, 0, 80, "no-spending"],
            ["Apr 2026 – Mar 2027", 120000, 100000, 80, "approaching"],
        ]);

        const custom = budget({ id: "c", periodType: "CUSTOM", amount: 5000, startDate: "2026-10-20", endDate: "2026-11-05" });
        expect(compact(periods([custom], [spend(4500, "2026-10-25")], 6))).toEqual([["20 Oct 2026 – 5 Nov 2026", 5000, 4500, 80, "approaching"]]);
    });

    it("each period carries the version in force for it - never today's values", () => {
        const history = versioned({ id: "food" }, [
            version("2026-01-01", 10000, { alertThreshold: 80 }),
            version("2026-10-01", 15000, { alertThreshold: 50 }),
            version("2026-12-01", 20000, { alertThreshold: 95 }),
        ]);
        const points = periods([history], [spend(7000, "2026-09-10"), spend(7000, "2026-10-10")], 3);

        expect(compact(points)).toEqual([
            ["Sep 2026", 10000, 7000, 80, "on-track"],
            ["Oct 2026", 15000, 7000, 50, "on-track"],
            ["Nov 2026", 15000, 0, 50, "no-spending"],
        ]);
        expect(points[1].alertAmount).toBe(7500);
    });

    it("an unknown budget, or one with no period in the window, has no points", () => {
        expect(periods([budget()], [], 3, "missing")).toEqual([]);
        expect(periods([budget({ startDate: "2027-01-01" })], [], 3)).toEqual([]);
    });

    it("an inactive budget still has its own trend (it only stays out of totals)", () => {
        expect(compact(periods([budget({ isActive: false })], [spend(9000, "2026-11-10")], 1))).toEqual([
            ["Nov 2026", 10000, 9000, 80, "approaching"],
        ]);
    });
});

describe("B5 - monthly spending", () => {
    it("splits each month's spending into covered and not covered", () => {
        const ledger = [spend(4000, "2026-10-10"), spend(1500, "2026-10-11", { categoryId: "cat-other" }), spend(2500, "2026-11-10")];

        expect(monthly([budget()], ledger)).toEqual([
            ["Sep 2026", 0, 0, 0],
            ["Oct 2026", 4000, 1500, 5500],
            ["Nov 2026", 2500, 0, 2500],
        ]);
    });

    it("pending transactions are not spending; a linked refund reduces its own month", () => {
        const ledger = [
            spend(5000, "2026-10-10", { id: "exp" }),
            spend(4000, "2026-11-10", { status: "PENDING" }),
            { id: "ref", type: "income", amount: 1000, transactionDate: "2026-11-12", categoryId: null, accountId: "acc-personal" },
        ];
        const links = buildRefundLinkMap([{ id: "ref", refundOfTransactionId: "exp" }]);

        expect(monthly([budget()], ledger, 2, INR, { refundOfTransactionById: links })).toEqual([
            ["Oct 2026", 5000, 0, 5000],
            ["Nov 2026", -1000, 0, -1000],
        ]);
    });

    it("a parent budget with subcategories next to a subcategory budget counts each expense once", () => {
        const parents = buildCategoryParentMap([{ id: "cat-dining", parentId: "cat-food" }]);
        const budgets = [budget({ includeChildCategories: true }), budget({ id: "dining", categoryId: "cat-dining", amount: 3000 })];

        expect(
            monthly(budgets, [spend(2000, "2026-11-10"), spend(3000, "2026-11-11", { categoryId: "cat-dining" })], 1, INR, {
                categoryParentById: parents,
            })
        ).toEqual([["Nov 2026", 5000, 0, 5000]]);
    });

    it("filtered to an entity's budgets, only that entity's spending is covered", () => {
        const budgets = [budget({ id: "home" }), budget({ id: "biz", businessEntityId: "ent-biz" })];
        const ledger = [spend(1000, "2026-11-10"), spend(2500, "2026-11-10", { accountId: "acc-biz" })];

        expect(monthly(filterBudgetsForTrend(budgets, { currencyId: INR, entity: "ent-biz", categoryId: "all" }), ledger, 1)).toEqual([
            ["Nov 2026", 2500, 1000, 3500],
        ]);
        expect(monthly(filterBudgetsForTrend(budgets, { currencyId: INR, entity: "personal", categoryId: "all" }), ledger, 1)).toEqual([
            ["Nov 2026", 1000, 2500, 3500],
        ]);
    });

    it("inactive budgets never cover spending", () => {
        expect(monthly([budget({ isActive: false })], [spend(1000, "2026-11-10")], 1)).toEqual([["Nov 2026", 0, 1000, 1000]]);
    });

    it("each currency on its own accounts, at its own precision", () => {
        const budgets = [budget(), budget({ id: "usd", currencyId: USD }), budget({ id: "yen", currencyId: JPY })];
        const ledger = [
            spend(1000, "2026-11-10"),
            spend(0.1, "2026-11-10", { accountId: "acc-usd" }),
            spend(0.2, "2026-11-11", { accountId: "acc-usd" }),
            spend(100.4, "2026-11-10", { accountId: "acc-jpy" }),
            spend(200.4, "2026-11-11", { accountId: "acc-jpy" }),
        ];

        expect(monthly(budgets, ledger, 1, INR)).toEqual([["Nov 2026", 1000, 0, 1000]]);
        // 0.1 + 0.2 is exactly 0.3; yen rounds each expense to whole yen.
        expect(monthly(budgets, ledger, 1, USD)).toEqual([["Nov 2026", 0.3, 0, 0.3]]);
        expect(monthly(budgets, ledger, 1, JPY)).toEqual([["Nov 2026", 300, 0, 300]]);
    });
});

describe("B5 - filters", () => {
    const budgets = [
        budget({ id: "a" }),
        budget({ id: "b", businessEntityId: "ent-biz", categoryId: "cat-fuel" }),
        budget({ id: "c", currencyId: USD }),
    ];
    const ids = (filters: Parameters<typeof filterBudgetsForTrend>[1]) => filterBudgetsForTrend(budgets, filters).map(b => b.id);

    it("scope by currency, entity (or Personal Finance) and category", () => {
        expect(ids({ currencyId: INR, entity: "all", categoryId: "all" })).toEqual(["a", "b"]);
        expect(ids({ currencyId: INR, entity: "personal", categoryId: "all" })).toEqual(["a"]);
        expect(ids({ currencyId: INR, entity: "ent-biz", categoryId: "all" })).toEqual(["b"]);
        expect(ids({ currencyId: INR, entity: "all", categoryId: "cat-fuel" })).toEqual(["b"]);
        expect(ids({ currencyId: USD, entity: "all", categoryId: "all" })).toEqual(["c"]);
    });
});

describe("B5 - consistent with the Budgets page and the Dashboard", () => {
    it("a budget's point and a month's spending match the Month view and the Dashboard card", () => {
        const budgets = [budget(), budget({ id: "fuel", name: "Fuel", categoryId: "cat-fuel", amount: 3000 })];
        const ledger = [spend(4000, "2026-11-05"), spend(3500, "2026-11-06", { categoryId: "cat-fuel" }), spend(700, "2026-11-07", { categoryId: "cat-x" })];

        const page = calculateBudgetSpendingForView({ viewMode: "month", budgets, transactions: ledger, month: NOV, currencyId: INR, ...maps });
        const card = computeDashboardBudgetOverview({
            budgets,
            transactions: ledger,
            currencies: [{ id: INR, code: "INR", isDefault: true }],
            categoryNameById: new Map(),
            month: NOV,
            appDefaultCurrencyCode: "INR",
            ...maps,
        });

        for (const id of ["food", "fuel"]) {
            const [point] = periods(budgets, ledger, 1, id);
            const line = page.lines.find(l => l.budgetId === id)!;
            const row = card.categories.find(c => c.budgetId === id)!;

            expect([point.budgetAmount, point.actualAmount, point.statusKey]).toEqual([line.budgetAmount, line.actualAmount, row.statusKey]);
            expect([point.budgetAmount, point.actualAmount]).toEqual([row.budgetAmount, row.actualAmount]);
        }

        const [, , [, covered, notCovered, total]] = monthly(budgets, ledger);
        expect([covered, notCovered, total]).toEqual([card.actualSpending, card.unbudgetedSpending, page.totalExpense]);
    });
});
