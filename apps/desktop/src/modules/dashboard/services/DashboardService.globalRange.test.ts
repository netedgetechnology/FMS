import { afterEach, describe, expect, it, vi } from "vitest";

import { DashboardService, rangeFromDays, type DashboardDateRange } from "./DashboardService";

// ---------------------------------------------------------------------
// The global Dashboard date range: every period-dependent figure
// (Income, Expenses, Savings Rate, Cash Flow Overview, Expense Breakdown,
// Top Spending Categories) is computed for exactly the selected start/end;
// point-in-time figures are not filtered by it; nothing is written.
// ---------------------------------------------------------------------

const { sqlExecute } = vi.hoisted(() => ({ sqlExecute: vi.fn(async () => undefined) }));

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: {
        getInstance: () => ({
            select: async () => [],
            execute: sqlExecute,
        }),
    },
}));

type Txn = {
    date: string;
    type: "income" | "expense" | "transfer";
    amount: number;
    categoryId?: string | null;
    payee?: string;
    status?: string;
};

const SALARY = "cat-salary";
const FOOD = "cat-food";
const FUEL = "cat-fuel";
const SELF_TRANSFER = "cat-self-transfer";

const categories = [
    { id: SALARY, name: "Salary", categoryType: "INCOME", isActive: true },
    { id: FOOD, name: "Food", categoryType: "EXPENSE", isActive: true },
    { id: FUEL, name: "Fuel", categoryType: "EXPENSE", isActive: true },
    { id: SELF_TRANSFER, name: "Self transfer", categoryType: "TRANSFER", isActive: true },
];

// Synthetic ledger across a year boundary and several month boundaries.
const ledger: Txn[] = [
    { date: "2025-12-31", type: "expense", amount: 900, categoryId: FOOD, payee: "NYE dinner" },
    { date: "2026-01-01", type: "income", amount: 50_000, categoryId: SALARY, payee: "Employer" },
    { date: "2026-10-31", type: "expense", amount: 400, categoryId: FUEL, payee: "Pump Oct" },
    { date: "2026-11-01", type: "income", amount: 60_000, categoryId: SALARY, payee: "Employer" },
    { date: "2026-11-05", type: "expense", amount: 1_500, categoryId: FOOD, payee: "Grocer" },
    { date: "2026-11-30", type: "expense", amount: 500, categoryId: FUEL, payee: "Pump Nov" },
    // An expense-typed row in a TRANSFER category: never income/expense.
    { date: "2026-11-10", type: "expense", amount: 20_000, categoryId: SELF_TRANSFER, payee: "To savings" },
    { date: "2026-11-12", type: "transfer", amount: 7_000, categoryId: null, payee: "Card payment" },
    // (No PENDING rows here: the KPI cards count CLEARED only while the
    // chart aggregators do not filter status - a pre-existing difference
    // reported separately, deliberately not pinned by these tests.)
    { date: "2026-12-01", type: "income", amount: 2_000, categoryId: SALARY, payee: "Bonus" },
    { date: "2026-12-02", type: "income", amount: 1_000, categoryId: SALARY, payee: "Refund-ish" },
];

function stubbedService(rows: Txn[] = ledger) {
    const service = new DashboardService();
    const stub = (name: string, value: object) => Object.defineProperty(service, name, { value });

    stub("accountService", {
        getAll: async () => [{ id: "bank", name: "Bank", type: "SAVINGS", openingBalance: 100_000, isActive: true, currencyId: "inr" }],
    });
    stub("transactionService", {
        getAll: async () => rows.map((t, i) => ({
            id: `t${i}`,
            accountId: "bank",
            transactionDate: t.date,
            type: t.type,
            amount: t.amount,
            status: t.status ?? "CLEARED",
            payee: t.payee ?? "P",
            categoryId: t.categoryId ?? null,
            subcategoryId: null,
            transferDirection: t.type === "transfer" ? "OUT" : null,
        })),
    });
    stub("loanService", { getAll: async () => [] });
    stub("budgetService", { getAll: async () => [], getCategoryParentLinks: async () => [], getCreditCardAccountIds: async () => [], getRefundLinks: async () => [] });
    stub("goalService", { getAll: async () => [] });
    stub("investmentService", { getAll: async () => [] });
    stub("categoryService", { getAll: async () => categories });
    stub("institutionService", { getAll: async () => [] });
    stub("currencyService", { getAll: async () => [{ id: "inr", code: "INR", isDefault: true }] });
    stub("emiScheduleService", { getInterestByTransactionId: async () => new Map() });
    stub("loanPaymentScheduleRepository", { getAllByLoanId: async () => [] });
    stub("loanSchedulePaymentRepository", { getAll: async () => [] });
    stub("investmentTransactionRepository", { getAll: async () => [] });

    return service;
}

const sum = (points: { income: number; expense: number }[], key: "income" | "expense") =>
    points.reduce((total, point) => total + point[key], 0);

async function periodFigures(range: DashboardDateRange) {
    const summary = await stubbedService().getSummary(range);

    return {
        summary,
        income: summary.income,
        expenses: summary.expenses,
        savingsRate: summary.savingsRate,
        cashFlowIncome: sum(summary.cashFlow, "income"),
        cashFlowExpense: sum(summary.cashFlow, "expense"),
        breakdownTotal: summary.expenseBreakdown.reduce((t, i) => t + i.value, 0),
        topCategories: summary.topSpendingCategories.map(c => [c.name, c.amount]),
    };
}

afterEach(() => {
    vi.useRealTimers();
});

describe("period-dependent figures use exactly the selected range", () => {
    it("current month (Nov 2026): inclusive 1st..30th; transfers excluded", async () => {
        const f = await periodFigures({ start: "2026-11-01", end: "2026-11-30" });

        expect([f.income, f.expenses]).toEqual([60_000, 2_000]);
        expect(f.savingsRate).toBeCloseTo((58_000 / 60_000) * 100, 6);
        // Cash Flow and Expense Breakdown agree with the KPI cards.
        expect([f.cashFlowIncome, f.cashFlowExpense]).toEqual([60_000, 2_000]);
        expect(f.breakdownTotal).toBe(2_000);
        expect(f.topCategories).toEqual([["Food", 1_500], ["Fuel", 500]]);
        // Daily buckets for every day of the month, zero-filled.
        expect(f.summary.cashFlow).toHaveLength(30);
    });

    it("previous month (Oct 2026): the 31 Oct expense only, nothing from 1 Nov", async () => {
        const f = await periodFigures({ start: "2026-10-01", end: "2026-10-31" });

        expect([f.income, f.expenses, f.cashFlowExpense, f.breakdownTotal]).toEqual([0, 400, 400, 400]);
    });

    it("month boundary: a range ending 31 Oct and one starting 1 Nov never share a transaction", async () => {
        const oct = await periodFigures({ start: "2026-10-31", end: "2026-10-31" });
        const nov = await periodFigures({ start: "2026-11-01", end: "2026-11-01" });

        expect([oct.income, oct.expenses]).toEqual([0, 400]);
        expect([nov.income, nov.expenses]).toEqual([60_000, 0]);
    });

    it("year boundary: 31 Dec 2025 belongs to 2025, 1 Jan 2026 to 2026", async () => {
        const across = await periodFigures({ start: "2025-12-31", end: "2026-01-01" });
        expect([across.income, across.expenses]).toEqual([50_000, 900]);

        const year2026 = await periodFigures({ start: "2026-01-01", end: "2026-12-31" });
        expect(year2026.income).toBe(50_000 + 60_000 + 3_000);
        expect(year2026.expenses).toBe(400 + 1_500 + 500);
        // A year-long range groups the Cash Flow chart by month, still summing to the same totals.
        expect(year2026.summary.cashFlow).toHaveLength(12);
        expect([year2026.cashFlowIncome, year2026.cashFlowExpense]).toEqual([113_000, 2_400]);
    });

    it("last 30 days resolves to the 30 days ending today and filters by them", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-02T09:00:00"));
        const range = rangeFromDays(30);
        expect(range).toEqual({ start: "2026-11-03", end: "2026-12-02" });
        vi.useRealTimers();

        const f = await periodFigures(range);
        expect([f.income, f.expenses]).toEqual([3_000, 2_000]);
    });

    it("custom range", async () => {
        const f = await periodFigures({ start: "2026-11-05", end: "2026-12-01" });
        expect([f.income, f.expenses]).toEqual([2_000, 2_000]);
    });
});

describe("empty, income-only and expense-only ranges", () => {
    it("no transactions: zeros, 0% savings rate, zero-filled cash flow, empty breakdowns", async () => {
        const f = await periodFigures({ start: "2030-02-01", end: "2030-02-28" });

        expect([f.income, f.expenses, f.savingsRate]).toEqual([0, 0, 0]);
        expect(f.summary.cashFlow).toHaveLength(28);
        expect([f.cashFlowIncome, f.cashFlowExpense]).toEqual([0, 0]);
        expect(f.summary.expenseBreakdown).toEqual([]);
        expect(f.summary.topSpendingCategories).toEqual([]);
    });

    it("income only: 100% savings rate (existing formula), no expense breakdown", async () => {
        const f = await periodFigures({ start: "2026-12-01", end: "2026-12-31" });

        expect([f.income, f.expenses, f.savingsRate]).toEqual([3_000, 0, 100]);
        expect(f.summary.expenseBreakdown).toEqual([]);
    });

    it("expenses only: 0% savings rate (existing formula: income 0 -> 0)", async () => {
        const f = await periodFigures({ start: "2026-10-01", end: "2026-10-31" });

        expect([f.income, f.expenses, f.savingsRate]).toEqual([0, 400, 0]);
    });
});

describe("point-in-time figures are not filtered by the range", () => {
    it("Recent Transactions and Accounts Summary are the same for any range", async () => {
        const a = await stubbedService().getSummary({ start: "2026-11-01", end: "2026-11-30" });
        const b = await stubbedService().getSummary({ start: "2030-02-01", end: "2030-02-28" });

        expect(a.recentTransactions).toEqual(b.recentTransactions);
        expect(a.accounts).toEqual(b.accounts);
    });
});

describe("per-card period fetchers agree with the dashboard range (transfer exclusion)", () => {
    it("getCashFlow and getExpenseBreakdown return exactly what getSummary computes for the same range", async () => {
        const range = { start: "2026-11-01", end: "2026-11-30" };
        const summary = await stubbedService().getSummary(range);

        // The TRANSFER-category row (20,000) is excluded here too.
        expect(await stubbedService().getCashFlow(range)).toEqual(summary.cashFlow);
        expect(await stubbedService().getExpenseBreakdown(range)).toEqual(summary.expenseBreakdown);
        expect((await stubbedService().getExpenseBreakdown(range)).map(i => i.name)).not.toContain("To savings");
    });
});

describe("changing the range writes nothing", () => {
    it("loading several ranges never executes a database write", async () => {
        sqlExecute.mockClear();
        for (const range of [
            { start: "2026-11-01", end: "2026-11-30" },
            { start: "2026-10-01", end: "2026-10-31" },
            { start: "2025-01-01", end: "2026-12-31" },
        ]) {
            const service = stubbedService();
            await service.getSummary(range);
            await service.getCashFlow(range);
            await service.getExpenseBreakdown(range);
        }
        expect(sqlExecute).not.toHaveBeenCalled();
    });
});
