import { describe, expect, it } from "vitest";

import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { Budget } from "../types";

import { buildCategoryParentMap } from "./budgetCategoryScope";
import {
    compareBudgetSpending,
    resolveBudgetComparisonSpans,
    type BudgetComparisonResult,
    type BudgetComparisonRow,
    type CompareBudgetSpendingInput,
} from "./budgetComparison";
import {
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    buildRefundLinkMap,
    calculateBudgetSpendingForView,
    type BudgetLedgerEntry,
} from "./budgetSpending";
import { version, versioned } from "./budgetVersionFixtures.testutil";

// ---------------------------------------------------------------------
// Phase B4 - historical comparisons: two spans of whole months, each
// measured by the shared engine, with variances in minor units.
// ---------------------------------------------------------------------

const INR = "INR";
const USD = "USD";
const JPY = "JPY";

const CURRENCIES = [
    { id: INR, code: "INR", isDefault: true },
    { id: USD, code: "USD", isDefault: false },
    { id: JPY, code: "JPY", isDefault: false },
];

const ACCOUNTS = [
    { id: "acc-personal", currencyId: INR, businessEntityId: null },
    { id: "acc-biz", currencyId: INR, businessEntityId: "ent-biz" },
    { id: "acc-usd", currencyId: USD, businessEntityId: null },
    { id: "acc-jpy", currencyId: JPY, businessEntityId: null },
];

const NOV = new Date(2026, 10, 15);

function budget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food",
        name: "Groceries",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
        periodType: "MONTHLY",
        startDate: "2025-01-01",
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

function compare(
    budgets: Budget[],
    transactions: BudgetLedgerEntry[],
    mode: Parameters<typeof resolveBudgetComparisonSpans>[0] = "month-vs-previous",
    extra: Partial<CompareBudgetSpendingInput> = {},
    anchor: Date = NOV
): BudgetComparisonResult[] {
    return compareBudgetSpending({
        budgets,
        transactions,
        spans: resolveBudgetComparisonSpans(mode, anchor),
        currencies: CURRENCIES,
        appDefaultCurrencyCode: "INR",
        categoryNameById: new Map([
            ["cat-food", "Food"],
            ["cat-dining", "Dining"],
            ["cat-fuel", "Fuel"],
        ]),
        businessEntityNameById: new Map([["ent-biz", "Acme Ltd"]]),
        accountCurrencyById: buildAccountCurrencyMap(ACCOUNTS),
        accountEntityById: buildAccountEntityMap(ACCOUNTS),
        ...extra,
    });
}

/** [budget, previous actual, current actual] - a compact view of a row. */
const sides = (row: BudgetComparisonRow) => [
    row.previous ? [row.previous.budgetAmount, row.previous.actualAmount] : null,
    row.current ? [row.current.budgetAmount, row.current.actualAmount] : null,
];

const row = (result: BudgetComparisonResult, id: string) => result.budgets.find(r => r.budgetId === id)!;

describe("B4 - comparison spans", () => {
    it("month vs previous month, and vs the same month last year", () => {
        const a = resolveBudgetComparisonSpans("month-vs-previous", NOV);
        expect([a.current.start, a.current.end, a.current.label]).toEqual(["2026-11-01", "2026-11-30", "Nov 2026"]);
        expect([a.previous.start, a.previous.end, a.previous.label]).toEqual(["2026-10-01", "2026-10-31", "Oct 2026"]);

        const b = resolveBudgetComparisonSpans("month-vs-last-year", NOV);
        expect([b.previous.start, b.previous.label]).toEqual(["2025-11-01", "Nov 2025"]);

        // January's previous month is December of the year before.
        const jan = resolveBudgetComparisonSpans("month-vs-previous", new Date(2026, 0, 20));
        expect(jan.previous.label).toBe("Dec 2025");
    });

    it("calendar quarter vs previous quarter, year vs previous year, custom ranges", () => {
        const q = resolveBudgetComparisonSpans("quarter-vs-previous", NOV);
        expect([q.current.start, q.current.end, q.current.label]).toEqual(["2026-10-01", "2026-12-31", "Q4 2026 (Oct – Dec 2026)"]);
        expect([q.previous.start, q.previous.end, q.previous.label]).toEqual(["2026-07-01", "2026-09-30", "Q3 2026 (Jul – Sep 2026)"]);

        const firstQuarter = resolveBudgetComparisonSpans("quarter-vs-previous", new Date(2026, 1, 1));
        expect(firstQuarter.previous.label).toBe("Q4 2025 (Oct – Dec 2025)");

        const y = resolveBudgetComparisonSpans("year-vs-previous", NOV);
        expect([y.current.start, y.current.end, y.previous.start, y.previous.end]).toEqual([
            "2026-01-01",
            "2026-12-31",
            "2025-01-01",
            "2025-12-31",
        ]);

        const custom = resolveBudgetComparisonSpans("custom", NOV, {
            // Picked backwards: normalised.
            current: { start: new Date(2026, 4, 1), end: new Date(2026, 2, 1) },
            previous: { start: new Date(2025, 10, 1), end: new Date(2026, 0, 1) },
        });
        expect([custom.current.label, custom.previous.label]).toEqual(["Mar – May 2026", "Nov 2025 – Jan 2026"]);
        expect(() => resolveBudgetComparisonSpans("custom", NOV)).toThrow("both ranges");
    });
});

describe("B4 - budget rows and variances", () => {
    it("budgeted vs actual, variance in currency and percent, utilization and remaining", () => {
        const [result] = compare([budget()], [spend(8000, "2026-10-10"), spend(9000, "2026-11-10")]);
        const r = row(result, "food");

        expect(sides(r)).toEqual([[10000, 8000], [10000, 9000]]);
        expect(r.current).toMatchObject({ remainingAmount: 1000, percentageUsed: 90, statusKey: "approaching", statusLabel: "Approaching limit" });
        expect(r.previous).toMatchObject({ remainingAmount: 2000, percentageUsed: 80, statusKey: "approaching" });
        expect([r.actualChange, r.actualChangePercent, r.budgetChange, r.utilizationChange, r.performance]).toEqual([1000, 12.5, 0, 10, "worse"]);
        expect(r.detail).toBe("Food · Personal Finance");
    });

    it("less of the budget used is better; a budget missing in one span has no variance", () => {
        const [result] = compare(
            [budget(), budget({ id: "new", categoryId: "cat-fuel", name: "Fuel", startDate: "2026-11-01" })],
            [spend(9000, "2026-10-10"), spend(4500, "2026-11-10"), spend(100, "2026-11-10", { categoryId: "cat-fuel" })]
        );

        expect([row(result, "food").actualChange, row(result, "food").actualChangePercent, row(result, "food").performance]).toEqual([-4500, -50, "better"]);
        expect(sides(row(result, "new"))).toEqual([null, [10000, 100]]);
        expect([row(result, "new").actualChange, row(result, "new").performance]).toEqual([null, "none"]);
    });

    it("no spending before: the percentage change is undefined, not infinite", () => {
        const [result] = compare([budget()], [spend(500, "2026-11-10")]);

        expect([row(result, "food").actualChange, row(result, "food").actualChangePercent]).toEqual([500, null]);
    });
});

describe("B4 - period types", () => {
    it("Monthly: a quarter comparison adds up its months", () => {
        const [result] = compare(
            [budget()],
            [spend(3000, "2026-07-10"), spend(3000, "2026-09-10"), spend(12000, "2026-10-10")],
            "quarter-vs-previous"
        );

        expect(sides(row(result, "food"))).toEqual([[30000, 6000], [30000, 12000]]);
        expect(row(result, "food").current?.periodCount).toBe(3);
    });

    it("Quarterly anchored off-calendar: its whole anchored quarters, never split", () => {
        // Quarters from February: Nov – Jan, Feb – Apr, May – Jul, Aug – Oct.
        const quarterly = budget({ id: "q", periodType: "QUARTERLY", amount: 30000, startDate: "2025-02-01" });
        const [result] = compare([quarterly], [spend(5000, "2026-08-10"), spend(7000, "2026-11-10")], "quarter-vs-previous");
        const r = row(result, "q");

        // Q4 (Oct – Dec) touches Aug – Oct and Nov – Jan; Q3 (Jul – Sep) touches May – Jul and Aug – Oct.
        expect([r.current?.periodStart, r.current?.periodEnd, r.current?.periodCount]).toEqual(["2026-08-01", "2027-01-31", 2]);
        expect([r.previous?.periodStart, r.previous?.periodEnd, r.previous?.periodCount]).toEqual(["2026-05-01", "2026-10-31", 2]);
        expect(sides(r)).toEqual([[60000, 5000], [60000, 12000]]);
    });

    it("Yearly: year vs previous year at each year's amount", () => {
        const yearly = versioned({ id: "y", periodType: "YEARLY", startDate: "2025-01-01" }, [
            version("2025-01-01", 100000),
            version("2026-01-01", 120000),
        ]);
        const [result] = compare([yearly], [spend(90000, "2025-06-10"), spend(60000, "2026-06-10")], "year-vs-previous");

        expect(sides(row(result, "y"))).toEqual([[100000, 90000], [120000, 60000]]);
        expect(row(result, "y").performance).toBe("better");
    });

    it("Custom: its own dates, wherever it falls", () => {
        const custom = budget({ id: "c", periodType: "CUSTOM", amount: 5000, startDate: "2026-10-20", endDate: "2026-11-05" });
        const [result] = compare([custom], [spend(4000, "2026-10-25")]);

        // Oct and Nov both show the same single period.
        expect(sides(row(result, "c"))).toEqual([[5000, 4000], [5000, 4000]]);
        expect(row(result, "c").current?.periodStart).toBe("2026-10-20");
    });
});

describe("B4 - each span uses the versions in force for it", () => {
    it("never applies today's amount or threshold to an earlier period", () => {
        // October: 10,000 at 80%. November (current): 20,000 at 50%.
        const history = versioned({ id: "food" }, [
            version("2025-01-01", 10000, { alertThreshold: 80 }),
            version("2026-11-01", 20000, { alertThreshold: 50 }),
        ]);
        const [result] = compare([history], [spend(7000, "2026-10-10"), spend(11000, "2026-11-10")]);
        const r = row(result, "food");

        expect(sides(r)).toEqual([[10000, 7000], [20000, 11000]]);
        // October is On track at its own 80%; November reaches its 50%.
        expect([r.previous?.statusKey, r.current?.statusKey]).toEqual(["on-track", "approaching"]);
        expect([r.budgetChange, r.utilizationChange, r.performance]).toEqual([10000, -15, "better"]);
    });

    it("a quarter spanning two versions prices each month at its own version", () => {
        const history = versioned({ id: "food" }, [version("2025-01-01", 10000), version("2026-12-01", 16000)]);
        const [result] = compare([history], [], "quarter-vs-previous");

        expect(row(result, "food").current?.budgetAmount).toBe(10000 + 10000 + 16000);
        expect(row(result, "food").previous?.budgetAmount).toBe(30000);
    });
});

describe("B4 - transaction rules are the engine's", () => {
    it("pending transactions are not spending; a linked refund reduces its own period", () => {
        const ledger = [
            spend(5000, "2026-10-10", { id: "exp" }),
            spend(4000, "2026-11-10", { status: "PENDING" }),
            spend(3000, "2026-11-11"),
            { id: "ref", type: "income", amount: 1000, transactionDate: "2026-11-12", categoryId: null, accountId: "acc-personal" },
        ];
        const links = buildRefundLinkMap([{ id: "ref", refundOfTransactionId: "exp" }]);
        const [result] = compare([budget()], ledger, "month-vs-previous", { refundOfTransactionById: links });

        // October keeps 5,000; November is 3,000 minus the 1,000 refund.
        expect(sides(row(result, "food"))).toEqual([[10000, 5000], [10000, 2000]]);
    });

    it("parent and subcategory budgets: rows count their own scope, totals count each expense once", () => {
        const parents = buildCategoryParentMap([{ id: "cat-dining", parentId: "cat-food" }]);
        const budgets = [
            budget({ id: "food", includeChildCategories: true }),
            budget({ id: "dining", name: "Dining", categoryId: "cat-dining", amount: 4000 }),
        ];
        const ledger = [spend(2000, "2026-11-05"), spend(3000, "2026-11-10", { categoryId: "cat-dining" })];
        const [result] = compare(budgets, ledger, "month-vs-previous", { categoryParentById: parents });

        expect(row(result, "food").current?.actualAmount).toBe(5000);
        expect(row(result, "dining").current?.actualAmount).toBe(3000);
        // 5,000 spent, not 8,000.
        expect(result.total.current).toMatchObject({ budgetAmount: 14000, actualAmount: 5000 });
        expect(result.categories.map(r => [r.label, r.current?.actualAmount])).toEqual([
            ["Dining", 3000],
            ["Food", 5000],
        ]);
    });

    it("entity scope: entity rows group each entity's budgets", () => {
        const budgets = [
            budget({ id: "home" }),
            budget({ id: "office", name: "Office food", businessEntityId: "ent-biz", amount: 6000 }),
            budget({ id: "office-fuel", name: "Office fuel", categoryId: "cat-fuel", businessEntityId: "ent-biz", amount: 4000 }),
        ];
        const ledger = [
            spend(1000, "2026-11-10"),
            spend(2500, "2026-11-10", { accountId: "acc-biz" }),
            spend(500, "2026-11-10", { accountId: "acc-biz", categoryId: "cat-fuel" }),
            spend(1500, "2026-10-10", { accountId: "acc-biz" }),
        ];
        const [result] = compare(budgets, ledger);

        expect(result.entities.map(r => [r.label, r.detail, ...sides(r)])).toEqual([
            ["Acme Ltd", "2 budgets", [10000, 1500], [10000, 3000]],
            ["Personal Finance", "1 budget", [10000, 0], [10000, 1000]],
        ]);
        // Food across both entities, each counting only its entity's spending.
        expect(result.categories.find(r => r.label === "Food")?.current).toMatchObject({ budgetAmount: 16000, actualAmount: 3500 });
    });

    it("overall budgets are budget rows only, outside every category total", () => {
        const [result] = compare([budget({ id: "all", name: "Everything", categoryId: null, amount: 50000 })], [spend(1000, "2026-11-10")]);

        expect(row(result, "all").current?.actualAmount).toBe(1000);
        expect(result.total.current?.budgetAmount).toBe(0);
        expect(result.categories).toEqual([]);
    });
});

describe("B4 - inactive budgets and currencies", () => {
    it("an inactive budget is a row marked inactive, never in a total or group", () => {
        const [result] = compare([budget(), budget({ id: "old", name: "Old", categoryId: "cat-fuel", isActive: false })], [
            spend(1000, "2026-11-10", { categoryId: "cat-fuel" }),
        ]);

        expect(result.budgets.map(r => [r.budgetId, r.isActive])).toEqual([["food", true], ["old", false]]);
        expect(row(result, "old").current?.actualAmount).toBe(1000);
        expect(result.total.current).toMatchObject({ budgetAmount: 10000, actualAmount: 0 });
        expect(result.categories.map(r => r.label)).toEqual(["Food"]);
    });

    it("one result per currency, never mixed", () => {
        const results = compare(
            [budget(), budget({ id: "usd", currencyId: USD, amount: 100 })],
            [spend(5000, "2026-11-10"), spend(60, "2026-11-10", { accountId: "acc-usd" })]
        );

        expect(results.map(r => [r.currencyCode, r.total.current?.actualAmount])).toEqual([
            ["INR", 5000],
            ["USD", 60],
        ]);
    });

    it("variances are exact at the currency's precision", () => {
        const [inr] = compare([budget({ amount: 100 })], [spend(0.1, "2026-10-10"), spend(0.2, "2026-10-11"), spend(0.3, "2026-11-10")]);
        // 0.3 - (0.1 + 0.2) is 0 exactly, not 5.5e-17.
        expect([row(inr, "food").actualChange, row(inr, "food").performance]).toEqual([0, "same"]);

        const yen = compare(
            [budget({ id: "yen", currencyId: JPY, amount: 1000 })],
            [spend(100.4, "2026-10-10", { accountId: "acc-jpy" }), spend(200.6, "2026-11-10", { accountId: "acc-jpy" })]
        ).find(r => r.currencyCode === "JPY")!;
        expect([row(yen, "yen").previous?.actualAmount, row(yen, "yen").current?.actualAmount, row(yen, "yen").actualChange]).toEqual([100, 201, 101]);
    });
});

describe("B4 - Dashboard and Budgets agree", () => {
    it("the current month side matches the Dashboard card and the Budgets Month view", () => {
        const budgets = [budget(), budget({ id: "fuel", name: "Fuel", categoryId: "cat-fuel", amount: 3000 })];
        const ledger = [spend(4000, "2026-11-05"), spend(3500, "2026-11-06", { categoryId: "cat-fuel" }), spend(900, "2026-10-01")];
        const [result] = compare(budgets, ledger);
        const maps = { accountCurrencyById: buildAccountCurrencyMap(ACCOUNTS), accountEntityById: buildAccountEntityMap(ACCOUNTS) };

        const card = computeDashboardBudgetOverview({
            budgets,
            transactions: ledger,
            currencies: CURRENCIES,
            categoryNameById: new Map(),
            month: NOV,
            appDefaultCurrencyCode: "INR",
            ...maps,
        });
        expect([result.total.current?.budgetAmount, result.total.current?.actualAmount, result.total.current?.remainingAmount]).toEqual([
            card.totalBudget,
            card.actualSpending,
            card.remaining,
        ]);
        for (const category of card.categories) {
            expect(row(result, category.budgetId).current).toMatchObject({
                budgetAmount: category.budgetAmount,
                actualAmount: category.actualAmount,
                statusKey: category.statusKey,
            });
        }

        // The previous side is the Budgets page's October Month view.
        const october = calculateBudgetSpendingForView({ viewMode: "month", budgets, transactions: ledger, month: new Date(2026, 9, 15), currencyId: INR, ...maps });
        expect(result.total.previous).toMatchObject({ budgetAmount: october.totalBudgetAmount, actualAmount: october.budgetedActual });
    });
});
