import { describe, expect, it, vi } from "vitest";

import { AccountType } from "@/modules/accounts/types";
import { currentMonth, toISODateString } from "@/core/formatting";
import {
    buildAccountCurrencyMap,
    calculateBudgetSpendingForView,
    currencyFractionDigits,
    resolveBudgetCurrencyScopes,
    selectBudgetsForView,
    type BudgetLedgerEntry,
} from "@/modules/budgets/services";
import type { Budget } from "@/modules/budgets/types";

import {
    computeDashboardBudgetOverview,
    DashboardService,
} from "./DashboardService";

// ---------------------------------------------------------------------
// Phase A1 - the Dashboard budget overview and the Budgets page apply
// the same currency handling (account-currency filter, app default
// currency, currency precision) and therefore report the same numbers.
// ---------------------------------------------------------------------

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: {
        getInstance: () => ({
            select: async () => [],
            execute: async () => undefined,
        }),
    },
}));

const MONTH = new Date(2026, 8, 15);
const INR = "cur-inr";
const USD = "cur-usd";

// The per-currency isDefault column says USD; the app setting says INR.
const currencies = [
    { id: INR, code: "INR", isDefault: false },
    { id: USD, code: "USD", isDefault: true },
];

const accountCurrencyById = buildAccountCurrencyMap([
    { id: "inr-bank", currencyId: INR },
    { id: "usd-bank", currencyId: USD },
]);

const categoryNameById = new Map([["cat-food", "Food"]]);

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food-inr",
        name: "Food",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 0.3,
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
        amount: 0.1,
        transactionDate: "2026-09-10",
        categoryId: "cat-food",
        accountId: "inr-bank",
        ...overrides,
    };
}

const budgets = [
    makeBudget(),
    makeBudget({ id: "food-usd", currencyId: USD, amount: 50 }),
];

const transactions = [
    expense({ amount: 0.1 }),
    // Timestamp on the month's last day - inside September.
    expense({ amount: 0.2, transactionDate: "2026-09-30T21:15:00" }),
    // Booked on a USD account: never INR spending.
    expense({ amount: 25, accountId: "usd-bank" }),
];

describe("Phase A1 - computeDashboardBudgetOverview currency handling", () => {
    const result = computeDashboardBudgetOverview({
        budgets,
        transactions,
        currencies,
        categoryNameById,
        month: MONTH,
        accountCurrencyById,
        appDefaultCurrencyCode: "INR",
    });

    it("uses the app default currency (INR) as the primary scope, like the Budgets page", () => {
        expect(result.currencyId).toBe(INR);
        expect(result.currencyCode).toBe("INR");
        expect(result.hasOtherCurrencies).toBe(true);
        expect(
            resolveBudgetCurrencyScopes(budgets, currencies, "INR")[0]
        ).toBe(INR);
    });

    it("counts only transactions booked on INR accounts, including a last-day timestamp", () => {
        expect(result.actualSpending).toBe(0.3);
        expect(result.categories[0].actualAmount).toBe(0.3);
    });

    it("compares in minor units: 0.10 + 0.20 against 0.30 is not over budget", () => {
        expect(result.remaining).toBe(0);
        expect(result.percentageUsed).toBe(100);
        expect(result.overBudget).toBe(false);
        expect(result.categories[0].overBudget).toBe(false);
    });

    it("without the app default it keeps the previous isDefault-column behaviour", () => {
        const legacy = computeDashboardBudgetOverview({
            budgets,
            transactions,
            currencies,
            categoryNameById,
            month: MONTH,
            accountCurrencyById,
        });

        expect(legacy.currencyId).toBe(USD);
        expect(legacy.actualSpending).toBe(25);
    });

    it("matches the Budgets page Month view exactly for the same inputs", () => {
        const scopeIds = resolveBudgetCurrencyScopes(
            selectBudgetsForView(budgets, "month", MONTH),
            currencies,
            "INR"
        );

        const page = calculateBudgetSpendingForView({
            viewMode: "month",
            budgets,
            transactions,
            month: MONTH,
            currencyId: scopeIds[0],
            accountCurrencyById,
            fractionDigits: currencyFractionDigits("INR"),
        });

        expect(scopeIds[0]).toBe(result.currencyId);
        expect(result.totalBudget).toBe(page.totalBudgetAmount);
        expect(result.actualSpending).toBe(page.budgetedActual);
        expect(result.remaining).toBe(page.totalRemaining);
        expect(result.percentageUsed).toBe(page.totalPercentageUsed);
        expect(result.overBudget).toBe(page.totalOverBudget);
        expect(result.unbudgetedSpending).toBe(page.unbudgetedSpending);
        expect(result.uncategorizedSpending).toBe(page.uncategorizedSpending);
        expect(
            result.categories.map(row => [row.budgetId, row.budgetAmount, row.actualAmount, row.remainingAmount])
        ).toEqual(
            page.lines.map(line => [line.budgetId, line.budgetAmount, line.actualAmount, line.remainingAmount])
        );
    });
});

describe("Phase A1 - DashboardService.getSummary budget wiring", () => {
    function stubbedService() {
        const service = new DashboardService();
        const stub = (name: string, value: object) =>
            Object.defineProperty(service, name, { value });

        // The overview always reports the current calendar month.
        const today = toISODateString(currentMonth());

        stub("accountService", {
            getAll: async () => [
                { id: "inr-bank", name: "INR", type: AccountType.SAVINGS, openingBalance: 0, isActive: true, currencyId: INR },
                { id: "usd-bank", name: "USD", type: AccountType.SAVINGS, openingBalance: 0, isActive: true, currencyId: USD },
            ],
        });
        stub("transactionService", {
            getAll: async () =>
                transactions.map((entry, index) => ({
                    ...entry,
                    id: `t${index}`,
                    transactionDate: today,
                    status: "CLEARED",
                    payee: "P",
                    subcategoryId: null,
                })),
        });
        stub("loanService", { getAll: async () => [] });
        stub("budgetService", { getAll: async () => budgets, getCategoryParentLinks: async () => [], getCreditCardAccountIds: async () => [], getRefundLinks: async () => [] });
        stub("goalService", { getAll: async () => [] });
        stub("investmentService", { getAll: async () => [] });
        stub("categoryService", { getAll: async () => [] });
        stub("institutionService", { getAll: async () => [] });
        stub("currencyService", { getAll: async () => currencies });
        stub("emiScheduleService", { getInterestByTransactionId: async () => new Map() });
        stub("loanPaymentScheduleRepository", { getAllByLoanId: async () => [] });
        stub("loanSchedulePaymentRepository", { getAll: async () => [] });
        stub("investmentTransactionRepository", { getAll: async () => [] });

        return service;
    }

    it("passes the configured default currency and the account currencies to the budget overview", async () => {
        const summary = await stubbedService().getSummary(undefined, {
            defaultCurrencyCode: "INR",
        });

        expect(summary.budgetOverview.currencyCode).toBe("INR");
        expect(summary.budgetOverview.actualSpending).toBe(0.3);
        expect(summary.budgetOverview.overBudget).toBe(false);
    });

    it("the USD scope counts only the USD account's spending", async () => {
        const summary = await stubbedService().getSummary(undefined, {
            defaultCurrencyCode: "USD",
        });

        expect(summary.budgetOverview.currencyCode).toBe("USD");
        expect(summary.budgetOverview.actualSpending).toBe(25);
    });
});
