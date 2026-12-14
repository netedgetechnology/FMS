import {
    endOfMonth,
    startOfMonth,
    toISODateString,
} from "@/core/formatting";

import type { Budget } from "../types";

import {
    DEFAULT_CURRENCY_FRACTION_DIGITS,
    fromMinorUnits,
    toMinorUnits,
} from "./budgetMoney";
import {
    monthRangeBounds,
    selectBudgetsForMonth,
    selectBudgetsForMonthRange,
    toLedgerDate,
    yearMonthRange,
    type BudgetMonthRange,
    type BudgetViewMode,
} from "./budgetPeriod";
import {
    budgetCategoryIds,
    budgetIncludesChildCategories,
    type CategoryParentMap,
} from "./budgetCategoryScope";
import {
    budgetCoverage,
    budgetPeriodsInSpan,
    budgetPeriodsThrough,
    type BudgetPeriodRun,
    type BudgetPeriodWindow,
} from "./budgetRecurrence";
import {
    classifyBudgetTransaction,
    isPendingTransactionStatus,
} from "./budgetTransaction";
import { budgetSegments } from "./budgetVersions";
import type {
    BudgetSpendingContext,
} from "./budgetTransaction";

// ---------------------------------------------------------------------
// Phase 2 - Budget Spending Engine
//
// ONE reusable, pure layer that derives actual spending from the
// transaction ledger. BudgetsPage and DashboardService both call it
// instead of hand-rolling their own aggregation.
//
// Guarantees:
//  - Nothing is stored. Budget amounts come from `budgets`; "actual" is
//    always recomputed from `transactions`.
//  - Month applicability reuses the Phase 1 rule (selectBudgetsForMonth
//    / budgetAppliesToMonth).
//  - Whether a row is "actual spending", and for how much, is decided
//    per-row by classifyBudgetTransaction (Phase 5 - Transaction
//    Correctness). The engine only adds up what that classifier
//    includes and scopes it to the selected period. See
//    budgetTransaction.ts for the count / exclude rules.
//  - Category-specific budgets receive only their own category's spend.
//  - A null-category ("overall") budget does NOT pull other categories'
//    spend into anything except its own line.
//  - remaining / percentage are NEVER clamped: ₹12k against ₹10k is
//    -₹2k remaining, 120%, overBudget = true.
//
// Phase A1 corrections:
//  - D1 - a MONTHLY budget's amount is a per-calendar-month allowance.
//    Wherever a line is measured over several months (All Budgets,
//    Year, Range) its budget amount is that allowance times the number
//    of calendar months measured, so the budget and the actual always
//    cover the same months. The line windows are calendar-month aligned,
//    exactly as the Month view measures one month, so a multi-month
//    line equals the sum of its Month-view lines.
//    QUARTERLY / YEARLY / CUSTOM budgets keep their existing single-
//    amount treatment (their period semantics are a later phase, D4).
//  - D3 - with `accountCurrencyById`, only transactions booked on an
//    account in the report currency count (transactions carry no
//    currency of their own; their account does).
//  - D8 - every amount is converted to whole minor units of the report
//    currency (`fractionDigits`) once; all sums and comparisons are on
//    those integers. See budgetMoney.ts.
//  - Date boundaries - transaction and budget dates are compared on
//    their recorded calendar date (toLedgerDate), so a timestamp on the
//    last day of a period is inside that period.
//
// Phase A2 (D2) - inactive budgets:
//  - Only ACTIVE budgets make up `lines` and every total, so the
//    Dashboard and the summary tiles are active-budget figures.
//  - INACTIVE budgets that apply to the view are measured exactly the
//    same way (same windows, same allocation, same classification) but
//    reported separately in `inactiveLines`, for reference. They never
//    change a total, never make spend "budgeted" and never widen the
//    ledger scope - deactivating a budget only moves it from `lines` to
//    `inactiveLines`, so its history stays visible.
//  - Soft-deleted budgets never reach the engine (BudgetRepository
//    filters deleted_at); inactive is not deleted.
//
// Phase A3:
//  - D4 - genuine periods (budgetRecurrence.ts). MONTHLY / QUARTERLY /
//    YEARLY budgets recur in whole calendar-month periods anchored to
//    their start month; CUSTOM is its exact dates. Periods are never
//    prorated or split: every view measures each line over the WHOLE
//    periods it touches, budget = per-period amount x periods, actual =
//    spending recorded in those periods. A line can therefore reach
//    outside the view (a quarter in a Month view); the view's ledger
//    totals (totalExpense, unbudgeted, uncategorized) stay scoped to the
//    view.
//  - D5 - with `accountEntityById`, a transaction belongs to exactly one
//    entity scope (its account's entity, or Personal Finance when the
//    account has none) and only budgets of that scope claim it.
//  - D6 - a category budget with `includeChildCategories` also claims
//    spending in its subcategories (budgetCategoryScope.ts, with
//    `categoryParentById`). The totals still count each expense once,
//    whichever and however many lines claim it.
//  - All Budgets ledger scope - per currency, every counted expense from
//    the first period start of the earliest non-deleted budget (active
//    or inactive) through today (`asOf`). Unbudgeted spending is that
//    ledger minus what active category budgets claim, so a currency
//    whose budgets are all inactive still shows its spending as
//    unbudgeted (it used to show zero, because only active budgets'
//    periods defined the scope). Future-dated transactions (after
//    today) are left out of All Budgets entirely - totals, budget
//    actuals and unbudgeted alike.
//
// Phase A4:
//  - D9 - PENDING transactions are not actual spending: the classifier
//    drops them (excludePending) before anything is measured, so they
//    are in no line's actual and in none of the totals (total spending,
//    budgeted actual, unbudgeted, uncategorized). Stored rows and their
//    statuses are never changed.
//  - Credit-card payments - `creditCardAccountIds` should include
//    soft-deleted cards (BudgetService.getCreditCardAccountIds), so a
//    payment to a since-deleted card stays excluded.
//  - D7 - refunds. ONLY an income transaction explicitly linked to an
//    expense (transactions.refund_of_transaction_id, migration 056 -
//    passed in as `refundOfTransactionById`) is a refund; ordinary income
//    never is. A refund reduces spending in the period of the REFUND's
//    own date, under the ORIGINAL expense's category, business entity
//    and currency - it is a negative counted expense, so it flows into
//    the lines (including subcategory budgets), total spending, budgeted
//    actual, unbudgeted and uncategorized exactly like spending does.
//    The original expense is never changed (its own month keeps its full
//    amount). A refund counts only while its original counts as
//    spending (live, cleared, not a transfer / card payment), only when
//    the refund itself is live and cleared (and, in All Budgets, dated
//    through today), and the refunds of one expense never reduce more
//    than that expense's counted amount (applied in date order; any
//    excess is ignored - TransactionService refuses such links anyway).
//
// Phase B1 - budget versions:
//  - A budget with history is measured per version segment
//    (budgetVersions.ts): each period is priced at the amount, threshold
//    and subcategory setting of the version in force for that period, so
//    an edit never re-prices an earlier period. The line's budget is the
//    sum over its segments; its actual is the spending each segment
//    claims (segments never overlap in time, so nothing is counted
//    twice). Applicability, windows, entity / currency scope, the
//    classifier and every total are unchanged.
//  - A budget without history (before migration 057) is one segment -
//    exactly the A1-A4 measurement.
// ---------------------------------------------------------------------

/**
 * The minimal ledger shape the engine reads. `TransactionService.getAll()`
 * results satisfy this and already exclude soft-deleted rows; the
 * optional `deletedAt` is a defensive guard for any caller that passes
 * rows straight from a repository.
 */
export interface BudgetLedgerEntry {
    /**
     * For type "transfer": "OUT" / "IN". Never used for spending (a
     * transfer is never spending); read only by account-balance
     * calculations sharing this shape (e.g. Financial Plans).
     */
    transferDirection?: string | null;
    /**
     * Transaction id. Optional so hand-built callers / tests need not
     * supply one; used only to look the row up in a Phase 5 context map
     * (e.g. loan EMI interest).
     */
    id?: string;
    type: string;
    amount: number;
    transactionDate: string;
    categoryId: string | null;
    deletedAt?: string | null;
    /**
     * The account the row is booked on. Used to tell a purchase booked
     * ON a credit card apart from a payment made TOWARDS one (Phase 5),
     * and - with `accountCurrencyById` - to find the row's currency
     * (Phase A1).
     */
    accountId?: string;
    /**
     * The credit card an expense was paid with / directed at. Populated
     * by the transaction form's "Card Reference" picker with a
     * CREDIT_CARD account id (see TransactionForm, paymentMethod ===
     * "CARD"). Used only for the credit-card-payment rule (Phase 5).
     */
    cardReference?: string | null;
    /**
     * PENDING / CLEARED (transactions.status). Phase A4 (D9): a PENDING
     * row is not actual spending. Optional - absent counts as cleared.
     */
    status?: string | null;
}

export type BudgetThresholdState =
    | "ok"
    | "approaching"
    | "over";

export interface BudgetSpendingLine {
    budgetId: string;
    budgetName: string;
    /** null for an "overall" budget not tied to a category. */
    categoryId: string | null;
    /**
     * The budget allocated to the measured period: `periodAmount` times
     * `periodCount`. Rounded to the currency's precision.
     */
    budgetAmount: number;
    /** The budget's own stored amount, rounded to currency precision. */
    periodAmount: number;
    /**
     * How many of the budget's whole periods the line measures (Phase
     * A3, D4): calendar months for MONTHLY, three-month periods for
     * QUARTERLY, twelve-month periods for YEARLY, always 1 for CUSTOM.
     */
    periodCount: number;
    /** The budget's period type, echoed for display. */
    periodType: string;
    /**
     * Inclusive YYYY-MM-DD bounds of the whole periods the line measures
     * - the budget amount and the actual both cover exactly this window.
     * `periodEnd` is null only for an open-ended CUSTOM budget.
     */
    periodStart: string;
    periodEnd: string | null;
    /** The budget's business entity; null is Personal Finance (D5). */
    businessEntityId: string | null;
    /**
     * Phase A3 (D6): the line also counts the category's subcategories.
     * Always false for an overall (null-category) budget.
     */
    includeChildCategories: boolean;
    actualAmount: number;
    /** budgetAmount - actualAmount. NOT clamped; may be negative. */
    remainingAmount: number;
    /**
     * actualAmount / budgetAmount * 100. NOT clamped; may exceed 100.
     * 0 only when budgetAmount is not > 0 - a divide-by-zero guard. A
     * zero budget amount is valid (only negatives are rejected), so this
     * case is real, not defensive.
     */
    percentageUsed: number;
    /** actualAmount strictly greater than budgetAmount (in minor units). */
    overBudget: boolean;
    /** Echoed from the budget - the % at which it wants an alert. */
    alertThreshold: number;
    thresholdState: BudgetThresholdState;
    /**
     * The budget's status. Always true on `lines`, always false on
     * `inactiveLines` (Phase A2).
     */
    isActive: boolean;
    /**
     * Phase B1: how many budget versions the line's periods span - only
     * present when more than one. `budgetAmount` then adds up each
     * period at its own version's amount; `periodAmount`,
     * `alertThreshold` and `includeChildCategories` are the latest
     * version's. `alertThreshold` is for display only: `thresholdState`
     * holds each version's periods to that version's own threshold
     * (aggregate limit = sum of threshold x that version's budget).
     */
    versionCount?: number;
}

export interface BudgetSpendingSummary {
    /**
     * Inclusive YYYY-MM-DD bounds of the reported calendar month / span.
     * Both "" for an All Budgets summary (calculateAllBudgetsSpending).
     */
    monthStart: string;
    monthEnd: string;
    /** The currency every amount in this summary is denominated in. */
    currencyId: string;
    /** The currency's minor-unit exponent every amount is rounded to. */
    fractionDigits: number;

    /**
     * One line per applicable, active budget in `currencyId`. Lines for
     * category-specific budgets carry that category's spend; lines for
     * null-category ("overall") budgets carry total expense in their
     * window and are deliberately excluded from the category-scoped
     * totals below.
     */
    lines: BudgetSpendingLine[];
    /**
     * Phase A2: one line per applicable INACTIVE budget in `currencyId`,
     * measured exactly like `lines` but excluded from every total below.
     */
    inactiveLines: BudgetSpendingLine[];

    // --- category-budget-scoped totals ---
    /** Sum of the allocated amounts of the category-specific budgets. */
    totalBudgetAmount: number;
    /** Expense that landed in a budgeted category and window (distinct). */
    budgetedActual: number;
    /** totalBudgetAmount - budgetedActual. NOT clamped. */
    totalRemaining: number;
    /** budgetedActual / totalBudgetAmount * 100. NOT clamped. */
    totalPercentageUsed: number;
    /** budgetedActual strictly greater than totalBudgetAmount. */
    totalOverBudget: boolean;

    // --- ledger totals, independent of any budget ---
    /** Every in-scope expense in `currencyId`, at face value. */
    totalExpense: number;
    /**
     * Expense that is not covered by any category-specific budget -
     * remains visible even when there are no budgets at all. Includes
     * uncategorized spending.
     */
    unbudgetedSpending: number;
    /** In-scope expense whose transaction has no category. */
    uncategorizedSpending: number;
}

export interface CalculateBudgetSpendingInput {
    budgets: readonly Budget[];
    transactions: readonly BudgetLedgerEntry[];
    /** Any date within the calendar month to report on. */
    month: Date;
    /**
     * Report currency. Only budgets denominated in this currency are
     * included - budgets in other currencies are left out entirely
     * rather than summed across currencies (FinWea has no exchange-rate
     * model).
     */
    currencyId: string;
    /**
     * account id -> that account's currency id (Phase A1, D3). When
     * supplied, a transaction counts only if it is booked on an account
     * whose currency is `currencyId`; a row whose account is missing
     * from the map has no verifiable currency and is left out. Omit it
     * and every transaction is taken at face value (the pre-A1
     * behaviour, kept for hand-built callers). Build it with
     * buildAccountCurrencyMap.
     */
    accountCurrencyById?: ReadonlyMap<string, string>;
    /**
     * account id -> that account's business entity id, null for an
     * account with no entity (Phase A3, D5 - see buildAccountEntityMap).
     * When supplied, an entity budget claims only spending on that
     * entity's accounts, a Personal Finance budget (no entity) only
     * spending on accounts with no entity, and a transaction whose
     * account is missing from the map is claimed by no budget (it still
     * counts as unbudgeted spending). Omit it and entities are ignored
     * (the pre-A3 behaviour, kept for hand-built callers).
     */
    accountEntityById?: ReadonlyMap<string, string | null>;
    /**
     * category id -> parent category id (Phase A3, D6 - see
     * buildCategoryParentMap). Needed for a budget that includes its
     * subcategories; without it such a budget counts only its own
     * category. Build it from BudgetService.getCategoryParentLinks, which
     * keeps soft-deleted categories' links.
     */
    categoryParentById?: CategoryParentMap;
    /**
     * Minor-unit exponent of `currencyId` (Phase A1, D8) - see
     * currencyFractionDigits. Defaults to 2.
     */
    fractionDigits?: number;
    /**
     * transaction id -> interest portion of a loan EMI payment (Phase 5).
     * When supplied, a transaction that is a recorded EMI payment counts
     * only its interest amount as budget expense - the principal
     * repayment never does. Omit it and EMI payments are treated as
     * ordinary expenses at face value.
     */
    emiInterestByTransactionId?: ReadonlyMap<string, number>;
    /**
     * Ids of every CREDIT_CARD-type account (Phase 5). Lets the
     * classifier drop a bank -> credit-card bill payment without
     * touching purchases booked on the card itself. Include soft-deleted
     * cards (Phase A4) - see BudgetService.getCreditCardAccountIds.
     */
    creditCardAccountIds?: ReadonlySet<string>;
    /**
     * Ids of every TRANSFER-type category: expenses in these are
     * transfers, never budget spending.
     */
    transferCategoryIds?: ReadonlySet<string>;
    /**
     * refund transaction id -> the original expense it refunds (Phase
     * A4, D7 - see buildRefundLinkMap / BudgetService.getRefundLinks).
     * Omit it and no income is treated as a refund.
     */
    refundOfTransactionById?: ReadonlyMap<string, string>;
}

/**
 * account id -> currency id, for `accountCurrencyById`. Accounts with no
 * currency are left out, so their transactions count in no currency.
 */
export function buildAccountCurrencyMap(
    accounts: readonly {
        id: string;
        currencyId: string | null | undefined;
    }[]
): Map<string, string> {
    const map = new Map<string, string>();

    for (const account of accounts) {
        if (account.currencyId) {
            map.set(account.id, account.currencyId);
        }
    }

    return map;
}

/**
 * account id -> business entity id (null for an account that belongs to
 * no entity), for `accountEntityById` (Phase A3, D5). A transaction's
 * entity is its account's entity - the same attribution the transaction
 * form and TransactionService use; nothing is inferred from categories
 * or category-to-entity mappings. An account's entity id is kept as
 * stored even when that entity has since been deleted, so its spending
 * is never re-attributed to another scope.
 */
/**
 * refund id -> original expense id, for `refundOfTransactionById`
 * (Phase A4, D7). Built from the explicit links only.
 */
export function buildRefundLinkMap(
    links: readonly {
        id: string;
        refundOfTransactionId: string | null | undefined;
    }[]
): Map<string, string> {
    const map = new Map<string, string>();

    for (const link of links) {
        if (link.refundOfTransactionId) {
            map.set(link.id, link.refundOfTransactionId);
        }
    }

    return map;
}

export function buildAccountEntityMap(
    accounts: readonly {
        id: string;
        // Required (not optional) so a caller passing accounts loaded
        // without the column fails to compile instead of silently
        // treating every account as Personal Finance.
        businessEntityId: string | null | undefined;
    }[]
): Map<string, string | null> {
    const map = new Map<string, string | null>();

    for (const account of accounts) {
        map.set(account.id, account.businessEntityId || null);
    }

    return map;
}

export function calculateBudgetSpending(
    input: CalculateBudgetSpendingInput
): BudgetSpendingSummary {
    const { budgets, month, currencyId } = input;

    const monthWindow: ClosedWindow = {
        start: toISODateString(startOfMonth(month)),
        end: toISODateString(endOfMonth(month)),
    };

    // Month applicability (any period overlapping the month), then
    // currency scoping. Active and inactive budgets are separated by
    // summarizeBudgetSpending.
    const applicableBudgets = selectBudgetsForMonth(
        budgets,
        month
    ).filter(budget => budget.currencyId === currencyId);

    // Month view: the ledger totals cover the calendar month. Each
    // budget line covers the period that contains the month - a MONTHLY
    // budget's period IS the month; a QUARTERLY / YEARLY period is shown
    // whole, never split (Phase A3, D4); a CUSTOM budget is its own
    // dates.
    const summary = summarizeBudgetSpending(
        input,
        applicableBudgets,
        () => ({
            inLedgerScope: date =>
                isWithinWindow(date, monthWindow),
            segmentRun: segment =>
                budgetPeriodsInSpan(segment, monthWindow),
            fallbackRun: () => ({
                start: monthWindow.start,
                end: monthWindow.end,
                periodCount: 1,
            }),
        })
    );

    return {
        monthStart: monthWindow.start,
        monthEnd: monthWindow.end,
        ...summary,
    };
}

export interface CalculateAllBudgetsSpendingInput
    extends Omit<CalculateBudgetSpendingInput, "month"> {
    /**
     * "Today" (Phase A1, D1; Phase A3 cutoff). Spending is counted
     * through this calendar date only: a transaction dated after it is
     * future-dated and left out of every All Budgets figure. An
     * open-ended recurring budget's line runs from its first period
     * through the period containing this date. Defaults to the current
     * date; the calendar date is the local one (toISODateString), the
     * app's convention, compared with each transaction's recorded date
     * (toLedgerDate).
     */
    asOf?: Date;
}

/**
 * "All Budgets" view: every budget in `currencyId`, whatever period it
 * covers - no calendar-month applicability filter. Reuses exactly the
 * same classification and aggregation as calculateBudgetSpending; only
 * the windows differ:
 *
 *  - Spending is counted through `asOf` (today) only. A future-dated
 *    transaction is excluded before anything is measured, so it is in
 *    no line's actual and in none of the totals (Phase A3).
 *  - A recurring (MONTHLY / QUARTERLY / YEARLY) budget is measured over
 *    all of its periods (budgetRecurrence.ts). One with an end date runs
 *    to its last period; an open-ended one runs through the period
 *    containing `asOf`, so no counted spending falls outside it. Its
 *    budget amount is its per-period amount for each of those periods.
 *  - A CUSTOM budget is measured over its own [startDate, endDate]
 *    against its single amount.
 *  - The ledger totals (totalExpense / unbudgeted / uncategorized)
 *    cover every counted expense from the first period start of the
 *    earliest budget in `currencyId` - active OR inactive (Phase A3) -
 *    through `asOf`. Unbudgeted is the part no active category budget
 *    claims: spending in a gap between budgets, or in a currency whose
 *    budgets are all inactive, is unbudgeted rather than invisible.
 *
 * When every included budget covers the same single calendar month
 * this yields exactly the month engine's numbers. `monthStart` /
 * `monthEnd` are "" - this summary is not bound to one span.
 */
export function calculateAllBudgetsSpending(
    input: CalculateAllBudgetsSpendingInput
): BudgetSpendingSummary {
    const { budgets, currencyId } = input;

    const asOfDate = toISODateString(input.asOf ?? new Date());

    const applicableBudgets = budgets.filter(
        budget => budget.currencyId === currencyId
    );

    const summary = summarizeBudgetSpending(
        input,
        applicableBudgets,
        () => {
            // Phase B1: a version that only starts after today has no
            // period through today, so it adds nothing to All Budgets.
            // The first segment always measures (at least its first
            // period - the pre-B1 rule).
            const segmentRun = (segment: Budget, index: number) =>
                index > 0 && toLedgerDate(segment.startDate) > asOfDate
                    ? null
                    : budgetPeriodsThrough(segment, asOfDate);

            // Ledger scope: from the earliest budget's first period
            // (active and inactive budgets alike - an inactive budget
            // still marks when budgeting began) through today - the
            // `countedThrough` cutoff below has already removed every
            // later row. With no budget in this currency there is no
            // scope at all.
            const ledgerStart = applicableBudgets.reduce<string | null>(
                (earliest, budget) => {
                    const { start } = budgetCoverage(budget);

                    return earliest === null || start < earliest
                        ? start
                        : earliest;
                },
                null
            );

            return {
                inLedgerScope: date =>
                    ledgerStart !== null && date >= ledgerStart,
                segmentRun,
                fallbackRun: (budget: Budget) =>
                    budgetPeriodsThrough(budget, asOfDate),
            };
        },
        // Count spending through today only - future-dated rows are
        // out of every figure, not just the ledger totals.
        { countedThrough: asOfDate }
    );

    return {
        monthStart: "",
        monthEnd: "",
        ...summary,
    };
}

export interface CalculateMonthRangeBudgetSpendingInput
    extends Omit<CalculateBudgetSpendingInput, "month"> {
    /** Inclusive month span (any dates within the first / last month). */
    range: BudgetMonthRange;
}

/**
 * "Year" / "Range" views: the budgets in `currencyId` with a period in
 * a span of whole calendar months (budgetAppliesToMonthRange). Same
 * classification and aggregation as the other views; only the windows
 * differ:
 *
 *  - The ledger totals cover the whole span, first day of the first
 *    month to last day of the last month.
 *  - Each budget line covers its whole periods that overlap the span
 *    (Phase A3, D4). A MONTHLY budget's periods are the span's months it
 *    applies to, so its line equals the sum of its Month-view lines; a
 *    QUARTERLY / YEARLY period that straddles the span's edge is shown
 *    whole, never split; a CUSTOM budget is its own dates. The budget
 *    amount is the per-period amount times the periods covered.
 *
 * `monthStart` / `monthEnd` carry the span's bounds.
 */
export function calculateMonthRangeBudgetSpending(
    input: CalculateMonthRangeBudgetSpendingInput
): BudgetSpendingSummary {
    const { budgets, range, currencyId } = input;

    const spanWindow: ClosedWindow = monthRangeBounds(range);

    const applicableBudgets = selectBudgetsForMonthRange(
        budgets,
        range
    ).filter(budget => budget.currencyId === currencyId);

    const summary = summarizeBudgetSpending(
        input,
        applicableBudgets,
        () => ({
            inLedgerScope: date =>
                isWithinWindow(date, spanWindow),
            segmentRun: segment =>
                budgetPeriodsInSpan(segment, spanWindow),
            fallbackRun: () => ({
                start: spanWindow.start,
                end: spanWindow.end,
                periodCount: 1,
            }),
        })
    );

    return {
        monthStart: spanWindow.start,
        monthEnd: spanWindow.end,
        ...summary,
    };
}

/**
 * "Year" view: the January - December span of `month`'s year (see
 * calculateMonthRangeBudgetSpending).
 */
export function calculateYearBudgetSpending(
    input: CalculateBudgetSpendingInput
): BudgetSpendingSummary {
    const { month, ...rest } = input;

    return calculateMonthRangeBudgetSpending({
        ...rest,
        range: yearMonthRange(month.getFullYear()),
    });
}

export interface CalculateBudgetSpendingForViewInput
    extends CalculateBudgetSpendingInput {
    viewMode: BudgetViewMode;
    /**
     * The selected month span - used only in "range" view, where it
     * falls back to the single `month` when omitted.
     */
    range?: BudgetMonthRange | null;
    /** "Today" for the All Budgets view - see CalculateAllBudgetsSpendingInput. */
    asOf?: Date;
}

// The Budgets page's single entry point: All Budgets, the selected year
// (`month`'s year), the selected month, or the selected month range.
// `month` is ignored in "all" and "range" view.
export function calculateBudgetSpendingForView(
    input: CalculateBudgetSpendingForViewInput
): BudgetSpendingSummary {
    const { viewMode, range, asOf, ...rest } = input;

    switch (viewMode) {
        case "all": {
            const { month: _month, ...allInput } = rest;

            return calculateAllBudgetsSpending({
                ...allInput,
                asOf,
            });
        }
        case "year":
            return calculateYearBudgetSpending(rest);
        case "month":
            return calculateBudgetSpending(rest);
        case "range":
            return calculateMonthRangeBudgetSpending({
                ...rest,
                range: range ?? {
                    start: rest.month,
                    end: rest.month,
                },
            });
    }
}

// ---------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------

/** Inclusive YYYY-MM-DD bounds; `end` null means open-ended. */
type BudgetDateWindow = BudgetPeriodWindow;

interface ClosedWindow extends BudgetDateWindow {
    end: string;
}

function isWithinWindow(
    date: string,
    window: BudgetDateWindow
): boolean {
    return (
        date >= window.start &&
        (window.end === null || date <= window.end)
    );
}

function isActiveBudget(budget: Pick<Budget, "isActive">): boolean {
    return Boolean(budget.isActive);
}

// ---------------------------------------------------------------------
// Entity scope (Phase A3, D5)
// ---------------------------------------------------------------------

/** The scope of spending on an account that belongs to no entity. */
const PERSONAL_SCOPE = "personal";

/**
 * A transaction whose account is unknown (missing from the map, or no
 * accountId at all). It still counts in the ledger totals, but no
 * budget - entity or Personal Finance - can claim it, because its
 * entity cannot be established.
 */
const UNATTRIBUTED_SCOPE = null;

type EntityScope = string | typeof UNATTRIBUTED_SCOPE;

function entityScopeKey(entityId: string): string {
    return `entity:${entityId}`;
}

/** A budget's scope: its entity, or Personal Finance when it has none. */
function budgetEntityScope(
    budget: Pick<Budget, "businessEntityId">
): string {
    return budget.businessEntityId
        ? entityScopeKey(budget.businessEntityId)
        : PERSONAL_SCOPE;
}

// ---------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------

/** How one view scopes the ledger and measures each budget line. */
interface ViewScope {
    /** Whether a counted expense on `date` feeds the ledger totals. */
    inLedgerScope: (date: string) => boolean;
    /**
     * The whole periods one version segment of a budget is measured
     * over (Phase B1 - see budgetVersions.ts), or null when none of its
     * periods is in the view. `index` is the segment's position.
     */
    segmentRun: (segment: Budget, index: number) => BudgetPeriodRun | null;
    /**
     * The line's run when no segment has one - the pre-B1 fallback
     * window of each view.
     */
    fallbackRun: (budget: Budget) => BudgetPeriodRun;
}

interface CountedExpense {
    /** The recorded calendar date, YYYY-MM-DD (toLedgerDate). */
    transactionDate: string;
    /**
     * Whole minor units of the report currency. Negative for a refund
     * (D7) - it reduces spending on its own date.
     */
    amountMinor: number;
    categoryId: string | null;
    /**
     * The expense's entity scope, or undefined when the caller supplied
     * no `accountEntityById` (entity scoping off - every budget may
     * claim it, the pre-A3 behaviour).
     */
    entityScope: EntityScope | undefined;
}

function percentOf(
    actualMinor: number,
    budgetMinor: number
): number {
    return budgetMinor > 0
        ? (actualMinor * 100) / budgetMinor
        : 0;
}

interface MeasuredSegment {
    run: BudgetPeriodRun;
    /**
     * The categories the segment claims (the budget's own, plus
     * subcategories when this version includes them - D6); null for an
     * overall budget.
     */
    categoryIds: ReadonlySet<string> | null;
}

interface MeasuredBudget {
    budget: Budget;
    /**
     * The latest measured version segment - its threshold, amount and
     * subcategory setting are what the line shows.
     */
    display: Budget;
    run: BudgetPeriodRun;
    periodMinor: number;
    budgetMinor: number;
    /**
     * Phase B1: the line's alert limit x 100, in minor units - each
     * version's threshold (%) times the budget it allocates, added up. One
     * version: threshold x budgetMinor, the pre-B1 limit exactly.
     */
    alertLimitX100: number;
    entityScope: string;
    /** One per version segment in the line (Phase B1); one without history. */
    segments: MeasuredSegment[];
}

/** A threshold as a finite number (anything else counts as 0, as before). */
function finiteThreshold(value: unknown): number {
    const numeric = Number(value);

    return Number.isFinite(numeric) ? numeric : 0;
}

// Does this budget's line claim the expense? Same entity scope (when
// scoping is on), and inside one of the line's version segments: its
// whole-period window and its category scope (the budget's category,
// its subcategories when that version includes them, or any category
// for an overall budget). With one segment this is the pre-B1 rule.
function budgetCoversExpense(
    line: MeasuredBudget,
    expense: CountedExpense
): boolean {
    if (
        expense.entityScope !== undefined &&
        expense.entityScope !== line.entityScope
    ) {
        return false;
    }

    return line.segments.some(
        segment =>
            (segment.categoryIds === null ||
                (expense.categoryId !== null &&
                    segment.categoryIds.has(expense.categoryId))) &&
            isWithinWindow(expense.transactionDate, segment.run)
    );
}

// One run spanning several segment runs (Phase B1): first start to last
// end (open when any is), periods added up.
function combineRuns(runs: readonly BudgetPeriodRun[]): BudgetPeriodRun {
    if (runs.length === 1) {
        return runs[0];
    }

    let start = runs[0].start;
    let end: string | null = runs[0].end;
    let periodCount = 0;

    for (const run of runs) {
        if (run.start < start) {
            start = run.start;
        }

        if (end !== null) {
            end = run.end === null ? null : run.end > end ? run.end : end;
        }

        periodCount += run.periodCount;
    }

    return { start, end, periodCount };
}

// The shared aggregation behind every view. `budgetsInView` are the
// budgets that apply to the view in the report currency, active and
// inactive. The ledger is classified first (dropping anything after
// `options.countedThrough`); `buildScope` then returns the view's ledger
// scope and line periods.
function summarizeBudgetSpending(
    input: Pick<
        CalculateBudgetSpendingInput,
        | "transactions"
        | "currencyId"
        | "accountCurrencyById"
        | "accountEntityById"
        | "categoryParentById"
        | "fractionDigits"
        | "emiInterestByTransactionId"
        | "creditCardAccountIds"
        | "transferCategoryIds"
        | "refundOfTransactionById"
    >,
    budgetsInView: readonly Budget[],
    buildScope: () => ViewScope,
    options: {
        /**
         * Inclusive YYYY-MM-DD cutoff: a counted expense dated after it is
         * dropped before measuring, so it reaches no line and no total.
         * Omitted - no cutoff (Month / Year / Range views).
         */
        countedThrough?: string;
    } = {}
): Omit<BudgetSpendingSummary, "monthStart" | "monthEnd"> {
    const applicableBudgets = budgetsInView.filter(isActiveBudget);
    const inactiveBudgets = budgetsInView.filter(
        budget => !isActiveBudget(budget)
    );

    const {
        transactions,
        currencyId,
        accountCurrencyById,
        accountEntityById,
        categoryParentById,
        refundOfTransactionById,
        emiInterestByTransactionId,
        creditCardAccountIds,
        transferCategoryIds,
    } = input;

    const fractionDigits =
        input.fractionDigits ??
        DEFAULT_CURRENCY_FRACTION_DIGITS;

    const toMinor = (value: unknown) =>
        toMinorUnits(value, fractionDigits);
    const fromMinor = (value: number) =>
        fromMinorUnits(value, fractionDigits);

    const classificationContext: BudgetSpendingContext = {
        emiInterestByTransactionId,
        creditCardAccountIds,
        transferCategoryIds,
        // Phase A4 (D9): pending rows are not actual spending.
        excludePending: true,
    };

    // D5: a transaction's entity is its account's entity. Exactly one
    // scope per transaction - an entity, Personal Finance (an account
    // with no entity) or unattributed (account unknown).
    const entityScopeOf = (
        entry: BudgetLedgerEntry
    ): EntityScope | undefined => {
        if (!accountEntityById) {
            return undefined;
        }

        if (
            entry.accountId === undefined ||
            !accountEntityById.has(entry.accountId)
        ) {
            return UNATTRIBUTED_SCOPE;
        }

        const entityId = accountEntityById.get(entry.accountId);

        return entityId ? entityScopeKey(entityId) : PERSONAL_SCOPE;
    };

    // --- classify the ledger once, in the report currency ---
    const counted: CountedExpense[] = [];

    // D7: the expenses a refund may reduce (counted spending in this
    // currency, whatever its date) and the linked refunds found.
    const refundableOriginals = new Map<
        string,
        Pick<CountedExpense, "categoryId" | "entityScope" | "amountMinor">
    >();
    const linkedRefunds: {
        id: string;
        originalId: string;
        transactionDate: string;
        amountMinor: number;
    }[] = [];

    for (const entry of transactions) {
        // D7: an income row explicitly linked to an expense is a refund.
        // Its currency, category and entity are the ORIGINAL's, so it is
        // set aside here and applied once the originals are known.
        const refundOf =
            entry.id != null && entry.type === "income"
                ? refundOfTransactionById?.get(entry.id)
                : undefined;

        if (refundOf !== undefined) {
            const refundDate = toLedgerDate(entry.transactionDate);

            if (
                !entry.deletedAt &&
                !isPendingTransactionStatus(entry.status) &&
                (options.countedThrough === undefined ||
                    refundDate <= options.countedThrough)
            ) {
                linkedRefunds.push({
                    id: entry.id as string,
                    originalId: refundOf,
                    transactionDate: refundDate,
                    amountMinor: toMinor(Math.abs(Number(entry.amount) || 0)),
                });
            }

            continue;
        }

        // D3: a transaction's currency is its account's currency.
        if (
            accountCurrencyById &&
            (entry.accountId === undefined ||
                accountCurrencyById.get(entry.accountId) !==
                    currencyId)
        ) {
            continue;
        }

        // Phase 5: one place decides whether this row is spending and
        // for how much.
        const classification = classifyBudgetTransaction(
            entry,
            classificationContext
        );

        if (!classification.include) {
            continue;
        }

        const transactionDate = toLedgerDate(
            entry.transactionDate
        );

        const expense: CountedExpense = {
            transactionDate,
            amountMinor: toMinor(classification.amount),
            categoryId: entry.categoryId,
            entityScope: entityScopeOf(entry),
        };

        // Refundable whatever its date - a refund applies on its own date.
        if (entry.id != null) {
            refundableOriginals.set(entry.id, expense);
        }

        if (
            options.countedThrough !== undefined &&
            transactionDate > options.countedThrough
        ) {
            continue;
        }

        counted.push(expense);
    }

    // D7: each refund as a negative expense on its own date, in its
    // original's category and entity scope. A refund whose original is
    // not counted spending in this currency is ignored. In date order,
    // the refunds of one expense never reduce more than it counted.
    const refundedMinorByOriginal = new Map<string, number>();

    for (const refund of [...linkedRefunds].sort((a, b) =>
        a.transactionDate === b.transactionDate
            ? a.id.localeCompare(b.id)
            : a.transactionDate.localeCompare(b.transactionDate)
    )) {
        const original = refundableOriginals.get(refund.originalId);

        if (!original) {
            continue;
        }

        const alreadyMinor =
            refundedMinorByOriginal.get(refund.originalId) ?? 0;
        const appliedMinor = Math.min(
            refund.amountMinor,
            Math.max(0, original.amountMinor - alreadyMinor)
        );

        if (appliedMinor <= 0) {
            continue;
        }

        refundedMinorByOriginal.set(
            refund.originalId,
            alreadyMinor + appliedMinor
        );

        counted.push({
            transactionDate: refund.transactionDate,
            amountMinor: -appliedMinor,
            categoryId: original.categoryId,
            entityScope: original.entityScope,
        });
    }

    const scope = buildScope();

    // --- per-budget lines ---
    // A line covers whole periods, which may reach outside the view's
    // ledger scope (a quarter shown in one Month view), so lines read
    // every counted expense, not only the in-scope ones.
    // Phase B1: a line is measured over the budget's version segments
    // that the view reaches. Each segment's periods are priced at that
    // version's amount, so an edit never re-prices an earlier period. A
    // budget without history is one segment - the pre-B1 measurement.
    const measure = (budget: Budget): MeasuredBudget => {
        const segments = budgetSegments(budget);

        let parts = segments
            .map((segment, index) => ({
                segment,
                run: scope.segmentRun(segment, index),
            }))
            .filter(
                (part): part is { segment: Budget; run: BudgetPeriodRun } =>
                    part.run !== null
            );

        if (parts.length === 0) {
            parts = [{ segment: segments[0], run: scope.fallbackRun(budget) }];
        }

        const display = parts[parts.length - 1].segment;

        return {
            budget,
            display,
            run: combineRuns(parts.map(part => part.run)),
            periodMinor: toMinor(display.amount),
            budgetMinor: parts.reduce(
                (sum, part) =>
                    sum + toMinor(part.segment.amount) * part.run.periodCount,
                0
            ),
            // Each version's periods are held to that version's own
            // threshold - a later threshold never re-judges history.
            alertLimitX100: parts.reduce(
                (sum, part) =>
                    sum +
                    // threshold x (integer budget) - the same operation
                    // order as the pre-B1 threshold x budgetMinor.
                    finiteThreshold(part.segment.alertThreshold) *
                        (toMinor(part.segment.amount) * part.run.periodCount),
                0
            ),
            entityScope: budgetEntityScope(budget),
            segments: parts.map(part => ({
                run: part.run,
                categoryIds: budgetCategoryIds(
                    part.segment,
                    categoryParentById
                ),
            })),
        };
    };

    const toLine = (line: MeasuredBudget): BudgetSpendingLine =>
        buildLine(
            line,
            counted.reduce(
                (sum, expense) =>
                    budgetCoversExpense(line, expense)
                        ? sum + expense.amountMinor
                        : sum,
                0
            ),
            fromMinor
        );

    const measured = applicableBudgets.map(measure);
    const lines = measured.map(toLine);

    // Inactive budgets: measured the same way over the same counted
    // expenses, reported separately and kept out of every total.
    const inactiveLines = inactiveBudgets.map(measure).map(toLine);

    // --- category-budget-scoped totals ---
    // Each expense counts at most once, even when two budgets cover it
    // (two budgets for one category, overlapping periods, or a parent
    // budget that includes subcategories next to a subcategory's own
    // budget - D6), so spend is never counted twice. Overall
    // (null-category) budgets are excluded, as before.
    const categoryLines = measured.filter(
        line => line.budget.categoryId !== null
    );

    let budgetedActualMinor = 0;
    let budgetedInScopeMinor = 0;
    let uncategorizedMinor = 0;
    let totalExpenseMinor = 0;

    for (const expense of counted) {
        const inScope = scope.inLedgerScope(expense.transactionDate);

        if (inScope) {
            totalExpenseMinor += expense.amountMinor;

            if (expense.categoryId === null) {
                uncategorizedMinor += expense.amountMinor;
            }
        }

        if (
            expense.categoryId !== null &&
            categoryLines.some(line =>
                budgetCoversExpense(line, expense)
            )
        ) {
            budgetedActualMinor += expense.amountMinor;

            if (inScope) {
                budgetedInScopeMinor += expense.amountMinor;
            }
        }
    }

    const totalBudgetMinor = categoryLines.reduce(
        (sum, line) => sum + line.budgetMinor,
        0
    );

    return {
        currencyId,
        fractionDigits,
        lines,
        inactiveLines,
        totalBudgetAmount: fromMinor(totalBudgetMinor),
        budgetedActual: fromMinor(budgetedActualMinor),
        totalRemaining: fromMinor(
            totalBudgetMinor - budgetedActualMinor
        ),
        totalPercentageUsed: percentOf(
            budgetedActualMinor,
            totalBudgetMinor
        ),
        totalOverBudget:
            budgetedActualMinor > totalBudgetMinor,
        totalExpense: fromMinor(totalExpenseMinor),
        // Spending in the view that no active category budget claims.
        // Uses the in-scope covered amount: a Quarterly line's actual
        // may include months outside the view, which are not part of
        // this view's spending.
        unbudgetedSpending: fromMinor(
            totalExpenseMinor - budgetedInScopeMinor
        ),
        uncategorizedSpending: fromMinor(uncategorizedMinor),
    };
}

function buildLine(
    line: MeasuredBudget,
    actualMinor: number,
    fromMinor: (value: number) => number
): BudgetSpendingLine {
    const { budget, display, run, periodMinor, budgetMinor, alertLimitX100 } = line;

    const overBudget = actualMinor > budgetMinor;

    // Phase B1: echoed for display only - the latest version's threshold
    // (the budget's own when it has no history).
    const alertThreshold = finiteThreshold(display.alertThreshold);

    // actual / budget * 100 >= threshold, cross-multiplied so the
    // comparison is made on the integer minor units, not on a divided
    // percentage (0.57 * 100 is 56.99999999999999 in binary). Phase B1:
    // against the line's aggregate limit - each version's threshold times
    // its own budget - which for one version is threshold x budget, the
    // pre-B1 comparison exactly.
    const reachedThreshold =
        actualMinor * 100 >= alertLimitX100;

    const thresholdState: BudgetThresholdState = overBudget
        ? "over"
        : actualMinor > 0 && reachedThreshold
            ? "approaching"
            : "ok";

    return {
        budgetId: budget.id,
        budgetName: budget.name,
        categoryId: budget.categoryId,
        businessEntityId: budget.businessEntityId ?? null,
        includeChildCategories:
            budgetIncludesChildCategories(display),
        periodType: budget.periodType,
        periodStart: run.start,
        periodEnd: run.end,
        budgetAmount: fromMinor(budgetMinor),
        periodAmount: fromMinor(periodMinor),
        periodCount: run.periodCount,
        actualAmount: fromMinor(actualMinor),
        remainingAmount: fromMinor(budgetMinor - actualMinor),
        percentageUsed: percentOf(actualMinor, budgetMinor),
        overBudget,
        alertThreshold,
        thresholdState,
        isActive: isActiveBudget(budget),
        // Only present when the line spans more than one version.
        ...(line.segments.length > 1
            ? { versionCount: line.segments.length }
            : {}),
    };
}
