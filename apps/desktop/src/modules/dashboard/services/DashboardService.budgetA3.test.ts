import { describe, expect, it } from "vitest";

import {
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    buildCategoryParentMap,
    calculateBudgetSpendingForView,
    type BudgetLedgerEntry,
} from "@/modules/budgets/services";
import type { Budget } from "@/modules/budgets/types";

import { computeDashboardBudgetOverview } from "./DashboardService";

// ---------------------------------------------------------------------
// Phase A3 - the Dashboard budget card applies the same period (D4) and
// business-entity (D5) rules as the Budgets page Month view.
// ---------------------------------------------------------------------

const NOV = new Date(2026, 10, 15);
const INR = "cur-inr";

const currencies = [{ id: INR, code: "INR", isDefault: true }];
const categoryNameById = new Map([["cat-food", "Food"]]);

const accounts = [
    { id: "acc-personal", currencyId: INR, businessEntityId: null },
    { id: "acc-netedge", currencyId: INR, businessEntityId: "ent-netedge" },
];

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

const expense = (accountId: string, amount: number, transactionDate: string): BudgetLedgerEntry => ({
    type: "expense",
    amount,
    transactionDate,
    categoryId: "cat-food",
    accountId,
});

const budgets = [
    makeBudget({ id: "personal-q", periodType: "QUARTERLY", amount: 30000, startDate: "2026-02-01" }),
    makeBudget({ id: "netedge-m", businessEntityId: "ent-netedge", amount: 5000 }),
];

const transactions = [
    expense("acc-personal", 1000, "2026-12-20"), // same quarter, later month
    expense("acc-personal", 2000, "2026-11-05"),
    expense("acc-netedge", 700, "2026-11-06"),
];

const maps = {
    accountCurrencyById: buildAccountCurrencyMap(accounts),
    accountEntityById: buildAccountEntityMap(accounts),
};

describe("Phase A3 - Dashboard budget card", () => {
    const card = computeDashboardBudgetOverview({
        budgets,
        transactions,
        currencies,
        categoryNameById,
        month: NOV,
        appDefaultCurrencyCode: "INR",
        ...maps,
    });

    it("shows the whole quarter and scopes each budget to its entity", () => {
        expect(card.totalBudget).toBe(35000);
        expect(card.actualSpending).toBe(3700);
        expect(card.unbudgetedSpending).toBe(0);
        expect(card.categories.map(row => [row.budgetId, row.actualAmount])).toEqual([
            ["personal-q", 3000],
            ["netedge-m", 700],
        ]);
    });

    it("matches the Budgets page Month view", () => {
        const page = calculateBudgetSpendingForView({
            viewMode: "month",
            budgets,
            transactions,
            month: NOV,
            currencyId: INR,
            ...maps,
        });

        expect([card.totalBudget, card.actualSpending, card.remaining, card.unbudgetedSpending]).toEqual([
            page.totalBudgetAmount,
            page.budgetedActual,
            page.totalRemaining,
            page.unbudgetedSpending,
        ]);
    });
});

describe("Phase A3 (D6) - Dashboard budget card counts subcategories like the Budgets page", () => {
    it("a parent budget that includes subcategories shows the same actual on the card and the page", () => {
        const parentBudget = [makeBudget({ id: "food-all", includeChildCategories: true })];
        const ledger: BudgetLedgerEntry[] = [
            expense("acc-personal", 100, "2026-11-05"),
            { ...expense("acc-personal", 40, "2026-11-06"), categoryId: "cat-snacks" },
        ];
        const categoryParentById = buildCategoryParentMap([
            { id: "cat-food", parentId: null },
            { id: "cat-snacks", parentId: "cat-food" },
        ]);

        const withHierarchy = computeDashboardBudgetOverview({
            budgets: parentBudget,
            transactions: ledger,
            currencies,
            categoryNameById,
            month: NOV,
            appDefaultCurrencyCode: "INR",
            ...maps,
            categoryParentById,
        });
        const page = calculateBudgetSpendingForView({
            viewMode: "month",
            budgets: parentBudget,
            transactions: ledger,
            month: NOV,
            currencyId: INR,
            ...maps,
            categoryParentById,
        });

        expect(withHierarchy.actualSpending).toBe(140);
        expect(withHierarchy.actualSpending).toBe(page.budgetedActual);
        expect(withHierarchy.unbudgetedSpending).toBe(0);
    });
});
