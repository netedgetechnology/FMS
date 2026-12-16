import { afterEach, describe, expect, it, vi } from "vitest";

import {
    CHECK_INTERVAL_MS,
    getNotificationScheduler,
    installNotificationScheduler,
    msUntilNextLocalMidnight,
    NotificationCheckScheduler,
    requestNotificationCheck,
    resetNotificationSchedulerForTests,
    type CheckReason,
    type SchedulerEnvironment,
} from "./notificationCheckScheduler";

// ---------------------------------------------------------------------
// Phase 5 - when notification checks run, and never two at once.
// Fake timers and a fake local clock; nothing real is scheduled.
// ---------------------------------------------------------------------

function fakeEnvironment(start: Date) {
    let focusListener: (() => void) | null = null;
    const env: SchedulerEnvironment = {
        now: () => new Date(Date.now()),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
        onFocus: fn => {
            focusListener = fn;
            return () => {
                focusListener = null;
            };
        },
    };
    vi.setSystemTime(start);
    return { env, focus: () => focusListener?.(), hasFocusListener: () => focusListener !== null };
}

/** A check that takes `ms` of (fake) time. */
function slowCheck(ms = 0) {
    const reasons: CheckReason[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const check = async (reason: CheckReason) => {
        reasons.push(reason);
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise(resolve => setTimeout(resolve, ms));
        concurrent -= 1;
    };
    return { check, reasons, max: () => maxConcurrent };
}

afterEach(() => {
    vi.useRealTimers();
    resetNotificationSchedulerForTests();
});

describe("local midnight", () => {
    it("is the next LOCAL calendar midnight (from the local clock, not UTC)", () => {
        const evening = new Date(2027, 0, 15, 23, 59, 0);
        expect(msUntilNextLocalMidnight(evening, 0)).toBe(60_000);

        const morning = new Date(2027, 0, 15, 0, 0, 0);
        expect(msUntilNextLocalMidnight(morning, 0)).toBe(24 * 3600 * 1000);

        // Month and year ends.
        expect(new Date(new Date(2027, 11, 31, 12).getTime() + msUntilNextLocalMidnight(new Date(2027, 11, 31, 12), 0))).toEqual(new Date(2028, 0, 1));
        expect(new Date(new Date(2028, 1, 28, 12).getTime() + msUntilNextLocalMidnight(new Date(2028, 1, 28, 12), 0))).toEqual(new Date(2028, 1, 29));
    });
});

describe("16. triggers", () => {
    it("runs at startup, every 15 minutes, at local midnight (re-armed daily) and on window focus", async () => {
        vi.useFakeTimers();
        const { env, focus } = fakeEnvironment(new Date(2027, 0, 15, 23, 50, 0));
        const { check, reasons } = slowCheck();
        const scheduler = new NotificationCheckScheduler(check, env);

        const stop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(reasons).toEqual(["startup"]);

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1000); // past 00:00:01
        expect(reasons).toEqual(["startup", "midnight"]);

        await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // 15 min after start
        expect(reasons).toEqual(["startup", "midnight", "interval"]);

        focus();
        await vi.advanceTimersByTimeAsync(0);
        expect(reasons[reasons.length - 1]).toBe("focus");

        // The next midnight fires too (re-armed), 24h later.
        const midnightsBefore = reasons.filter(r => r === "midnight").length;
        await vi.advanceTimersByTimeAsync(24 * 3600 * 1000);
        expect(reasons.filter(r => r === "midnight").length).toBe(midnightsBefore + 1);
        expect(reasons.filter(r => r === "interval").length).toBe(1 + 24 * 4);

        stop();
    });

    it("page changes and explicit requests (recurring changes, link/unlink) go through the app-wide instance", async () => {
        vi.useFakeTimers();
        const { env } = fakeEnvironment(new Date(2027, 0, 15, 10));
        const { check, reasons } = slowCheck();

        requestNotificationCheck("recurring-change"); // no scheduler yet: a harmless no-op
        const scheduler = installNotificationScheduler(new NotificationCheckScheduler(check, env));
        expect(installNotificationScheduler(new NotificationCheckScheduler(check, env))).toBe(scheduler); // one per app
        expect(getNotificationScheduler()).toBe(scheduler);

        const done = scheduler.request("navigation");
        await vi.advanceTimersByTimeAsync(0);
        await done;
        requestNotificationCheck("recurring-change");
        await vi.advanceTimersByTimeAsync(0);

        expect(reasons).toEqual(["navigation", "recurring-change"]);
    });

    it("stop clears every timer and the focus listener", async () => {
        vi.useFakeTimers();
        const { env, focus, hasFocusListener } = fakeEnvironment(new Date(2027, 0, 15, 10));
        const { check, reasons } = slowCheck();
        const scheduler = new NotificationCheckScheduler(check, env);

        const stop = scheduler.start();
        await vi.advanceTimersByTimeAsync(0);
        stop();
        stop(); // idempotent

        focus();
        await vi.advanceTimersByTimeAsync(3 * 24 * 3600 * 1000);

        expect(hasFocusListener()).toBe(false);
        expect(reasons).toEqual(["startup"]);
    });

    it("a double mount (React StrictMode) starts the timers once", async () => {
        vi.useFakeTimers();
        const { env } = fakeEnvironment(new Date(2027, 0, 15, 10));
        const { check, reasons } = slowCheck();
        const scheduler = new NotificationCheckScheduler(check, env);

        const stopA = scheduler.start();
        stopA();
        const stopB = scheduler.start();
        const stopC = scheduler.start();
        await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);

        expect(reasons.filter(r => r === "interval")).toHaveLength(1);
        stopB();
        stopC();
    });
});

describe("17. single flight", () => {
    it("never runs two checks at once; requests during a check collapse into ONE follow-up", async () => {
        vi.useFakeTimers();
        const { env } = fakeEnvironment(new Date(2027, 0, 15, 10));
        const { check, reasons, max } = slowCheck(1000);
        const scheduler = new NotificationCheckScheduler(check, env);

        const first = scheduler.request("navigation");
        const second = scheduler.request("focus");
        scheduler.request("recurring-change");
        scheduler.request("interval");
        expect(scheduler.isRunning).toBe(true);

        await vi.advanceTimersByTimeAsync(5000);
        await Promise.all([first, second]);

        expect(max()).toBe(1);
        expect(reasons).toEqual(["navigation", "focus"]);
        expect(scheduler.isRunning).toBe(false);
    });

    it("a failing check is logged and does not block later checks", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        let calls = 0;
        const scheduler = new NotificationCheckScheduler(async () => {
            calls += 1;
            if (calls === 1) throw new Error("boom");
        }, fakeEnvironment(new Date()).env);

        await scheduler.request("startup");
        await scheduler.request("navigation");

        expect(calls).toBe(2);
        expect(error).toHaveBeenCalled();
        error.mockRestore();
    });
});

describe("H1. a backlog left by a check", () => {
    it("a check that leaves work queues one immediate follow-up, until nothing is left - never two at once", async () => {
        let left = 3; // three more checks' worth of planned changes
        let concurrent = 0;
        let maxConcurrent = 0;
        const reasons: CheckReason[] = [];
        const { env } = fakeEnvironment(new Date(2027, 0, 15, 10));
        const scheduler = installNotificationScheduler(
            new NotificationCheckScheduler(async reason => {
                reasons.push(reason);
                concurrent += 1;
                maxConcurrent = Math.max(maxConcurrent, concurrent);
                await Promise.resolve();
                if (left > 0) {
                    left -= 1;
                    requestNotificationCheck("backlog"); // as useNotificationCenter does when remaining > 0
                }
                concurrent -= 1;
            }, env)
        );

        await scheduler.request("startup");

        expect(reasons).toEqual(["startup", "backlog", "backlog", "backlog"]);
        expect(maxConcurrent).toBe(1);
    });
});
