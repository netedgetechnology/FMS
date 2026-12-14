import { describe, expect, it } from "vitest";

import {
    calculateBudgetSpendingForView,
    type BudgetLedgerEntry,
} from "@/modules/budgets/services";
import type { Budget } from "@/modules/budgets/types";

import { computeDashboardBudgetOverview } from "./DashboardService";

// ---------------------------------------------------------------------
// Phase A2 - the Dashboard budget card is an ACTIVE-budget overview:
// inactive budgets never enter its totals, rows or currency scope, while
// the Budgets page still lists them (marked Inactive).
// ---------------------------------------------------------------------

const MONTH = new Date(2026, 8, 15);
const INR = "cur-inr";
const USD = "cur-usd";

const currencies = [
    { id: INR, code: "INR", isDefault: true },
    { id: USD, code: "USD", isDefault: false },
];

const categoryNameById = new Map([
    ["cat-food", "Food"],
    ["cat-travel", "Travel"],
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

function expense(overrides: Partial<BudgetLedgerEntry> = {}): BudgetLedgerEntry {
    return {
        type: "expense",
        amount: 1000,
        transactionDate: "2026-09-10",
        categoryId: "cat-food",
        ...overrides,
    };
}

const transactions = [
    expense({ amount: 1000 }),
    expense({ categoryId: "cat-travel", amount: 400 }),
];

function overview(budgets: Budget[]) {
    return computeDashboardBudgetOverview({
        budgets,
        transactions,
        currencies,
        categoryNameById,
        month: MONTH,
        appDefaultCurrencyCode: "INR",
    });
}

describe("Phase A2 - Dashboard excludes inactive budgets", () => {
    it("totals and rows are the active budgets' only", () => {
        const result = overview([
            makeBudget(),
            makeBudget({ id: "travel", categoryId: "cat-travel", amount: 3000, isActive: false }),
        ]);

        expect(result.totalBudget).toBe(10000);
        expect(result.actualSpending).toBe(1000);
        expect(result.remaining).toBe(9000);
        expect(result.unbudgetedSpending).toBe(400);
        expect(result.categories.map(row => row.budgetId)).toEqual(["food"]);
    });

    it("deactivating a budget gives the same card as never having it", () => {
        expect(
            overview([makeBudget(), makeBudget({ id: "travel", categoryId: "cat-travel", isActive: false })])
        ).toEqual(overview([makeBudget()]));
    });

    it("only inactive budgets: the card is exactly the no-budget card (default currency, zero budget, spending still shown)", () => {
        const result = overview([makeBudget({ isActive: false })]);

        expect(result).toEqual(overview([]));
        expect(result.currencyCode).toBe("INR");
        expect(result.categories).toEqual([]);
        expect(result.totalBudget).toBe(0);
        expect(result.unbudgetedSpending).toBe(1400);
    });

    it("a currency whose budgets are all inactive does not set hasOtherCurrencies", () => {
        const result = overview([
            makeBudget(),
            makeBudget({ id: "usd", currencyId: USD, isActive: false }),
        ]);

        expect(result.currencyCode).toBe("INR");
        expect(result.hasOtherCurrencies).toBe(false);
    });

    it("an inactive budget in the default currency does not decide the scope", () => {
        const result = overview([
            makeBudget({ isActive: false }),
            makeBudget({ id: "usd", currencyId: USD, amount: 50 }),
        ]);

        expect(result.currencyCode).toBe("USD");
        expect(result.hasOtherCurrencies).toBe(false);
    });

    it("the Budgets page still lists the inactive budget for the same month, outside the matching totals", () => {
        const budgets = [
            makeBudget(),
            makeBudget({ id: "travel", categoryId: "cat-travel", amount: 3000, isActive: false }),
        ];
        const page = calculateBudgetSpendingForView({
            viewMode: "month",
            budgets,
            transactions,
            month: MONTH,
            currencyId: INR,
        });
        const card = overview(budgets);

        expect(page.inactiveLines.map(line => [line.budgetId, line.actualAmount])).toEqual([["travel", 400]]);
        expect(card.totalBudget).toBe(page.totalBudgetAmount);
        expect(card.actualSpending).toBe(page.budgetedActual);
        expect(card.unbudgetedSpending).toBe(page.unbudgetedSpending);
    });
});
