import { addMonths, endOfMonth, startOfMonth, toISODateString } from "@/core/formatting";

import type { Budget } from "../types";

import { currencyFractionDigits, fromMinorUnits, roundToCurrency, toMinorUnits } from "./budgetMoney";
import type { BudgetMonthRange } from "./budgetPeriod";
import { describeBudgetStatus, type BudgetStatusKey } from "./budgetReportView";
import { calculateBudgetSpending, type CalculateBudgetSpendingInput } from "./budgetSpending";
import { formatBudgetPeriodRange } from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B5 - Trends and charts (read-only)
//
// Two series, both read straight off the shared engine's Month view
// (calculateBudgetSpending) - nothing here measures spending, prices a
// period or judges a threshold, and nothing is stored:
//
//  1. A budget's PERIOD trend: its line for every one of its periods in
//     the window - calendar months for MONTHLY, its anchored quarters /
//     years for QUARTERLY / YEARLY (whole, never split), its own dates
//     for CUSTOM. Each period carries the amount, threshold and status of
//     the version in force for it (B1), so a B2 selected-month change,
//     Correct All History or Undo shows exactly as on the Budgets page.
//  2. MONTHLY spending: each calendar month's in-scope spending, split
//     into what the category budgets cover and what they do not - the
//     engine's own ledger totals (totalExpense, unbudgetedSpending), in
//     which an expense covered by two budgets (a parent that includes
//     subcategories next to a subcategory's own budget) counts once.
//
// Transaction inclusion (pending, refunds, transfers, card payments,
// EMI principal), category / subcategory / entity scope, currency
// separation and precision are the engine's. Inactive budgets never
// cover spending (the engine keeps them out of totals) but their own
// period trend can still be shown, as on the page; deleted budgets are
// never loaded.
// ---------------------------------------------------------------------

/** The window's months, oldest first: `months` months ending at `endMonth`. */
export function budgetTrendMonths(endMonth: Date, months: number): Date[] {
    const last = startOfMonth(endMonth);

    return Array.from({ length: Math.max(1, months) }, (_, index) =>
        addMonths(last, index - Math.max(1, months) + 1)
    );
}

export function budgetTrendWindow(endMonth: Date, months: number): BudgetMonthRange {
    const all = budgetTrendMonths(endMonth, months);

    return { start: all[0], end: all[all.length - 1] };
}

type EngineInput = Omit<CalculateBudgetSpendingInput, "month" | "currencyId" | "fractionDigits">;

export interface BudgetPeriodTrendPoint {
    /** The period's inclusive bounds (the engine line's). */
    periodStart: string;
    periodEnd: string | null;
    /** "Nov 2026", "Oct – Dec 2026", "Apr 2026 – Mar 2027". */
    label: string;
    budgetAmount: number;
    actualAmount: number;
    /** NOT clamped: negative when over budget. */
    remainingAmount: number;
    percentageUsed: number;
    /** The threshold (%) of the version in force for the period. */
    alertThreshold: number;
    /** budgetAmount x threshold, at the currency's precision (for the chart). */
    alertAmount: number;
    overBudget: boolean;
    statusKey: BudgetStatusKey;
    statusLabel: string;
}

/**
 * Every period of budget `budgetId` that the window's months reach, oldest
 * first. Empty when the budget is unknown or has no period in the window.
 */
export function computeBudgetPeriodTrend(
    input: EngineInput & {
        budgetId: string;
        endMonth: Date;
        months: number;
        currencyCode: string | null;
    }
): BudgetPeriodTrendPoint[] {
    const { budgetId, endMonth, months, currencyCode, ...engineInput } = input;
    const budget = input.budgets.find(candidate => candidate.id === budgetId);

    if (!budget) {
        return [];
    }

    const fractionDigits = currencyFractionDigits(currencyCode);
    const points = new Map<string, BudgetPeriodTrendPoint>();

    for (const month of budgetTrendMonths(endMonth, months)) {
        const summary = calculateBudgetSpending({
            ...engineInput,
            // A line's own figures do not depend on the other budgets.
            budgets: [budget],
            month,
            currencyId: budget.currencyId,
            fractionDigits,
        });
        const line = [...summary.lines, ...summary.inactiveLines].find(candidate => candidate.budgetId === budgetId);

        // One point per period: a quarter reached from three months is one.
        if (!line || points.has(line.periodStart)) {
            continue;
        }

        const status = describeBudgetStatus(line);

        points.set(line.periodStart, {
            periodStart: line.periodStart,
            periodEnd: line.periodEnd,
            label: formatBudgetPeriodRange({ start: line.periodStart, end: line.periodEnd }),
            budgetAmount: line.budgetAmount,
            actualAmount: line.actualAmount,
            remainingAmount: line.remainingAmount,
            percentageUsed: line.percentageUsed,
            alertThreshold: line.alertThreshold,
            alertAmount: roundToCurrency((line.budgetAmount * line.alertThreshold) / 100, fractionDigits),
            overBudget: line.overBudget,
            statusKey: status.key,
            statusLabel: status.label,
        });
    }

    return [...points.values()].sort((a, b) => a.periodStart.localeCompare(b.periodStart));
}

export interface BudgetMonthlySpendingPoint {
    /** YYYY-MM-01. */
    month: string;
    /** "Nov 2026". */
    label: string;
    /** Spending in the month that the category budgets cover (each expense once). */
    covered: number;
    /** Spending in the month that no category budget covers. */
    notCovered: number;
    /** All in-scope spending in the month (covered + notCovered). */
    total: number;
}

/**
 * Each month's spending in `currencyId`, oldest first, split by whether
 * the category budgets in `budgets` cover it. Pass a filtered budget list
 * (an entity's or a category's budgets) to see what those budgets cover.
 */
export function computeMonthlySpendingTrend(
    input: EngineInput & {
        currencyId: string;
        currencyCode: string | null;
        endMonth: Date;
        months: number;
    }
): BudgetMonthlySpendingPoint[] {
    const { currencyId, currencyCode, endMonth, months, ...engineInput } = input;
    const fractionDigits = currencyFractionDigits(currencyCode);

    return budgetTrendMonths(endMonth, months).map(month => {
        const summary = calculateBudgetSpending({
            ...engineInput,
            month,
            currencyId,
            fractionDigits,
        });
        const totalMinor = toMinorUnits(summary.totalExpense, fractionDigits);
        const notCoveredMinor = toMinorUnits(summary.unbudgetedSpending, fractionDigits);

        return {
            month: toISODateString(month),
            label: formatBudgetPeriodRange({
                start: toISODateString(month),
                end: toISODateString(endOfMonth(month)),
            }),
            covered: fromMinorUnits(totalMinor - notCoveredMinor, fractionDigits),
            notCovered: fromMinorUnits(notCoveredMinor, fractionDigits),
            total: fromMinorUnits(totalMinor, fractionDigits),
        };
    });
}

// ---------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------

/** "all", "personal" (no entity) or an entity id. */
export type BudgetTrendEntityFilter = string;

export interface BudgetTrendFilters {
    currencyId: string;
    entity: BudgetTrendEntityFilter;
    /** "all" or a category id. */
    categoryId: string;
}

/** The budgets a trend view is scoped to (currency, entity, category). */
export function filterBudgetsForTrend(budgets: readonly Budget[], filters: BudgetTrendFilters): Budget[] {
    return budgets.filter(
        budget =>
            budget.currencyId === filters.currencyId &&
            (filters.entity === "all" ||
                (filters.entity === "personal" ? !budget.businessEntityId : budget.businessEntityId === filters.entity)) &&
            (filters.categoryId === "all" || budget.categoryId === filters.categoryId)
    );
}
