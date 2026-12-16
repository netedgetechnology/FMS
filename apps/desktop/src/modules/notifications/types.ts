// ---------------------------------------------------------------------
// Notifications (Phase 5) - the general, persistent in-app notification
// store (migration 060). Budget Alerts are NOT stored here: they remain
// derived on every check (Budgets Phase B3) and are shown beside these.
// ---------------------------------------------------------------------

export type NotificationSeverity = "INFO" | "WARNING" | "CRITICAL";

export type NotificationEventKind = "CREATED" | "REACTIVATED" | "RESOLVED" | "READ";

export interface AppNotification {
    id: string;
    /** Which feature raised it, e.g. "RECURRING_EXPENSE". */
    source: string;
    /** The condition, e.g. "OVERDUE". */
    kind: string;
    /** Stable identity of the condition - one row per key, ever. */
    dedupKey: string;
    severity: NotificationSeverity;
    title: string;
    message: string;
    entityType: string | null;
    entityId: string | null;
    groupId: string | null;
    linkPath: string | null;
    /** Local calendar date the condition is about (e.g. the due date). */
    conditionDate: string | null;
    /** Source-specific facts (parsed JSON) for richer display. */
    payload: Record<string, unknown> | null;
    activationCount: number;
    /** UTC ISO-8601 instants. */
    firstTriggeredAt: string;
    lastTriggeredAt: string;
    readAt: string | null;
    resolvedAt: string | null;
    resolutionReason: string | null;
    createdAt: string;
    updatedAt: string;
}

/** The content the app sends for a row (without id / timestamps). */
export interface NotificationContent {
    dedupKey: string;
    kind: string;
    severity: NotificationSeverity;
    title: string;
    message: string;
    linkPath: string | null;
    conditionDate: string | null;
    /** JSON text. */
    payload: string | null;
}

export interface NewNotification extends NotificationContent {
    id: string;
    source: string;
    entityType: string | null;
    entityId: string | null;
    groupId: string | null;
}

/**
 * One change for apply_notification_changes_atomic. Every change is
 * guarded by the command, so re-sending a plan changes nothing.
 */
export type NotificationChange =
    | ({ op: "CREATE" } & NewNotification)
    | ({ op: "REACTIVATE" } & NotificationContent)
    | ({ op: "UPDATE_CONTENT" } & NotificationContent)
    | { op: "RESOLVE"; dedupKey: string; reason: string }
    | { op: "MARK_READ"; id: string }
    | { op: "MARK_ALL_READ" };

export interface NotificationOutcome {
    created: string[];
    reactivated: string[];
    updated: number;
    resolved: number;
    read: number;
}

/**
 * What one check did (Phase 5 H1): the summed outcome of its batches, how
 * many planned changes were left for a follow-up check, and how many
 * batches failed (retried on the next check - nothing is dropped).
 */
export interface NotificationCheckResult extends NotificationOutcome {
    remaining: number;
    failedBatches: number;
}

export function emptyCheckResult(): NotificationCheckResult {
    return { created: [], reactivated: [], updated: 0, resolved: 0, read: 0, remaining: 0, failedBatches: 0 };
}

/** Adds one outcome into a running total. */
export function addOutcome(total: NotificationCheckResult, outcome: NotificationOutcome): void {
    total.created.push(...outcome.created);
    total.reactivated.push(...outcome.reactivated);
    total.updated += outcome.updated;
    total.resolved += outcome.resolved;
    total.read += outcome.read;
}

export const EMPTY_NOTIFICATION_OUTCOME: NotificationOutcome = {
    created: [],
    reactivated: [],
    updated: 0,
    resolved: 0,
    read: 0,
};
