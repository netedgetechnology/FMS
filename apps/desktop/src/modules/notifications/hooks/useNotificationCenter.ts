import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { toast } from "sonner";

import { useDateFormatter, useMoneyFormatter } from "@/core/formatting";
import { localIsoDate } from "@/modules/recurring-expenses/services/recurrence";

import { compareActiveNotifications, describeNotification } from "../services/notificationDisplay";
import {
    browserEnvironment,
    installNotificationScheduler,
    NotificationCheckScheduler,
    notifyNotificationsChanged,
    onNotificationsChanged,
    requestNotificationCheck,
} from "../services/notificationCheckScheduler";
import {
    NotificationCenterService,
    UNAVAILABLE_SNAPSHOT,
    type NotificationSnapshot,
} from "../services/NotificationCenterService";

// ---------------------------------------------------------------------
// Notifications (Phase 5) - the bell's persistent notifications.
//
// Mounted once with the app shell (the header bell), after the database
// was migrated. Installs the app-wide check scheduler (startup, page
// changes, every 15 minutes, local midnight, window focus and requested
// checks). Newly raised or reactivated notifications toast once - the ids
// come from the atomic command, so a repeated check never toasts again.
// ---------------------------------------------------------------------

const MAX_TOASTS = 3;

const center = new NotificationCenterService();

export function useNotificationCenter() {
    const [snapshot, setSnapshot] = useState<NotificationSnapshot>(UNAVAILABLE_SNAPSHOT);
    const { pathname } = useLocation();
    const formatMoney = useMoneyFormatter();
    const formatDate = useDateFormatter();

    // Read at toast time only.
    const formatRef = useRef({ formatMoney, formatDate });
    formatRef.current = { formatMoney, formatDate };

    const reload = useCallback(async () => {
        try {
            setSnapshot(await center.snapshot());
        } catch (error) {
            console.error("NOTIFICATIONS LOAD ERROR:", error);
        }
    }, []);

    const scheduler = useMemo(
        () =>
            installNotificationScheduler(
                new NotificationCheckScheduler(async reason => {
                    const outcome = await center.runChecks();
                    const raised = new Set([...outcome.created, ...outcome.reactivated]);

                    // A long backlog is written over several checks: run the next
                    // one at once (the scheduler queues it behind this one).
                    if (outcome.remaining > 0) {
                        requestNotificationCheck("backlog");
                    }

                    // Follow-up checks of a backlog only refresh the bell; the
                    // first check already announced the reminders.
                    if (raised.size > 0 && reason !== "backlog") {
                        // Read only what is toasted (never the whole list): the raised
                        // rows in display order - most urgent first.
                        const today = localIsoDate(new Date());
                        const shown = (await center.byIds([...raised]))
                            .filter(notification => notification.resolvedAt === null)
                            .sort(compareActiveNotifications)
                            .slice(0, MAX_TOASTS);
                        const views = shown.map(notification =>
                            describeNotification(notification, today, formatRef.current.formatMoney, formatRef.current.formatDate)
                        );

                        for (const view of views) {
                            const show = view.severity === "CRITICAL" ? toast.error : view.severity === "WARNING" ? toast.warning : toast.info;
                            show(`${view.title} - ${view.statusLabel}`, { description: view.lines[0] });
                        }

                        if (raised.size > views.length || outcome.remaining > 0) {
                            const more = raised.size - views.length + outcome.remaining;
                            toast.info(`${more} more reminder${more === 1 ? "" : "s"}`, {
                                description: "Open the bell to see every reminder.",
                            });
                        }
                    }

                    notifyNotificationsChanged();
                }, browserEnvironment())
            ),
        []
    );

    useEffect(() => onNotificationsChanged(() => void reload()), [reload]);

    useEffect(() => {
        // Show what is stored at once; the startup check then refreshes it.
        void reload();
        return scheduler.start();
    }, [scheduler, reload]);

    // Page changes (the startup check covers the first page).
    const firstPath = useRef(true);
    useEffect(() => {
        if (firstPath.current) {
            firstPath.current = false;
            return;
        }

        void scheduler.request("navigation");
    }, [pathname, scheduler]);

    const markRead = useCallback(
        async (id: string) => {
            try {
                await center.markRead(id);
            } catch (error) {
                toast.error(error instanceof Error ? error.message : "Failed to update the notification.");
            }
            // Every view of the notifications (bell, Notifications page) reloads.
            notifyNotificationsChanged();
        },
        [reload]
    );

    const markAllRead = useCallback(async () => {
        try {
            await center.markAllRead();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "Failed to update the notifications.");
        }
        notifyNotificationsChanged();
    }, [reload]);

    return { ...snapshot, reload, markRead, markAllRead };
}
