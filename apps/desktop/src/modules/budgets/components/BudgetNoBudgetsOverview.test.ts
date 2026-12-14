import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import type { Budget } from "../types";
import {
    calculateBudgetSpendingForView,
    resolveSpendingViewSelection,
    transactionSpendingRange,
    type BudgetLedgerEntry,
    type BudgetMonthRange,
    type BudgetViewMode,
} from "../services";

import {
    BudgetNoBudgetsOverview,
    formatSpendingPeriodLabel,
} from "./BudgetNoBudgetsOverview";

// Option B - the no-budget state. The spending summary must show the
// engine's own figures (no recalculation), All Budgets must agree with the
// Year views when there are no budgets, and the existing Budget vs Actual
// measurement must be untouched as soon as any budget exists.

const TODAY = new Date(2026, 10, 24);

function tx(
    id: string,
    date: string,
    amount: number,
    categoryId: string | null,
    type: BudgetLedgerEntry["type"] = "expense"
): BudgetLedgerEntry {
    return {
        id,
        accountId: "acc",
        categoryId,
        type,
        amount,
        transactionDate: date,
        status: "CLEARED",
    } as BudgetLedgerEntry;
}

const LEDGER: BudgetLedgerEntry[] = [
    tx("a", "2025-01-12", 1000, null),
    tx("b", "2025-06-03", 2500.5, "food"),
    tx("c", "2025-12-31", 300, null),
    tx("d", "2026-02-17", 4000, "rent"),
    tx("e", "2026-02-17", 4000, null, "income"),
    tx("f", "2026-11-05", 750.25, null),
    tx("g", "2026-03-01", 900, "own", "transfer"),
    tx("h", "2026-03-02", 600, "cc-payment"),
];

const ENGINE_CONTEXT = {
    transactions: LEDGER,
    currencyId: "INR",
    fractionDigits: 2,
    transferCategoryIds: new Set(["cc-payment"]),
};

function budget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "b1",
        name: "Food",
        categoryId: "food",
        businessEntityId: null,
        currencyId: "INR",
        amount: 5000,
        periodType: "MONTHLY",
        startDate: "2025-01-01",
        endDate: null,
        alertThreshold: 80,
        isActive: true,
        includeChildCategories: false,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    } as Budget;
}

function measure(
    budgets: Budget[],
    viewMode: BudgetViewMode,
    month: Date,
    range: BudgetMonthRange | null
) {
    const view = resolveSpendingViewSelection(
        budgets.length > 0,
        viewMode,
        range,
        LEDGER,
        TODAY
    );

    return calculateBudgetSpendingForView({
        ...ENGINE_CONTEXT,
        budgets,
        month,
        viewMode: view.viewMode,
        range: view.range,
        asOf: TODAY,
    });
}

describe("resolveSpendingViewSelection", () => {
    const range = {
        start: new Date(2026, 0, 1),
        end: new Date(2026, 2, 1),
    };

    it.each<BudgetViewMode>(["all", "year", "month", "range"])(
        "keeps the page's own %s view when any budget exists",
        viewMode => {
            expect(
                resolveSpendingViewSelection(
                    true,
                    viewMode,
                    range,
                    LEDGER,
                    TODAY
                )
            ).toEqual({ viewMode, range });
        }
    );

    it.each<BudgetViewMode>(["year", "month", "range"])(
        "keeps the %s view with no budgets",
        viewMode => {
            expect(
                resolveSpendingViewSelection(
                    false,
                    viewMode,
                    range,
                    LEDGER,
                    TODAY
                )
            ).toEqual({ viewMode, range });
        }
    );

    it("measures every transaction month in All Budgets with no budgets", () => {
        const view = resolveSpendingViewSelection(
            false,
            "all",
            null,
            LEDGER,
            TODAY
        );

        expect(view.viewMode).toBe("range");
        expect(view.range).toEqual({
            start: new Date(2025, 0, 1),
            end: new Date(2026, 10, 1),
        });
    });
});

describe("transactionSpendingRange", () => {
    it("extends to the current month and to later-dated transactions", () => {
        expect(
            transactionSpendingRange(
                [
                    { transactionDate: "2024-03-09T10:00:00Z" },
                    { transactionDate: "2027-01-02" },
                    { transactionDate: "not a date" },
                ],
                TODAY
            )
        ).toEqual({
            start: new Date(2024, 2, 1),
            end: new Date(2027, 0, 1),
        });
    });

    it("is the current month with no transactions", () => {
        expect(transactionSpendingRange([], TODAY)).toEqual({
            start: new Date(2026, 10, 1),
            end: new Date(2026, 10, 1),
        });
    });
});

describe("no-budget spending figures (engine unchanged)", () => {
    it("Year totals are exactly the existing engine's Year totals", () => {
        for (const year of [2025, 2026]) {
            const month = new Date(year, 10, 1);
            const direct = calculateBudgetSpendingForView({
                ...ENGINE_CONTEXT,
                budgets: [],
                month,
                viewMode: "year",
            });

            const shown = measure([], "year", month, null);

            expect(shown.totalExpense).toBe(direct.totalExpense);
            expect(shown.uncategorizedSpending).toBe(
                direct.uncategorizedSpending
            );
        }

        // 2025: 1000 + 2500.50 + 300, of which 1300 uncategorized.
        expect(
            measure([], "year", new Date(2025, 0, 1), null).totalExpense
        ).toBe(3800.5);
        // 2026: rent 4000 + 750.25; income, transfer and the
        // TRANSFER-category payment are not spending.
        expect(
            measure([], "year", new Date(2026, 0, 1), null).totalExpense
        ).toBe(4750.25);
    });

    it("All Budgets equals the sum of the Year views with no budgets", () => {
        const all = measure([], "all", TODAY, null);
        const y2025 = measure([], "year", new Date(2025, 0, 1), null);
        const y2026 = measure([], "year", new Date(2026, 0, 1), null);

        expect(all.totalExpense).toBe(
            y2025.totalExpense + y2026.totalExpense
        );
        expect(all.uncategorizedSpending).toBe(
            y2025.uncategorizedSpending + y2026.uncategorizedSpending
        );
        // The old All Budgets ledger read 0 with no budgets.
        expect(all.totalExpense).toBeGreaterThan(0);
    });

    it("Month and custom range use the selected period", () => {
        expect(
            measure([], "month", new Date(2026, 1, 1), null).totalExpense
        ).toBe(4000);

        const range = {
            start: new Date(2025, 5, 1),
            end: new Date(2026, 1, 1),
        };
        const shown = measure([], "range", TODAY, range);

        expect(shown.totalExpense).toBe(2500.5 + 300 + 4000);
        expect(shown.uncategorizedSpending).toBe(300);
    });

    it("Uncategorized is part of total spending, never added to it", () => {
        const shown = measure([], "year", new Date(2025, 0, 1), null);

        expect(shown.uncategorizedSpending).toBe(1300);
        expect(shown.totalExpense).toBe(3800.5);
        expect(shown.uncategorizedSpending).toBeLessThanOrEqual(
            shown.totalExpense
        );
    });

    it("active and inactive budgets keep the existing measurement", () => {
        for (const budgets of [
            [budget()],
            [budget({ isActive: false })],
        ]) {
            const shown = measure(budgets, "all", TODAY, null);
            const direct = calculateBudgetSpendingForView({
                ...ENGINE_CONTEXT,
                budgets,
                month: TODAY,
                viewMode: "all",
                asOf: TODAY,
            });

            expect(shown).toEqual(direct);
        }
    });
});

describe("formatSpendingPeriodLabel", () => {
    const month = new Date(2026, 10, 1);

    it("names the measured period", () => {
        expect(formatSpendingPeriodLabel("year", month, null, null)).toBe(
            "2026"
        );
        expect(formatSpendingPeriodLabel("month", month, null, null)).toBe(
            "November 2026"
        );
        expect(
            formatSpendingPeriodLabel(
                "range",
                month,
                { start: new Date(2026, 0, 1), end: new Date(2026, 2, 1) },
                null
            )
        ).toBe("Jan 2026 – Mar 2026");
        expect(
            formatSpendingPeriodLabel("all", month, null, {
                start: new Date(2025, 0, 1),
                end: new Date(2026, 10, 1),
            })
        ).toBe("all periods (Jan 2025 – Nov 2026)");
    });
});

describe("BudgetNoBudgetsOverview markup", () => {
    const html = renderToStaticMarkup(
        createElement(BudgetNoBudgetsOverview, {
            scopes: [
                {
                    currencyId: "INR",
                    currencyCode: "INR",
                    totalExpense: 5077198.65,
                    uncategorizedSpending: 1576400.3,
                },
            ],
            showCurrencyHeading: false,
            periodLabel: "2025",
            onCreateBudget: () => {},
        })
    );

    it("shows the empty budget overview with zero figures", () => {
        expect(html).toContain("You haven&#x27;t created any budgets yet.");
        expect(html).toMatch(
            /data-testid="total-budget"[^>]*>₹0\.00</
        );
        expect(html).toMatch(/data-testid="active-budgets"[^>]*>0</);
        expect(html).toContain("Create Your First Budget");
    });

    it("shows no Budget vs Actual figures", () => {
        expect(html).not.toContain("Actual Spending");
        expect(html).not.toContain("Unbudgeted");
        expect(html).not.toContain("Remaining");
        expect(html).not.toContain("% Used");
    });

    it("labels spending as transaction-based and uncategorized as included", () => {
        expect(html).toContain("Transaction spending");
        expect(html).toContain("Independent of budgets");
        expect(html).toContain("Expenses recorded in 2025");
        expect(html).toMatch(
            /data-testid="transaction-total-spending"[^>]*>₹50,77,198\.65</
        );
        expect(html).toMatch(
            /data-testid="transaction-uncategorized-spending"[^>]*>₹15,76,400\.30</
        );
        expect(html).toContain("included in total, not added");
    });
});
