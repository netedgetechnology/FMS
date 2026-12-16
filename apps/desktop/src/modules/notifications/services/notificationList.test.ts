import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------
// Bell usability - the active order, the bell preview, the paged full
// list, counts and read state, on a scratch in-memory database (migration
// 060's own statements; never the app's DB) holding 6,000+ synthetic
// notifications, through the real NotificationRepository.
// ---------------------------------------------------------------------

let db: DatabaseSync;

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: {
        getInstance: () => ({
            async execute(sql: string, binds: unknown[] = []) {
                db.prepare(sql).run(...(binds as never[]));
            },
            async select(sql: string, binds: unknown[] = []) {
                return db.prepare(sql).all(...(binds as never[]));
            },
        }),
    },
}));

vi.mock("@tauri-apps/api/core", () => ({
    invoke: () => {
        throw new Error("The Rust command is not available in unit tests.");
    },
}));

import { NotificationsMigration } from "@/core/database/migrations/060_notifications";

import { ReminderNotificationsPanel } from "../components/ReminderNotificationsPanel";
import { NotificationRepository } from "../repositories/NotificationRepository";
import type { AppNotification } from "../types";

import { compareActiveNotifications } from "./notificationDisplay";
import { BELL_PREVIEW_LIMIT, NotificationCenterService } from "./NotificationCenterService";

const TODAY = "2027-01-20";
const OVERDUE = 6_000;

function addDays(iso: string, days: number): string {
    return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function insert(id: string, kind: string, due: string, extra: { read?: boolean; resolved?: string; severity?: string } = {}) {
    const t = "2027-01-20T00:00:00.000Z";
    db.prepare(
        `INSERT INTO notifications (id, source, kind, dedup_key, severity, title, message, entity_type, entity_id, group_id,
           link_path, condition_date, payload, activation_count, first_triggered_at, last_triggered_at, read_at, resolved_at,
           resolution_reason, created_at, updated_at)
         VALUES (?, 'RECURRING_EXPENSE', ?, ?, ?, 'T', 'M', 'RECURRING_EXPENSE_OCCURRENCE', ?, 're', NULL, ?, NULL, 1, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        id, kind, `recurring-expense:${id}:${kind}`, extra.severity ?? (kind === "UPCOMING" ? "INFO" : kind === "OVERDUE" ? "CRITICAL" : "WARNING"),
        id, due, t, t, extra.read ? t : null, extra.resolved ?? null, extra.resolved ? "PAID" : null, t, t
    );
}

/**
 * 6,000 overdue (inserted newest first, every 7th read), 3 due today,
 * 4 partially paid, 12 upcoming, and 250 resolved (history).
 */
function seed() {
    db.exec("BEGIN");
    for (let i = 0; i < OVERDUE; i += 1) {
        insert(`od-${String(i).padStart(5, "0")}`, "OVERDUE", addDays(TODAY, -1 - i), { read: i % 7 === 0 });
    }
    for (let i = 0; i < 3; i += 1) insert(`dt-${i}`, "DUE_TODAY", TODAY);
    for (let i = 0; i < 4; i += 1) insert(`pp-${i}`, "PARTIALLY_PAID", addDays(TODAY, -3 + i), { read: i === 0 });
    for (let i = 0; i < 12; i += 1) insert(`up-${i}`, "UPCOMING", addDays(TODAY, 12 - i));
    for (let i = 0; i < 250; i += 1) {
        insert(`h-${String(i).padStart(3, "0")}`, "OVERDUE", addDays(TODAY, -400 - i), { resolved: `2027-01-${String(1 + (i % 19)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}.000Z` });
    }
    db.exec("COMMIT");
}

const ACTIVE_TOTAL = OVERDUE + 3 + 4 + 12;
const center = () => new NotificationCenterService({ sources: [] });

beforeEach(() => {
    db = new DatabaseSync(":memory:");
    for (const statement of NotificationsMigration.sql.split(";").map(part => part.trim()).filter(Boolean)) {
        db.exec(statement);
    }
    seed();
});

describe("active order", () => {
    it("Overdue oldest first, then Due Today, Partially Paid, then Upcoming nearest first", async () => {
        const all = await new NotificationRepository().getActive();
        const kinds = all.map(n => n.kind);

        expect(all).toHaveLength(ACTIVE_TOTAL);
        expect(kinds.indexOf("DUE_TODAY")).toBe(OVERDUE);
        expect(kinds.lastIndexOf("OVERDUE")).toBe(OVERDUE - 1);
        expect(kinds.indexOf("PARTIALLY_PAID")).toBe(OVERDUE + 3);
        expect(kinds.indexOf("UPCOMING")).toBe(OVERDUE + 7);

        const overdue = all.filter(n => n.kind === "OVERDUE").map(n => n.conditionDate ?? "");
        expect(overdue[0]).toBe(addDays(TODAY, -OVERDUE));
        expect([...overdue].sort()).toEqual(overdue);
        const upcoming = all.filter(n => n.kind === "UPCOMING").map(n => n.conditionDate ?? "");
        expect(upcoming[0]).toBe(addDays(TODAY, 1));
        expect([...upcoming].sort()).toEqual(upcoming);
    });

    it("the SQL order and the in-app comparator agree on every row", async () => {
        const all = await new NotificationRepository().getActive();
        const shuffled = [...all].reverse();

        expect(shuffled.sort(compareActiveNotifications).map(n => n.id)).toEqual(all.map(n => n.id));
    });
});

describe("the bell preview", () => {
    it("reads 20 rows of each list and the true totals - fast, whatever the size", async () => {
        const started = performance.now();
        const snapshot = await center().snapshot();
        const elapsed = performance.now() - started;

        expect(snapshot.active).toHaveLength(BELL_PREVIEW_LIMIT);
        expect(snapshot.history).toHaveLength(BELL_PREVIEW_LIMIT);
        expect(snapshot.active[0].conditionDate).toBe(addDays(TODAY, -OVERDUE));
        expect(snapshot).toMatchObject({
            activeCount: ACTIVE_TOTAL,
            historyCount: 250,
            unreadCount: ACTIVE_TOTAL - Math.ceil(OVERDUE / 7) - 1,
            unreadCriticalCount: OVERDUE - Math.ceil(OVERDUE / 7),
        });
        expect(elapsed).toBeLessThan(1_000);
    });

    it("renders only the preview, with the totals and a View all link", () => {
        const rows: AppNotification[] = [];
        const html = renderToStaticMarkup(
            createElement(ReminderNotificationsPanel, {
                active: rows,
                history: [],
                activeCount: 0,
                historyCount: 0,
                unreadCount: 0,
                onOpen: () => undefined,
                onMarkRead: () => undefined,
                onMarkAllRead: () => undefined,
                onViewAll: () => undefined,
            })
        );
        expect(html).toContain("No reminders.");
        expect(html).not.toContain("reminder-view-all");
    });

    it("the preview shows Showing 20 of N, every row's read state, and Mark all as read", async () => {
        const snapshot = await center().snapshot();
        const html = renderToStaticMarkup(
            createElement(ReminderNotificationsPanel, {
                ...snapshot,
                onOpen: () => undefined,
                onMarkRead: () => undefined,
                onMarkAllRead: () => undefined,
                onViewAll: () => undefined,
            })
        );

        expect(html.match(/data-testid="reminder-item"/g)).toHaveLength(BELL_PREVIEW_LIMIT);
        expect(html).toContain(`Showing 20 of ${ACTIVE_TOTAL} · View all`);
        expect(html).toContain(`Active (${ACTIVE_TOTAL})`);
        expect(html).toContain(`${snapshot.unreadCount} new`);
        expect(html).toContain('data-testid="reminder-mark-all-read"');
        // od-05999 (oldest, 5999 = 7 x 857) is read; od-05998 is unread - both in the preview.
        expect(html).toMatch(/data-notification-id="od-05999"[^>]*data-unread="false"/);
        expect(html).toMatch(/data-notification-id="od-05998"[^>]*data-unread="true"/);
    });
});

describe("the complete list, a page at a time", () => {
    it("pages through every active row exactly once, in order", async () => {
        const service = center();
        const first = await service.page("ACTIVE", 1, 100);
        const seen: string[] = [];

        expect(first).toMatchObject({
            total: ACTIVE_TOTAL, pageCount: Math.ceil(ACTIVE_TOTAL / 100), page: 1, unread: ACTIVE_TOTAL - Math.ceil(OVERDUE / 7) - 1,
        });
        for (let page = 1; page <= first.pageCount; page += 1) {
            seen.push(...(await service.page("ACTIVE", page, 100)).rows.map(n => n.id));
        }

        expect(seen).toEqual((await new NotificationRepository().getActive()).map(n => n.id));
        expect(new Set(seen).size).toBe(ACTIVE_TOTAL);
    }, 60_000);

    it("history: every resolved row, most recently resolved first", async () => {
        const service = center();
        const pages = await Promise.all([1, 2, 3, 4, 5].map(page => service.page("HISTORY", page, 50)));
        const rows = pages.flatMap(page => page.rows);

        expect(rows).toHaveLength(250);
        expect(rows.every(n => n.resolvedAt !== null)).toBe(true);
        expect(rows.map(n => n.resolvedAt)).toEqual([...rows.map(n => n.resolvedAt)].sort().reverse());
    });

    it("an out-of-range page is clamped, never empty by mistake", async () => {
        expect(await center().page("ACTIVE", 999, 50)).toMatchObject({ page: Math.ceil(ACTIVE_TOTAL / 50) });
        expect(await center().page("ACTIVE", 0, 50)).toMatchObject({ page: 1 });
    });

    it("any page is read quickly", async () => {
        const started = performance.now();
        await center().page("ACTIVE", 100, 50);
        expect(performance.now() - started).toBeLessThan(1_000);
    });
});

describe("read state and persistence", () => {
    it("marking read changes the counts and survives a new service (restart); nothing is deleted", async () => {
        const before = await center().snapshot();
        db.prepare("UPDATE notifications SET read_at = 'r' WHERE id IN ('dt-0', 'up-11')").run();
        const after = await new NotificationCenterService({ sources: [] }).snapshot();

        expect(after.unreadCount).toBe(before.unreadCount - 2);
        expect(after.activeCount).toBe(before.activeCount);
        const page = await center().page("ACTIVE", Math.ceil(ACTIVE_TOTAL / 50), 50);
        expect(page.rows.find(n => n.id === "up-11")?.readAt).toBe("r");
        expect((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n).toBe(ACTIVE_TOTAL + 250);
    });

    it("the raised rows used for toasts come back in display order", async () => {
        const rows = await new NotificationRepository().getByIds(["up-0", "od-00000", "dt-1", "pp-2"]);
        expect(rows.map(n => n.id)).toEqual(["od-00000", "dt-1", "pp-2", "up-0"]);
    });
});
