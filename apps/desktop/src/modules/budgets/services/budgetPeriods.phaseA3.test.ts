import { describe, expect, it } from "vitest";

import type { Budget } from "../types";

import { budgetAppliesToMonth, budgetAppliesToMonthRange } from "./budgetPeriod";
import {
    budgetCoverage,
    budgetPeriodsInSpan,
    budgetPeriodsThrough,
    periodLengthInMonths,
} from "./budgetRecurrence";
import {
    buildBudgetReportRows,
    describeBudgetRowPeriod,
} from "./budgetReportView";
import {
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateBudgetSpendingForView,
    calculateMonthRangeBudgetSpending,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
    type BudgetSpendingSummary,
} from "./budgetSpending";
import { budgetMonthRangesOverlap, findConflictingBudget } from "./budgetValidation";

// ---------------------------------------------------------------------
// Phase A3 (D4) - genuine budget periods.
//  - MONTHLY: calendar months. QUARTERLY / YEARLY: consecutive 3 / 12
//    month periods anchored to the start month. CUSTOM: exact dates.
//  - No proration: a partial first or last period is a full period.
//  - Periods are never split: Month / Range views show the whole period
//    (amount + dates), with the spending recorded in it so far.
// ---------------------------------------------------------------------

const INR = "INR";

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "b",
        name: "Budget",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
        periodType: "MONTHLY",
        startDate: "2026-01-01",
        endDate: null,
        currencyId: INR,
        alertThreshold: 80,
        isActive: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function expense(
    transactionDate: string,
    amount: number,
    categoryId: string | null = "cat-food"
): BudgetLedgerEntry {
    return { type: "expense", amount, transactionDate, categoryId };
}

const month = (year: number, monthNumber: number) =>
    new Date(year, monthNumber - 1, 15);

const range = (from: [number, number], to: [number, number]) => ({
    start: new Date(from[0], from[1] - 1, 1),
    end: new Date(to[0], to[1] - 1, 1),
});

function lineOf(summary: BudgetSpendingSummary, budgetId: string) {
    const line = [...summary.lines, ...summary.inactiveLines].find(
        candidate => candidate.budgetId === budgetId
    );

    if (!line) {
        throw new Error(`no line for ${budgetId}`);
    }

    return {
        start: line.periodStart,
        end: line.periodEnd,
        count: line.periodCount,
        budget: line.budgetAmount,
        actual: line.actualAmount,
    };
}

const totals = (summary: BudgetSpendingSummary) => ({
    totalBudget: summary.totalBudgetAmount,
    budgetedActual: summary.budgetedActual,
    totalExpense: summary.totalExpense,
    unbudgeted: summary.unbudgetedSpending,
});

// =====================================================================
// Pure period rules
// =====================================================================

describe("budget periods (budgetRecurrence)", () => {
    it("knows each period type's length; CUSTOM / unknown / missing are not recurring", () => {
        expect(periodLengthInMonths("MONTHLY")).toBe(1);
        expect(periodLengthInMonths("QUARTERLY")).toBe(3);
        expect(periodLengthInMonths("YEARLY")).toBe(12);
        expect(periodLengthInMonths("quarterly")).toBe(3);
        expect(periodLengthInMonths("CUSTOM")).toBeNull();
        expect(periodLengthInMonths("WEEKLY")).toBeNull();
        expect(periodLengthInMonths(undefined)).toBeNull();
    });

    it("MONTHLY: calendar months; a mid-month start begins on the 1st (no proration)", () => {
        const budget = makeBudget({ startDate: "2026-08-20" });

        expect(budgetCoverage(budget)).toEqual({ start: "2026-08-01", end: null });
        expect(budgetPeriodsInSpan(budget, { start: "2026-08-01", end: "2026-08-31" })).toEqual({
            start: "2026-08-01",
            end: "2026-08-31",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2026-07-01", end: "2026-07-31" })).toBeNull();
    });

    it("MONTHLY with a mid-month end date: the last month is kept whole", () => {
        const budget = makeBudget({ startDate: "2026-08-20", endDate: "2026-10-10" });

        expect(budgetCoverage(budget)).toEqual({ start: "2026-08-01", end: "2026-10-31" });
        expect(budgetPeriodsInSpan(budget, { start: "2026-11-01", end: "2026-11-30" })).toBeNull();
    });

    it("QUARTERLY: three-month periods anchored to the start month, crossing calendar years", () => {
        const budget = makeBudget({ periodType: "QUARTERLY", startDate: "2026-02-10" });

        // Feb-Apr, May-Jul, Aug-Oct, Nov-Jan, Feb-Apr ...
        expect(budgetPeriodsInSpan(budget, { start: "2026-11-01", end: "2026-11-30" })).toEqual({
            start: "2026-11-01",
            end: "2027-01-31",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2027-01-01", end: "2027-01-31" })).toEqual({
            start: "2026-11-01",
            end: "2027-01-31",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2026-04-01", end: "2026-04-30" })).toEqual({
            start: "2026-02-01",
            end: "2026-04-30",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2026-01-01", end: "2026-01-31" })).toBeNull();
    });

    it("QUARTERLY: a span touching two periods returns both, whole", () => {
        const budget = makeBudget({ periodType: "QUARTERLY", startDate: "2026-02-01" });

        expect(budgetPeriodsInSpan(budget, { start: "2026-04-01", end: "2026-05-31" })).toEqual({
            start: "2026-02-01",
            end: "2026-07-31",
            periodCount: 2,
        });
    });

    it("QUARTERLY with an end date inside a quarter: that quarter stays whole and is the last", () => {
        const budget = makeBudget({
            periodType: "QUARTERLY",
            startDate: "2026-01-15",
            endDate: "2026-05-10",
        });

        expect(budgetCoverage(budget)).toEqual({ start: "2026-01-01", end: "2026-06-30" });
        expect(budgetPeriodsInSpan(budget, { start: "2026-06-01", end: "2026-06-30" })).toEqual({
            start: "2026-04-01",
            end: "2026-06-30",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2026-07-01", end: "2026-07-31" })).toBeNull();
    });

    it("YEARLY from April: Indian financial years (April - March)", () => {
        const budget = makeBudget({ periodType: "YEARLY", startDate: "2026-04-01" });

        expect(budgetPeriodsInSpan(budget, { start: "2027-03-01", end: "2027-03-31" })).toEqual({
            start: "2026-04-01",
            end: "2027-03-31",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2027-04-01", end: "2027-04-30" })).toEqual({
            start: "2027-04-01",
            end: "2028-03-31",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2026-03-01", end: "2026-03-31" })).toBeNull();
        // Calendar year 2027 touches FY 26-27 and FY 27-28.
        expect(budgetPeriodsInSpan(budget, { start: "2027-01-01", end: "2027-12-31" })).toEqual({
            start: "2026-04-01",
            end: "2028-03-31",
            periodCount: 2,
        });
    });

    it("CUSTOM: exactly its own dates, one period", () => {
        const budget = makeBudget({
            periodType: "CUSTOM",
            startDate: "2026-03-10",
            endDate: "2026-04-20",
        });

        expect(budgetCoverage(budget)).toEqual({ start: "2026-03-10", end: "2026-04-20" });
        expect(budgetPeriodsInSpan(budget, { start: "2026-04-01", end: "2026-04-30" })).toEqual({
            start: "2026-03-10",
            end: "2026-04-20",
            periodCount: 1,
        });
        expect(budgetPeriodsInSpan(budget, { start: "2026-05-01", end: "2026-05-31" })).toBeNull();
    });

    it("an unrecognised period type is measured over its own dates, as before", () => {
        const budget = makeBudget({
            periodType: "WEEKLY" as Budget["periodType"],
            startDate: "2026-03-10",
            endDate: "2026-03-20",
        });

        expect(budgetCoverage(budget)).toEqual({ start: "2026-03-10", end: "2026-03-20" });
    });

    it("handles month lengths and leap years at period ends", () => {
        const budget = makeBudget({ periodType: "QUARTERLY", startDate: "2027-12-05" });

        expect(budgetPeriodsInSpan(budget, { start: "2028-02-01", end: "2028-02-29" })).toEqual({
            start: "2027-12-01",
            end: "2028-02-29",
            periodCount: 1,
        });
    });

    it("reads start / end dates that carry a time", () => {
        const budget = makeBudget({
            periodType: "YEARLY",
            startDate: "2026-04-01T10:00:00",
            endDate: "2027-03-31 23:00:00",
        });

        expect(budgetCoverage(budget)).toEqual({ start: "2026-04-01", end: "2027-03-31" });
    });

    it("All Budgets: open-ended runs through the horizon's period; dated runs to the last period", () => {
        const open = makeBudget({ periodType: "QUARTERLY", startDate: "2026-02-01" });
        const dated = makeBudget({
            periodType: "QUARTERLY",
            startDate: "2026-02-01",
            endDate: "2027-06-30",
        });
        const future = makeBudget({ periodType: "YEARLY", startDate: "2027-04-01" });

        expect(budgetPeriodsThrough(open, "2026-11-16")).toEqual({
            start: "2026-02-01",
            end: "2027-01-31",
            periodCount: 4,
        });
        expect(budgetPeriodsThrough(dated, "2026-11-16")).toEqual({
            start: "2026-02-01",
            end: "2027-07-31",
            periodCount: 6,
        });
        expect(budgetPeriodsThrough(future, "2026-11-16")).toEqual({
            start: "2027-04-01",
            end: "2028-03-31",
            periodCount: 1,
        });
    });

    it("applicability: a quarter's months all show it; MONTHLY keeps the Phase 1 rule", () => {
        const quarterly = makeBudget({
            periodType: "QUARTERLY",
            startDate: "2026-01-15",
            endDate: "2026-05-10",
        });
        const monthly = makeBudget({ startDate: "2026-01-15", endDate: "2026-05-10" });

        expect(budgetAppliesToMonth(quarterly, new Date(2026, 5, 1))).toBe(true);
        expect(budgetAppliesToMonth(monthly, new Date(2026, 5, 1))).toBe(false);
        expect(budgetAppliesToMonth(monthly, new Date(2026, 4, 1))).toBe(true);
        expect(budgetAppliesToMonth(monthly, new Date(2025, 11, 1))).toBe(false);
        expect(budgetAppliesToMonthRange(quarterly, range([2026, 6], [2026, 9]))).toBe(true);
        expect(budgetAppliesToMonthRange(quarterly, range([2026, 7], [2026, 9]))).toBe(false);
    });
});

// =====================================================================
// Engine - every view, boundary dates
// =====================================================================

describe("QUARTERLY budget across views (Feb-anchored, crossing the year)", () => {
    const budget = makeBudget({
        id: "q",
        periodType: "QUARTERLY",
        amount: 30000,
        startDate: "2026-02-01",
    });

    const transactions = [
        expense("2026-10-31", 1000), // last day of Aug-Oct
        expense("2026-11-01", 2000), // first day of Nov-Jan
        expense("2026-12-31T23:30:00", 3000), // timestamp on a period's middle month end
        expense("2027-01-31", 4000), // last day of Nov-Jan
        expense("2027-02-01", 5000), // first day of Feb-Apr 2027
    ];

    const base = { budgets: [budget], transactions, currencyId: INR };

    it("Month view never splits the quarter: whole amount, whole dates, spending so far", () => {
        const nov = calculateBudgetSpending({ ...base, month: month(2026, 11) });

        expect(lineOf(nov, "q")).toEqual({
            start: "2026-11-01",
            end: "2027-01-31",
            count: 1,
            budget: 30000,
            actual: 9000,
        });
        // The ledger stays November; the quarter's other months are not
        // this view's spending, so nothing goes negative.
        expect(totals(nov)).toEqual({
            totalBudget: 30000,
            budgetedActual: 9000,
            totalExpense: 2000,
            unbudgeted: 0,
        });

        const jan = calculateBudgetSpending({ ...base, month: month(2027, 1) });

        expect(lineOf(jan, "q")).toEqual(lineOf(nov, "q"));

        const oct = calculateBudgetSpending({ ...base, month: month(2026, 10) });

        expect(lineOf(oct, "q")).toEqual({
            start: "2026-08-01",
            end: "2026-10-31",
            count: 1,
            budget: 30000,
            actual: 1000,
        });
    });

    it("Year view: every quarter touching the year, whole - including the one ending in January", () => {
        const year = calculateYearBudgetSpending({ ...base, month: month(2026, 6) });

        expect(lineOf(year, "q")).toEqual({
            start: "2026-02-01",
            end: "2027-01-31",
            count: 4,
            budget: 120000,
            actual: 10000,
        });
        expect(totals(year)).toEqual({
            totalBudget: 120000,
            budgetedActual: 10000,
            totalExpense: 6000,
            unbudgeted: 0,
        });
    });

    it("Range view inside one quarter shows that one quarter", () => {
        const summary = calculateMonthRangeBudgetSpending({
            ...base,
            range: range([2026, 12], [2027, 1]),
        });

        expect(lineOf(summary, "q")).toEqual({
            start: "2026-11-01",
            end: "2027-01-31",
            count: 1,
            budget: 30000,
            actual: 9000,
        });
        expect(totals(summary).totalExpense).toBe(7000);
    });

    it("All Budgets: every quarter from the start through the quarter containing today; future-dated spending left out", () => {
        // Today is 16 Nov 2026: the 2026-12-31, 2027-01-31 and 2027-02-01
        // expenses are future-dated, so they neither count nor extend
        // the run into 2027's Feb-Apr quarter.
        const all = calculateAllBudgetsSpending({ ...base, asOf: new Date(2026, 10, 16) });

        expect(lineOf(all, "q")).toEqual({
            start: "2026-02-01",
            end: "2027-01-31",
            count: 4,
            budget: 120000,
            actual: 3000,
        });
        expect(totals(all)).toEqual({
            totalBudget: 120000,
            budgetedActual: 3000,
            totalExpense: 3000,
            unbudgeted: 0,
        });
    });

    it("the view entry point gives the same answers", () => {
        const viaView = calculateBudgetSpendingForView({
            ...base,
            viewMode: "month",
            month: month(2026, 11),
        });

        expect(lineOf(viaView, "q").actual).toBe(9000);
    });
});

describe("YEARLY budget from April (financial year)", () => {
    const budget = makeBudget({
        id: "fy",
        categoryId: "cat-travel",
        periodType: "YEARLY",
        amount: 120000,
        startDate: "2026-04-01",
    });

    const transactions = [
        expense("2026-03-31", 500, "cat-travel"), // the day before FY 26-27
        expense("2026-04-01", 1000, "cat-travel"), // its first day
        expense("2027-03-31", 2000, "cat-travel"), // its last day
        expense("2027-04-01", 4000, "cat-travel"), // FY 27-28
    ];

    const base = { budgets: [budget], transactions, currencyId: INR };

    it("March shows FY 26-27 whole; April starts FY 27-28", () => {
        expect(
            lineOf(calculateBudgetSpending({ ...base, month: month(2027, 3) }), "fy")
        ).toEqual({ start: "2026-04-01", end: "2027-03-31", count: 1, budget: 120000, actual: 3000 });

        expect(
            lineOf(calculateBudgetSpending({ ...base, month: month(2027, 4) }), "fy")
        ).toEqual({ start: "2027-04-01", end: "2028-03-31", count: 1, budget: 120000, actual: 4000 });
    });

    it("before the start month the budget does not apply and that spending is unbudgeted", () => {
        const march2026 = calculateBudgetSpending({ ...base, month: month(2026, 3) });

        expect(march2026.lines).toHaveLength(0);
        expect(totals(march2026)).toEqual({
            totalBudget: 0,
            budgetedActual: 0,
            totalExpense: 500,
            unbudgeted: 500,
        });
    });

    it("calendar year 2026 shows FY 26-27 whole (one period)", () => {
        const year = calculateYearBudgetSpending({ ...base, month: month(2026, 1) });

        expect(lineOf(year, "fy")).toEqual({
            start: "2026-04-01",
            end: "2027-03-31",
            count: 1,
            budget: 120000,
            actual: 3000,
        });
        expect(totals(year)).toEqual({
            totalBudget: 120000,
            budgetedActual: 3000,
            totalExpense: 1500,
            unbudgeted: 500,
        });
    });
});

describe("CUSTOM budget: exact dates", () => {
    const budget = makeBudget({
        id: "trip",
        periodType: "CUSTOM",
        amount: 5000,
        startDate: "2026-03-10",
        endDate: "2026-04-20",
    });

    const transactions = [
        expense("2026-03-09", 100), // a day early
        expense("2026-03-10", 200), // first day
        expense("2026-04-20T22:00:00", 300), // last day, with a time
        expense("2026-04-21", 400), // a day late
    ];

    const base = { budgets: [budget], transactions, currencyId: INR };

    it("is measured over its own dates in every month it touches", () => {
        const april = calculateBudgetSpending({ ...base, month: month(2026, 4) });

        expect(lineOf(april, "trip")).toEqual({
            start: "2026-03-10",
            end: "2026-04-20",
            count: 1,
            budget: 5000,
            actual: 500,
        });
        // April ledger: 300 (covered) + 400 (after the end date).
        expect(totals(april)).toEqual({
            totalBudget: 5000,
            budgetedActual: 500,
            totalExpense: 700,
            unbudgeted: 400,
        });

        const march = calculateBudgetSpending({ ...base, month: month(2026, 3) });

        expect(lineOf(march, "trip").actual).toBe(500);
        expect(totals(march).unbudgeted).toBe(100);
    });

    it("All Budgets and Year count it once, against its single amount", () => {
        const all = calculateAllBudgetsSpending({ ...base, asOf: new Date(2026, 10, 16) });
        const year = calculateYearBudgetSpending({ ...base, month: month(2026, 1) });

        for (const summary of [all, year]) {
            expect(lineOf(summary, "trip")).toEqual({
                start: "2026-03-10",
                end: "2026-04-20",
                count: 1,
                budget: 5000,
                actual: 500,
            });
        }
    });
});

describe("partial first and last months (MONTHLY, no proration)", () => {
    const budget = makeBudget({
        id: "m",
        startDate: "2026-08-20",
        endDate: "2026-10-10",
    });

    const transactions = [
        expense("2026-08-01", 100), // before the start date, same month
        expense("2026-10-31", 200), // after the end date, same month
        expense("2026-11-01", 300), // after the last month
    ];

    const base = { budgets: [budget], transactions, currencyId: INR };

    it("the first and last months are full periods with the full amount", () => {
        expect(
            lineOf(calculateBudgetSpending({ ...base, month: month(2026, 8) }), "m")
        ).toEqual({ start: "2026-08-01", end: "2026-08-31", count: 1, budget: 10000, actual: 100 });

        expect(
            lineOf(calculateBudgetSpending({ ...base, month: month(2026, 10) }), "m")
        ).toEqual({ start: "2026-10-01", end: "2026-10-31", count: 1, budget: 10000, actual: 200 });

        const nov = calculateBudgetSpending({ ...base, month: month(2026, 11) });

        expect(nov.lines).toHaveLength(0);
        expect(totals(nov).unbudgeted).toBe(300);
    });

    it("All Budgets covers August - October: three full months", () => {
        expect(
            lineOf(calculateAllBudgetsSpending({ ...base, asOf: new Date(2026, 10, 16) }), "m")
        ).toEqual({ start: "2026-08-01", end: "2026-10-31", count: 3, budget: 30000, actual: 300 });
    });
});

describe("QUARTERLY with an end date inside a quarter", () => {
    const budget = makeBudget({
        id: "q",
        periodType: "QUARTERLY",
        amount: 9000,
        startDate: "2026-01-15",
        endDate: "2026-05-10",
    });

    const transactions = [expense("2026-06-30", 700), expense("2026-07-01", 800)];
    const base = { budgets: [budget], transactions, currencyId: INR };

    it("June still shows the whole April - June quarter; July shows nothing", () => {
        expect(
            lineOf(calculateBudgetSpending({ ...base, month: month(2026, 6) }), "q")
        ).toEqual({ start: "2026-04-01", end: "2026-06-30", count: 1, budget: 9000, actual: 700 });

        expect(calculateBudgetSpending({ ...base, month: month(2026, 7) }).lines).toHaveLength(0);
    });

    it("All Budgets: two quarters", () => {
        expect(
            lineOf(calculateAllBudgetsSpending({ ...base, asOf: new Date(2026, 10, 16) }), "q")
        ).toEqual({ start: "2026-01-01", end: "2026-06-30", count: 2, budget: 18000, actual: 700 });
    });
});

describe("totals never count one expense twice", () => {
    it("two budgets covering the same category and date count the expense once", () => {
        // Duplicates are rejected by BudgetService, but old data may hold
        // them; the totals must still count each expense once.
        const summary = calculateBudgetSpending({
            budgets: [
                makeBudget({ id: "monthly", amount: 1000 }),
                makeBudget({ id: "quarterly", periodType: "QUARTERLY", amount: 3000 }),
            ],
            transactions: [expense("2026-02-10", 600)],
            currencyId: INR,
            month: month(2026, 2),
        });

        expect(lineOf(summary, "monthly").actual).toBe(600);
        expect(lineOf(summary, "quarterly").actual).toBe(600);
        expect(totals(summary)).toEqual({
            totalBudget: 4000,
            budgetedActual: 600,
            totalExpense: 600,
            unbudgeted: 0,
        });
    });
});

describe("inactive QUARTERLY budgets use the same whole periods (A2 + A3)", () => {
    it("is listed with its whole quarter and excluded from totals", () => {
        const summary = calculateBudgetSpending({
            budgets: [
                makeBudget({ id: "q", periodType: "QUARTERLY", amount: 3000, isActive: false }),
            ],
            transactions: [expense("2026-01-10", 100), expense("2026-03-10", 200)],
            currencyId: INR,
            month: month(2026, 3),
        });

        expect(summary.lines).toHaveLength(0);
        expect(lineOf(summary, "q")).toEqual({
            start: "2026-01-01",
            end: "2026-03-31",
            count: 1,
            budget: 3000,
            actual: 300,
        });
        expect(totals(summary)).toEqual({
            totalBudget: 0,
            budgetedActual: 0,
            totalExpense: 200,
            unbudgeted: 200,
        });
    });
});

// =====================================================================
// Duplicate detection and the row caption
// =====================================================================

describe("duplicate detection uses whole-period coverage", () => {
    it("a monthly budget starting in the last, partly-ended quarter of a quarterly one conflicts", () => {
        const quarterly = { startDate: "2026-01-15", endDate: "2026-05-10", periodType: "QUARTERLY" };
        const monthlyFromJune = { startDate: "2026-06-01", endDate: null, periodType: "MONTHLY" };

        expect(budgetMonthRangesOverlap(quarterly, monthlyFromJune)).toBe(true);
        expect(
            budgetMonthRangesOverlap({ ...quarterly, periodType: "MONTHLY" }, monthlyFromJune)
        ).toBe(false);
    });

    it("findConflictingBudget reports it", () => {
        const existing = makeBudget({
            id: "q",
            name: "Quarterly food",
            periodType: "QUARTERLY",
            startDate: "2026-01-15",
            endDate: "2026-05-10",
        });

        expect(
            findConflictingBudget(
                {
                    categoryId: "cat-food",
                    currencyId: INR,
                    businessEntityId: null,
                    startDate: "2026-06-01",
                    endDate: null,
                    periodType: "MONTHLY",
                },
                [existing]
            )?.id
        ).toBe("q");
    });
});

describe("row period caption", () => {
    const format = (value: Date) =>
        `${String(value.getDate()).padStart(2, "0")}/${String(value.getMonth() + 1).padStart(2, "0")}/${value.getFullYear()}`;

    const rowFor = (budget: Budget, summary: BudgetSpendingSummary) =>
        buildBudgetReportRows(summary, new Map([["cat-food", "Food"]]), { includeInactive: true }).find(
            row => row.budgetId === budget.id
        )!;

    it("shows the whole period's dates for QUARTERLY / YEARLY / CUSTOM and nothing for MONTHLY", () => {
        const quarterly = makeBudget({ id: "q", periodType: "QUARTERLY", startDate: "2026-02-01" });
        const monthly = makeBudget({ id: "m", categoryId: "cat-other" });
        const yearly = makeBudget({ id: "y", categoryId: "cat-y", periodType: "YEARLY", startDate: "2026-04-01" });
        const custom = makeBudget({
            id: "c",
            categoryId: "cat-c",
            periodType: "CUSTOM",
            startDate: "2026-11-05",
            endDate: "2026-11-25",
        });

        const nov = calculateBudgetSpending({
            budgets: [quarterly, monthly, yearly, custom],
            transactions: [],
            currencyId: INR,
            month: month(2026, 11),
        });

        expect(describeBudgetRowPeriod(rowFor(quarterly, nov), format)).toBe(
            "Quarterly · 01/11/2026 – 31/01/2027"
        );
        expect(describeBudgetRowPeriod(rowFor(monthly, nov), format)).toBeNull();
        expect(describeBudgetRowPeriod(rowFor(custom, nov), format)).toBe(
            "Custom · 05/11/2026 – 25/11/2026"
        );

        const year2027 = calculateYearBudgetSpending({
            budgets: [yearly],
            transactions: [],
            currencyId: INR,
            month: month(2027, 1),
        });

        expect(describeBudgetRowPeriod(rowFor(yearly, year2027), format)).toBe(
            "Yearly · 01/04/2026 – 31/03/2028 (2 years)"
        );
    });
});
