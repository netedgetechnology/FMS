// ---------------------------------------------------------------------
// Notifications (Phase 5) - WHEN checks run, and that only one runs at a
// time. In-app only: nothing here survives the app closing (no OS
// notifications, tray, autostart or background service); a check on the
// next start catches up.
//
// Triggers: start (the app has already run its migrations before React
// mounts), page changes, every 15 minutes, local midnight (re-armed each
// day, from the local clock - not UTC), window focus, and explicit
// requests (after recurring-expense changes and link / unlink).
//
// Single flight: a request while a check runs never starts a second one
// in parallel - it is coalesced into ONE follow-up run after the current
// one finishes (so a change made mid-check is still picked up).
// ---------------------------------------------------------------------

export const CHECK_INTERVAL_MS = 15 * 60 * 1000;

export type CheckReason =
    | "startup"
    | "navigation"
    | "interval"
    | "midnight"
    | "focus"
    | "recurring-change"
    | "manual"
    /** A check left planned changes for later (Phase 5 H1) - run them now. */
    | "backlog";

/** Milliseconds from `now` to the next LOCAL midnight (plus a small margin). */
export function msUntilNextLocalMidnight(now: Date, marginMs = 1000): number {
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    return Math.max(0, next.getTime() - now.getTime()) + marginMs;
}

export interface SchedulerEnvironment {
    now: () => Date;
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (handle: unknown) => void;
    /** Subscribes to window focus; returns the unsubscribe. */
    onFocus: (fn: () => void) => () => void;
}

export function browserEnvironment(): SchedulerEnvironment {
    return {
        now: () => new Date(),
        setTimeout: (fn, ms) => window.setTimeout(fn, ms),
        clearTimeout: handle => window.clearTimeout(handle as number),
        setInterval: (fn, ms) => window.setInterval(fn, ms),
        clearInterval: handle => window.clearInterval(handle as number),
        onFocus: fn => {
            window.addEventListener("focus", fn);
            return () => window.removeEventListener("focus", fn);
        },
    };
}

export class NotificationCheckScheduler {
    private running: Promise<void> | null = null;
    private rerunReason: CheckReason | null = null;
    private starts = 0;
    private stopTimers: (() => void) | null = null;
    /** Reasons of the checks actually run (for tests and diagnostics). */
    readonly history: CheckReason[] = [];

    constructor(
        private readonly check: (reason: CheckReason) => Promise<void>,
        private readonly env: SchedulerEnvironment
    ) {}

    get isRunning(): boolean {
        return this.running !== null;
    }

    /**
     * Requests a check. While one runs, requests collapse into a single
     * follow-up. Resolves when the requested work has been done.
     */
    request(reason: CheckReason): Promise<void> {
        if (this.running) {
            this.rerunReason ??= reason;
            return this.running;
        }

        this.running = this.loop(reason);
        return this.running;
    }

    private async loop(first: CheckReason): Promise<void> {
        let reason: CheckReason | null = first;

        try {
            while (reason) {
                this.rerunReason = null;
                this.history.push(reason);

                try {
                    await this.check(reason);
                } catch (error) {
                    console.error("NOTIFICATION CHECK ERROR:", error);
                }

                reason = this.rerunReason;
            }
        } finally {
            this.running = null;
            this.rerunReason = null;
        }
    }

    /**
     * Starts the timers and runs the startup check. Reference counted, so
     * a React StrictMode double mount never doubles the timers. Returns
     * the matching stop.
     */
    start(): () => void {
        this.starts += 1;

        if (this.starts === 1) {
            const interval = this.env.setInterval(() => void this.request("interval"), CHECK_INTERVAL_MS);
            const unfocus = this.env.onFocus(() => void this.request("focus"));
            let midnight: unknown = null;

            const armMidnight = () => {
                midnight = this.env.setTimeout(() => {
                    void this.request("midnight");
                    armMidnight();
                }, msUntilNextLocalMidnight(this.env.now()));
            };

            armMidnight();

            this.stopTimers = () => {
                this.env.clearInterval(interval);
                this.env.clearTimeout(midnight);
                unfocus();
            };

            void this.request("startup");
        }

        let stopped = false;

        return () => {
            if (stopped) {
                return;
            }

            stopped = true;
            this.starts -= 1;

            if (this.starts === 0) {
                this.stopTimers?.();
                this.stopTimers = null;
            }
        };
    }
}

// ------------------------- app-wide instance -------------------------

let appScheduler: NotificationCheckScheduler | null = null;
const listeners = new Set<() => void>();

/** Installs the app's scheduler (once, by the notification hook). */
export function installNotificationScheduler(scheduler: NotificationCheckScheduler): NotificationCheckScheduler {
    appScheduler ??= scheduler;
    return appScheduler;
}

export function getNotificationScheduler(): NotificationCheckScheduler | null {
    return appScheduler;
}

/**
 * Asks for a notification check (e.g. after a recurring expense was saved
 * or a payment linked). A no-op when no scheduler runs (tests, or before
 * the app shell mounted - the startup check covers that).
 */
export function requestNotificationCheck(reason: CheckReason = "manual"): void {
    void appScheduler?.request(reason);
}

/** Subscribes to "a check finished" (the bell re-reads the list). */
export function onNotificationsChanged(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function notifyNotificationsChanged(): void {
    for (const listener of [...listeners]) {
        listener();
    }
}

/** Test-only: forget the app-wide instance. */
export function resetNotificationSchedulerForTests(): void {
    appScheduler = null;
    listeners.clear();
}
