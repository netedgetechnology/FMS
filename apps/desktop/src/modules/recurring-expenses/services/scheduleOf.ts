import type { RecurringExpense } from "../types";

import type { RecurrenceSchedule } from "./recurrence";

/** The recurrence schedule stored on an expense. */
export function scheduleOf(
    expense: Pick<
        RecurringExpense,
        | "intervalUnit"
        | "intervalValue"
        | "scheduleAnchorDate"
        | "scheduleAnchorSequence"
        | "scheduleAnchorDay"
        | "endDate"
    >
): RecurrenceSchedule {
    return {
        anchorDate: expense.scheduleAnchorDate,
        anchorSequence: expense.scheduleAnchorSequence,
        interval: { unit: expense.intervalUnit, value: expense.intervalValue },
        anchorDayOfMonth: expense.scheduleAnchorDay,
        endDate: expense.endDate,
    };
}
