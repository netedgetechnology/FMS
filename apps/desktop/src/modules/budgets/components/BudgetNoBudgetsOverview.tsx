import { Plus } from "lucide-react";

import {
    formatMonthLabel,
    useMoneyFormatter,
} from "@/core/formatting";

import type {
    BudgetMonthRange,
    BudgetViewMode,
} from "../services";

import { formatMonthRange } from "./BudgetPeriodControls";

// ---------------------------------------------------------------------
// No-budget state (Option B)
//
// Shown instead of the Budget vs Actual report when no budget exists.
// Two clearly separate cards:
//  - Budgets - the (empty) budget allocation: Total Budget 0, Active
//    Budgets 0 and a call to create the first budget. No Budget vs
//    Actual figures, so nothing reads as "unbudgeted".
//  - Transaction spending - the spending engine's own totals for the
//    selected period (totalExpense, uncategorizedSpending), labelled as
//    transaction-based and independent of budgets. Uncategorized is
//    shown as a part OF the total, never as an extra amount.
// ---------------------------------------------------------------------

export interface TransactionSpendingScope {
    currencyId: string;
    currencyCode?: string;
    /** The engine's totalExpense for the period, in this currency. */
    totalExpense: number;
    /** The engine's uncategorizedSpending - already inside totalExpense. */
    uncategorizedSpending: number;
}

export interface BudgetNoBudgetsOverviewProps {
    scopes: readonly TransactionSpendingScope[];
    /** Show each currency's code (only needed with more than one). */
    showCurrencyHeading: boolean;
    /** Describes the measured period, e.g. "2026" or "November 2026". */
    periodLabel: string;
    onCreateBudget: () => void;
}

/**
 * The period caption of the transaction spending card. `spendingRange` is
 * the span actually measured in All Budgets view (every transaction
 * month - see resolveSpendingViewSelection).
 */
export function formatSpendingPeriodLabel(
    viewMode: BudgetViewMode,
    month: Date,
    range: BudgetMonthRange | null,
    spendingRange: BudgetMonthRange | null
): string {
    switch (viewMode) {
        case "all":
            return spendingRange
                ? `all periods (${formatMonthRange(
                      spendingRange
                  )})`
                : "all periods";
        case "year":
            return String(month.getFullYear());
        case "month":
            return formatMonthLabel(month);
        case "range":
            return formatMonthRange(
                range ?? { start: month, end: month }
            );
    }
}

export function BudgetNoBudgetsOverview({
    scopes,
    showCurrencyHeading,
    periodLabel,
    onCreateBudget,
}: BudgetNoBudgetsOverviewProps) {
    const formatMoney = useMoneyFormatter();

    // Total Budget is shown in the report currency (the app default when
    // there are no budgets).
    const budgetCurrencyCode = scopes[0]?.currencyCode;

    return (
        <div className="mt-6 grid gap-6 lg:grid-cols-2">

            {/* --- budget allocations --- */}
            <section
                data-no-budgets-overview
                className="flex flex-col rounded-2xl border border-slate-100 bg-white"
            >
                <div className="border-b border-slate-100 px-5 py-4">
                    <h3 className="text-sm font-semibold text-slate-900">
                        Budgets
                    </h3>
                    <p className="mt-1 text-xs text-slate-400">
                        Spending limits you plan for a category and period
                    </p>
                </div>

                <div className="flex flex-1 flex-col px-5 py-5">
                    <p className="text-sm font-medium text-slate-900">
                        You haven't created any budgets yet.
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                        Create a budget to compare what you plan to spend
                        with what you actually spend.
                    </p>

                    <div className="mt-4 grid grid-cols-2 gap-4">
                        <Tile
                            label="Total Budget"
                            value={formatMoney(0, budgetCurrencyCode)}
                            testId="total-budget"
                        />
                        <Tile
                            label="Active Budgets"
                            value="0"
                            testId="active-budgets"
                        />
                    </div>

                    <div className="mt-5">
                        <button
                            type="button"
                            onClick={onCreateBudget}
                            className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-slate-800"
                        >
                            <Plus size={16} />
                            Create Your First Budget
                        </button>
                    </div>
                </div>
            </section>

            {/* --- transaction-based spending --- */}
            <section
                data-transaction-spending
                className="flex flex-col rounded-2xl border border-slate-100 bg-white"
            >
                <div className="border-b border-slate-100 px-5 py-4">
                    <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">
                            Transaction spending
                        </h3>
                        <span className="inline-flex rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                            Independent of budgets
                        </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                        Expenses recorded in {periodLabel}
                    </p>
                </div>

                <div className="flex flex-1 flex-col gap-4 px-5 py-5">
                    {scopes.map(scope => (
                        <div
                            key={scope.currencyId || "default"}
                            data-spending-currency={
                                scope.currencyCode ?? ""
                            }
                            className="rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm"
                        >
                            <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
                                Total spending
                                {showCurrencyHeading && (
                                    <span className="inline-flex rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                                        {scope.currencyCode ?? "—"}
                                    </span>
                                )}
                            </div>

                            <div
                                data-testid="transaction-total-spending"
                                className="mt-1 text-lg font-semibold tracking-tight text-slate-900"
                            >
                                {formatMoney(
                                    scope.totalExpense,
                                    scope.currencyCode
                                )}
                            </div>

                            <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-l-2 border-slate-200 pl-3 text-xs">
                                <span className="text-slate-500">
                                    of which uncategorized{" "}
                                    <span className="text-slate-400">
                                        (included in total, not added
                                        to it)
                                    </span>
                                </span>
                                <span
                                    data-testid="transaction-uncategorized-spending"
                                    className="font-semibold text-slate-700"
                                >
                                    {formatMoney(
                                        scope.uncategorizedSpending,
                                        scope.currencyCode
                                    )}
                                </span>
                            </div>
                        </div>
                    ))}

                    <p className="text-[11px] text-slate-400">
                        Based on your transactions only, using the same
                        rules as budgets: income, transfers and credit-card
                        bill payments are not counted as spending.
                    </p>
                </div>
            </section>
        </div>
    );
}

function Tile({
    label,
    value,
    testId,
}: {
    label: string;
    value: string;
    testId: string;
}) {
    return (
        <div className="rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
            <div className="text-xs font-medium text-slate-500">
                {label}
            </div>
            <div
                data-testid={testId}
                className="mt-1 text-lg font-semibold tracking-tight text-slate-900"
            >
                {value}
            </div>
        </div>
    );
}
