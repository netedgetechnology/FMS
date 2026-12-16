import { useCallback, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import { PageHeader } from "@/components/common";
import { localIsoDate } from "@/modules/recurring-expenses/services/recurrence";

import { NotificationItem } from "../components/NotificationItem";
import { applyNotificationChanges } from "../repositories/notificationAtomic";
import { notifyNotificationsChanged, onNotificationsChanged } from "../services/notificationCheckScheduler";
import {
    NotificationCenterService,
    type NotificationListTab,
    type NotificationPage,
} from "../services/NotificationCenterService";
import type { AppNotification } from "../types";

// ---------------------------------------------------------------------
// Notifications - the complete Active and History lists, a page at a
// time (the bell shows only a preview and links here with "View all").
// Active: Overdue (oldest due first), Due Today, Partially Paid, Upcoming
// (nearest due first). History: most recently resolved first. Reads one
// page per view, so any number of notifications stays fast. Budget
// Alerts stay in the bell (derived, never stored).
// ---------------------------------------------------------------------

export const NOTIFICATIONS_PAGE_SIZE = 50;

const center = new NotificationCenterService({ sources: [] });

const TAB_CLASS = "rounded-md px-3 py-1 text-sm font-medium transition-colors";
const PAGER_BUTTON_CLASS =
    "inline-flex h-8 items-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40";

export default function NotificationsPage() {
    const [searchParams, setSearchParams] = useSearchParams();
    const navigate = useNavigate();
    const tab: NotificationListTab = searchParams.get("tab") === "history" ? "HISTORY" : "ACTIVE";
    const requestedPage = Number(searchParams.get("page") ?? "1") || 1;
    const [data, setData] = useState<NotificationPage | null>(null);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            setData(await center.page(tab, requestedPage, NOTIFICATIONS_PAGE_SIZE));
            setError(null);
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Failed to load notifications.");
        }
    }, [tab, requestedPage]);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => onNotificationsChanged(() => void load()), [load]);

    const go = (next: { tab?: NotificationListTab; page?: number }) => {
        const nextTab = next.tab ?? tab;
        const params: Record<string, string> = {};
        if (nextTab === "HISTORY") params.tab = "history";
        if ((next.page ?? 1) > 1) params.page = String(next.page);
        setSearchParams(params);
    };

    const change = async (changes: Parameters<typeof applyNotificationChanges>[0], failure: string) => {
        try {
            await applyNotificationChanges(changes);
        } catch (caught) {
            toast.error(caught instanceof Error ? caught.message : failure);
        }
        notifyNotificationsChanged();
    };

    const open = (notification: AppNotification) => {
        if (notification.readAt === null && notification.resolvedAt === null) {
            void change([{ op: "MARK_READ", id: notification.id }], "Failed to update the notification.");
        }
        if (notification.linkPath) {
            navigate(notification.linkPath);
        }
    };

    const today = localIsoDate(new Date());
    const unread = data?.unread ?? 0;
    const first = data && data.total > 0 ? (data.page - 1) * data.pageSize + 1 : 0;
    const last = data ? first + data.rows.length - (data.rows.length > 0 ? 1 : 0) : 0;

    return (
        <div className="min-h-full bg-white">
            <div className="mx-auto w-full max-w-[1000px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8" data-testid="notifications-page">
                <PageHeader title="Notifications" subtitle="Every recurring-expense reminder - active ones most urgent first, and the full history." />

                {error && <p className="py-6 text-sm text-red-500">{error}</p>}

                {data && !data.available && (
                    <p className="py-6 text-sm text-slate-500" data-testid="notifications-unavailable">
                        Reminders aren&apos;t set up in this database yet.
                    </p>
                )}

                {data?.available && (
                    <div className="mt-6 rounded-2xl border border-slate-200">
                        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
                            <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5">
                                {(["ACTIVE", "HISTORY"] as const).map(value => (
                                    <button
                                        key={value}
                                        type="button"
                                        className={`${TAB_CLASS} ${tab === value ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800"}`}
                                        onClick={() => go({ tab: value })}
                                        aria-pressed={tab === value}
                                        data-testid={`notifications-tab-${value.toLowerCase()}`}
                                    >
                                        {value === "ACTIVE" ? "Active" : "History"}
                                    </button>
                                ))}
                            </div>
                            <div className="flex items-center gap-3 text-sm text-slate-500">
                                {tab === "ACTIVE" && unread > 0 && (
                                    <>
                                        <span data-testid="notifications-unread">{unread} unread</span>
                                        <button
                                            type="button"
                                            className="font-medium text-slate-700 hover:text-slate-900"
                                            onClick={() => void change([{ op: "MARK_ALL_READ" }], "Failed to update the notifications.")}
                                            data-testid="notifications-mark-all-read"
                                        >
                                            Mark all as read
                                        </button>
                                    </>
                                )}
                            </div>
                        </div>

                        {data.rows.length === 0 ? (
                            <p className="px-4 py-8 text-center text-sm text-slate-500" data-testid="notifications-empty">
                                {tab === "ACTIVE" ? "No reminders. Every recurring expense cycle is paid or not due yet." : "No resolved reminders yet."}
                            </p>
                        ) : (
                            <ul className="divide-y divide-slate-100" data-testid="notifications-list">
                                {data.rows.map(notification => (
                                    <NotificationItem
                                        key={notification.id}
                                        notification={notification}
                                        today={today}
                                        onOpen={open}
                                        onMarkRead={id => void change([{ op: "MARK_READ", id }], "Failed to update the notification.")}
                                    />
                                ))}
                            </ul>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-sm text-slate-500">
                            <span data-testid="notifications-range">
                                {data.total === 0 ? "0 notifications" : `${first}-${last} of ${data.total}`}
                            </span>
                            <div className="flex items-center gap-2">
                                <button type="button" className={PAGER_BUTTON_CLASS} disabled={data.page <= 1} onClick={() => go({ page: data.page - 1 })} data-testid="notifications-prev">
                                    Previous
                                </button>
                                <span data-testid="notifications-page-of">
                                    Page {data.page} of {data.pageCount}
                                </span>
                                <button type="button" className={PAGER_BUTTON_CLASS} disabled={data.page >= data.pageCount} onClick={() => go({ page: data.page + 1 })} data-testid="notifications-next">
                                    Next
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
