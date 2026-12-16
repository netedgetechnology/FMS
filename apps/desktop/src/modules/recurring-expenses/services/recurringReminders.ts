import type { AppNotification, NotificationChange, NotificationContent, NotificationSeverity } from "@/modules/notifications/types";

import type { RecurringExpense, RecurringExpenseOccurrence } from "../types";

import type { OccurrencePayment } from "./occurrencePayment";
import { daysUntilDue } from "./recurrence";

// ---------------------------------------------------------------------
// Recurring Expenses Phase 5 - which reminders apply NOW, and the
// notification changes that make the store match. Pure: no database.
//
// Worked out from the current occurrences and their payment state (which
// occurrencePayment.ts computes from the live linked transactions - no
// payment total is stored anywhere), every check, so a reminder always
// follows the latest facts.
//
// One condition per occurrence at a time:
//   PARTIALLY_PAID  some CLEARED payment counts but not enough - shown
//                   once the cycle is inside its reminder window, due or
//                   overdue (the message says which)
//   OVERDUE         due date passed, nothing cleared counts
//   DUE_TODAY       due today, nothing cleared counts
//   UPCOMING        due within the expense's "N days before" window
// The expense's "Enable Reminders" switch controls ALL four: switched
// off, none is raised and any active one is resolved ("Reminders
// disabled"); switched back on, the applicable one is raised again
// through the same dedup / reactivation path. The days-before setting
// only decides how early UPCOMING appears.
// Pending payments never count as paid. Paid, skipped and replaced cycles
// have no condition; paused, completed, discontinued and deleted expenses
// raise none. Because the condition comes from today's date only, catch-up
// after the app was closed never raises an out-of-date UPCOMING for a
// cycle that is already overdue.
//
// Dedup key: recurring-expense:<occurrenceId>:<condition>. A condition
// that stops applying is RESOLVED (kept as history, with the reason); if
// it applies again later (e.g. a linked payment was deleted or refunded)
// the SAME row is reactivated - never a second one.
// ---------------------------------------------------------------------

export const RECURRING_REMINDER_SOURCE = "RECURRING_EXPENSE";
export const RECURRING_REMINDER_ENTITY = "RECURRING_EXPENSE_OCCURRENCE";

export type RecurringReminderKind = "UPCOMING" | "DUE_TODAY" | "OVERDUE" | "PARTIALLY_PAID";

export const RECURRING_REMINDER_KINDS: readonly RecurringReminderKind[] = ["UPCOMING", "DUE_TODAY", "OVERDUE", "PARTIALLY_PAID"];

export const RECURRING_REMINDER_LABELS: Record<RecurringReminderKind, string> = {
    UPCOMING: "Upcoming",
    DUE_TODAY: "Due today",
    OVERDUE: "Overdue",
    PARTIALLY_PAID: "Partially paid",
};

export type RecurringReminderResolution =
    | "PAID"
    | "SKIPPED"
    | "SUPERSEDED"
    | "PAUSED"
    | "ENDED"
    | "DELETED"
    | "REMINDERS_DISABLED"
    | "CONDITION_CHANGED"
    | "NO_LONGER_APPLIES";

export const RESOLUTION_LABELS: Record<string, string> = {
    PAID: "Paid",
    SKIPPED: "Cycle skipped",
    SUPERSEDED: "Cycle replaced by a schedule change",
    PAUSED: "Expense paused",
    ENDED: "Expense completed or discontinued",
    DELETED: "Expense or cycle deleted",
    REMINDERS_DISABLED: "Reminders disabled",
    CONDITION_CHANGED: "Status changed",
    NO_LONGER_APPLIES: "No longer applies",
};

export function reminderDedupKey(occurrenceId: string, kind: RecurringReminderKind): string {
    return `recurring-expense:${occurrenceId}:${kind}`;
}

/** What a reminder carries for display (amounts as they were at the last check). */
export interface RecurringReminderPayload {
    expenseId: string;
    expenseName: string;
    occurrenceId: string;
    sequence: number;
    dueDate: string;
    currencyId: string;
    currencyCode: string | null;
    expectedAmount: number;
    paidAmount: number;
    pendingAmount: number;
    remainingAmount: number;
}

export interface ReminderCycle {
    occurrence: Pick<RecurringExpenseOccurrence, "id" | "sequence" | "dueDate" | "currencyId" | "resolution">;
    payment: Pick<OccurrencePayment, "status" | "expectedAmount" | "paidAmount" | "pendingAmount" | "remainingAmount">;
}

export interface ReminderExpense {
    expense: Pick<RecurringExpense, "id" | "name" | "status" | "reminderEnabled" | "reminderDaysBefore">;
    cycles: readonly ReminderCycle[];
}

/** The condition of one cycle today, or null when no reminder applies. */
export function reminderKindFor(
    expense: ReminderExpense["expense"],
    cycle: ReminderCycle,
    today: string
): RecurringReminderKind | null {
    if (expense.status !== "ACTIVE" || !expense.reminderEnabled) {
        return null;
    }

    if (cycle.occurrence.resolution !== null || cycle.payment.status === "PAID") {
        return null;
    }

    const days = daysUntilDue(cycle.occurrence.dueDate, today);
    const lead = expense.reminderDaysBefore ?? 0;
    const inWindow = days > 0 && days <= lead;

    // paidAmount counts CLEARED payments only - pending never makes it partial.
    if (cycle.payment.paidAmount > 0 && cycle.payment.remainingAmount > 0 && (days <= 0 || inWindow)) {
        return "PARTIALLY_PAID";
    }

    if (days < 0) {
        return "OVERDUE";
    }

    if (days === 0) {
        return "DUE_TODAY";
    }

    return inWindow ? "UPCOMING" : null;
}

function severityFor(kind: RecurringReminderKind, dueDate: string, today: string): NotificationSeverity {
    switch (kind) {
        case "UPCOMING":
            return "INFO";
        case "DUE_TODAY":
            return "WARNING";
        case "OVERDUE":
            return "CRITICAL";
        case "PARTIALLY_PAID":
            return daysUntilDue(dueDate, today) < 0 ? "CRITICAL" : "WARNING";
    }
}

const PLAIN_AMOUNT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Stored fallback text. Never mentions "in N days", so it does not change daily. */
function storedText(kind: RecurringReminderKind, payload: RecurringReminderPayload): { title: string; message: string } {
    const money = (amount: number) => `${payload.currencyCode ?? payload.currencyId} ${PLAIN_AMOUNT.format(amount)}`;
    const cycle = `Cycle ${payload.sequence}, due ${payload.dueDate}`;
    const pending = payload.pendingAmount > 0 ? ` ${money(payload.pendingAmount)} pending (not counted until cleared).` : "";

    const message =
        kind === "PARTIALLY_PAID"
            ? `${cycle}. Paid ${money(payload.paidAmount)} of ${money(payload.expectedAmount)}; ${money(payload.remainingAmount)} remaining.${pending}`
            : `${cycle}. ${money(payload.remainingAmount)} to pay.${pending}`;

    return { title: `${payload.expenseName} - ${RECURRING_REMINDER_LABELS[kind]}`, message };
}

export function reminderLinkPath(expenseId: string, occurrenceId: string): string {
    return `/recurring-expenses?expense=${encodeURIComponent(expenseId)}&occurrence=${encodeURIComponent(occurrenceId)}`;
}

interface Desired {
    kind: RecurringReminderKind;
    expenseId: string;
    occurrenceId: string;
    content: NotificationContent;
}

export function desiredReminders(
    expenses: readonly ReminderExpense[],
    today: string,
    currencyCode: (currencyId: string) => string | null = () => null
): Desired[] {
    const desired: Desired[] = [];

    for (const { expense, cycles } of expenses) {
        for (const cycle of cycles) {
            const kind = reminderKindFor(expense, cycle, today);

            if (!kind) {
                continue;
            }

            const payload: RecurringReminderPayload = {
                expenseId: expense.id,
                expenseName: expense.name,
                occurrenceId: cycle.occurrence.id,
                sequence: cycle.occurrence.sequence,
                dueDate: cycle.occurrence.dueDate,
                currencyId: cycle.occurrence.currencyId,
                currencyCode: currencyCode(cycle.occurrence.currencyId),
                expectedAmount: cycle.payment.expectedAmount,
                paidAmount: cycle.payment.paidAmount,
                pendingAmount: cycle.payment.pendingAmount,
                remainingAmount: cycle.payment.remainingAmount,
            };
            const text = storedText(kind, payload);

            desired.push({
                kind,
                expenseId: expense.id,
                occurrenceId: cycle.occurrence.id,
                content: {
                    dedupKey: reminderDedupKey(cycle.occurrence.id, kind),
                    kind,
                    severity: severityFor(kind, cycle.occurrence.dueDate, today),
                    title: text.title,
                    message: text.message,
                    linkPath: reminderLinkPath(expense.id, cycle.occurrence.id),
                    conditionDate: cycle.occurrence.dueDate,
                    payload: JSON.stringify(payload),
                },
            });
        }
    }

    return desired;
}

/** Why an active reminder no longer applies. */
export function resolutionFor(
    notification: Pick<AppNotification, "entityId" | "groupId">,
    expenses: readonly ReminderExpense[],
    stillDesiredForOccurrence: boolean
): RecurringReminderResolution {
    const owner = expenses.find(entry => entry.expense.id === notification.groupId);
    const cycle = owner?.cycles.find(entry => entry.occurrence.id === notification.entityId);

    if (!owner || !cycle) {
        return "DELETED";
    }

    if (!owner.expense.reminderEnabled) {
        return "REMINDERS_DISABLED";
    }

    if (owner.expense.status === "PAUSED") {
        return "PAUSED";
    }

    if (owner.expense.status === "COMPLETED" || owner.expense.status === "DISCONTINUED") {
        return "ENDED";
    }

    if (cycle.occurrence.resolution === "SKIPPED") {
        return "SKIPPED";
    }

    if (cycle.occurrence.resolution === "SUPERSEDED") {
        return "SUPERSEDED";
    }

    if (cycle.payment.status === "PAID") {
        return "PAID";
    }

    return stillDesiredForOccurrence ? "CONDITION_CHANGED" : "NO_LONGER_APPLIES";
}

function sameContent(existing: AppNotification, content: NotificationContent): boolean {
    return (
        existing.severity === content.severity &&
        existing.title === content.title &&
        existing.message === content.message &&
        existing.linkPath === content.linkPath &&
        existing.conditionDate === content.conditionDate &&
        JSON.stringify(existing.payload) === JSON.stringify(content.payload === null ? null : JSON.parse(content.payload))
    );
}

/**
 * The changes that make the store match today's reminders.
 *
 * `existing` = every ACTIVE recurring reminder plus any row (active or
 * resolved) whose key is desired now. An empty result means nothing to
 * write. Resolutions come first, so a condition change reads as
 * "resolved, then raised".
 */
export function planReminderChanges(params: {
    expenses: readonly ReminderExpense[];
    existing: readonly AppNotification[];
    today: string;
    newId: () => string;
    currencyCode?: (currencyId: string) => string | null;
}): NotificationChange[] {
    const desired = desiredReminders(params.expenses, params.today, params.currencyCode);
    const desiredKeys = new Set(desired.map(entry => entry.content.dedupKey));
    const desiredOccurrences = new Set(desired.map(entry => entry.occurrenceId));
    const byKey = new Map(params.existing.map(row => [row.dedupKey, row]));

    const resolutions: NotificationChange[] = [];
    const raises: NotificationChange[] = [];

    for (const row of params.existing) {
        if (row.source !== RECURRING_REMINDER_SOURCE || row.resolvedAt !== null || desiredKeys.has(row.dedupKey)) {
            continue;
        }

        resolutions.push({
            op: "RESOLVE",
            dedupKey: row.dedupKey,
            reason: resolutionFor(row, params.expenses, desiredOccurrences.has(row.entityId ?? "")),
        });
    }

    for (const entry of desired) {
        const row = byKey.get(entry.content.dedupKey);

        if (!row) {
            raises.push({
                op: "CREATE",
                id: params.newId(),
                source: RECURRING_REMINDER_SOURCE,
                entityType: RECURRING_REMINDER_ENTITY,
                entityId: entry.occurrenceId,
                groupId: entry.expenseId,
                ...entry.content,
            });
        } else if (row.resolvedAt !== null) {
            raises.push({ op: "REACTIVATE", ...entry.content });
        } else if (!sameContent(row, entry.content)) {
            raises.push({ op: "UPDATE_CONTENT", ...entry.content });
        }
    }

    return [...resolutions, ...raises];
}

/** The keys a check must look up (to reactivate rather than create). */
export function desiredReminderKeys(
    expenses: readonly ReminderExpense[],
    today: string
): string[] {
    return desiredReminders(expenses, today).map(entry => entry.content.dedupKey);
}

/** Reads a reminder's payload back (null when it is not a recurring reminder). */
export function readReminderPayload(notification: Pick<AppNotification, "source" | "payload">): RecurringReminderPayload | null {
    if (notification.source !== RECURRING_REMINDER_SOURCE || !notification.payload) {
        return null;
    }

    const payload = notification.payload as Partial<RecurringReminderPayload>;

    return typeof payload.expenseId === "string" && typeof payload.dueDate === "string"
        ? (payload as RecurringReminderPayload)
        : null;
}

const DEDUP_KEY = /^recurring-expense:(.+):([A-Z_]+)$/;

/** The occurrence id inside a reminder's dedup key, or null for another key. */
export function reminderOccurrenceOf(dedupKey: string): string | null {
    return DEDUP_KEY.exec(dedupKey)?.[1] ?? null;
}

/**
 * The order planned changes are written in, batch by batch (Phase 5 H1).
 * Resolutions first (a reminder that no longer applies leaves the bell
 * soonest); then the raises are dealt round-robin across expenses - the
 * newest condition of each expense first - so one expense with a long
 * overdue backlog can never hold back another expense's reminders, even
 * when a check stops part-way. Nothing is dropped: the order only decides
 * what is written first.
 */
export function orderReminderChangesForBatches(
    changes: readonly NotificationChange[],
    expenseOfOccurrence: ReadonlyMap<string, string>
): NotificationChange[] {
    const resolutions: NotificationChange[] = [];
    const byExpense = new Map<string, Exclude<NotificationChange, { op: "RESOLVE" | "MARK_READ" | "MARK_ALL_READ" }>[]>();

    for (const change of changes) {
        if (change.op !== "CREATE" && change.op !== "REACTIVATE" && change.op !== "UPDATE_CONTENT") {
            resolutions.push(change);
            continue;
        }

        const occurrence = reminderOccurrenceOf(change.dedupKey) ?? change.dedupKey;
        const group = expenseOfOccurrence.get(occurrence) ?? occurrence;
        const list = byExpense.get(group) ?? [];
        list.push(change);
        byExpense.set(group, list);
    }

    const queues = [...byExpense.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, list]) =>
            [...list].sort(
                (a, b) =>
                    (b.conditionDate ?? "").localeCompare(a.conditionDate ?? "") || a.dedupKey.localeCompare(b.dedupKey)
            )
        );

    const raises: NotificationChange[] = [];

    for (let round = 0; queues.some(queue => round < queue.length); round += 1) {
        for (const queue of queues) {
            if (round < queue.length) {
                raises.push(queue[round]);
            }
        }
    }

    return [...resolutions, ...raises];
}
