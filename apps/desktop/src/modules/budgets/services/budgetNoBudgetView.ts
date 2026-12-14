import { toLedgerDate } from "./budgetRecurrence";
import type { BudgetMonthRange, BudgetViewMode } from "./budgetPeriod";

// ---------------------------------------------------------------------
// No-budget state (Budgets page, Option B)
//
// With no budgets, the page shows an empty budget overview next to a
// transaction-based spending summary. The summary reuses the existing
// spending engine unchanged; this module only picks WHICH view the
// engine measures:
//
//  - Year / Month / Range: the selected period, exactly as before.
//  - All Budgets: there are no budget periods to span, so the engine's
//    All Budgets ledger (which starts at the earliest budget) would
//    always read 0 while the Year view shows real spending. Instead the
//    summary measures every recorded transaction month - the Range view
//    over the earliest to the latest transaction month (or the current
//    month, when later). That equals the sum of the Year views, so the
//    two views are consistent.
//
// When at least one budget exists (active or inactive) nothing here is
// used - the page keeps its Budget vs Actual measurement.
// ---------------------------------------------------------------------

const YEAR_MONTH = /^(\d{4})-(\d{2})/;

function monthIndex(year: number, month: number): number {
    return year * 12 + month;
}

function monthFromIndex(index: number): Date {
    return new Date(Math.floor(index / 12), index % 12, 1);
}

/**
 * The span of whole months holding every transaction: the earliest
 * transaction's month through the latest one's, extended to `today`'s
 * month when that is later. With no dated transaction, `today`'s month.
 */
export function transactionSpendingRange(
    transactions: readonly { transactionDate: string }[],
    today: Date
): BudgetMonthRange {
    const todayIndex = monthIndex(today.getFullYear(), today.getMonth());

    let first = todayIndex;
    let last = todayIndex;

    for (const transaction of transactions) {
        const match = YEAR_MONTH.exec(
            toLedgerDate(String(transaction.transactionDate ?? ""))
        );

        if (!match) {
            continue;
        }

        const index = monthIndex(Number(match[1]), Number(match[2]) - 1);

        if (index < first) {
            first = index;
        }

        if (index > last) {
            last = index;
        }
    }

    return {
        start: monthFromIndex(first),
        end: monthFromIndex(last),
    };
}

export interface SpendingViewSelection {
    viewMode: BudgetViewMode;
    range: BudgetMonthRange | null;
}

/**
 * The view the spending engine measures for the page. Unchanged when any
 * budget exists; with none, All Budgets becomes the Range view over every
 * transaction month (see the module note).
 */
export function resolveSpendingViewSelection(
    hasBudgets: boolean,
    viewMode: BudgetViewMode,
    range: BudgetMonthRange | null,
    transactions: readonly { transactionDate: string }[],
    today: Date
): SpendingViewSelection {
    if (hasBudgets || viewMode !== "all") {
        return { viewMode, range };
    }

    return {
        viewMode: "range",
        range: transactionSpendingRange(transactions, today),
    };
}
