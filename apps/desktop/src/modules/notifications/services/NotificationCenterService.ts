import { RecurringReminderService } from "@/modules/recurring-expenses/services/RecurringReminderService";

import { applyNotificationChanges } from "../repositories/notificationAtomic";
import { NotificationRepository } from "../repositories/NotificationRepository";
import {
    addOutcome,
    emptyCheckResult,
    type AppNotification,
    type NotificationChange,
    type NotificationCheckResult,
    type NotificationOutcome,
} from "../types";

// ---------------------------------------------------------------------
// Notifications (Phase 5) - what the bell reads and does. The checks
// (which conditions apply now) belong to each source; today only
// Recurring Expenses (RecurringReminderService). Budget Alerts are NOT
// here: they stay derived and are shown beside these (Phase B3).
//
// On a database without migration 060 (the live database until it is
// approved) `isAvailable()` is false: nothing is read or written and the
// bell shows Budget Alerts exactly as before.
// ---------------------------------------------------------------------

/**
 * What the bell shows: a short PREVIEW of each list (active in display
 * order, history most recent first) and the true totals. The complete
 * lists are paged on the Notifications page (`page`), so a large history
 * never slows the bell down. Nothing is hidden: every total counts all rows.
 */
export interface NotificationSnapshot {
    available: boolean;
    active: AppNotification[];
    history: AppNotification[];
    activeCount: number;
    historyCount: number;
    unreadCount: number;
    unreadCriticalCount: number;
}

export const UNAVAILABLE_SNAPSHOT: NotificationSnapshot = {
    available: false,
    active: [],
    history: [],
    activeCount: 0,
    historyCount: 0,
    unreadCount: 0,
    unreadCriticalCount: 0,
};

/** Rows of each list shown in the bell; "View all" opens the rest. */
export const BELL_PREVIEW_LIMIT = 20;

export type NotificationListTab = "ACTIVE" | "HISTORY";

export interface NotificationPage {
    available: boolean;
    rows: AppNotification[];
    /** Rows in this list (all pages). */
    total: number;
    page: number;
    pageSize: number;
    pageCount: number;
    /** Unread active notifications (all of them), from the same count query. */
    unread: number;
}

export interface NotificationCenterDeps {
    repository?: Pick<NotificationRepository, "isAvailable" | "getActivePage" | "getHistory" | "getCounts" | "getByIds">;
    apply?: (changes: readonly NotificationChange[]) => Promise<NotificationOutcome>;
    sources?: { sync: () => Promise<NotificationOutcome & Partial<Pick<NotificationCheckResult, "remaining" | "failedBatches">>> }[];
}

export class NotificationCenterService {
    private readonly repository: NonNullable<NotificationCenterDeps["repository"]>;
    private readonly apply: NonNullable<NotificationCenterDeps["apply"]>;
    private readonly sources: NonNullable<NotificationCenterDeps["sources"]>;

    constructor(deps: NotificationCenterDeps = {}) {
        this.repository = deps.repository ?? new NotificationRepository();
        this.apply = deps.apply ?? applyNotificationChanges;
        this.sources = deps.sources ?? [new RecurringReminderService()];
    }

    async snapshot(previewLimit = BELL_PREVIEW_LIMIT): Promise<NotificationSnapshot> {
        if (!(await this.repository.isAvailable())) {
            return UNAVAILABLE_SNAPSHOT;
        }

        const [active, history, counts] = await Promise.all([
            this.repository.getActivePage(previewLimit, 0),
            this.repository.getHistory(previewLimit, 0),
            this.repository.getCounts(),
        ]);

        return {
            available: true,
            active,
            history,
            activeCount: counts.active,
            historyCount: counts.history,
            unreadCount: counts.unread,
            unreadCriticalCount: counts.unreadCritical,
        };
    }

    /** One page (1-based) of the complete Active or History list. */
    async page(tab: NotificationListTab, page: number, pageSize = 50): Promise<NotificationPage> {
        if (!(await this.repository.isAvailable())) {
            return { available: false, rows: [], total: 0, page: 1, pageSize, pageCount: 1, unread: 0 };
        }

        const counts = await this.repository.getCounts();
        const total = tab === "ACTIVE" ? counts.active : counts.history;
        const pageCount = Math.max(1, Math.ceil(total / pageSize));
        const current = Math.min(Math.max(1, Math.floor(page) || 1), pageCount);
        const offset = (current - 1) * pageSize;
        const rows =
            tab === "ACTIVE" ? await this.repository.getActivePage(pageSize, offset) : await this.repository.getHistory(pageSize, offset);

        return { available: true, rows, total, page: current, pageSize, pageCount, unread: counts.unread };
    }

    /** These notifications (e.g. the ones a check just raised), in display order. */
    async byIds(ids: readonly string[]): Promise<AppNotification[]> {
        return ids.length === 0 ? [] : await this.repository.getByIds(ids);
    }

    /**
     * Runs every source's check; returns what they newly raised, and what
     * is left for a follow-up check (`remaining`).
     */
    async runChecks(): Promise<NotificationCheckResult> {
        const total = emptyCheckResult();

        for (const source of this.sources) {
            const outcome = await source.sync();

            addOutcome(total, outcome);
            total.remaining += outcome.remaining ?? 0;
            total.failedBatches += outcome.failedBatches ?? 0;
        }

        return total;
    }

    async markRead(id: string): Promise<void> {
        await this.apply([{ op: "MARK_READ", id }]);
    }

    async markAllRead(): Promise<void> {
        await this.apply([{ op: "MARK_ALL_READ" }]);
    }
}
