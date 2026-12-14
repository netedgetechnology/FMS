// ---------------------------------------------------------------------
// Financial Plan form - Target Amount and End Date prefill from the
// Linked Goal (the goal's targetAmount and targetDate).
//
// A form-level prefill, never a sync. Nothing here reads or writes the
// database: the plan still saves only goal_id plus whatever Target Amount
// and End Date the fields show, and a saved plan is never updated when
// its goal changes later. Goal figures and plan figures stay separate;
// no total is computed here. Applies to every plan type.
//
// Each field carries a form-local `origin` (never saved):
//  - "auto":   the field holds a value this prefill put there and the
//              user hasn't touched it - it follows goal changes and is
//              cleared when the goal is removed;
//  - "manual": the user's own value (typed, or the saved value of a plan
//              being edited) - never overwritten by a goal change.
// An EMPTY field may always be filled from a newly selected goal.
// ---------------------------------------------------------------------

export type PrefillOrigin = "auto" | "manual";

export interface PrefillField<T> {
    value: T | null;
    origin: PrefillOrigin;
}

export interface PlanPrefillState {
    target: PrefillField<number>;
    endDate: PrefillField<string>;
}

export type PrefillFieldName = keyof PlanPrefillState;

/** The linked goal's values the plan form may copy. */
export interface LinkedGoalValues {
    name: string;
    targetAmount: number;
    /** YYYY-MM-DD, or null when the goal has no target date. */
    targetDate: string | null;
}

export const NO_GOAL_LINKED_MESSAGE =
    "No goal linked — select a goal to automatically populate the target amount and end date.";

export const NO_TARGET_DATE_MESSAGE =
    "No target date set on linked goal.";

const ISO_DATE = /^(\d{4}-\d{2}-\d{2})/;

/**
 * The goal's values for a plan in `planCurrencyId` - or null when there is
 * no goal or it is in another currency (an amount is never copied across
 * currencies).
 */
export function linkedGoalValues(
    goal:
        | {
              name: string;
              currencyId: string;
              targetAmount: number;
              targetDate: string | null;
          }
        | null
        | undefined,
    planCurrencyId: string | null | undefined
): LinkedGoalValues | null {
    if (!goal || !planCurrencyId || goal.currencyId !== planCurrencyId) {
        return null;
    }

    return {
        name: goal.name,
        targetAmount: goal.targetAmount,
        targetDate: goal.targetDate?.match(ISO_DATE)?.[1] ?? null,
    };
}

function goalValueFor(
    field: PrefillFieldName,
    goal: LinkedGoalValues
): number | string | null {
    return field === "target" ? goal.targetAmount : goal.targetDate;
}

/** Opening a form: any saved value is the user's own. */
export function initialPlanPrefillState(saved: {
    targetAmount?: number | null;
    endDate?: string | null;
}): PlanPrefillState {
    return {
        target: { value: saved.targetAmount ?? null, origin: "manual" },
        endDate: { value: saved.endDate || null, origin: "manual" },
    };
}

function fieldAfterGoalChange<T>(
    field: PrefillField<T>,
    goal: LinkedGoalValues | null,
    goalValue: T | null
): PrefillField<T> {
    if (!goal) {
        // Goal removed: clear only an untouched auto value.
        return field.origin === "auto" && field.value !== null
            ? { value: null, origin: "manual" }
            : field;
    }

    if (field.value === null || field.origin === "auto") {
        return { value: goalValue, origin: "auto" };
    }

    return field;
}

/** The user selected another goal (or None). */
export function afterGoalChange(
    state: PlanPrefillState,
    goal: LinkedGoalValues | null
): PlanPrefillState {
    return {
        target: fieldAfterGoalChange(
            state.target,
            goal,
            goal?.targetAmount ?? null
        ),
        endDate: fieldAfterGoalChange(
            state.endDate,
            goal,
            goal?.targetDate ?? null
        ),
    };
}

/** The user typed in a field: it is now manual. */
export function afterManualEdit<K extends PrefillFieldName>(
    state: PlanPrefillState,
    field: K,
    value: PlanPrefillState[K]["value"]
): PlanPrefillState {
    return { ...state, [field]: { value, origin: "manual" } };
}

/**
 * The plan currency changed: an untouched auto value came from a goal of
 * the old currency (whose link the form drops), so clear it.
 */
export function afterCurrencyChange(
    state: PlanPrefillState
): PlanPrefillState {
    return afterGoalChange(state, null);
}

/** "Use linked goal value": copy the goal's value, as auto. */
export function takeLinkedGoalValue(
    state: PlanPrefillState,
    field: PrefillFieldName,
    goal: LinkedGoalValues
): PlanPrefillState {
    return {
        ...state,
        [field]: { value: goalValueFor(field, goal), origin: "auto" },
    };
}

export type PrefillFieldHint =
    /** The field shows the goal's value, put there by the prefill. */
    | { kind: "source"; goalName: string }
    /** The user's own value differs from the goal's. */
    | {
          kind: "differs";
          goalName: string;
          goalValue: number | string;
      }
    /** End Date only: the linked goal has no target date. */
    | { kind: "noTargetDate" };

/** What to show under a field for the linked goal, if anything. */
export function prefillFieldHint(
    state: PlanPrefillState,
    field: PrefillFieldName,
    goal: LinkedGoalValues | null
): PrefillFieldHint | null {
    if (!goal) {
        return null;
    }

    const goalValue = goalValueFor(field, goal);

    if (goalValue === null) {
        return { kind: "noTargetDate" };
    }

    const current = state[field];

    if (current.value === goalValue) {
        return current.origin === "auto"
            ? { kind: "source", goalName: goal.name }
            : null;
    }

    return { kind: "differs", goalName: goal.name, goalValue };
}
