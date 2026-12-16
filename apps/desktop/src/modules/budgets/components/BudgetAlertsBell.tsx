import { useEffect, useState } from "react";
import { IconBell } from "@tabler/icons-react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";

import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@/components/ui/popover";
import { useMoneyFormatter } from "@/core/formatting";
import { ReminderNotificationsPanel } from "@/modules/notifications/components/ReminderNotificationsPanel";
import { useNotificationCenter } from "@/modules/notifications/hooks/useNotificationCenter";
import { requestNotificationCheck } from "@/modules/notifications/services/notificationCheckScheduler";
import type { AppNotification } from "@/modules/notifications/types";

import { useBudgetAlerts } from "../hooks/useBudgetAlerts";
import {
    budgetAlertPath,
    describeBudgetAlert,
    formatPercentUsed,
    takeNewBudgetAlerts,
    type BudgetAlert,
} from "../services";

// ---------------------------------------------------------------------
// Phase B3 - the header bell: the current budget alerts, and a toast
// (the app's one notification area, sonner) the first time each alert
// appears in this app session. Alerts are derived from the spending
// engine on every check and never stored - see budgetAlerts.ts.
//
// Phase 5 (Recurring Expenses) adds the persistent reminders above the
// budget alerts, in their own section. Budget alerts are unchanged; the
// badge counts the active budget alerts plus the UNREAD reminders. On a
// database without the notifications table the bell is exactly as before.
// ---------------------------------------------------------------------

/**
 * Alert keys already notified this app session (module scope, so a
 * remount or a re-check never repeats a toast). Not persisted.
 */
const notifiedThisSession = new Set<string>();

/** At most this many alert toasts at once; the rest are summarised. */
const MAX_ALERT_TOASTS = 3;

const STATE_CLASSES: Record<BudgetAlert["state"], string> = {
    over: "bg-red-50 text-red-700",
    approaching: "bg-amber-50 text-amber-700",
};

export function BudgetAlertsBell() {
    const { alerts, loaded, refresh } = useBudgetAlerts();
    const reminders = useNotificationCenter();
    const formatMoney = useMoneyFormatter();
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const [open, setOpen] = useState(false);

    // Re-check after every navigation, so a save on any page is reflected
    // once the user moves on (the first check runs on mount).
    useEffect(() => {
        void refresh();
    }, [pathname, refresh]);

    const openAlert = (alert: BudgetAlert) => {
        setOpen(false);
        navigate(budgetAlertPath(alert, new Date()));
    };

    useEffect(() => {
        if (!loaded) {
            return;
        }

        const fresh = takeNewBudgetAlerts(alerts, notifiedThisSession);

        for (const alert of fresh.slice(0, MAX_ALERT_TOASTS)) {
            const { title, description } = describeBudgetAlert(alert, formatMoney);
            const show = alert.state === "over" ? toast.error : toast.warning;

            show(title, {
                description,
                action: {
                    label: "View",
                    onClick: () => openAlert(alert),
                },
            });
        }

        if (fresh.length > MAX_ALERT_TOASTS) {
            const more = fresh.length - MAX_ALERT_TOASTS;

            toast.warning(
                `${more} more budget alert${more === 1 ? "" : "s"}`,
                {
                    description: "Open the bell to see every budget alert.",
                }
            );
        }
        // Only a new set of alerts can notify; the formatter and
        // navigation are read at that moment.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [alerts, loaded]);

    const openReminder = (reminder: AppNotification) => {
        setOpen(false);
        void reminders.markRead(reminder.id);

        if (reminder.linkPath) {
            navigate(reminder.linkPath);
        }
    };

    const overCount = alerts.filter(alert => alert.state === "over").length;
    const unreadReminders = reminders.available ? reminders.unreadCount : 0;
    // From the count of ALL unread critical reminders (the bell lists a preview).
    const criticalReminders = reminders.available && reminders.unreadCriticalCount > 0;
    const badgeCount = alerts.length + unreadReminders;

    const label =
        alerts.length === 0
            ? "Budget alerts: none"
            : `Budget alerts: ${alerts.length}`;
    const fullLabel = reminders.available
        ? `${label}. Unread reminders: ${unreadReminders}`
        : label;

    return (
        <Popover
            open={open}
            onOpenChange={next => {
                setOpen(next);

                if (next) {
                    void refresh();
                    requestNotificationCheck("manual");
                }
            }}
        >
            <PopoverTrigger
                aria-label={fullLabel}
                title={fullLabel}
                data-testid="budget-alerts-bell"
                className="relative inline-flex h-11 w-11 items-center justify-center rounded-xl border border-transparent bg-background transition-colors hover:bg-muted hover:text-foreground aria-expanded:bg-muted"
            >
                <IconBell size={20} />

                {badgeCount > 0 && (
                    <span
                        data-testid="bell-badge"
                        className={
                            "absolute right-1.5 top-1.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[11px] font-semibold leading-none text-white " +
                            (overCount > 0 || criticalReminders ? "bg-red-600" : "bg-amber-500")
                        }
                    >
                        {badgeCount}
                    </span>
                )}
            </PopoverTrigger>

            <PopoverContent
                align="end"
                aria-label={reminders.available ? "Notifications" : "Budget alerts"}
                className="w-[400px] border border-slate-200 bg-white p-0 shadow-lg"
            >
                {reminders.available && (
                    <div className="border-b-4 border-slate-100">
                        <ReminderNotificationsPanel
                            active={reminders.active}
                            history={reminders.history}
                            activeCount={reminders.activeCount}
                            historyCount={reminders.historyCount}
                            unreadCount={reminders.unreadCount}
                            onOpen={openReminder}
                            onMarkRead={id => void reminders.markRead(id)}
                            onMarkAllRead={() => void reminders.markAllRead()}
                            onViewAll={tab => {
                                setOpen(false);
                                navigate(tab === "HISTORY" ? "/notifications?tab=history" : "/notifications");
                            }}
                        />
                    </div>
                )}

                <div className="border-b border-slate-100 px-4 py-3" data-testid="budget-alerts-section">
                    <div className="text-sm font-semibold text-slate-900">
                        Budget alerts
                    </div>
                    <div className="text-xs text-slate-500">
                        Each active budget's current period, against the
                        alert threshold set for that period.
                    </div>
                </div>

                {alerts.length === 0 ? (
                    <div className="px-4 py-6 text-center text-sm text-slate-500">
                        No budget alerts. Every active budget is below its
                        alert threshold.
                    </div>
                ) : (
                    <ul className="max-h-[420px] divide-y divide-slate-100 overflow-y-auto">
                        {alerts.map(alert => {
                            const money = (value: number) =>
                                formatMoney(value, alert.currencyCode ?? undefined);

                            return (
                                <li key={alert.key}>
                                    <button
                                        type="button"
                                        data-budget-alert={alert.state}
                                        onClick={() => openAlert(alert)}
                                        className="w-full px-4 py-3 text-left transition-colors hover:bg-slate-50"
                                    >
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="truncate text-sm font-medium text-slate-900">
                                                {alert.budgetName}
                                            </span>
                                            <span
                                                className={
                                                    "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium " +
                                                    STATE_CLASSES[alert.state]
                                                }
                                            >
                                                {alert.statusLabel}
                                            </span>
                                        </div>

                                        <div className="mt-0.5 text-xs text-slate-500">
                                            {alert.categoryLabel}
                                            {alert.businessEntityLabel
                                                ? ` · ${alert.businessEntityLabel}`
                                                : ""}
                                            {` · ${alert.periodLabel}`}
                                        </div>

                                        <div className="mt-1 grid grid-cols-3 gap-2 text-xs">
                                            <span>
                                                <span className="block text-slate-400">Budget</span>
                                                {money(alert.budgetAmount)}
                                            </span>
                                            <span>
                                                <span className="block text-slate-400">Spent</span>
                                                {money(alert.actualAmount)}
                                            </span>
                                            <span>
                                                <span className="block text-slate-400">
                                                    {alert.remainingAmount < 0 ? "Over by" : "Remaining"}
                                                </span>
                                                {money(Math.abs(alert.remainingAmount))}
                                            </span>
                                        </div>

                                        <div className="mt-1 text-xs text-slate-500">
                                            {`${formatPercentUsed(alert.percentageUsed, alert.budgetAmount)} used · alert at ${alert.alertThreshold}%`}
                                        </div>
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                )}

                <div className="border-t border-slate-100 px-4 py-2 text-right">
                    <button
                        type="button"
                        className="text-xs font-medium text-slate-600 hover:text-slate-900"
                        onClick={() => {
                            setOpen(false);
                            navigate("/budgets");
                        }}
                    >
                        Open Budgets
                    </button>
                </div>
            </PopoverContent>
        </Popover>
    );
}
