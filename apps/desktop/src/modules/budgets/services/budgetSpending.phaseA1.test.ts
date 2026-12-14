import { describe, expect, it } from "vitest";

import type { Budget } from "../types";

import {
    currencyFractionDigits,
    DEFAULT_CURRENCY_FRACTION_DIGITS,
    fromMinorUnits,
    roundToCurrency,
    toMinorUnits,
} from "./budgetMoney";
import {
    budgetAppliesToMonth,
    budgetAppliesToMonthRange,
    toLedgerDate,
} from "./budgetPeriod";
import {
    buildAccountCurrencyMap,
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateBudgetSpendingForView,
    calculateMonthRangeBudgetSpending,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
    type BudgetSpendingSummary,
} from "./budgetSpending";

// ---------------------------------------------------------------------
// Phase A1 - calculation engine corrections: regression tests for
//  D1 (multi-month allocation), D3 (currency via the linked account),
//  D8 (currency-precision arithmetic) and date boundaries.
// ---------------------------------------------------------------------

const INR = "cur-inr";
const USD = "cur-usd";
const JPY = "cur-jpy";

const INR_BANK = "acc-inr-bank";
const INR_CARD = "acc-inr-card";
const USD_BANK = "acc-usd-bank";

const accountCurrencyById = buildAccountCurrencyMap([
    { id: INR_BANK, currencyId: INR },
    { id: INR_CARD, currencyId: INR },
    { id: USD_BANK, currencyId: USD },
]);

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food",
        name: "Food",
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
    overrides: Partial<BudgetLedgerEntry> = {}
): BudgetLedgerEntry {
    return {
        type: "expense",
        amount: 1000,
        transactionDate: "2026-03-15",
        categoryId: "cat-food",
        accountId: INR_BANK,
        ...overrides,
    };
}

/** One 5,000 expense on the 15th of each month from January. */
function monthlySpend(
    months: number,
    year = 2026,
    amount = 5000
): BudgetLedgerEntry[] {
    return Array.from({ length: months }, (_, index) =>
        expense({
            amount,
            transactionDate: `${year}-${String(index + 1).padStart(2, "0")}-15`,
        })
    );
}

function lineOf(summary: BudgetSpendingSummary, budgetId: string) {
    const line = summary.lines.find(item => item.budgetId === budgetId);

    if (!line) {
        throw new Error(`No line for ${budgetId}`);
    }

    return line;
}

// =====================================================================
// D1 - multi-month allocation
// =====================================================================

describe("Phase A1 D1 - Year view allocates a MONTHLY budget per month", () => {
    it("a 10,000 monthly budget over 12 months of 5,000 is 120,000 vs 60,000 - 50%, not 600% over", () => {
        const summary = calculateYearBudgetSpending({
            budgets: [makeBudget()],
            transactions: monthlySpend(12),
            month: new Date(2026, 5, 1),
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(line.periodAmount).toBe(10000);
        expect(line.periodCount).toBe(12);
        expect(line.budgetAmount).toBe(120000);
        expect(line.actualAmount).toBe(60000);
        expect(line.remainingAmount).toBe(60000);
        expect(line.percentageUsed).toBe(50);
        expect(line.overBudget).toBe(false);
        expect(line.thresholdState).toBe("ok");
        expect(summary.totalBudgetAmount).toBe(120000);
        expect(summary.totalOverBudget).toBe(false);
    });

    it("a budget starting mid-year (15 July, open-ended) is allocated for July - December only", () => {
        const summary = calculateYearBudgetSpending({
            budgets: [makeBudget({ startDate: "2026-07-15" })],
            transactions: monthlySpend(12),
            month: new Date(2026, 0, 1),
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(line.periodCount).toBe(6);
        expect(line.budgetAmount).toBe(60000);
        // July 15 is inside July, the budget's first month (Month-view rule).
        expect(line.actualAmount).toBe(30000);
    });

    it("a budget ending mid-month (10 March) is allocated through March", () => {
        const summary = calculateYearBudgetSpending({
            budgets: [makeBudget({ startDate: "2026-01-20", endDate: "2026-03-10" })],
            transactions: monthlySpend(12),
            month: new Date(2026, 0, 1),
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(line.periodCount).toBe(3);
        expect(line.budgetAmount).toBe(30000);
        expect(line.actualAmount).toBe(15000);
    });

    it("an overall (no category) MONTHLY budget is allocated the same way and stays out of the category totals", () => {
        const summary = calculateYearBudgetSpending({
            budgets: [
                makeBudget(),
                makeBudget({ id: "overall", categoryId: null, amount: 20000 }),
            ],
            transactions: [
                ...monthlySpend(12),
                expense({ categoryId: "cat-rent", amount: 700, transactionDate: "2026-04-02" }),
            ],
            month: new Date(2026, 0, 1),
            currencyId: INR,
        });

        expect(lineOf(summary, "overall").budgetAmount).toBe(240000);
        expect(lineOf(summary, "overall").actualAmount).toBe(60700);
        expect(summary.totalBudgetAmount).toBe(120000);
        expect(summary.budgetedActual).toBe(60000);
        expect(summary.unbudgetedSpending).toBe(700);
    });
});

describe("Phase A1 D1 - Range view", () => {
    it("a cross-year range November -> February allocates 4 months", () => {
        const summary = calculateMonthRangeBudgetSpending({
            budgets: [makeBudget({ startDate: "2026-06-01" })],
            transactions: [
                expense({ transactionDate: "2026-10-31", amount: 999 }),
                expense({ transactionDate: "2026-11-01", amount: 100 }),
                expense({ transactionDate: "2027-02-28", amount: 200 }),
                expense({ transactionDate: "2027-03-01", amount: 999 }),
            ],
            range: { start: new Date(2026, 10, 1), end: new Date(2027, 1, 1) },
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(summary.monthStart).toBe("2026-11-01");
        expect(summary.monthEnd).toBe("2027-02-28");
        expect(line.periodCount).toBe(4);
        expect(line.budgetAmount).toBe(40000);
        expect(line.actualAmount).toBe(300);
    });

    it("a budget covering only part of the range is allocated only for its months inside it", () => {
        const summary = calculateMonthRangeBudgetSpending({
            budgets: [makeBudget({ startDate: "2026-02-10", endDate: "2026-04-05" })],
            transactions: monthlySpend(6),
            range: { start: new Date(2026, 0, 1), end: new Date(2026, 5, 1) },
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(line.periodCount).toBe(3);
        expect(line.budgetAmount).toBe(30000);
        expect(line.actualAmount).toBe(15000);
        // The ledger still covers the whole span.
        expect(summary.totalExpense).toBe(30000);
        expect(summary.unbudgetedSpending).toBe(15000);
    });

    it("every multi-month line equals the sum of its Month-view lines", () => {
        const budgets = [
            makeBudget({ startDate: "2026-02-17", endDate: "2026-09-03", amount: 3333.33 }),
            makeBudget({ id: "travel", categoryId: "cat-travel", startDate: "2026-05-31", amount: 1250.5 }),
            makeBudget({ id: "overall", categoryId: null, startDate: "2025-11-30", amount: 9999.99 }),
        ];
        const transactions = [
            ...monthlySpend(12, 2026, 1234.56),
            ...Array.from({ length: 12 }, (_, index) =>
                expense({
                    categoryId: "cat-travel",
                    amount: 77.77,
                    transactionDate: `2026-${String(index + 1).padStart(2, "0")}-28`,
                })
            ),
        ];

        const year = calculateYearBudgetSpending({
            budgets,
            transactions,
            month: new Date(2026, 0, 1),
            currencyId: INR,
        });

        for (const budget of budgets) {
            let budgetMinor = 0;
            let actualMinor = 0;

            for (let month = 0; month < 12; month += 1) {
                const single = calculateBudgetSpending({
                    budgets,
                    transactions,
                    month: new Date(2026, month, 1),
                    currencyId: INR,
                }).lines.find(line => line.budgetId === budget.id);

                if (single) {
                    budgetMinor += toMinorUnits(single.budgetAmount, 2);
                    actualMinor += toMinorUnits(single.actualAmount, 2);
                }
            }

            const line = lineOf(year, budget.id);

            expect(toMinorUnits(line.budgetAmount, 2)).toBe(budgetMinor);
            expect(toMinorUnits(line.actualAmount, 2)).toBe(actualMinor);
        }
    });

    it("a one-month range still equals the Month view exactly", () => {
        const input = {
            budgets: [makeBudget({ startDate: "2026-03-20" })],
            transactions: monthlySpend(6),
            currencyId: INR,
        };

        const range = calculateMonthRangeBudgetSpending({
            ...input,
            range: { start: new Date(2026, 2, 1), end: new Date(2026, 2, 1) },
        });
        const month = calculateBudgetSpending({
            ...input,
            month: new Date(2026, 2, 1),
        });

        expect(range).toEqual(month);
    });
});

describe("Phase A1 D1 - All Budgets view", () => {
    it("an open-ended MONTHLY budget is allocated for each month up to today, not once", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [makeBudget()],
            transactions: monthlySpend(3),
            asOf: new Date(2026, 2, 20),
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(line.periodCount).toBe(3);
        expect(line.budgetAmount).toBe(30000);
        expect(line.actualAmount).toBe(15000);
        expect(line.percentageUsed).toBe(50);
        expect(line.overBudget).toBe(false);
    });

    it("stops at today: a future-dated expense is left out and does not extend the periods (Phase A3 cutoff)", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [makeBudget()],
            transactions: [
                ...monthlySpend(3),
                expense({ transactionDate: "2026-05-02", amount: 100 }),
            ],
            asOf: new Date(2026, 2, 20),
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        // Before the Phase A3 cutoff this ran to May (5 months, 15,100).
        expect(line.periodCount).toBe(3);
        expect(line.budgetAmount).toBe(30000);
        expect(line.actualAmount).toBe(15000);
        expect(summary.totalExpense).toBe(15000);
        expect(summary.unbudgetedSpending).toBe(0);
    });

    it("a budget starting after today is allocated its first month only", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [makeBudget({ startDate: "2026-12-05" })],
            transactions: [],
            asOf: new Date(2026, 2, 20),
            currencyId: INR,
        });

        expect(lineOf(summary, "food").periodCount).toBe(1);
        expect(lineOf(summary, "food").budgetAmount).toBe(10000);
    });

    it("a closed MONTHLY budget with mid-month bounds is allocated for every month it touches", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [makeBudget({ startDate: "2026-01-20", endDate: "2026-03-10" })],
            transactions: [
                expense({ transactionDate: "2025-12-31", amount: 1 }),
                expense({ transactionDate: "2026-01-05", amount: 10 }),
                expense({ transactionDate: "2026-03-25", amount: 100 }),
                expense({ transactionDate: "2026-04-01", amount: 1000 }),
            ],
            asOf: new Date(2026, 10, 14),
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(line.periodCount).toBe(3);
        expect(line.budgetAmount).toBe(30000);
        expect(line.actualAmount).toBe(110);
        // Phase A3 (approved decision 7): the ledger runs from the
        // budget's first month (January) onwards, so April's 1,000 -
        // after the budget ended - is unbudgeted spending, no longer
        // left out. December 2025 is before any budget, still out.
        expect(summary.totalExpense).toBe(1110);
        expect(summary.unbudgetedSpending).toBe(1000);
    });

    it("QUARTERLY / YEARLY / CUSTOM budgets keep their single amount over their own exact range (D4 is a later phase)", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [
                makeBudget({ id: "trip", periodType: "CUSTOM", startDate: "2026-09-15", endDate: "2026-10-20", amount: 40000 }),
                makeBudget({ id: "annual", categoryId: "cat-insurance", periodType: "YEARLY", amount: 120000 }),
            ],
            transactions: [
                expense({ transactionDate: "2026-09-14", amount: 1 }),
                expense({ transactionDate: "2026-09-15", amount: 10 }),
                expense({ transactionDate: "2026-10-20", amount: 100 }),
                expense({ transactionDate: "2026-10-21", amount: 1000 }),
                expense({ categoryId: "cat-insurance", transactionDate: "2026-06-01", amount: 30000 }),
            ],
            asOf: new Date(2026, 10, 14),
            currencyId: INR,
        });

        expect(lineOf(summary, "trip")).toMatchObject({
            periodCount: 1,
            budgetAmount: 40000,
            actualAmount: 110,
        });
        expect(lineOf(summary, "annual")).toMatchObject({
            periodCount: 1,
            budgetAmount: 120000,
            actualAmount: 30000,
        });
    });

    it("two overlapping MONTHLY budgets for one category never double-count spend", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [
                makeBudget({ id: "a", startDate: "2026-01-01", endDate: "2026-02-28", amount: 1000 }),
                makeBudget({ id: "b", startDate: "2026-02-01", endDate: "2026-03-31", amount: 2000 }),
            ],
            transactions: monthlySpend(3, 2026, 100),
            asOf: new Date(2026, 10, 14),
            currencyId: INR,
        });

        expect(summary.lines.map(line => line.actualAmount)).toEqual([200, 200]);
        expect(summary.totalBudgetAmount).toBe(6000);
        expect(summary.budgetedActual).toBe(300);
    });

    it("calculateBudgetSpendingForView forwards asOf to the All Budgets view", () => {
        const summary = calculateBudgetSpendingForView({
            viewMode: "all",
            budgets: [makeBudget()],
            transactions: [],
            month: new Date(2030, 0, 1),
            asOf: new Date(2026, 3, 1),
            currencyId: INR,
        });

        expect(lineOf(summary, "food").periodCount).toBe(4);
    });
});

// =====================================================================
// D3 - currency through the linked account
// =====================================================================

describe("Phase A1 D3 - transactions count only in their account's currency", () => {
    const budgets = [
        makeBudget(),
        makeBudget({ id: "food-usd", currencyId: USD, amount: 200 }),
    ];
    const transactions = [
        expense({ accountId: INR_BANK, amount: 1000 }),
        expense({ accountId: INR_CARD, amount: 500 }),
        expense({ accountId: USD_BANK, amount: 40 }),
    ];

    for (const viewMode of ["month", "year", "range", "all"] as const) {
        it(`${viewMode} view: a USD-account expense is excluded from INR and counted in USD`, () => {
            const base = {
                viewMode,
                budgets,
                transactions,
                month: new Date(2026, 2, 1),
                asOf: new Date(2026, 2, 20),
                accountCurrencyById,
            };

            const inr = calculateBudgetSpendingForView({ ...base, currencyId: INR });
            const usd = calculateBudgetSpendingForView({ ...base, currencyId: USD });

            expect(lineOf(inr, "food").actualAmount).toBe(1500);
            expect(inr.totalExpense).toBe(1500);
            expect(lineOf(usd, "food-usd").actualAmount).toBe(40);
            expect(usd.totalExpense).toBe(40);
        });
    }

    it("a row whose account is unknown (or missing) has no verifiable currency and is left out", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget()],
            transactions: [
                expense({ amount: 1000 }),
                expense({ accountId: "acc-missing", amount: 70 }),
                expense({ accountId: undefined, amount: 7 }),
            ],
            month: new Date(2026, 2, 1),
            currencyId: INR,
            accountCurrencyById,
        });

        expect(summary.totalExpense).toBe(1000);
    });

    it("without an account currency map every row is still taken at face value (unchanged for other callers)", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget()],
            transactions,
            month: new Date(2026, 2, 1),
            currencyId: INR,
        });

        expect(summary.totalExpense).toBe(1540);
    });

    it("buildAccountCurrencyMap skips accounts with no currency", () => {
        const map = buildAccountCurrencyMap([
            { id: "a", currencyId: INR },
            { id: "b", currencyId: null },
            { id: "c", currencyId: "" },
        ]);

        expect([...map.entries()]).toEqual([["a", INR]]);
    });
});

// =====================================================================
// D8 - currency-precision arithmetic
// =====================================================================

describe("Phase A1 D8 - budgetMoney helpers", () => {
    it("currencyFractionDigits uses the ISO 4217 minor units of the code", () => {
        expect(currencyFractionDigits("INR")).toBe(2);
        expect(currencyFractionDigits("USD")).toBe(2);
        expect(currencyFractionDigits("JPY")).toBe(0);
        expect(currencyFractionDigits("KWD")).toBe(3);
    });

    it("currencyFractionDigits falls back to 2 for a missing or invalid code", () => {
        expect(DEFAULT_CURRENCY_FRACTION_DIGITS).toBe(2);
        expect(currencyFractionDigits(undefined)).toBe(2);
        expect(currencyFractionDigits(null)).toBe(2);
        expect(currencyFractionDigits("")).toBe(2);
        expect(currencyFractionDigits("not a code")).toBe(2);
    });

    it("toMinorUnits rounds half away from zero on the decimal value entered", () => {
        expect(toMinorUnits(1.005, 2)).toBe(101);
        expect(toMinorUnits(0.1 + 0.2, 2)).toBe(30);
        expect(toMinorUnits(-1.005, 2)).toBe(-101);
        expect(toMinorUnits(2.5, 0)).toBe(3);
        expect(toMinorUnits(-2.5, 0)).toBe(-3);
        expect(toMinorUnits(10.0005, 3)).toBe(10001);
        expect(toMinorUnits(123456789.12, 2)).toBe(12345678912);
    });

    it("toMinorUnits treats non-finite input as 0 and never returns -0", () => {
        expect(toMinorUnits(Number.NaN, 2)).toBe(0);
        expect(toMinorUnits("abc", 2)).toBe(0);
        expect(toMinorUnits(Number.POSITIVE_INFINITY, 2)).toBe(0);
        expect(Object.is(toMinorUnits(-0.001, 2), 0)).toBe(true);
    });

    it("fromMinorUnits / roundToCurrency convert back", () => {
        expect(fromMinorUnits(12345, 2)).toBe(123.45);
        expect(fromMinorUnits(500, 0)).toBe(500);
        expect(roundToCurrency(0.1 + 0.2, 2)).toBe(0.3);
        expect(roundToCurrency(99.995, 2)).toBe(100);
    });
});

describe("Phase A1 D8 - the engine compares in minor units", () => {
    it("0.10 + 0.20 against a 0.30 budget is exactly on budget, not over", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ amount: 0.3 })],
            transactions: [expense({ amount: 0.1 }), expense({ amount: 0.2 })],
            month: new Date(2026, 2, 1),
            currencyId: INR,
        });

        const line = lineOf(summary, "food");

        expect(line.actualAmount).toBe(0.3);
        expect(line.remainingAmount).toBe(0);
        expect(line.percentageUsed).toBe(100);
        expect(line.overBudget).toBe(false);
        expect(line.thresholdState).toBe("approaching");
        expect(summary.totalRemaining).toBe(0);
        expect(summary.totalOverBudget).toBe(false);
    });

    it("one minor unit over is over", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ amount: 0.3 })],
            transactions: [expense({ amount: 0.1 }), expense({ amount: 0.21 })],
            month: new Date(2026, 2, 1),
            currencyId: INR,
        });

        expect(lineOf(summary, "food").overBudget).toBe(true);
        expect(lineOf(summary, "food").remainingAmount).toBe(-0.01);
        expect(summary.totalOverBudget).toBe(true);
    });

    it("reaching the alert threshold exactly is 'approaching' (57% of 1.00 is 0.57)", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ amount: 1, alertThreshold: 57 })],
            transactions: [expense({ amount: 0.57 })],
            month: new Date(2026, 2, 1),
            currencyId: INR,
        });

        expect(lineOf(summary, "food").percentageUsed).toBe(57);
        expect(lineOf(summary, "food").thresholdState).toBe("approaching");
    });

    it("sub-minor-unit stored amounts are rounded per transaction to the currency", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ amount: 100 })],
            transactions: [expense({ amount: 10.005 }), expense({ amount: 10.004 })],
            month: new Date(2026, 2, 1),
            currencyId: INR,
        });

        expect(summary.totalExpense).toBe(20.01);
        expect(lineOf(summary, "food").actualAmount).toBe(20.01);
    });

    it("a zero-decimal currency (JPY) rounds to whole yen", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ currencyId: JPY, amount: 1000.4 })],
            transactions: [expense({ amount: 999.6 })],
            month: new Date(2026, 2, 1),
            currencyId: JPY,
            fractionDigits: currencyFractionDigits("JPY"),
        });

        expect(summary.fractionDigits).toBe(0);
        expect(lineOf(summary, "food")).toMatchObject({
            budgetAmount: 1000,
            actualAmount: 1000,
            remainingAmount: 0,
            overBudget: false,
        });
    });

    it("a multi-month allocation of a decimal amount is exact (33.33 x 3 = 99.99)", () => {
        const summary = calculateMonthRangeBudgetSpending({
            budgets: [makeBudget({ amount: 33.33 })],
            transactions: [
                expense({ amount: 33.33, transactionDate: "2026-01-02" }),
                expense({ amount: 33.33, transactionDate: "2026-02-02" }),
                expense({ amount: 33.33, transactionDate: "2026-03-02" }),
            ],
            range: { start: new Date(2026, 0, 1), end: new Date(2026, 2, 1) },
            currencyId: INR,
        });

        expect(lineOf(summary, "food")).toMatchObject({
            budgetAmount: 99.99,
            actualAmount: 99.99,
            remainingAmount: 0,
            percentageUsed: 100,
            overBudget: false,
        });
    });

    it("loan EMI interest is rounded to the currency like any other amount", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ amount: 100 })],
            transactions: [expense({ id: "emi", amount: 5000 })],
            month: new Date(2026, 2, 1),
            currencyId: INR,
            emiInterestByTransactionId: new Map([["emi", 12.345678]]),
        });

        expect(summary.totalExpense).toBe(12.35);
    });
});

// =====================================================================
// Date boundaries
// =====================================================================

describe("Phase A1 - date boundaries with timestamps", () => {
    it("toLedgerDate keeps the recorded calendar date of ISO values and leaves others alone", () => {
        expect(toLedgerDate("2026-03-31")).toBe("2026-03-31");
        expect(toLedgerDate("2026-03-31T23:59:59.999Z")).toBe("2026-03-31");
        expect(toLedgerDate("2026-03-31 10:00:00")).toBe("2026-03-31");
        expect(toLedgerDate("31/03/2026")).toBe("31/03/2026");
    });

    it("a timestamp on the last day of the month is inside the month; the next day's is not", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget()],
            transactions: [
                expense({ transactionDate: "2026-02-28T23:30:00", amount: 1 }),
                expense({ transactionDate: "2026-03-01T00:00:00", amount: 10 }),
                expense({ transactionDate: "2026-03-31T10:00:00", amount: 100 }),
                expense({ transactionDate: "2026-03-31 23:59:59", amount: 1000 }),
                expense({ transactionDate: "2026-04-01T00:00:00", amount: 10000 }),
            ],
            month: new Date(2026, 2, 1),
            currencyId: INR,
        });

        expect(summary.totalExpense).toBe(1110);
        expect(lineOf(summary, "food").actualAmount).toBe(1110);
    });

    it("a leap-day timestamp is inside February 2028", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget()],
            transactions: [expense({ transactionDate: "2028-02-29T18:00:00.000Z", amount: 5 })],
            month: new Date(2028, 1, 1),
            currencyId: INR,
        });

        expect(summary.monthEnd).toBe("2028-02-29");
        expect(summary.totalExpense).toBe(5);
    });

    it("timestamps on the final day of a Year / Range span are inside it", () => {
        const year = calculateYearBudgetSpending({
            budgets: [makeBudget()],
            transactions: [
                expense({ transactionDate: "2026-12-31T22:00:00", amount: 7 }),
                expense({ transactionDate: "2027-01-01T00:00:01", amount: 70 }),
            ],
            month: new Date(2026, 0, 1),
            currencyId: INR,
        });
        const range = calculateMonthRangeBudgetSpending({
            budgets: [makeBudget()],
            transactions: [expense({ transactionDate: "2026-04-30T12:00:00", amount: 3 })],
            range: { start: new Date(2026, 1, 1), end: new Date(2026, 3, 1) },
            currencyId: INR,
        });

        expect(year.totalExpense).toBe(7);
        expect(range.totalExpense).toBe(3);
    });

    it("a timestamp on a CUSTOM budget's end date is inside it in the All Budgets view", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [makeBudget({ periodType: "CUSTOM", startDate: "2026-03-01", endDate: "2026-03-20" })],
            transactions: [
                expense({ transactionDate: "2026-03-20T21:00:00", amount: 4 }),
                expense({ transactionDate: "2026-03-21T00:00:00", amount: 40 }),
            ],
            asOf: new Date(2026, 10, 14),
            currencyId: INR,
        });

        expect(lineOf(summary, "food").actualAmount).toBe(4);
    });

    it("budget dates carrying a time still apply to their own month", () => {
        const budget = { startDate: "2026-03-31T09:00:00", endDate: "2026-05-01T00:00:00" };

        expect(budgetAppliesToMonth(budget, new Date(2026, 2, 1))).toBe(true);
        expect(budgetAppliesToMonth(budget, new Date(2026, 4, 1))).toBe(true);
        expect(budgetAppliesToMonth(budget, new Date(2026, 5, 1))).toBe(false);
        expect(
            budgetAppliesToMonthRange(budget, {
                start: new Date(2026, 0, 1),
                end: new Date(2026, 2, 1),
            })
        ).toBe(true);

        const summary = calculateBudgetSpending({
            budgets: [makeBudget(budget)],
            transactions: [expense({ transactionDate: "2026-03-31", amount: 9 })],
            month: new Date(2026, 2, 1),
            currencyId: INR,
        });

        expect(lineOf(summary, "food").actualAmount).toBe(9);
    });
});
