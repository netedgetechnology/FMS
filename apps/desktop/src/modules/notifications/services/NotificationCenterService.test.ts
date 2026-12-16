import { describe, expect, it, vi } from "vitest";

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: { getInstance: () => ({}) },
}));

vi.mock("@tauri-apps/api/core", () => ({
    invoke: () => {
        throw new Error("The Rust command is not available in unit tests.");
    },
}));

import type { AppNotification, NotificationChange } from "../types";

import { describeNotification, localDateOfInstant, relativeDueText } from "./notificationDisplay";
import { NotificationCenterService } from "./NotificationCenterService";

// ---------------------------------------------------------------------
// Phase 5 - what the bell reads (unread count), does (mark read / all)
// and shows (display text from the stored payload).
// ---------------------------------------------------------------------

function note(id: string, overrides: Partial<AppNotification> = {}): AppNotification {
    return {
        id,
        source: "RECURRING_EXPENSE",
        kind: "OVERDUE",
        dedupKey: `recurring-expense:${id}:OVERDUE`,
        severity: "CRITICAL",
        title: "Car Insurance - Overdue",
        message: "stored",
        entityType: "RECURRING_EXPENSE_OCCURRENCE",
        entityId: id,
        groupId: "re-1",
        linkPath: "/recurring-expenses?expense=re-1",
        conditionDate: "2027-01-15",
        payload: {
            expenseId: "re-1", expenseName: "Car Insurance", occurrenceId: id, sequence: 2, dueDate: "2027-01-15",
            currencyId: "cur-inr", currencyCode: "INR", expectedAmount: 18000, paidAmount: 10000, pendingAmount: 5000, remainingAmount: 8000,
        },
        activationCount: 1,
        firstTriggeredAt: "2027-01-16T00:00:00.000Z",
        lastTriggeredAt: "2027-01-16T00:00:00.000Z",
        readAt: null,
        resolvedAt: null,
        resolutionReason: null,
        createdAt: "2027-01-16T00:00:00.000Z",
        updatedAt: "2027-01-16T00:00:00.000Z",
        ...overrides,
    };
}

describe("15. unread count and snapshot", () => {
    it("the bell reads a preview of each list plus the true totals (counts cover every row)", async () => {
        const limits: number[] = [];
        const center = new NotificationCenterService({
            repository: {
                isAvailable: async () => true,
                getActivePage: async limit => {
                    limits.push(limit);
                    return [note("a"), note("b", { readAt: "x" }), note("c")];
                },
                getHistory: async (limit = 50) => {
                    limits.push(limit);
                    return [note("d", { resolvedAt: "y", resolutionReason: "PAID" })];
                },
                getCounts: async () => ({ active: 6_202, unread: 6_201, unreadCritical: 6_195, history: 9 }),
                getByIds: async () => [],
            },
            sources: [],
        });

        const snapshot = await center.snapshot();

        expect(limits).toEqual([20, 20]);
        expect(snapshot).toMatchObject({ available: true, activeCount: 6_202, unreadCount: 6_201, unreadCriticalCount: 6_195, historyCount: 9 });
        expect(snapshot.active.map(n => n.id)).toEqual(["a", "b", "c"]);
        expect(snapshot.history.map(n => n.id)).toEqual(["d"]);
    });

    it("without the notifications table it reads and writes nothing (live database)", async () => {
        const getActive = vi.fn();
        const apply = vi.fn();
        const center = new NotificationCenterService({
            repository: { isAvailable: async () => false, getActivePage: getActive, getHistory: getActive, getCounts: getActive, getByIds: getActive },
            apply,
            sources: [],
        });

        expect(await center.snapshot()).toEqual({
            available: false, active: [], history: [], activeCount: 0, historyCount: 0, unreadCount: 0, unreadCriticalCount: 0,
        });
        expect(await center.page("ACTIVE", 1)).toMatchObject({ available: false, rows: [], total: 0 });
        expect(getActive).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
    });
});

describe("10, 11. mark read / mark all read", () => {
    it("sends one guarded change each", async () => {
        const sent: NotificationChange[][] = [];
        const center = new NotificationCenterService({
            repository: {
                isAvailable: async () => true,
                getActivePage: async () => [],
                getHistory: async () => [],
                getCounts: async () => ({ active: 0, unread: 0, unreadCritical: 0, history: 0 }),
                getByIds: async () => [],
            },
            apply: async changes => {
                sent.push([...changes]);
                return { created: [], reactivated: [], updated: 0, resolved: 0, read: 1 };
            },
            sources: [],
        });

        await center.markRead("n1");
        await center.markAllRead();

        expect(sent).toEqual([[{ op: "MARK_READ", id: "n1" }], [{ op: "MARK_ALL_READ" }]]);
    });

    it("runs every source and sums what they raised", async () => {
        const center = new NotificationCenterService({
            sources: [
                { sync: async () => ({ created: ["a"], reactivated: [], updated: 1, resolved: 0, read: 0 }) },
                { sync: async () => ({ created: [], reactivated: ["b"], updated: 0, resolved: 2, read: 0, remaining: 700, failedBatches: 1 }) },
            ],
        });

        // Phase 5 H1: what is left for a follow-up check, and failed batches, are summed too.
        expect(await center.runChecks()).toEqual({
            created: ["a"], reactivated: ["b"], updated: 1, resolved: 2, read: 0, remaining: 700, failedBatches: 1,
        });
    });
});

describe("display", () => {
    const money = (amount: number, code?: string) => `${code ?? "?"} ${amount}`;
    const date = (iso: string) => iso.split("-").reverse().join("/");

    it("relative due text is worked out from today's local date", () => {
        expect(relativeDueText("2027-01-15", "2027-01-15")).toBe("due today");
        expect(relativeDueText("2027-01-15", "2027-01-14")).toBe("due tomorrow");
        expect(relativeDueText("2027-01-15", "2027-01-08")).toBe("due in 7 days");
        expect(relativeDueText("2027-01-15", "2027-01-16")).toBe("overdue by 1 day");
        expect(relativeDueText("2027-01-15", "2027-02-15")).toBe("overdue by 31 days");
    });

    it("a reminder reads from its payload; pending is shown but not as paid", () => {
        const view = describeNotification(note("a", { kind: "PARTIALLY_PAID", severity: "WARNING" }), "2027-01-17", money, date);

        expect(view).toMatchObject({ title: "Car Insurance", statusLabel: "Partially paid", unread: true, resolved: false });
        expect(view.lines).toEqual([
            "Cycle 2 · due 15/01/2027 · overdue by 2 days",
            "Paid INR 10000 of INR 18000 · INR 8000 remaining",
            "INR 5000 pending - counts once cleared",
        ]);
    });

    it("a resolved reminder shows why, without a stale relative date", () => {
        const view = describeNotification(note("a", { resolvedAt: "2027-01-17T00:00:00.000Z", resolutionReason: "PAID", readAt: null }), "2027-03-01", money, date);

        expect(view).toMatchObject({ resolved: true, resolutionLabel: "Paid" });
        expect(view.lines[0]).toBe("Cycle 2 · due 15/01/2027");
    });

    it("another source falls back to its stored text", () => {
        const view = describeNotification(note("x", { source: "OTHER", kind: "INFO_KIND", title: "T", message: "M" }), "2027-01-01", money, date);

        expect(view).toMatchObject({ title: "T", statusLabel: "INFO_KIND", lines: ["M"] });
    });

    it("UTC instants are shown on their LOCAL date", () => {
        const instant = new Date(2027, 0, 15, 0, 30).toISOString(); // 00:30 local
        expect(localDateOfInstant(instant)).toBe("2027-01-15");
    });
});
