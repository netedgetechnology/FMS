import { Repository } from "@/core/database/engine/Repository";

import type { AppNotification, NotificationSeverity } from "../types";

// ---------------------------------------------------------------------
// Notifications (migration 060) - READ-ONLY. Writes go through
// applyNotificationChanges (the atomic Rust command).
// ---------------------------------------------------------------------

interface NotificationRow {
    id: string;
    source: string;
    kind: string;
    dedup_key: string;
    severity: string;
    title: string;
    message: string;
    entity_type: string | null;
    entity_id: string | null;
    group_id: string | null;
    link_path: string | null;
    condition_date: string | null;
    payload: string | null;
    activation_count: number;
    first_triggered_at: string;
    last_triggered_at: string;
    read_at: string | null;
    resolved_at: string | null;
    resolution_reason: string | null;
    created_at: string;
    updated_at: string;
}

const COLUMNS = `id, source, kind, dedup_key, severity, title, message, entity_type, entity_id, group_id,
    link_path, condition_date, payload, activation_count, first_triggered_at, last_triggered_at,
    read_at, resolved_at, resolution_reason, created_at, updated_at`;

function parsePayload(text: string | null): Record<string, unknown> | null {
    if (!text) {
        return null;
    }

    try {
        const value: unknown = JSON.parse(text);
        return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

export function mapNotification(row: NotificationRow): AppNotification {
    return {
        id: row.id,
        source: row.source,
        kind: row.kind,
        dedupKey: row.dedup_key,
        severity: row.severity as NotificationSeverity,
        title: row.title,
        message: row.message,
        entityType: row.entity_type,
        entityId: row.entity_id,
        groupId: row.group_id,
        linkPath: row.link_path,
        conditionDate: row.condition_date,
        payload: parsePayload(row.payload),
        activationCount: Number(row.activation_count),
        firstTriggeredAt: row.first_triggered_at,
        lastTriggeredAt: row.last_triggered_at,
        readAt: row.read_at,
        resolvedAt: row.resolved_at,
        resolutionReason: row.resolution_reason,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

/** SQLite's default limit on bound parameters is well above this. */
const CHUNK = 500;

/**
 * The order active notifications are shown in (bell preview and the full
 * list): Overdue (oldest due date first), Due Today, Partially Paid, then
 * Upcoming (nearest due date first); anything else after them. Within a
 * kind: by due date, then unread first, then id - a total order, so pages
 * never overlap or skip a row.
 */
export const ACTIVE_ORDER_SQL = `CASE kind WHEN 'OVERDUE' THEN 0 WHEN 'DUE_TODAY' THEN 1 WHEN 'PARTIALLY_PAID' THEN 2 WHEN 'UPCOMING' THEN 3 ELSE 4 END,
                      CASE WHEN condition_date IS NULL THEN 1 ELSE 0 END, condition_date,
                      (read_at IS NULL) DESC, id`;

export interface NotificationCounts {
    active: number;
    unread: number;
    /** Unread active CRITICAL notifications (the badge turns red). */
    unreadCritical: number;
    history: number;
}

export class NotificationRepository extends Repository {
    /** Whether migration 060's tables exist in this database. */
    async isAvailable(): Promise<boolean> {
        const rows = await this.select<{ n: number }>(
            `SELECT COUNT(*) AS n FROM sqlite_master
             WHERE type = 'table' AND name IN ('notifications', 'notification_events')`
        );

        return Number(rows[0]?.n ?? 0) === 2;
    }

    /** Every active (unresolved) notification, in ACTIVE_ORDER_SQL. Prefer getActivePage. */
    async getActive(): Promise<AppNotification[]> {
        const rows = await this.select<NotificationRow>(
            `SELECT ${COLUMNS} FROM notifications
             WHERE resolved_at IS NULL
             ORDER BY ${ACTIVE_ORDER_SQL}`
        );

        return rows.map(mapNotification);
    }

    /** One page of active notifications, in ACTIVE_ORDER_SQL. */
    async getActivePage(limit: number, offset = 0): Promise<AppNotification[]> {
        const rows = await this.select<NotificationRow>(
            `SELECT ${COLUMNS} FROM notifications
             WHERE resolved_at IS NULL
             ORDER BY ${ACTIVE_ORDER_SQL}
             LIMIT ? OFFSET ?`,
            [limit, offset]
        );

        return rows.map(mapNotification);
    }

    /** Resolved notifications (history), most recently resolved first. */
    async getHistory(limit = 50, offset = 0): Promise<AppNotification[]> {
        const rows = await this.select<NotificationRow>(
            `SELECT ${COLUMNS} FROM notifications
             WHERE resolved_at IS NOT NULL
             ORDER BY resolved_at DESC, id
             LIMIT ? OFFSET ?`,
            [limit, offset]
        );

        return rows.map(mapNotification);
    }

    /** Totals for the bell and the full list, in one query. */
    async getCounts(): Promise<NotificationCounts> {
        const rows = await this.select<{ active: number | null; unread: number | null; critical: number | null; history: number | null }>(
            `SELECT SUM(resolved_at IS NULL) AS active,
                    SUM(resolved_at IS NULL AND read_at IS NULL) AS unread,
                    SUM(resolved_at IS NULL AND read_at IS NULL AND severity = 'CRITICAL') AS critical,
                    SUM(resolved_at IS NOT NULL) AS history
             FROM notifications`
        );
        const row = rows[0];

        return {
            active: Number(row?.active ?? 0),
            unread: Number(row?.unread ?? 0),
            unreadCritical: Number(row?.critical ?? 0),
            history: Number(row?.history ?? 0),
        };
    }

    /** Rows with these ids (any state), in ACTIVE_ORDER_SQL. */
    async getByIds(ids: readonly string[]): Promise<AppNotification[]> {
        const result: AppNotification[] = [];
        const unique = [...new Set(ids)];

        for (let index = 0; index < unique.length; index += CHUNK) {
            const slice = unique.slice(index, index + CHUNK);
            const rows = await this.select<NotificationRow>(
                `SELECT ${COLUMNS} FROM notifications WHERE id IN (${slice.map(() => "?").join(", ")}) ORDER BY ${ACTIVE_ORDER_SQL}`,
                slice
            );

            result.push(...rows.map(mapNotification));
        }

        return result;
    }

    /** Active rows of a source (the ones a check may resolve). */
    async getActiveBySource(source: string): Promise<AppNotification[]> {
        const rows = await this.select<NotificationRow>(
            `SELECT ${COLUMNS} FROM notifications WHERE source = ? AND resolved_at IS NULL ORDER BY id`,
            [source]
        );

        return rows.map(mapNotification);
    }

    /** Rows (active or resolved) with any of these keys. */
    async getByDedupKeys(keys: readonly string[]): Promise<AppNotification[]> {
        const result: AppNotification[] = [];
        const unique = [...new Set(keys)];

        for (let index = 0; index < unique.length; index += CHUNK) {
            const slice = unique.slice(index, index + CHUNK);
            const rows = await this.select<NotificationRow>(
                `SELECT ${COLUMNS} FROM notifications WHERE dedup_key IN (${slice.map(() => "?").join(", ")})`,
                slice
            );

            result.push(...rows.map(mapNotification));
        }

        return result;
    }

    async getUnreadActiveCount(): Promise<number> {
        const rows = await this.select<{ n: number }>(
            "SELECT COUNT(*) AS n FROM notifications WHERE resolved_at IS NULL AND read_at IS NULL"
        );

        return Number(rows[0]?.n ?? 0);
    }
}
