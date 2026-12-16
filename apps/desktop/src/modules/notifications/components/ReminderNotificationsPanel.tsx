import { useState } from "react";

import { localIsoDate } from "@/modules/recurring-expenses/services/recurrence";

import type { AppNotification } from "../types";

import { NotificationItem } from "./NotificationItem";

// ---------------------------------------------------------------------
// Notifications (Phase 5) - the reminders section of the header bell,
// shown above the Budget Alerts list (which is unchanged).
//
// The bell shows a short PREVIEW of each list - active reminders most
// urgent first (Overdue oldest first, Due Today, Partially Paid, Upcoming
// nearest first), history most recent first - with the true totals and a
// "View all" link to the Notifications page, which pages through every
// row. Nothing is hidden or dropped: the counts cover all rows, and
// "Mark all as read" marks every active reminder, not just the preview.
// ---------------------------------------------------------------------

export interface ReminderNotificationsPanelProps {
    /** Preview of the active reminders, in display order. */
    active: AppNotification[];
    /** Preview of the history, most recently resolved first. */
    history: AppNotification[];
    activeCount: number;
    historyCount: number;
    unreadCount: number;
    onOpen: (notification: AppNotification) => void;
    onMarkRead: (id: string) => void;
    onMarkAllRead: () => void;
    /** Opens the Notifications page on this list. */
    onViewAll: (tab: "ACTIVE" | "HISTORY") => void;
}

const TAB_CLASS = "rounded-md px-2 py-0.5 text-xs font-medium transition-colors";

export function ReminderNotificationsPanel({
    active,
    history,
    activeCount,
    historyCount,
    unreadCount,
    onOpen,
    onMarkRead,
    onMarkAllRead,
    onViewAll,
}: ReminderNotificationsPanelProps) {
    const [tab, setTab] = useState<"ACTIVE" | "HISTORY">("ACTIVE");
    const today = localIsoDate(new Date());
    const rows = tab === "ACTIVE" ? active : history;
    const total = tab === "ACTIVE" ? activeCount : historyCount;

    return (
        <section data-testid="reminder-notifications" aria-label="Reminders">
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
                <div>
                    <div className="text-sm font-semibold text-slate-900">
                        Reminders
                        {unreadCount > 0 && (
                            <span className="ml-2 rounded-full bg-slate-900 px-1.5 py-0.5 text-[11px] font-semibold text-white" data-testid="reminder-unread-count">
                                {unreadCount} new
                            </span>
                        )}
                    </div>
                    <div className="text-xs text-slate-500">Recurring expenses that are due, overdue or part-paid.</div>
                </div>
                <div className="flex shrink-0 items-center gap-1 rounded-lg bg-slate-100 p-0.5">
                    {(["ACTIVE", "HISTORY"] as const).map(value => (
                        <button
                            key={value}
                            type="button"
                            className={`${TAB_CLASS} ${tab === value ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800"}`}
                            onClick={() => setTab(value)}
                            data-testid={`reminder-tab-${value.toLowerCase()}`}
                            aria-pressed={tab === value}
                        >
                            {value === "ACTIVE" ? `Active (${activeCount})` : "History"}
                        </button>
                    ))}
                </div>
            </div>

            {rows.length === 0 ? (
                <div className="px-4 py-5 text-center text-sm text-slate-500" data-testid="reminder-empty">
                    {tab === "ACTIVE" ? "No reminders. Every recurring expense cycle is paid or not due yet." : "No resolved reminders yet."}
                </div>
            ) : (
                <ul className="max-h-[300px] divide-y divide-slate-100 overflow-y-auto">
                    {rows.map(notification => (
                        <NotificationItem key={notification.id} notification={notification} today={today} onOpen={onOpen} onMarkRead={onMarkRead} />
                    ))}
                </ul>
            )}

            {(total > 0 || (tab === "ACTIVE" && unreadCount > 0)) && (
                <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-4 py-2">
                    {total > 0 ? (
                        <button
                            type="button"
                            className="text-xs font-medium text-blue-700 hover:text-blue-900"
                            onClick={() => onViewAll(tab)}
                            data-testid="reminder-view-all"
                        >
                            {rows.length < total ? `Showing ${rows.length} of ${total} · View all` : "View all"}
                        </button>
                    ) : (
                        <span />
                    )}
                    {tab === "ACTIVE" && unreadCount > 0 && (
                        <button
                            type="button"
                            className="text-xs font-medium text-slate-600 hover:text-slate-900"
                            onClick={onMarkAllRead}
                            data-testid="reminder-mark-all-read"
                        >
                            Mark all as read
                        </button>
                    )}
                </div>
            )}
        </section>
    );
}
