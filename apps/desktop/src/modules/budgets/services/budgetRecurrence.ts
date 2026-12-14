import type { Budget } from "../types";

// ---------------------------------------------------------------------
// Phase A3 (D4) - budget periods
//
// One pure definition of a budget's periods, shared by applicability
// (budgetPeriod.ts), the spending engine (budgetSpending.ts) and
// duplicate detection (budgetValidation.ts).
//
//  - MONTHLY   - consecutive calendar months.
//  - QUARTERLY - consecutive three-month periods anchored to the
//                budget's start month (start in Feb: Feb-Apr, May-Jul...).
//  - YEARLY    - consecutive twelve-month periods anchored to the start
//                month (start in April: April - March, a financial year).
//  - CUSTOM    - one period, exactly startDate .. endDate (inclusive).
//
// Recurring periods are whole calendar months and are never split or
// prorated:
//  - The first period begins on the first day of the start month, even
//    when startDate falls later in that month (a partial first month is
//    a full period with the full amount).
//  - endDate stops new periods from starting: the last period is the one
//    containing endDate, and it is kept whole (a partial last period is
//    a full period with the full amount).
//  - No endDate - the budget recurs indefinitely.
//
// Any other / missing period type is measured like CUSTOM over its own
// [startDate, endDate] dates - exactly how such values behaved before.
//
// All bounds are inclusive YYYY-MM-DD strings, computed on year/month
// integers (no Date, so no time-zone drift).
// ---------------------------------------------------------------------

const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

// Phase A1 - date boundaries. Every period bound is an inclusive
// YYYY-MM-DD string and dates are compared as strings, so a stored value
// carrying a time ("2026-03-31T10:00:00", "2026-03-31 10:00:00") sorted
// AFTER the "2026-03-31" bound and silently fell out of the last day of
// its period. A value is reduced to its recorded calendar date - the
// same date-prefix convention the rest of the app uses (no time-zone
// shift is applied). Anything that is not ISO-shaped is returned
// unchanged, exactly as it was compared before.
export function toLedgerDate(value: string): string {
    return ISO_DATE_PREFIX.test(value)
        ? value.slice(0, 10)
        : value;
}

export type BudgetPeriodShape = Pick<Budget, "startDate" | "endDate"> & {
    /** Omitted by some callers - then measured like CUSTOM. */
    periodType?: string | null;
};

/** Inclusive YYYY-MM-DD bounds; `end` null means open-ended. */
export interface BudgetPeriodWindow {
    start: string;
    end: string | null;
}

/** A run of consecutive whole periods of one budget. */
export interface BudgetPeriodRun extends BudgetPeriodWindow {
    /** How many of the budget's periods the run spans. */
    periodCount: number;
}

/**
 * Months per period for a recurring period type, or null for CUSTOM and
 * any unrecognised / missing value.
 */
export function periodLengthInMonths(
    periodType: string | null | undefined
): number | null {
    switch ((periodType ?? "").trim().toUpperCase()) {
        case "MONTHLY":
            return 1;
        case "QUARTERLY":
            return 3;
        case "YEARLY":
            return 12;
        default:
            return null;
    }
}

export function isRecurringPeriodType(
    periodType: string | null | undefined
): boolean {
    return periodLengthInMonths(periodType) !== null;
}

// --- month arithmetic on "YYYY-MM-..." strings ---

function monthIndex(date: string): number {
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));

    return year * 12 + (month - 1);
}

function pad(value: number, width: number): string {
    return String(value).padStart(width, "0");
}

function monthStartFromIndex(index: number): string {
    const year = Math.floor(index / 12);
    const month = index - year * 12 + 1;

    return `${pad(year, 4)}-${pad(month, 2)}-01`;
}

function monthEndFromIndex(index: number): string {
    const year = Math.floor(index / 12);
    const month = index - year * 12 + 1;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();

    return `${pad(year, 4)}-${pad(month, 2)}-${pad(lastDay, 2)}`;
}

interface RecurrenceShape {
    /** Month index of the first period's first month. */
    anchor: number;
    /** Months per period. */
    length: number;
    /** Index (0-based) of the last period, or null when open-ended. */
    lastPeriod: number | null;
}

function recurrenceOf(
    budget: BudgetPeriodShape
): RecurrenceShape | null {
    const length = periodLengthInMonths(budget.periodType);

    if (length === null) {
        return null;
    }

    const anchor = monthIndex(toLedgerDate(budget.startDate));
    const end = budget.endDate ? toLedgerDate(budget.endDate) : null;

    return {
        anchor,
        length,
        // An end date before the start (rejected by validation, but
        // possible in old data) still leaves the first period.
        lastPeriod:
            end === null
                ? null
                : Math.max(
                      0,
                      Math.floor((monthIndex(end) - anchor) / length)
                  ),
    };
}

function periodIndexOf(shape: RecurrenceShape, date: string): number {
    return Math.floor((monthIndex(date) - shape.anchor) / shape.length);
}

function runOf(
    shape: RecurrenceShape,
    first: number,
    last: number
): BudgetPeriodRun {
    return {
        start: monthStartFromIndex(shape.anchor + first * shape.length),
        end: monthEndFromIndex(
            shape.anchor + (last + 1) * shape.length - 1
        ),
        periodCount: last - first + 1,
    };
}

/** A CUSTOM (or unrecognised) budget's own dates. */
function ownWindow(budget: BudgetPeriodShape): BudgetPeriodWindow {
    return {
        start: toLedgerDate(budget.startDate),
        end: budget.endDate ? toLedgerDate(budget.endDate) : null,
    };
}

/**
 * Everything the budget's periods cover: from the first day of its first
 * period to the last day of its last period (null when open-ended).
 */
export function budgetCoverage(
    budget: BudgetPeriodShape
): BudgetPeriodWindow {
    const shape = recurrenceOf(budget);

    if (shape === null) {
        return ownWindow(budget);
    }

    if (shape.lastPeriod === null) {
        return {
            start: monthStartFromIndex(shape.anchor),
            end: null,
        };
    }

    const { start, end } = runOf(shape, 0, shape.lastPeriod);

    return { start, end };
}

/**
 * The budget's whole periods that overlap the inclusive span
 * [start, end], as one run - or null when none does. Periods are never
 * clipped to the span: a quarter that merely touches the span is
 * returned complete.
 */
export function budgetPeriodsInSpan(
    budget: BudgetPeriodShape,
    span: { start: string; end: string }
): BudgetPeriodRun | null {
    const shape = recurrenceOf(budget);

    if (shape === null) {
        const own = ownWindow(budget);

        if (
            own.start > span.end ||
            (own.end !== null && own.end < span.start)
        ) {
            return null;
        }

        return { ...own, periodCount: 1 };
    }

    const first = Math.max(0, periodIndexOf(shape, span.start));
    const lastInSpan = periodIndexOf(shape, span.end);
    const last =
        shape.lastPeriod === null
            ? lastInSpan
            : Math.min(shape.lastPeriod, lastInSpan);

    if (last < first) {
        return null;
    }

    return runOf(shape, first, last);
}

/**
 * Every period of the budget up to `horizon` (All Budgets view). A
 * budget with an end date runs to its last period regardless of the
 * horizon; an open-ended one runs through the period containing the
 * horizon, and always includes at least its first period.
 */
export function budgetPeriodsThrough(
    budget: BudgetPeriodShape,
    horizon: string
): BudgetPeriodRun {
    const shape = recurrenceOf(budget);

    if (shape === null) {
        return { ...ownWindow(budget), periodCount: 1 };
    }

    const last =
        shape.lastPeriod !== null
            ? shape.lastPeriod
            : Math.max(0, periodIndexOf(shape, horizon));

    return runOf(shape, 0, last);
}

/** Whether the budget has any period overlapping the inclusive span. */
export function budgetCoversSpan(
    budget: BudgetPeriodShape,
    span: { start: string; end: string }
): boolean {
    return budgetPeriodsInSpan(budget, span) !== null;
}
