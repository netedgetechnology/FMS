import { describe, expect, it } from "vitest";

import type { AppNotification, NotificationChange } from "@/modules/notifications/types";

import {
    desiredReminders,
    orderReminderChangesForBatches,
    planReminderChanges,
    reminderOccurrenceOf,
    readReminderPayload,
    reminderDedupKey,
    reminderKindFor,
    RECURRING_REMINDER_SOURCE,
    type ReminderCycle,
    type ReminderExpense,
} from "./recurringReminders";

// ---------------------------------------------------------------------
// Phase 5 - which reminders apply today, and the store changes. Pure.
// ---------------------------------------------------------------------

type ExpenseShape = ReminderExpense["expense"];

const EXPENSE: ExpenseShape = { id: "re-1", name: "Car Insurance", status: "ACTIVE", reminderEnabled: true, reminderDaysBefore: 7 };

function cycle(id: string, dueDate: string, overrides: { resolution?: "SKIPPED" | "SUPERSEDED" | null; paid?: number; pending?: number; expected?: number; sequence?: number } = {}): ReminderCycle {
    const expected = overrides.expected ?? 18_000;
    const paid = overrides.paid ?? 0;
    const resolution = overrides.resolution ?? null;
    const isPaid = paid >= expected;

    return {
        occurrence: { id, sequence: overrides.sequence ?? 1, dueDate, currencyId: "INR", resolution },
        payment: {
            status: resolution ?? (isPaid ? "PAID" : paid > 0 ? "PARTIALLY_PAID" : "UPCOMING"),
            expectedAmount: expected,
            paidAmount: paid,
            pendingAmount: overrides.pending ?? 0,
            remainingAmount: resolution ? 0 : Math.max(0, expected - paid),
        },
    } as ReminderCycle;
}

const DUE = "2027-01-15";

function kind(today: string, c: ReminderCycle = cycle("o1", DUE), expense: ExpenseShape = EXPENSE) {
    return reminderKindFor(expense, c, today);
}

function stored(change: Extract<NotificationChange, { op: "CREATE" }>, overrides: Partial<AppNotification> = {}): AppNotification {
    return {
        id: change.id,
        source: change.source,
        kind: change.kind,
        dedupKey: change.dedupKey,
        severity: change.severity,
        title: change.title,
        message: change.message,
        entityType: change.entityType,
        entityId: change.entityId,
        groupId: change.groupId,
        linkPath: change.linkPath,
        conditionDate: change.conditionDate,
        payload: change.payload ? JSON.parse(change.payload) : null,
        activationCount: 1,
        firstTriggeredAt: "2027-01-08T00:00:00.000Z",
        lastTriggeredAt: "2027-01-08T00:00:00.000Z",
        readAt: null,
        resolvedAt: null,
        resolutionReason: null,
        createdAt: "2027-01-08T00:00:00.000Z",
        updatedAt: "2027-01-08T00:00:00.000Z",
        ...overrides,
    };
}

let counter = 0;
const newId = () => `n-${++counter}`;

/** Runs the planner and applies its changes to an in-memory store, like the command would. */
function simulate(store: AppNotification[], expenses: ReminderExpense[], today: string) {
    const existing = store.filter(row => row.resolvedAt === null || desiredReminders(expenses, today).some(d => d.content.dedupKey === row.dedupKey));
    const changes = planReminderChanges({ expenses, existing, today, newId });

    for (const change of changes) {
        const row = "dedupKey" in change ? store.find(r => r.dedupKey === change.dedupKey) : undefined;

        switch (change.op) {
            case "CREATE":
                if (!row) store.push(stored(change));
                break;
            case "REACTIVATE":
                if (row && row.resolvedAt) Object.assign(row, { resolvedAt: null, resolutionReason: null, readAt: null, activationCount: row.activationCount + 1, message: change.message, payload: change.payload ? JSON.parse(change.payload) : null });
                break;
            case "UPDATE_CONTENT":
                if (row && !row.resolvedAt) Object.assign(row, { severity: change.severity, message: change.message, payload: change.payload ? JSON.parse(change.payload) : null });
                break;
            case "RESOLVE":
                if (row && !row.resolvedAt) Object.assign(row, { resolvedAt: today, resolutionReason: change.reason });
                break;
        }
    }

    return changes;
}

const active = (store: AppNotification[]) => store.filter(row => row.resolvedAt === null).map(row => `${row.entityId}:${row.kind}`).sort();

describe("conditions", () => {
    it("1. UPCOMING inside the reminder window (inclusive), nothing before it", () => {
        expect(kind("2027-01-07")).toBeNull(); // 8 days before
        expect(kind("2027-01-08")).toBe("UPCOMING"); // 7 days before
        expect(kind("2027-01-14")).toBe("UPCOMING");
    });

    it("2. DUE_TODAY on the due date", () => {
        expect(kind(DUE)).toBe("DUE_TODAY");
    });

    it("3. OVERDUE after the due date", () => {
        expect(kind("2027-01-16")).toBe("OVERDUE");
        expect(kind("2028-06-01")).toBe("OVERDUE");
    });

    it("4. PARTIALLY_PAID once cleared payments count but fall short - in the window, due or overdue", () => {
        const part = cycle("o1", DUE, { paid: 10_000 });

        expect(kind("2027-01-01", part)).toBeNull(); // outside the window
        expect(kind("2027-01-10", part)).toBe("PARTIALLY_PAID");
        expect(kind(DUE, part)).toBe("PARTIALLY_PAID");
        expect(kind("2027-02-01", part)).toBe("PARTIALLY_PAID");
    });

    it("9. pending payments never count: a cycle with only pending money is still due / overdue", () => {
        const pendingOnly = cycle("o1", DUE, { pending: 18_000 });

        expect(kind(DUE, pendingOnly)).toBe("DUE_TODAY");
        expect(kind("2027-01-20", pendingOnly)).toBe("OVERDUE");
        expect(kind("2027-01-20", cycle("o1", DUE, { paid: 5_000, pending: 13_000 }))).toBe("PARTIALLY_PAID");
    });

    it("6. paid and skipped (or replaced) cycles have no condition", () => {
        expect(kind("2027-01-20", cycle("o1", DUE, { paid: 18_000 }))).toBeNull();
        expect(kind("2027-01-20", cycle("o1", DUE, { paid: 20_000 }))).toBeNull(); // overpaid
        expect(kind("2027-01-20", cycle("o1", DUE, { resolution: "SKIPPED" }))).toBeNull();
        expect(kind("2027-01-20", cycle("o1", DUE, { resolution: "SUPERSEDED" }))).toBeNull();
    });

    it("7. paused, completed and discontinued expenses raise nothing", () => {
        for (const status of ["PAUSED", "COMPLETED", "DISCONTINUED"] as const) {
            expect(kind("2027-01-20", cycle("o1", DUE), { ...EXPENSE, status })).toBeNull();
        }
    });

    it("the Enable Reminders switch governs ALL four conditions", () => {
        const off = { ...EXPENSE, reminderEnabled: false, reminderDaysBefore: null };

        expect(kind("2027-01-10", cycle("o1", DUE), off)).toBeNull(); // would be UPCOMING
        expect(kind(DUE, cycle("o1", DUE), off)).toBeNull(); // would be DUE_TODAY
        expect(kind("2027-01-20", cycle("o1", DUE), off)).toBeNull(); // would be OVERDUE
        expect(kind("2027-01-20", cycle("o1", DUE, { paid: 1 }), off)).toBeNull(); // would be PARTIALLY_PAID
    });

    it("the days-before setting only decides how early UPCOMING appears", () => {
        const early = { ...EXPENSE, reminderDaysBefore: 30 };
        const late = { ...EXPENSE, reminderDaysBefore: 1 };

        expect(kind("2026-12-16", cycle("o1", DUE), early)).toBe("UPCOMING");
        expect(kind("2026-12-16", cycle("o1", DUE), late)).toBeNull();
        expect(kind("2027-01-14", cycle("o1", DUE), late)).toBe("UPCOMING");
        for (const expense of [early, late]) {
            expect(kind(DUE, cycle("o1", DUE), expense)).toBe("DUE_TODAY");
            expect(kind("2027-01-20", cycle("o1", DUE), expense)).toBe("OVERDUE");
            expect(kind("2027-01-20", cycle("o1", DUE, { paid: 1 }), expense)).toBe("PARTIALLY_PAID");
        }
    });

    it("catch-up: a cycle already overdue never produces an UPCOMING", () => {
        const expenses = [{ expense: EXPENSE, cycles: [cycle("o1", "2026-11-15"), cycle("o2", "2026-12-15", { sequence: 2 }), cycle("o3", DUE, { sequence: 3 })] }];

        expect(desiredReminders(expenses, "2027-01-10").map(d => `${d.occurrenceId}:${d.kind}`)).toEqual(["o1:OVERDUE", "o2:OVERDUE", "o3:UPCOMING"]);
    });

    it("severity follows urgency; part-paid becomes critical once overdue", () => {
        const sev = (today: string, c: ReminderCycle) => desiredReminders([{ expense: EXPENSE, cycles: [c] }], today)[0]?.content.severity;

        expect(sev("2027-01-10", cycle("o1", DUE))).toBe("INFO");
        expect(sev(DUE, cycle("o1", DUE))).toBe("WARNING");
        expect(sev("2027-01-16", cycle("o1", DUE))).toBe("CRITICAL");
        expect(sev(DUE, cycle("o1", DUE, { paid: 1 }))).toBe("WARNING");
        expect(sev("2027-01-16", cycle("o1", DUE, { paid: 1 }))).toBe("CRITICAL");
    });
});

describe("store changes", () => {
    it("dedup key = occurrence id + condition; payload round-trips; stored text has no relative days", () => {
        const [entry] = desiredReminders([{ expense: EXPENSE, cycles: [cycle("o1", DUE, { paid: 10_000, pending: 5_000 })] }], DUE, () => "INR");

        expect(entry.content.dedupKey).toBe(reminderDedupKey("o1", "PARTIALLY_PAID"));
        expect(entry.content.dedupKey).toBe("recurring-expense:o1:PARTIALLY_PAID");
        expect(entry.content.linkPath).toBe("/recurring-expenses?expense=re-1&occurrence=o1");
        expect(entry.content.message).toBe("Cycle 1, due 2027-01-15. Paid INR 10,000.00 of INR 18,000.00; INR 8,000.00 remaining. INR 5,000.00 pending (not counted until cleared).");
        expect(entry.content.message).not.toMatch(/in \d+ days|overdue by/);
        expect(readReminderPayload({ source: RECURRING_REMINDER_SOURCE, payload: JSON.parse(entry.content.payload!) })).toMatchObject({ remainingAmount: 8_000, pendingAmount: 5_000 });
    });

    it("12. a repeated check on the same day plans nothing", () => {
        const store: AppNotification[] = [];
        const expenses = [{ expense: EXPENSE, cycles: [cycle("o1", DUE)] }];

        expect(simulate(store, expenses, "2027-01-10")).toHaveLength(1);
        expect(simulate(store, expenses, "2027-01-10")).toEqual([]);
        expect(simulate(store, expenses, "2027-01-11")).toEqual([]); // content has no day count
        expect(store).toHaveLength(1);
    });

    it("5. transitions UPCOMING -> DUE_TODAY -> OVERDUE resolve the previous condition (history kept)", () => {
        const store: AppNotification[] = [];
        const expenses = [{ expense: EXPENSE, cycles: [cycle("o1", DUE)] }];

        simulate(store, expenses, "2027-01-10");
        simulate(store, expenses, DUE);
        simulate(store, expenses, "2027-01-16");

        expect(active(store)).toEqual(["o1:OVERDUE"]);
        expect(store.map(row => `${row.kind}:${row.resolutionReason ?? "active"}`)).toEqual([
            "UPCOMING:CONDITION_CHANGED",
            "DUE_TODAY:CONDITION_CHANGED",
            "OVERDUE:active",
        ]);
    });

    it("6/8. paid resolves; a deleted or refunded payment later reactivates the SAME row, unread", () => {
        const store: AppNotification[] = [];
        const at = (paid: number) => [{ expense: EXPENSE, cycles: [cycle("o1", DUE, { paid })] }];

        simulate(store, at(0), "2027-01-16");
        store[0].readAt = "2027-01-16T10:00:00.000Z";

        simulate(store, at(18_000), "2027-01-17");
        expect(store[0]).toMatchObject({ kind: "OVERDUE", resolutionReason: "PAID" });

        // The linked payment was deleted (or fully refunded): unpaid again.
        const changes = simulate(store, at(0), "2027-01-18");
        expect(changes.map(change => change.op)).toEqual(["REACTIVATE"]);
        expect(store).toHaveLength(1);
        expect(store[0]).toMatchObject({ resolvedAt: null, readAt: null, activationCount: 2 });

        // A partial refund: part-paid (a new condition, its own row).
        simulate(store, at(18_000), "2027-01-19");
        simulate(store, at(12_000), "2027-01-20");
        expect(active(store)).toEqual(["o1:PARTIALLY_PAID"]);
        expect(store.find(row => row.kind === "OVERDUE")?.resolutionReason).toBe("PAID");
    });

    it("6. skipping resolves as SKIPPED; unskipping reactivates", () => {
        const store: AppNotification[] = [];

        simulate(store, [{ expense: EXPENSE, cycles: [cycle("o1", DUE)] }], "2027-01-16");
        simulate(store, [{ expense: EXPENSE, cycles: [cycle("o1", DUE, { resolution: "SKIPPED" })] }], "2027-01-16");
        expect(store[0].resolutionReason).toBe("SKIPPED");

        simulate(store, [{ expense: EXPENSE, cycles: [cycle("o1", DUE)] }], "2027-01-17");
        expect(store).toHaveLength(1);
        expect(store[0].activationCount).toBe(2);
    });

    it("7. pausing, ending and deleting resolve with their own reason and raise nothing new", () => {
        const reasonAfter = (next: ReminderExpense[]) => {
            const store: AppNotification[] = [];
            simulate(store, [{ expense: EXPENSE, cycles: [cycle("o1", DUE)] }], "2027-01-16");
            simulate(store, next, "2027-01-17");
            expect(store).toHaveLength(1);
            return store[0].resolutionReason;
        };

        expect(reasonAfter([{ expense: { ...EXPENSE, status: "PAUSED" }, cycles: [cycle("o1", DUE)] }])).toBe("PAUSED");
        expect(reasonAfter([{ expense: { ...EXPENSE, status: "COMPLETED" }, cycles: [cycle("o1", DUE)] }])).toBe("ENDED");
        expect(reasonAfter([{ expense: { ...EXPENSE, status: "DISCONTINUED" }, cycles: [cycle("o1", DUE)] }])).toBe("ENDED");
        expect(reasonAfter([])).toBe("DELETED"); // soft-deleted expenses are not listed
        expect(reasonAfter([{ expense: EXPENSE, cycles: [cycle("o1", DUE, { resolution: "SUPERSEDED" })] }])).toBe("SUPERSEDED");
        expect(reasonAfter([{ expense: EXPENSE, cycles: [cycle("o1", "2027-03-01")] }])).toBe("NO_LONGER_APPLIES"); // moved later
    });

    it.each([
        ["UPCOMING", "2027-01-10", cycle("o1", DUE)],
        ["DUE_TODAY", DUE, cycle("o1", DUE)],
        ["OVERDUE", "2027-01-20", cycle("o1", DUE)],
        ["PARTIALLY_PAID", "2027-01-20", cycle("o1", DUE, { paid: 5_000 })],
    ] as const)("disabling reminders while %s resolves it as REMINDERS_DISABLED (history kept); re-enabling reactivates the same row", (expected, today, c) => {
        const store: AppNotification[] = [];
        const off = { ...EXPENSE, reminderEnabled: false, reminderDaysBefore: null };

        simulate(store, [{ expense: EXPENSE, cycles: [c] }], today);
        expect(active(store)).toEqual([`o1:${expected}`]);
        store[0].readAt = "read";

        const disable = simulate(store, [{ expense: off, cycles: [c] }], today);
        expect(disable).toEqual([{ op: "RESOLVE", dedupKey: reminderDedupKey("o1", expected), reason: "REMINDERS_DISABLED" }]);
        expect(store).toHaveLength(1);
        expect(store[0]).toMatchObject({ kind: expected, resolutionReason: "REMINDERS_DISABLED" });

        // Still off on later checks: nothing new, nothing written.
        expect(simulate(store, [{ expense: off, cycles: [c] }], today)).toEqual([]);

        const enable = simulate(store, [{ expense: EXPENSE, cycles: [c] }], today);
        expect(enable.map(change => change.op)).toEqual(["REACTIVATE"]);
        expect(store).toHaveLength(1);
        expect(store[0]).toMatchObject({ kind: expected, resolvedAt: null, readAt: null, activationCount: 2 });
    });

    it("re-enabling after the condition moved on raises the CURRENT condition (the old one stays history)", () => {
        const store: AppNotification[] = [];
        const off = { ...EXPENSE, reminderEnabled: false, reminderDaysBefore: null };
        const c = cycle("o1", DUE);

        simulate(store, [{ expense: EXPENSE, cycles: [c] }], "2027-01-10");
        simulate(store, [{ expense: off, cycles: [c] }], "2027-01-10");
        simulate(store, [{ expense: off, cycles: [c] }], "2027-01-20"); // overdue while off: nothing raised
        expect(active(store)).toEqual([]);

        simulate(store, [{ expense: EXPENSE, cycles: [c] }], "2027-01-20");
        expect(active(store)).toEqual(["o1:OVERDUE"]);
        expect(store.map(row => `${row.kind}:${row.resolutionReason ?? "active"}`)).toEqual(["UPCOMING:REMINDERS_DISABLED", "OVERDUE:active"]);
    });

    it("disabling one expense leaves the others' reminders alone", () => {
        const store: AppNotification[] = [];
        const other = { ...EXPENSE, id: "re-2", name: "Rent" };
        const both = (first: ExpenseShape) => [{ expense: first, cycles: [cycle("a1", DUE)] }, { expense: other, cycles: [cycle("b1", DUE)] }];

        simulate(store, both(EXPENSE), "2027-01-20");
        simulate(store, both({ ...EXPENSE, reminderEnabled: false, reminderDaysBefore: null }), "2027-01-20");

        expect(active(store)).toEqual(["b1:OVERDUE"]);
    });

    it("a paused expense that resumes brings its reminder back (same row)", () => {
        const store: AppNotification[] = [];
        const cycles = [cycle("o1", DUE)];

        simulate(store, [{ expense: EXPENSE, cycles }], "2027-01-16");
        simulate(store, [{ expense: { ...EXPENSE, status: "PAUSED" }, cycles }], "2027-01-17");
        simulate(store, [{ expense: EXPENSE, cycles }], "2027-01-18");

        expect(store).toHaveLength(1);
        expect(store[0]).toMatchObject({ resolvedAt: null, activationCount: 2 });
    });

    it("13. several expenses and cycles each get their own reminder", () => {
        const store: AppNotification[] = [];
        const expenses: ReminderExpense[] = [
            { expense: EXPENSE, cycles: [cycle("a1", "2026-12-15"), cycle("a2", DUE, { sequence: 2 })] },
            { expense: { ...EXPENSE, id: "re-2", name: "Rent", reminderDaysBefore: 3 }, cycles: [cycle("b1", "2027-01-10", { paid: 5_000 }), cycle("b2", "2027-01-12", { sequence: 2 })] },
            { expense: { ...EXPENSE, id: "re-3", name: "Paused", status: "PAUSED" }, cycles: [cycle("c1", "2027-01-01")] },
        ];

        simulate(store, expenses, "2027-01-10");

        expect(active(store)).toEqual(["a1:OVERDUE", "a2:UPCOMING", "b1:PARTIALLY_PAID", "b2:UPCOMING"]);
        expect(new Set(store.map(row => row.dedupKey)).size).toBe(store.length);
    });

    it("amount changes update the active row in place (read state untouched); unchanged amounts write nothing", () => {
        const store: AppNotification[] = [];

        simulate(store, [{ expense: EXPENSE, cycles: [cycle("o1", DUE, { paid: 5_000 })] }], DUE);
        store[0].readAt = "x";

        const changes = simulate(store, [{ expense: EXPENSE, cycles: [cycle("o1", DUE, { paid: 6_000 })] }], DUE);

        expect(changes.map(change => change.op)).toEqual(["UPDATE_CONTENT"]);
        expect(store[0]).toMatchObject({ readAt: "x", resolvedAt: null });
        expect(simulate(store, [{ expense: EXPENSE, cycles: [cycle("o1", DUE, { paid: 6_000 })] }], DUE)).toEqual([]);
    });

    it("ignores rows of other sources", () => {
        const foreign = { ...stored({ op: "CREATE", id: "x", source: "OTHER", kind: "K", dedupKey: "other:1", severity: "INFO", title: "t", message: "m", entityType: null, entityId: null, groupId: null, linkPath: null, conditionDate: null, payload: null }) };

        expect(planReminderChanges({ expenses: [], existing: [foreign], today: DUE, newId })).toEqual([]);
    });
});

describe("H1. batch order", () => {
    const raise = (occurrenceId: string, conditionDate: string): NotificationChange => ({
        op: "CREATE",
        id: `n-${occurrenceId}`,
        source: RECURRING_REMINDER_SOURCE,
        entityType: "RECURRING_EXPENSE_OCCURRENCE",
        entityId: occurrenceId,
        groupId: null,
        dedupKey: reminderDedupKey(occurrenceId, "OVERDUE"),
        kind: "OVERDUE",
        severity: "CRITICAL",
        title: "t",
        message: "m",
        linkPath: null,
        conditionDate,
        payload: null,
    });

    it("reads the occurrence back from a dedup key", () => {
        expect(reminderOccurrenceOf(reminderDedupKey("occ-1", "PARTIALLY_PAID"))).toBe("occ-1");
        expect(reminderOccurrenceOf("budget:1")).toBeNull();
    });

    it("resolutions first, then round-robin across expenses, newest condition first - nothing dropped", () => {
        const backlog = ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01"].map((date, i) => raise(`a-${i + 1}`, date));
        const other = raise("b-1", "2026-03-15");
        const resolve: NotificationChange = { op: "RESOLVE", dedupKey: reminderDedupKey("c-1", "UPCOMING"), reason: "PAID" };
        const owners = new Map([["a-1", "re-a"], ["a-2", "re-a"], ["a-3", "re-a"], ["a-4", "re-a"], ["b-1", "re-b"]]);

        const ordered = orderReminderChangesForBatches([...backlog, other, resolve], owners);

        expect(ordered.map(change => (change.op === "RESOLVE" ? "resolve" : (change as { entityId: string }).entityId))).toEqual([
            "resolve", "a-4", "b-1", "a-3", "a-2", "a-1",
        ]);
        expect(ordered).toHaveLength(6);
        expect(new Set(ordered)).toEqual(new Set([...backlog, other, resolve]));
    });
});
