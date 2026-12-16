import { useDateFormatter, useMoneyFormatter } from "@/core/formatting";

import { describeNotification, localDateOfInstant, SEVERITY_CLASSES } from "../services/notificationDisplay";
import type { AppNotification } from "../types";

// ---------------------------------------------------------------------
// Notifications - one reminder row, shared by the bell preview and the
// full Notifications page.
// ---------------------------------------------------------------------

export interface NotificationItemProps {
    notification: AppNotification;
    /** Today's LOCAL date (relative wording is worked out from it). */
    today: string;
    onOpen: (notification: AppNotification) => void;
    onMarkRead: (id: string) => void;
}

export function NotificationItem({ notification, today, onOpen, onMarkRead }: NotificationItemProps) {
    const formatMoney = useMoneyFormatter();
    const formatDate = useDateFormatter();
    const view = describeNotification(notification, today, formatMoney, formatDate);

    return (
        <li
            className="relative"
            data-testid="reminder-item"
            data-notification-id={notification.id}
            data-kind={notification.kind}
            data-unread={view.unread && !view.resolved ? "true" : "false"}
        >
            <button
                type="button"
                onClick={() => onOpen(notification)}
                className={`w-full px-4 py-3 text-left transition-colors hover:bg-slate-50 ${view.unread && !view.resolved ? "bg-blue-50/40" : ""}`}
            >
                <div className="flex items-center justify-between gap-2 pr-1">
                    <span className="flex min-w-0 items-center gap-2">
                        {view.unread && !view.resolved && <span className="h-2 w-2 shrink-0 rounded-full bg-blue-600" aria-label="Unread" />}
                        <span className={`truncate text-sm ${view.unread && !view.resolved ? "font-semibold" : "font-medium"} text-slate-900`}>{view.title}</span>
                    </span>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${view.resolved ? "bg-slate-100 text-slate-600" : SEVERITY_CLASSES[view.severity]}`}>
                        {view.statusLabel}
                    </span>
                </div>
                {view.lines.map((line, index) => (
                    <div key={index} className="mt-0.5 text-xs text-slate-500">
                        {line}
                    </div>
                ))}
                {view.resolved && (
                    <div className="mt-1 text-xs text-slate-500" data-testid="reminder-resolution">
                        Resolved {formatDate(localDateOfInstant(notification.resolvedAt ?? ""))} · {view.resolutionLabel}
                    </div>
                )}
            </button>
            {view.unread && !view.resolved && (
                <button
                    type="button"
                    className="absolute bottom-2.5 right-4 text-xs font-medium text-slate-500 hover:text-slate-900"
                    onClick={() => onMarkRead(notification.id)}
                    data-testid="reminder-mark-read"
                >
                    Mark read
                </button>
            )}
        </li>
    );
}
