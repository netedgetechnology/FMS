import { CurrencyService } from "@/modules/currencies/services/CurrencyService";
import { applyNotificationChanges } from "@/modules/notifications/repositories/notificationAtomic";
import { NotificationRepository } from "@/modules/notifications/repositories/NotificationRepository";
import {
    addOutcome,
    emptyCheckResult,
    type NotificationChange,
    type NotificationCheckResult,
    type NotificationOutcome,
} from "@/modules/notifications/types";

import { localIsoDate } from "./recurrence";
import { RecurringExpenseService } from "./RecurringExpenseService";
import {
    desiredReminderKeys,
    orderReminderChangesForBatches,
    planReminderChanges,
    RECURRING_REMINDER_SOURCE,
    type ReminderExpense,
} from "./recurringReminders";

// ---------------------------------------------------------------------
// Recurring Expenses Phase 5 - brings the persistent reminders in line
// with the current occurrences and live payment state. Writes nothing when
// nothing changed.
//
// Batches (H1): the planned changes are written in atomic batches of
// NOTIFICATION_BATCH_SIZE, at most MAX_CHANGES_PER_CHECK per check, in a
// fair order (orderReminderChangesForBatches) - so a long overdue backlog
// can neither exceed the command's limit nor hold back other expenses.
// What is left is reported as `remaining` (the app runs a follow-up check
// at once); a failed batch is logged and the batches after it still run.
// Every check re-plans from the stored state and every change is guarded
// in the command, so an interrupted run simply resumes - no duplicate, no
// dropped reminder.
//
// Reads: recurring expenses, their cycles and linked transactions (via
// RecurringExpenseService.getOverview - payment state computed live) and
// the existing reminders. Writes: only notification rows, through the
// atomic command - never a transaction or any financial record. The only
// other write is cycle generation (generateAll), which creates the cycles
// that have come due, exactly as opening the Recurring Expenses page does.
// ---------------------------------------------------------------------

/** Changes per atomic command call (the command itself refuses more than 5,000). */
export const NOTIFICATION_BATCH_SIZE = 500;
/** Changes written per check; the rest go to an immediate follow-up check. */
export const MAX_CHANGES_PER_CHECK = 2_500;

export interface RecurringReminderServiceDeps {
    expenses?: Pick<RecurringExpenseService, "isAvailable" | "generateAll" | "getOverview">;
    notifications?: Pick<NotificationRepository, "isAvailable" | "getActiveBySource" | "getByDedupKeys">;
    apply?: (changes: readonly NotificationChange[]) => Promise<NotificationOutcome>;
    currencyCodes?: () => Promise<Map<string, string>>;
    newId?: () => string;
    today?: () => string;
}

export class RecurringReminderService {
    private readonly expenses: NonNullable<RecurringReminderServiceDeps["expenses"]>;
    private readonly notifications: NonNullable<RecurringReminderServiceDeps["notifications"]>;
    private readonly apply: NonNullable<RecurringReminderServiceDeps["apply"]>;
    private readonly currencyCodes: NonNullable<RecurringReminderServiceDeps["currencyCodes"]>;
    private readonly newId: () => string;
    private readonly today: () => string;
    /** The sync in progress - a second caller shares it, never runs alongside it. */
    private running: Promise<NotificationCheckResult> | null = null;

    constructor(deps: RecurringReminderServiceDeps = {}) {
        // Its own service instance: generation here must not request
        // another notification check (no feedback loop).
        this.expenses = deps.expenses ?? new RecurringExpenseService({ onChanged: () => undefined });
        this.notifications = deps.notifications ?? new NotificationRepository();
        this.apply = deps.apply ?? applyNotificationChanges;
        this.currencyCodes =
            deps.currencyCodes ??
            (async () => new Map((await new CurrencyService().getAll()).map(currency => [currency.id, currency.code])));
        this.newId = deps.newId ?? (() => crypto.randomUUID());
        this.today = deps.today ?? (() => localIsoDate(new Date()));
    }

    /** Both stores exist (migrations 059 and 060). */
    async isAvailable(): Promise<boolean> {
        return (await this.notifications.isAvailable()) && (await this.expenses.isAvailable());
    }

    sync(): Promise<NotificationCheckResult> {
        this.running ??= this.syncOnce().finally(() => {
            this.running = null;
        });
        return this.running;
    }

    private async syncOnce(): Promise<NotificationCheckResult> {
        if (!(await this.isAvailable())) {
            return emptyCheckResult();
        }

        try {
            await this.expenses.generateAll();
        } catch (error) {
            // Reminders still follow the cycles already recorded.
            console.error("RECURRING REMINDER GENERATION ERROR:", error);
        }

        const today = this.today();
        const codes = await this.currencyCodes();
        const currencyCode = (id: string) => codes.get(id) ?? null;

        const overview = await this.expenses.getOverview({ currencyCode });
        const expenses: ReminderExpense[] = overview.map(({ expense, cycles }) => ({ expense, cycles }));

        const active = await this.notifications.getActiveBySource(RECURRING_REMINDER_SOURCE);
        const wanted = await this.notifications.getByDedupKeys(desiredReminderKeys(expenses, today));
        const existing = [...new Map([...active, ...wanted].map(row => [row.id, row])).values()];

        const expenseOfOccurrence = new Map(
            expenses.flatMap(({ expense, cycles }) => cycles.map(cycle => [cycle.occurrence.id, expense.id] as const))
        );
        const planned = orderReminderChangesForBatches(
            planReminderChanges({ expenses, existing, today, newId: this.newId, currencyCode }),
            expenseOfOccurrence
        );
        const thisCheck = planned.slice(0, MAX_CHANGES_PER_CHECK);
        const result = emptyCheckResult();
        result.remaining = planned.length - thisCheck.length;

        for (let start = 0; start < thisCheck.length; start += NOTIFICATION_BATCH_SIZE) {
            const batch = thisCheck.slice(start, start + NOTIFICATION_BATCH_SIZE);

            try {
                addOutcome(result, await this.apply(batch));
            } catch (error) {
                // Retried on the next check (re-planned from the stored state).
                result.failedBatches += 1;
                console.error("RECURRING REMINDER BATCH ERROR:", error);
            }
        }

        return result;
    }
}
