import {
    currencyFractionDigits,
    fromMinorUnits,
    toMinorUnits,
} from "@/modules/budgets/services/budgetMoney";

import type {
    RecurringExpense,
    RecurringExpenseFinanceType,
    RecurringExpenseStatus,
} from "../types";

import type { CurrencyChangeChoice } from "../repositories/recurringExpenseAtomic";
import type { OccurrenceWithPayment } from "./RecurringExpenseService";
import type { OccurrencePaymentStatus } from "./occurrencePayment";
import { scheduleOf } from "./scheduleOf";
import {
    addDays,
    daysUntilDue,
    describeRecurrence,
    resumeSchedule,
    type RecurrenceFrequency,
} from "./recurrence";

// ---------------------------------------------------------------------
// Recurring Expenses - Phase 3: what the list, the details dialog and
// the lifecycle dialogs show. Pure: every "today" is passed in.
// ---------------------------------------------------------------------

export const RECURRING_FREQUENCY_LABELS: Readonly<Record<RecurrenceFrequency, string>> = {
    MONTHLY: "Monthly",
    QUARTERLY: "Quarterly",
    HALF_YEARLY: "Half-yearly",
    YEARLY: "Yearly",
    CUSTOM: "Custom",
};

export const RECURRING_EXPENSE_STATUSES: readonly RecurringExpenseStatus[] = [
    "ACTIVE",
    "PAUSED",
    "COMPLETED",
    "DISCONTINUED",
];

export const RECURRING_EXPENSE_STATUS_LABELS: Readonly<Record<RecurringExpenseStatus, string>> = {
    ACTIVE: "Active",
    PAUSED: "Paused",
    COMPLETED: "Completed",
    DISCONTINUED: "Discontinued",
};

export const RECURRING_EXPENSE_STATUS_CLASSES: Readonly<Record<RecurringExpenseStatus, string>> = {
    ACTIVE: "bg-emerald-50 text-emerald-700",
    PAUSED: "bg-amber-50 text-amber-700",
    COMPLETED: "bg-blue-50 text-blue-700",
    DISCONTINUED: "bg-slate-100 text-slate-600",
};

export const CYCLE_STATUS_LABELS: Readonly<Record<OccurrencePaymentStatus, string>> = {
    UPCOMING: "Upcoming",
    DUE: "Due today",
    OVERDUE: "Overdue",
    PARTIALLY_PAID: "Partially paid",
    PAID: "Paid",
    SKIPPED: "Skipped",
    SUPERSEDED: "Replaced",
};

export const CYCLE_STATUS_CLASSES: Readonly<Record<OccurrencePaymentStatus, string>> = {
    UPCOMING: "bg-slate-100 text-slate-700",
    DUE: "bg-amber-50 text-amber-700",
    OVERDUE: "bg-red-50 text-red-700",
    PARTIALLY_PAID: "bg-amber-50 text-amber-700",
    PAID: "bg-emerald-50 text-emerald-700",
    SKIPPED: "bg-slate-100 text-slate-500",
    SUPERSEDED: "bg-slate-50 text-slate-400",
};

export const FINANCE_TYPE_LABELS: Readonly<Record<RecurringExpenseFinanceType, string>> = {
    PERSONAL: "Personal",
    BUSINESS: "Business",
};

/** "Monthly", "Every 45 days", ... */
export function recurrenceLabel(
    expense: Pick<RecurringExpense, "frequency" | "intervalUnit" | "intervalValue">
): string {
    return describeRecurrence({
        frequency: expense.frequency,
        intervalUnit: expense.intervalUnit,
        intervalValue: expense.intervalValue,
    });
}

/** "Due in 5 days", "Due today", "3 days overdue". */
export function dueCountdownLabel(dueDate: string, today: string): string {
    const days = daysUntilDue(dueDate, today);

    if (days === 0) {
        return "Due today";
    }

    if (days > 0) {
        return days === 1 ? "Due tomorrow" : `Due in ${days} days`;
    }

    return days === -1 ? "1 day overdue" : `${-days} days overdue`;
}

// ---------------------------------------------------------------------
// One expense's cycles at a glance
// ---------------------------------------------------------------------

export interface CycleSummary {
    /** The earliest cycle due today or later that still needs paying. */
    nextDue: OccurrenceWithPayment | null;
    /** Past-due cycles not fully paid (each one listed - Option A). */
    overdue: OccurrenceWithPayment[];
    /** Their remaining amounts, per currency id. */
    overdueRemainingByCurrency: Map<string, number>;
    /** Cycles shown in history (replaced ones excluded). */
    cycleCount: number;
    paidCount: number;
    /** Cycles replaced by schedule changes (kept as history). */
    replacedCount: number;
}

const needsPayment = (cycle: OccurrenceWithPayment) =>
    cycle.occurrence.resolution === null && cycle.payment.status !== "PAID";

export function summarizeCycles(
    cycles: readonly OccurrenceWithPayment[],
    today: string,
    currencyCode: (currencyId: string) => string | null = () => null
): CycleSummary {
    const digits = (currencyId: string) => currencyFractionDigits(currencyCode(currencyId));
    const visible = cycles.filter(cycle => cycle.occurrence.resolution !== "SUPERSEDED");

    const nextDue =
        visible
            .filter(cycle => needsPayment(cycle) && cycle.occurrence.dueDate >= today)
            .sort(
                (a, b) =>
                    a.occurrence.dueDate.localeCompare(b.occurrence.dueDate) ||
                    a.occurrence.sequence - b.occurrence.sequence
            )[0] ?? null;

    const overdue = visible.filter(cycle => cycle.payment.isOverdue);
    const minorByCurrency = new Map<string, number>();

    for (const cycle of overdue) {
        const currencyId = cycle.occurrence.currencyId;
        minorByCurrency.set(
            currencyId,
            (minorByCurrency.get(currencyId) ?? 0) + toMinorUnits(cycle.payment.remainingAmount, digits(currencyId))
        );
    }

    return {
        nextDue,
        overdue,
        overdueRemainingByCurrency: new Map(
            [...minorByCurrency].map(([currencyId, minor]) => [currencyId, fromMinorUnits(minor, digits(currencyId))])
        ),
        cycleCount: visible.length,
        paidCount: visible.filter(cycle => cycle.payment.status === "PAID").length,
        replacedCount: cycles.length - visible.length,
    };
}

/** Cycles for the history table: newest first; replaced ones only on request. */
export function historyCycles(
    cycles: readonly OccurrenceWithPayment[],
    includeReplaced: boolean
): OccurrenceWithPayment[] {
    return cycles
        .filter(cycle => includeReplaced || cycle.occurrence.resolution !== "SUPERSEDED")
        .sort((a, b) => b.occurrence.sequence - a.occurrence.sequence);
}

// ---------------------------------------------------------------------
// Filters and search
// ---------------------------------------------------------------------

export type OwnershipScope = "ALL" | "PERSONAL" | "BUSINESS";
export type StatusFilter = "ALL" | RecurringExpenseStatus;
export type FrequencyFilter = "ALL" | RecurrenceFrequency;
export type DueFilter = "ALL" | "OVERDUE" | "NEXT_7_DAYS" | "NEXT_30_DAYS";

export const ALL_ENTITIES = "";

export interface RecurringExpenseFilters {
    scope: OwnershipScope;
    /** BUSINESS scope only; ALL_ENTITIES = every entity. */
    entityId: string;
    status: StatusFilter;
    frequency: FrequencyFilter;
    due: DueFilter;
    search: string;
}

export const DEFAULT_RECURRING_EXPENSE_FILTERS: RecurringExpenseFilters = {
    scope: "ALL",
    entityId: ALL_ENTITIES,
    status: "ALL",
    frequency: "ALL",
    due: "ALL",
    search: "",
};

export const DUE_FILTER_LABELS: Readonly<Record<DueFilter, string>> = {
    ALL: "Any due date",
    OVERDUE: "Has overdue cycles",
    NEXT_7_DAYS: "Due in the next 7 days",
    NEXT_30_DAYS: "Due in the next 30 days",
};

export interface RecurringExpenseListRow {
    expense: RecurringExpense;
    cycles: OccurrenceWithPayment[];
    summary: CycleSummary;
}

/** Names the search looks through, by id. */
export interface RecurringExpenseLookups {
    categoryName: (id: string | null) => string | null;
    entityName: (id: string | null) => string | null;
    accountName: (id: string | null) => string | null;
    currencyCode: (id: string) => string | null;
}

export function matchesOwnership(
    expense: Pick<RecurringExpense, "financeType" | "businessEntityId">,
    filters: Pick<RecurringExpenseFilters, "scope" | "entityId">
): boolean {
    if (filters.scope === "ALL") {
        return true;
    }

    if (expense.financeType !== filters.scope) {
        return false;
    }

    return (
        filters.scope !== "BUSINESS" ||
        filters.entityId === ALL_ENTITIES ||
        expense.businessEntityId === filters.entityId
    );
}

export function matchesDue(summary: CycleSummary, due: DueFilter, today: string): boolean {
    switch (due) {
        case "ALL":
            return true;
        case "OVERDUE":
            return summary.overdue.length > 0;
        case "NEXT_7_DAYS":
        case "NEXT_30_DAYS": {
            const limit = addDays(today, due === "NEXT_7_DAYS" ? 7 : 30);

            return (
                summary.nextDue !== null &&
                limit !== null &&
                summary.nextDue.occurrence.dueDate <= limit
            );
        }
    }
}

export function matchesSearch(
    row: RecurringExpenseListRow,
    search: string,
    lookups: RecurringExpenseLookups
): boolean {
    const query = search.trim().toLowerCase();

    if (query === "") {
        return true;
    }

    const { expense } = row;
    const haystack = [
        expense.name,
        expense.description,
        expense.notes,
        lookups.categoryName(expense.categoryId),
        lookups.categoryName(expense.subcategoryId),
        lookups.entityName(expense.businessEntityId),
        lookups.accountName(expense.paymentAccountId),
        lookups.currencyCode(expense.currencyId),
        FINANCE_TYPE_LABELS[expense.financeType],
        RECURRING_EXPENSE_STATUS_LABELS[expense.status],
        recurrenceLabel(expense),
        String(expense.expectedAmount),
    ];

    return haystack.some(value => value?.toLowerCase().includes(query));
}

export function filterRecurringExpenses(
    rows: readonly RecurringExpenseListRow[],
    filters: RecurringExpenseFilters,
    lookups: RecurringExpenseLookups,
    today: string
): RecurringExpenseListRow[] {
    return rows.filter(
        row =>
            matchesOwnership(row.expense, filters) &&
            (filters.status === "ALL" || row.expense.status === filters.status) &&
            (filters.frequency === "ALL" || row.expense.frequency === filters.frequency) &&
            matchesDue(row.summary, filters.due, today) &&
            matchesSearch(row, filters.search, lookups)
    );
}

/** Rows that need attention first: overdue, then by next due date, then name. */
export function sortRecurringExpenses(
    rows: readonly RecurringExpenseListRow[]
): RecurringExpenseListRow[] {
    const ended = (row: RecurringExpenseListRow) =>
        row.expense.status === "COMPLETED" || row.expense.status === "DISCONTINUED";

    return [...rows].sort((a, b) => {
        if (ended(a) !== ended(b)) {
            return ended(a) ? 1 : -1;
        }

        const overdueA = a.summary.overdue.length > 0;
        const overdueB = b.summary.overdue.length > 0;

        if (overdueA !== overdueB) {
            return overdueA ? -1 : 1;
        }

        const dueA = a.summary.nextDue?.occurrence.dueDate ?? "9999-12-31";
        const dueB = b.summary.nextDue?.occurrence.dueDate ?? "9999-12-31";

        return dueA.localeCompare(dueB) || a.expense.name.localeCompare(b.expense.name);
    });
}

export interface RecurringExpenseCounts {
    active: number;
    paused: number;
    ended: number;
    overdueCycles: number;
    dueNext30Days: number;
}

export function countRecurringExpenses(
    rows: readonly RecurringExpenseListRow[],
    today: string
): RecurringExpenseCounts {
    return {
        active: rows.filter(row => row.expense.status === "ACTIVE").length,
        paused: rows.filter(row => row.expense.status === "PAUSED").length,
        ended: rows.filter(
            row => row.expense.status === "COMPLETED" || row.expense.status === "DISCONTINUED"
        ).length,
        overdueCycles: rows.reduce((sum, row) => sum + row.summary.overdue.length, 0),
        dueNext30Days: rows.filter(
            row => row.expense.status === "ACTIVE" && matchesDue(row.summary, "NEXT_30_DAYS", today)
        ).length,
    };
}

// ---------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------

export interface RecurringExpenseActions {
    edit: boolean;
    pause: boolean;
    resume: boolean;
    changeSchedule: boolean;
    complete: boolean;
    discontinue: boolean;
    delete: boolean;
}

/** What the atomic command accepts for each status. */
export function recurringExpenseActions(
    expense: Pick<RecurringExpense, "status">
): RecurringExpenseActions {
    const running = expense.status === "ACTIVE" || expense.status === "PAUSED";

    return {
        edit: true,
        pause: expense.status === "ACTIVE",
        resume: expense.status === "PAUSED",
        changeSchedule: expense.status === "ACTIVE",
        complete: running,
        discontinue: running,
        delete: true,
    };
}

const hasLiveLink = (cycle: OccurrenceWithPayment) =>
    cycle.links.some(link => link.unlinkedAt === null);

/**
 * What a currency change would touch (Edit). Only open cycles with no
 * linked payment can move: `upcoming` (as upcomingOpenCycles) and
 * `overdue` (the rest - due before today). `linked` open cycles keep the
 * currency their payments are in. Paid / skipped / replaced cycles never
 * change.
 */
export interface CurrencyChangeImpact {
    upcoming: number;
    overdue: number;
    linked: number;
}

export function currencyChangeImpact(
    cycles: readonly OccurrenceWithPayment[],
    today: string
): CurrencyChangeImpact {
    const upcoming = new Set(upcomingOpenCycles(cycles, today).map(cycle => cycle.occurrence.id));
    const open = cycles.filter(cycle => cycle.occurrence.resolution === null);
    const unlinked = open.filter(cycle => !hasLiveLink(cycle));

    return {
        upcoming: upcoming.size,
        overdue: unlinked.filter(cycle => !upcoming.has(cycle.occurrence.id)).length,
        linked: open.length - unlinked.length,
    };
}

/**
 * The choice a currency change sends: null when no unpaid, unlinked cycle
 * exists; ALL_OPEN when they are all upcoming (nothing to decide); otherwise
 * the user's explicit choice - undefined while they haven't made one.
 */
export function currencyChangeToSend(
    impact: CurrencyChangeImpact,
    chosen: CurrencyChangeChoice | ""
): CurrencyChangeChoice | null | undefined {
    if (impact.upcoming + impact.overdue === 0) {
        return null;
    }

    if (impact.overdue === 0) {
        return "ALL_OPEN";
    }

    return chosen === "" ? undefined : chosen;
}

export interface ScheduleChangePlan {
    /** The first cycle the new schedule replaces (a new sequence if none). */
    fromSequence: number;
    /** Open / skipped cycles from `fromSequence` - marked Replaced, kept as history. */
    replaced: OccurrenceWithPayment[];
    /** Cycles before it - kept exactly as they are (paid, overdue, past). */
    kept: OccurrenceWithPayment[];
    /** The new due date must be after this (the last kept cycle's scheduled date). */
    lastKeptScheduledDate: string | null;
    /** A cycle from `fromSequence` with a live payment blocks the change. */
    blockedBy: OccurrenceWithPayment | null;
}

/**
 * Mirrors RecurringExpenseService.changeSchedule's default and the
 * command's rules: reschedule from the first open, unpaid cycle due today
 * or later. Overdue and paid cycles are kept.
 */
export function planScheduleChange(
    cycles: readonly OccurrenceWithPayment[],
    today: string
): ScheduleChangePlan {
    const bySequence = [...cycles].sort((a, b) => a.occurrence.sequence - b.occurrence.sequence);
    const lastSequence = bySequence.length
        ? bySequence[bySequence.length - 1].occurrence.sequence
        : 0;

    const fromSequence =
        bySequence.find(
            cycle =>
                cycle.occurrence.resolution === null &&
                !hasLiveLink(cycle) &&
                cycle.occurrence.dueDate >= today
        )?.occurrence.sequence ?? lastSequence + 1;

    const notReplaced = (cycle: OccurrenceWithPayment) =>
        cycle.occurrence.resolution !== "SUPERSEDED";

    const kept = bySequence.filter(
        cycle => cycle.occurrence.sequence < fromSequence && notReplaced(cycle)
    );
    const from = bySequence.filter(cycle => cycle.occurrence.sequence >= fromSequence);

    const lastKeptScheduledDate = kept.reduce<string | null>(
        (latest, cycle) =>
            latest === null || cycle.occurrence.scheduledDueDate > latest
                ? cycle.occurrence.scheduledDueDate
                : latest,
        null
    );

    return {
        fromSequence,
        replaced: from.filter(
            cycle =>
                cycle.occurrence.resolution === null || cycle.occurrence.resolution === "SKIPPED"
        ),
        kept,
        lastKeptScheduledDate,
        blockedBy: from.find(hasLiveLink) ?? null,
    };
}

export interface ResumePlan {
    /** The next due date on the original cadence, or null when the schedule has ended. */
    nextDueDate: string | null;
    /** A chosen next due date must be after this. */
    lastKeptScheduledDate: string | null;
}

/** Mirrors RecurringExpenseService.resume. */
export function planResume(
    expense: Parameters<typeof scheduleOf>[0],
    cycles: readonly OccurrenceWithPayment[],
    today: string
): ResumePlan {
    const lastSequence = cycles.reduce(
        (max, cycle) => Math.max(max, cycle.occurrence.sequence),
        0
    );
    const current = scheduleOf(expense);
    const fromSequence = Math.max(lastSequence + 1, current.anchorSequence);
    const resumed = resumeSchedule(current, fromSequence, today);

    const lastKeptScheduledDate = cycles
        .filter(cycle => cycle.occurrence.resolution !== "SUPERSEDED")
        .reduce<string | null>(
            (latest, cycle) =>
                latest === null || cycle.occurrence.scheduledDueDate > latest
                    ? cycle.occurrence.scheduledDueDate
                    : latest,
            null
        );

    return {
        nextDueDate: resumed?.anchorDate ?? null,
        lastKeptScheduledDate,
    };
}

/** Open cycles (unpaid, not linked) due on or after `today`, as the amount edit updates them. */
export function upcomingOpenCycles(
    cycles: readonly OccurrenceWithPayment[],
    today: string
): OccurrenceWithPayment[] {
    const plan = planScheduleChange(cycles, today);

    return cycles.filter(
        cycle =>
            cycle.occurrence.sequence >= plan.fromSequence &&
            cycle.occurrence.resolution === null &&
            !hasLiveLink(cycle)
    );
}
