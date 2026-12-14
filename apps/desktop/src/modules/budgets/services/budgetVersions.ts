import type {
    Budget,
    BudgetRowSnapshot,
    BudgetVersion,
    BudgetVersionValues,
} from "../types";

import {
    periodLengthInMonths,
    toLedgerDate,
} from "./budgetRecurrence";

// ---------------------------------------------------------------------
// Phase B1 - effective-dated budget versions (pure).
//
// A budget's live versions split its life into SEGMENTS: each version
// applies from its effectiveFrom (the first day of one of the budget's
// periods) until the day before the next live version starts; the last
// one runs to the budget's own end. The first segment always starts on
// the budget's own startDate. Every segment is an ordinary Budget-shaped
// value, so the A3 period rules (budgetRecurrence.ts) measure it
// unchanged - and because every effectiveFrom is a period boundary, a
// segment boundary never splits a period.
//
// A budget without history (no `history`, or no live versions - before
// migration 057, or a budget created by older code) is ONE segment: the
// budget itself. That is the A1-A4 behaviour, exactly.
//
// Fields that are fixed for the whole budget (category, business entity,
// currency, period type, name, start date, active state) are always read
// from the budget itself; only amount, alert threshold and the
// include-subcategories setting vary by segment.
// ---------------------------------------------------------------------

export type BudgetVersionField = keyof BudgetVersionValues;

export const BUDGET_VERSION_FIELDS: readonly BudgetVersionField[] = [
    "amount",
    "alertThreshold",
    "includeChildCategories",
];

export const BUDGET_ROW_FIELDS: readonly (keyof BudgetRowSnapshot)[] = [
    "name",
    "categoryId",
    "businessEntityId",
    "currencyId",
    "periodType",
    "startDate",
    "endDate",
    "isActive",
];

/** The fields that define WHAT a budget measures. */
export const BUDGET_IDENTITY_FIELDS: readonly (keyof BudgetRowSnapshot)[] = [
    "categoryId",
    "businessEntityId",
    "currencyId",
    "periodType",
];

// --- month arithmetic on YYYY-MM-DD strings (no Date, no time zone) ---

export function monthIndexOf(date: string): number {
    return Number(date.slice(0, 4)) * 12 + (Number(date.slice(5, 7)) - 1);
}

function pad(value: number, width: number): string {
    return String(value).padStart(width, "0");
}

export function monthStartOfIndex(index: number): string {
    const year = Math.floor(index / 12);
    const month = index - year * 12 + 1;

    return `${pad(year, 4)}-${pad(month, 2)}-01`;
}

export function monthEndOfIndex(index: number): string {
    const year = Math.floor(index / 12);
    const month = index - year * 12 + 1;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();

    return `${pad(year, 4)}-${pad(month, 2)}-${pad(lastDay, 2)}`;
}

/** The first day of the month containing `date`. */
export function monthStartOf(date: string): string {
    return monthStartOfIndex(monthIndexOf(toLedgerDate(date)));
}

/** The calendar day before a YYYY-MM-DD date. */
export function dayBefore(date: string): string {
    const day = new Date(`${toLedgerDate(date)}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - 1);

    return day.toISOString().slice(0, 10);
}

/** The calendar day after a YYYY-MM-DD date. */
export function dayAfter(date: string): string {
    const day = new Date(`${toLedgerDate(date)}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + 1);

    return day.toISOString().slice(0, 10);
}

/** The local calendar date, YYYY-MM-DD (the app's "today"). */
export function localToday(now: Date = new Date()): string {
    return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1, 2)}-${pad(now.getDate(), 2)}`;
}

// ---------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------

type PeriodShape = Pick<Budget, "startDate" | "endDate" | "periodType">;

/** A budget's live versions, ordered by effectiveFrom. */
export function liveVersionsOf(
    budget: Pick<Budget, "history">
): BudgetVersion[] {
    return (budget.history?.versions ?? [])
        .filter(version => !version.supersededAt)
        .sort((a, b) =>
            a.effectiveFrom < b.effectiveFrom
                ? -1
                : a.effectiveFrom > b.effectiveFrom
                    ? 1
                    : 0
        );
}

/** The row's own versioned values (the copy columns). */
export function rowVersionValues(
    budget: Pick<Budget, "amount" | "alertThreshold" | "includeChildCategories">
): BudgetVersionValues {
    return {
        amount: Number(budget.amount),
        alertThreshold: Number(budget.alertThreshold),
        includeChildCategories: Boolean(budget.includeChildCategories),
    };
}

export function versionValues(
    version: BudgetVersionValues
): BudgetVersionValues {
    return {
        amount: Number(version.amount),
        alertThreshold: Number(version.alertThreshold),
        includeChildCategories: Boolean(version.includeChildCategories),
    };
}

const VALUE_EPSILON = 1e-9;

export function sameVersionValues(
    a: BudgetVersionValues,
    b: BudgetVersionValues
): boolean {
    return changedVersionFields(a, b).length === 0;
}

export function changedVersionFields(
    from: BudgetVersionValues,
    to: BudgetVersionValues
): BudgetVersionField[] {
    const changed: BudgetVersionField[] = [];

    if (Math.abs(Number(from.amount) - Number(to.amount)) > VALUE_EPSILON) {
        changed.push("amount");
    }

    if (
        Math.abs(Number(from.alertThreshold) - Number(to.alertThreshold)) >
        VALUE_EPSILON
    ) {
        changed.push("alertThreshold");
    }

    if (
        Boolean(from.includeChildCategories) !==
        Boolean(to.includeChildCategories)
    ) {
        changed.push("includeChildCategories");
    }

    return changed;
}

/**
 * The live versions that actually shape the budget's segments: the
 * version in force at the start (the latest one dated on or before the
 * start month - or the earliest when none is), then every later version
 * that starts inside the budget's coverage. A CUSTOM budget has one
 * period, so only its first version counts.
 */
function effectiveVersions(budget: Budget): BudgetVersion[] {
    const live = liveVersionsOf(budget);

    if (live.length === 0) {
        return [];
    }

    const startMonth = monthStartOf(budget.startDate);
    const atOrBefore = live.filter(v => v.effectiveFrom <= startMonth);
    const first = atOrBefore.length > 0
        ? atOrBefore[atOrBefore.length - 1]
        : live[0];

    if (periodLengthInMonths(budget.periodType) === null) {
        return [first];
    }

    const coverageEnd = budget.endDate
        ? normalizeBudgetEndDate(budget, budget.endDate)
        : null;

    const later = live.filter(
        v =>
            v.effectiveFrom > first.effectiveFrom &&
            v.effectiveFrom > startMonth &&
            (coverageEnd === null || v.effectiveFrom <= coverageEnd)
    );

    return [first, ...later];
}

/**
 * The budget split into effective-dated segments (see the header). One
 * segment - the budget itself - when it has no history.
 */
export function budgetSegments(budget: Budget): Budget[] {
    const versions = effectiveVersions(budget);

    if (versions.length === 0) {
        return [budget];
    }

    return versions.map((version, index) => {
        const next = versions[index + 1];

        return {
            ...budget,
            startDate: index === 0 ? budget.startDate : version.effectiveFrom,
            endDate: next ? dayBefore(next.effectiveFrom) : budget.endDate,
            amount: Number(version.amount),
            alertThreshold: Number(version.alertThreshold),
            includeChildCategories: Boolean(version.includeChildCategories),
            history: undefined,
        };
    });
}

/**
 * The versioned values in force on `date`: the latest live version that
 * starts on or before it (the first version before the first one starts),
 * or the row's own values when the budget has no history.
 */
export function effectiveValuesAt(
    budget: Budget,
    date: string
): BudgetVersionValues {
    const segments = budgetSegments(budget);
    const day = toLedgerDate(date);

    let found = segments[0];

    for (const segment of segments) {
        if (toLedgerDate(segment.startDate) <= day) {
            found = segment;
        }
    }

    return rowVersionValues(found);
}

// ---------------------------------------------------------------------
// Periods and "today"
// ---------------------------------------------------------------------

export interface BudgetPeriod {
    /** Inclusive YYYY-MM-DD bounds; `end` null only for an open CUSTOM. */
    start: string;
    end: string | null;
}

export type BudgetLifeStatus = "notStarted" | "inProgress" | "ended";

export interface BudgetPeriodStatus {
    status: BudgetLifeStatus;
    /** The period containing today (inProgress only). */
    current: BudgetPeriod | null;
    first: BudgetPeriod;
    /** The budget's last period, null when open-ended. */
    last: BudgetPeriod | null;
}

/**
 * Where "today" falls in the budget's life. A recurring period is a whole
 * calendar-month run anchored to the start month (A3); a CUSTOM budget's
 * one period is exactly its own dates.
 */
export function budgetPeriodStatus(
    budget: PeriodShape,
    today: string
): BudgetPeriodStatus {
    const day = toLedgerDate(today);
    const length = periodLengthInMonths(budget.periodType);

    if (length === null) {
        const own: BudgetPeriod = {
            start: toLedgerDate(budget.startDate),
            end: budget.endDate ? toLedgerDate(budget.endDate) : null,
        };

        const status: BudgetLifeStatus =
            day < own.start
                ? "notStarted"
                : own.end !== null && day > own.end
                    ? "ended"
                    : "inProgress";

        return {
            status,
            current: status === "inProgress" ? own : null,
            first: own,
            last: own.end === null ? null : own,
        };
    }

    const anchor = monthIndexOf(toLedgerDate(budget.startDate));
    const periodAt = (index: number): BudgetPeriod => ({
        start: monthStartOfIndex(anchor + index * length),
        end: monthEndOfIndex(anchor + (index + 1) * length - 1),
    });

    const lastIndex = budget.endDate
        ? Math.max(
              0,
              Math.floor(
                  (monthIndexOf(toLedgerDate(budget.endDate)) - anchor) / length
              )
          )
        : null;

    const todayIndex = Math.floor((monthIndexOf(day) - anchor) / length);

    const status: BudgetLifeStatus =
        todayIndex < 0
            ? "notStarted"
            : lastIndex !== null && todayIndex > lastIndex
                ? "ended"
                : "inProgress";

    return {
        status,
        current: status === "inProgress" ? periodAt(todayIndex) : null,
        first: periodAt(0),
        last: lastIndex === null ? null : periodAt(lastIndex),
    };
}

/**
 * Normalizes an end date to the end of the last covered anchored period
 * (a recurring period is never split - A3). A CUSTOM budget's end date is
 * its own exact last day.
 */
export function normalizeBudgetEndDate(
    budget: Pick<Budget, "startDate" | "periodType">,
    endDate: string
): string {
    const length = periodLengthInMonths(budget.periodType);
    const end = toLedgerDate(endDate);

    if (length === null) {
        return end;
    }

    const anchor = monthIndexOf(toLedgerDate(budget.startDate));
    const index = Math.max(
        0,
        Math.floor((monthIndexOf(end) - anchor) / length)
    );

    return monthEndOfIndex(anchor + (index + 1) * length - 1);
}

/** Is `date` the first day of one of the budget's periods? */
export function isBudgetPeriodBoundary(
    budget: Pick<Budget, "startDate" | "periodType">,
    date: string
): boolean {
    const day = toLedgerDate(date);

    if (!day.endsWith("-01")) {
        return false;
    }

    const length = periodLengthInMonths(budget.periodType);
    const anchor = monthIndexOf(toLedgerDate(budget.startDate));
    const offset = monthIndexOf(day) - anchor;

    if (length === null) {
        return offset === 0;
    }

    return offset >= 0 && offset % length === 0;
}

/** The budget's coverage end - null when open-ended. */
export function budgetCoverageEnd(budget: PeriodShape): string | null {
    return budget.endDate
        ? normalizeBudgetEndDate(budget, budget.endDate)
        : null;
}

/** A period with everything that decides how it is measured. */
export interface BudgetPeriodValues extends BudgetPeriod {
    /** Comparable key of the period's values and identity. */
    key: string;
}

/**
 * Every period of the budget that starts on or before `through`, with
 * the values and identity that measure it.
 */
export function enumerateBudgetPeriods(
    budget: Budget,
    through: string
): BudgetPeriodValues[] {
    const bound = toLedgerDate(through);
    const length = periodLengthInMonths(budget.periodType);

    const keyOf = (period: BudgetPeriod): string => {
        const values = effectiveValuesAt(budget, period.start);

        return JSON.stringify([
            values.amount,
            values.alertThreshold,
            budget.categoryId ? values.includeChildCategories : false,
            budget.categoryId ?? null,
            budget.businessEntityId ?? null,
            budget.currencyId,
            budget.periodType,
        ]);
    };

    if (length === null) {
        const own: BudgetPeriod = {
            start: toLedgerDate(budget.startDate),
            end: budget.endDate ? toLedgerDate(budget.endDate) : null,
        };

        return own.start <= bound ? [{ ...own, key: keyOf(own) }] : [];
    }

    const status = budgetPeriodStatus(budget, bound);
    const anchor = monthIndexOf(toLedgerDate(budget.startDate));
    const lastIndex = status.last
        ? Math.floor((monthIndexOf(status.last.start) - anchor) / length)
        : Number.POSITIVE_INFINITY;
    const boundIndex = Math.floor((monthIndexOf(bound) - anchor) / length);
    const upTo = Math.min(lastIndex, boundIndex);

    const periods: BudgetPeriodValues[] = [];

    for (let index = 0; index <= upTo; index += 1) {
        const period: BudgetPeriod = {
            start: monthStartOfIndex(anchor + index * length),
            end: monthEndOfIndex(anchor + (index + 1) * length - 1),
        };

        periods.push({ ...period, key: keyOf(period) });
    }

    return periods;
}

/** Periods that ended before `today`. */
function completedPeriods(
    budget: Budget,
    today: string
): BudgetPeriodValues[] {
    const day = toLedgerDate(today);

    return enumerateBudgetPeriods(budget, day).filter(
        period => period.end !== null && period.end < day
    );
}

/**
 * The completed periods (ended before today) whose budget figures differ
 * between two states of a budget - added, removed or measured
 * differently. Empty means the change leaves history untouched. The
 * active state is not part of a period's figures (A2 is unchanged), and
 * neither is the name.
 */
export function completedPeriodChanges(
    before: Budget,
    after: Budget,
    today: string
): BudgetPeriod[] {
    const beforeMap = new Map(
        completedPeriods(before, today).map(p => [`${p.start}|${p.end}`, p])
    );
    const afterMap = new Map(
        completedPeriods(after, today).map(p => [`${p.start}|${p.end}`, p])
    );

    const changed = new Map<string, BudgetPeriod>();

    for (const [key, period] of beforeMap) {
        if (afterMap.get(key)?.key !== period.key) {
            changed.set(key, { start: period.start, end: period.end });
        }
    }

    for (const [key, period] of afterMap) {
        if (beforeMap.get(key)?.key !== period.key) {
            changed.set(key, { start: period.start, end: period.end });
        }
    }

    return [...changed.values()].sort((a, b) =>
        a.start < b.start ? -1 : a.start > b.start ? 1 : 0
    );
}

/**
 * The versioned values the budget shows "now": the current period's when
 * it is in progress, the first period's before it starts, the last
 * period's once it has ended.
 */
export function currentBudgetValues(
    budget: Budget,
    today: string
): BudgetVersionValues {
    const status = budgetPeriodStatus(budget, today);
    const at =
        status.current?.start ??
        (status.status === "notStarted"
            ? status.first.start
            : status.last?.start ?? status.first.start);

    return effectiveValuesAt(budget, at);
}

// ---------------------------------------------------------------------
// Row snapshots and drift
// ---------------------------------------------------------------------

export function rowSnapshotOf(budget: Budget): BudgetRowSnapshot {
    return normalizeRowSnapshot({
        name: budget.name,
        categoryId: budget.categoryId,
        businessEntityId: budget.businessEntityId,
        currencyId: budget.currencyId,
        periodType: budget.periodType,
        startDate: budget.startDate,
        endDate: budget.endDate,
        isActive: budget.isActive,
    });
}

/** "" and undefined are null; isActive a boolean (0/1 accepted). */
export function normalizeRowSnapshot(
    raw: Partial<Record<keyof BudgetRowSnapshot, unknown>>
): BudgetRowSnapshot {
    const text = (value: unknown): string | null =>
        value === null || value === undefined || value === ""
            ? null
            : String(value);

    return {
        name: String(raw.name ?? ""),
        categoryId: text(raw.categoryId),
        businessEntityId: text(raw.businessEntityId),
        currencyId: String(raw.currencyId ?? ""),
        periodType: String(raw.periodType ?? ""),
        startDate: String(raw.startDate ?? ""),
        endDate: text(raw.endDate),
        isActive:
            raw.isActive === true ||
            raw.isActive === 1 ||
            raw.isActive === "1" ||
            raw.isActive === "true",
    };
}

export function changedRowFields(
    from: BudgetRowSnapshot,
    to: BudgetRowSnapshot
): (keyof BudgetRowSnapshot)[] {
    const a = normalizeRowSnapshot(from);
    const b = normalizeRowSnapshot(to);

    return BUDGET_ROW_FIELDS.filter(field => a[field] !== b[field]);
}

export interface BudgetDrift {
    /** Versioned fields whose copy column differs from the latest version. */
    versionFields: BudgetVersionField[];
    /** Row fields that differ from the latest recorded change. */
    rowFields: (keyof BudgetRowSnapshot)[];
    /** The values found on the budget row (made outside version history). */
    externalValues: BudgetVersionValues;
    externalRow: BudgetRowSnapshot;
    /** The values version history last recorded. */
    recordedValues: BudgetVersionValues;
    recordedRow: BudgetRowSnapshot;
}

/**
 * A change made outside version history (older app code writing the
 * budgets row directly). Detected - never reconciled automatically - when
 * the copy columns differ from the latest live version, or the row
 * differs from the latest change's snapshot. A budget with no history
 * rows has nothing to drift from.
 */
export function detectBudgetDrift(budget: Budget): BudgetDrift | null {
    const live = liveVersionsOf(budget);

    if (!budget.history || live.length === 0) {
        return null;
    }

    const latest = live[live.length - 1];
    const externalValues = rowVersionValues(budget);
    const recordedValues = versionValues(latest);
    const versionFields = changedVersionFields(recordedValues, externalValues);

    const externalRow = rowSnapshotOf(budget);
    const recordedRow = budget.history.latestSnapshot
        ? normalizeRowSnapshot(budget.history.latestSnapshot)
        : externalRow;
    const rowFields = changedRowFields(recordedRow, externalRow);

    if (versionFields.length === 0 && rowFields.length === 0) {
        return null;
    }

    return {
        versionFields,
        rowFields,
        externalValues,
        externalRow,
        recordedValues,
        recordedRow,
    };
}

// ---------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------

const MONTHS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function monthLabel(date: string): string {
    return `${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
}

function dayLabel(date: string): string {
    return `${Number(date.slice(8, 10))} ${monthLabel(date)}`;
}

/**
 * "Mar 2026", "Jul – Sep 2026", "Apr 2026 – Mar 2027" for whole-month
 * periods; exact days otherwise ("1 Oct 2026 – 20 Oct 2026").
 */
export function formatBudgetPeriodRange(period: BudgetPeriod): string {
    const start = toLedgerDate(period.start);

    if (period.end === null) {
        return `${dayLabel(start)} onward`;
    }

    const end = toLedgerDate(period.end);
    const wholeMonths =
        start.endsWith("-01") && end === monthEndOfIndex(monthIndexOf(end));

    if (!wholeMonths) {
        return `${dayLabel(start)} – ${dayLabel(end)}`;
    }

    if (start.slice(0, 7) === end.slice(0, 7)) {
        return monthLabel(start);
    }

    if (start.slice(0, 4) === end.slice(0, 4)) {
        return `${MONTHS[Number(start.slice(5, 7)) - 1]} – ${monthLabel(end)}`;
    }

    return `${monthLabel(start)} – ${monthLabel(end)}`;
}

/** Up to `limit` period labels, then "+N more". */
export function summarizeBudgetPeriods(
    periods: readonly BudgetPeriod[],
    limit = 6
): string {
    const labels = periods.slice(0, limit).map(formatBudgetPeriodRange);
    const rest = periods.length - labels.length;

    return rest > 0
        ? `${labels.join(", ")} and ${rest} more`
        : labels.join(", ");
}
