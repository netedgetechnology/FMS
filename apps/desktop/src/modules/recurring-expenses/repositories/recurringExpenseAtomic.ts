import { invoke } from "@tauri-apps/api/core";

import type {
    RecurrenceFrequency,
    RecurrenceIntervalUnit,
} from "../services/recurrence";
import type { RecurringExpenseFinanceType } from "../types";

// ---------------------------------------------------------------------
// Recurring Expenses - the ONLY write path: one call to the Rust command
// apply_recurring_expense_change_atomic (src-tauri/src/recurring_expenses.rs),
// which writes a whole change - its rows and its audit_log entry - in a
// single database transaction, or nothing. JS-managed transactions are
// not used (the SQL plugin's pool splits them across connections).
//
// The command never writes to `transactions`.
//
// Field names are camelCase; the Rust side deserializes them as such.
// ---------------------------------------------------------------------

export interface ExpenseFields {
    name: string;
    description: string | null;
    categoryId: string | null;
    subcategoryId: string | null;
    expectedAmount: number;
    currencyId: string;
    financeType: RecurringExpenseFinanceType;
    businessEntityId: string | null;
    paymentAccountId: string | null;
    notes: string | null;
    reminderEnabled: boolean;
    reminderDaysBefore: number | null;
}

export interface ScheduleFields {
    frequency: RecurrenceFrequency;
    intervalUnit: RecurrenceIntervalUnit;
    intervalValue: number;
    scheduleAnchorDate: string;
    scheduleAnchorSequence: number;
    scheduleAnchorDay: number | null;
    endDate: string | null;
}

/** A new cycle: its due date starts equal to its scheduled date. */
export interface NewOccurrenceRow {
    id: string;
    sequence: number;
    scheduledDueDate: string;
    expectedAmount: number;
    currencyId: string;
}

export type RecurringExpenseOperation =
    | {
          kind: "CREATE_EXPENSE";
          expenseId: string;
          fields: ExpenseFields;
          firstDueDate: string;
          schedule: ScheduleFields;
          occurrences: NewOccurrenceRow[];
      }
    | {
          kind: "UPDATE_EXPENSE";
          expenseId: string;
          fields: ExpenseFields;
          /** Upcoming open cycles from this sequence take the new amount (same currency only). */
          applyToOpenFromSequence: number | null;
          /**
           * Required when the currency changes while unpaid, unlinked cycles
           * exist: which of them move to the new currency (at the new amount).
           */
          currencyChange: CurrencyChangeChoice | null;
      }
    | {
          kind: "GENERATE_OCCURRENCES";
          expenseId: string;
          /** The highest sequence the plan saw - a different one = stale, no-op. */
          expectedLastSequence: number | null;
          occurrences: NewOccurrenceRow[];
      }
    | {
          kind: "CHANGE_SCHEDULE";
          expenseId: string;
          /** Open cycles from here on are superseded (kept, hidden). */
          fromSequence: number;
          schedule: ScheduleFields;
          expectedAmount: number | null;
          occurrences: NewOccurrenceRow[];
      }
    | { kind: "PAUSE"; expenseId: string; pausedAt: string }
    | {
          kind: "RESUME";
          expenseId: string;
          schedule: ScheduleFields;
          occurrences: NewOccurrenceRow[];
      }
    | { kind: "COMPLETE"; expenseId: string }
    | { kind: "DISCONTINUE"; expenseId: string }
    | { kind: "DELETE_EXPENSE"; expenseId: string }
    | {
          kind: "UPDATE_OCCURRENCE";
          occurrenceId: string;
          /** Null = unchanged. scheduled_due_date is never changed. */
          dueDate: string | null;
          expectedAmount: number | null;
          updateNotes: boolean;
          notes: string | null;
      }
    | { kind: "SKIP_OCCURRENCE"; occurrenceId: string }
    | { kind: "UNSKIP_OCCURRENCE"; occurrenceId: string }
    | {
          kind: "LINK_TRANSACTION";
          linkId: string;
          occurrenceId: string;
          transactionId: string;
      }
    | { kind: "UNLINK_TRANSACTION"; linkId: string };

/**
 * A currency change and the unpaid cycles with no linked payment:
 * ALL_OPEN moves every one of them to the new currency at the new amount;
 * UPCOMING_ONLY moves only the upcoming ones - overdue ones stay owed in the
 * old currency at their recorded amount. Cycles with a linked payment
 * always keep the currency their payments are in.
 */
export type CurrencyChangeChoice = "ALL_OPEN" | "UPCOMING_ONLY";

export interface RecurringExpenseChangeOutcome {
    insertedOccurrences: number;
    supersededOccurrences: number;
    /** GENERATE_OCCURRENCES only: the plan was out of date, nothing written. */
    stale: boolean;
}

export const RECURRING_EXPENSE_REFUSED = "RECURRING_EXPENSE_REFUSED: ";

/**
 * Applies one change atomically. A refusal from the command is rethrown
 * with just its user-facing message.
 */
export async function applyRecurringExpenseChange(
    operation: RecurringExpenseOperation
): Promise<RecurringExpenseChangeOutcome> {
    try {
        return await invoke<RecurringExpenseChangeOutcome>(
            "apply_recurring_expense_change_atomic",
            { request: operation }
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const at = message.indexOf(RECURRING_EXPENSE_REFUSED);

        if (at >= 0) {
            throw new Error(message.slice(at + RECURRING_EXPENSE_REFUSED.length));
        }

        throw error instanceof Error ? error : new Error(message);
    }
}
