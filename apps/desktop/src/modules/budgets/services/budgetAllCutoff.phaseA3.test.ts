import { afterEach, describe, expect, it, vi } from "vitest";

import type { Budget } from "../types";

import {
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateBudgetSpendingForView,
    calculateMonthRangeBudgetSpending,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
    type BudgetSpendingSummary,
} from "./budgetSpending";

// ---------------------------------------------------------------------
// Phase A3 correction - the All Budgets view counts spending from the
// earliest budget's start through TODAY. A future-dated transaction
// (dated after today) is left out of every All Budgets figure: total
// spending, every budget line's actual (active and inactive) and
// unbudgeted spending. "Today" is the local calendar date
// (toISODateString), compared with each transaction's recorded calendar
// date (toLedgerDate) - the app's existing convention. Month, Year and
// Range views are calendar spans and are unchanged.
// ---------------------------------------------------------------------

const INR = "INR";
const TODAY = new Date(2026, 10, 17, 15, 30); // 17 Nov 2026, mid-afternoon local

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food",
        name: "Food",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
        periodType: "MONTHLY",
        startDate: "2026-11-01",
        endDate: null,
        currencyId: INR,
        alertThreshold: 80,
        isActive: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

const expense = (
    transactionDate: string,
    amount: number,
    categoryId: string | null = "cat-food"
): BudgetLedgerEntry => ({ type: "expense", amount, transactionDate, categoryId });

// Budgeted (food) and unbudgeted (travel) spending on each key date.
const ledger = [
    expense("2026-11-16", 1, "cat-food"), // yesterday
    expense("2026-11-16", 2, "cat-travel"),
    expense("2026-11-17", 10, "cat-food"), // today
    expense("2026-11-17", 20, "cat-travel"),
    expense("2026-11-17T23:59:59", 40, "cat-food"), // today, late timestamp
    expense("2026-11-18", 100, "cat-food"), // tomorrow
    expense("2026-11-18", 200, "cat-travel"),
    expense("2026-11-18T00:00:00", 400, "cat-food"), // tomorrow, midnight timestamp
    expense("2026-12-25", 1000, "cat-food"), // later this year
    expense("2027-03-01", 2000, "cat-travel"), // later, next year
];

const lineOf = (summary: BudgetSpendingSummary, id: string) =>
    [...summary.lines, ...summary.inactiveLines].find(line => line.budgetId === id)!;

describe("All Budgets counts spending through today only", () => {
    const all = (budgets: Budget[] = [makeBudget()]) =>
        calculateAllBudgetsSpending({ budgets, transactions: ledger, currencyId: INR, asOf: TODAY });

    it("transactions dated today count - including a late timestamp on today's date", () => {
        const summary = all();

        // yesterday 1 + today 10 + today 23:59:59 40
        expect(lineOf(summary, "food").actualAmount).toBe(51);
        expect(summary.budgetedActual).toBe(51);
    });

    it("transactions dated tomorrow (even at 00:00:00) and later are excluded from total, actual and unbudgeted alike", () => {
        const summary = all();

        expect(summary.totalExpense).toBe(1 + 2 + 10 + 20 + 40);
        expect(summary.budgetedActual).toBe(51);
        expect(summary.unbudgetedSpending).toBe(2 + 20);
        // The three figures stay consistent with each other.
        expect(summary.totalExpense).toBe(summary.budgetedActual + summary.unbudgetedSpending);
    });

    it("future-dated spending does not extend an open-ended budget's periods", () => {
        const line = lineOf(all(), "food");

        expect(line.periodStart).toBe("2026-11-01");
        expect(line.periodEnd).toBe("2026-11-30");
        expect(line.periodCount).toBe(1);
        expect(line.budgetAmount).toBe(10000);
    });

    it("a budget whose period is entirely in the future shows no spending yet", () => {
        const summary = all([
            makeBudget(),
            makeBudget({ id: "dec", categoryId: "cat-gifts", startDate: "2026-12-01", endDate: "2026-12-31" }),
        ]);

        expect(lineOf(summary, "dec").actualAmount).toBe(0);
        expect(lineOf(summary, "dec").budgetAmount).toBe(10000);
    });

    it("a dated budget running past today keeps its full periods, but only spending to date", () => {
        const summary = all([makeBudget({ endDate: "2026-12-31" })]);
        const line = lineOf(summary, "food");

        expect(line.periodCount).toBe(2);
        expect(line.budgetAmount).toBe(20000);
        expect(line.actualAmount).toBe(51);
    });

    it("inactive budgets' lines use the same cutoff", () => {
        const summary = all([makeBudget({ isActive: false })]);

        expect(lineOf(summary, "food").actualAmount).toBe(51);
        expect(summary.totalExpense).toBe(73);
        expect(summary.unbudgetedSpending).toBe(73);
    });

    it("an inactive-only currency shows spending through today as unbudgeted - future spending is not", () => {
        const summary = all([makeBudget({ isActive: false, categoryId: "cat-other" })]);

        expect(summary.totalExpense).toBe(73);
        expect(summary.unbudgetedSpending).toBe(73);
    });

    it("the Budgets page entry point applies the same cutoff", () => {
        const summary = calculateBudgetSpendingForView({
            viewMode: "all",
            budgets: [makeBudget()],
            transactions: ledger,
            month: TODAY,
            currencyId: INR,
            asOf: TODAY,
        });

        expect(summary.totalExpense).toBe(73);
        expect(summary.unbudgetedSpending).toBe(22);
    });
});

describe("All Budgets without asOf uses the current local date", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("today counts, tomorrow does not", () => {
        vi.useFakeTimers();
        vi.setSystemTime(TODAY);

        const summary = calculateAllBudgetsSpending({
            budgets: [makeBudget()],
            transactions: ledger,
            currencyId: INR,
        });

        expect(summary.totalExpense).toBe(73);
        expect(summary.budgetedActual).toBe(51);
        expect(summary.unbudgetedSpending).toBe(22);
    });

    it("just after local midnight, yesterday's 'tomorrow' is today and counts", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 10, 18, 0, 0, 1));

        const summary = calculateAllBudgetsSpending({
            budgets: [makeBudget()],
            transactions: ledger,
            currencyId: INR,
        });

        expect(summary.budgetedActual).toBe(51 + 100 + 400);
        expect(summary.unbudgetedSpending).toBe(22 + 200);
    });
});

describe("Month, Year and Range views are unchanged (calendar spans, no today cutoff)", () => {
    const common = { budgets: [makeBudget()], transactions: ledger, currencyId: INR };

    it("Month (November) still includes tomorrow's November spending", () => {
        const summary = calculateBudgetSpending({ ...common, month: TODAY });

        expect(lineOf(summary, "food").actualAmount).toBe(51 + 100 + 400);
        expect(summary.totalExpense).toBe(73 + 300 + 400);
    });

    it("Year and Range still cover their whole span", () => {
        expect(calculateYearBudgetSpending({ ...common, month: TODAY }).totalExpense).toBe(73 + 700 + 1000);
        expect(
            calculateMonthRangeBudgetSpending({
                ...common,
                range: { start: new Date(2026, 10, 1), end: new Date(2027, 2, 1) },
            }).totalExpense
        ).toBe(73 + 700 + 1000 + 2000);
    });
});
