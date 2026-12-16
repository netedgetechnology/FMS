import {
    readReminderPayload,
    RECURRING_REMINDER_LABELS,
    RESOLUTION_LABELS,
    type RecurringReminderKind,
} from "@/modules/recurring-expenses/services/recurringReminders";
import { daysUntilDue } from "@/modules/recurring-expenses/services/recurrence";

import type { AppNotification, NotificationSeverity } from "../types";

// ---------------------------------------------------------------------
// Notifications (Phase 5) - how a stored notification reads in the bell.
// Pure. Relative wording ("in 3 days", "overdue by 2 days") is worked out
// here from the LOCAL date at display time, so stored rows never need a
// daily rewrite. Amounts come from the payload (as of the last check,
// which runs on every page change, focus and every 15 minutes).
// ---------------------------------------------------------------------

export interface NotificationView {
    id: string;
    title: string;
    statusLabel: string;
    severity: NotificationSeverity;
    lines: string[];
    unread: boolean;
    resolved: boolean;
    resolutionLabel: string | null;
}

export const SEVERITY_CLASSES: Record<NotificationSeverity, string> = {
    CRITICAL: "bg-red-50 text-red-700",
    WARNING: "bg-amber-50 text-amber-700",
    INFO: "bg-blue-50 text-blue-700",
};

export function relativeDueText(dueDate: string, today: string): string {
    const days = daysUntilDue(dueDate, today);

    if (days === 0) {
        return "due today";
    }

    if (days > 0) {
        return days === 1 ? "due tomorrow" : `due in ${days} days`;
    }

    return days === -1 ? "overdue by 1 day" : `overdue by ${-days} days`;
}

export function describeNotification(
    notification: AppNotification,
    today: string,
    formatMoney: (amount: number, currencyCode?: string) => string,
    formatDate: (isoDate: string) => string
): NotificationView {
    const base = {
        id: notification.id,
        severity: notification.severity,
        unread: notification.readAt === null,
        resolved: notification.resolvedAt !== null,
        resolutionLabel: notification.resolutionReason
            ? RESOLUTION_LABELS[notification.resolutionReason] ?? notification.resolutionReason
            : null,
    };

    const reminder = readReminderPayload(notification);

    if (!reminder) {
        return { ...base, title: notification.title, statusLabel: notification.kind, lines: [notification.message] };
    }

    const money = (amount: number) => formatMoney(amount, reminder.currencyCode ?? undefined);
    const due = `Cycle ${reminder.sequence} · due ${formatDate(reminder.dueDate)}`;
    const lines: string[] = [base.resolved ? due : `${due} · ${relativeDueText(reminder.dueDate, today)}`];

    if (notification.kind === "PARTIALLY_PAID") {
        lines.push(`Paid ${money(reminder.paidAmount)} of ${money(reminder.expectedAmount)} · ${money(reminder.remainingAmount)} remaining`);
    } else {
        lines.push(`${money(reminder.remainingAmount)} to pay`);
    }

    if (reminder.pendingAmount > 0) {
        lines.push(`${money(reminder.pendingAmount)} pending - counts once cleared`);
    }

    return {
        ...base,
        title: reminder.expenseName,
        statusLabel: RECURRING_REMINDER_LABELS[notification.kind as RecurringReminderKind] ?? notification.kind,
        lines,
    };
}

/** Local date part of a UTC instant ("2026-12-15T19:00:00.000Z" -> local YYYY-MM-DD). */
export function localDateOfInstant(instant: string): string {
    const date = new Date(instant);

    if (Number.isNaN(date.getTime())) {
        return instant.slice(0, 10);
    }

    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const KIND_RANK: Record<string, number> = { OVERDUE: 0, DUE_TODAY: 1, PARTIALLY_PAID: 2, UPCOMING: 3 };

/**
 * The display order of active notifications - the same order as the
 * repository's ACTIVE_ORDER_SQL: Overdue (oldest due first), Due Today,
 * Partially Paid, Upcoming (nearest due first), anything else last; then
 * due date, unread first, id.
 */
export function compareActiveNotifications(a: AppNotification, b: AppNotification): number {
    const rank = (n: AppNotification) => KIND_RANK[n.kind] ?? 4;

    return (
        rank(a) - rank(b) ||
        Number(a.conditionDate === null) - Number(b.conditionDate === null) ||
        (a.conditionDate ?? "").localeCompare(b.conditionDate ?? "") ||
        Number(b.readAt === null) - Number(a.readAt === null) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
}
