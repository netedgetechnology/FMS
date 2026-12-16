import { financeScopeIncludes } from "@/modules/categories/utils/financeScope";
import type { Category } from "@/modules/categories/types";

import type { RecurringExpense, RecurringExpenseFinanceType } from "../types";

import type {
    RecurringExpenseFieldsInput,
    RecurringExpenseInput,
} from "./RecurringExpenseService";
import {
    isIsoDate,
    MAX_REMINDER_LEAD_DAYS,
    occurrenceDueDate,
    recurrenceIntervalError,
    recurrenceRuleError,
    REMINDER_LEAD_DAY_PRESETS,
    reminderLeadDaysError,
    resolveRecurrenceInterval,
    type RecurrenceFrequency,
    type RecurrenceIntervalUnit,
} from "./recurrence";

// ---------------------------------------------------------------------
// Recurring Expenses - Phase 3: the Add / Edit form's rules. Pure, so
// they are unit tested without rendering (the repo has no DOM test env).
// ---------------------------------------------------------------------

export type ReminderPreset = `${(typeof REMINDER_LEAD_DAY_PRESETS)[number]}` | "CUSTOM";

export interface RecurringExpenseFormValues {
    name: string;
    description: string;
    financeType: RecurringExpenseFinanceType | "";
    businessEntityId: string;
    /** As typed. */
    expectedAmount: string;
    currencyId: string;
    categoryId: string;
    subcategoryId: string;
    paymentAccountId: string;
    notes: string;
    frequency: RecurrenceFrequency;
    customIntervalValue: string;
    customIntervalUnit: RecurrenceIntervalUnit;
    firstDueDate: string;
    endDate: string;
    reminderEnabled: boolean;
    reminderPreset: ReminderPreset;
    reminderCustomDays: string;
}

export type RecurringExpenseFormErrors = Partial<Record<keyof RecurringExpenseFormValues, string>>;

export const DEFAULT_REMINDER_PRESET: ReminderPreset = "7";

export function emptyRecurringExpenseForm(currencyId: string): RecurringExpenseFormValues {
    return {
        name: "",
        description: "",
        financeType: "",
        businessEntityId: "",
        expectedAmount: "",
        currencyId,
        categoryId: "",
        subcategoryId: "",
        paymentAccountId: "",
        notes: "",
        frequency: "MONTHLY",
        customIntervalValue: "1",
        customIntervalUnit: "MONTH",
        firstDueDate: "",
        endDate: "",
        reminderEnabled: true,
        reminderPreset: DEFAULT_REMINDER_PRESET,
        reminderCustomDays: "",
    };
}

function reminderPresetOf(days: number | null): Pick<RecurringExpenseFormValues, "reminderPreset" | "reminderCustomDays"> {
    if (days === null) {
        return { reminderPreset: DEFAULT_REMINDER_PRESET, reminderCustomDays: "" };
    }

    const preset = REMINDER_LEAD_DAY_PRESETS.find(value => value === days);

    return preset === undefined
        ? { reminderPreset: "CUSTOM", reminderCustomDays: String(days) }
        : { reminderPreset: `${preset}` as ReminderPreset, reminderCustomDays: "" };
}

export function expenseToFormValues(expense: RecurringExpense): RecurringExpenseFormValues {
    return {
        name: expense.name,
        description: expense.description ?? "",
        financeType: expense.financeType,
        businessEntityId: expense.businessEntityId ?? "",
        expectedAmount: String(expense.expectedAmount),
        currencyId: expense.currencyId,
        categoryId: expense.categoryId ?? "",
        subcategoryId: expense.subcategoryId ?? "",
        paymentAccountId: expense.paymentAccountId ?? "",
        notes: expense.notes ?? "",
        frequency: expense.frequency,
        customIntervalValue: String(expense.intervalValue),
        customIntervalUnit: expense.intervalUnit,
        firstDueDate: expense.firstDueDate,
        endDate: expense.endDate ?? "",
        reminderEnabled: expense.reminderEnabled,
        ...reminderPresetOf(expense.reminderDaysBefore),
    };
}

/** A typed amount as a number, or NaN when it is not a plain decimal. */
export function parseAmount(value: string): number {
    const trimmed = value.trim().replace(/,/g, "");

    return /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function parseWhole(value: string): number {
    const trimmed = value.trim();

    return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/** The reminder lead days the form stands for (null when not set or invalid). */
export function reminderDaysOf(values: Pick<RecurringExpenseFormValues, "reminderPreset" | "reminderCustomDays">): number | null {
    const days =
        values.reminderPreset === "CUSTOM"
            ? parseWhole(values.reminderCustomDays)
            : Number(values.reminderPreset);

    return Number.isInteger(days) ? days : null;
}

/** The recurrence rule the form stands for. */
export function ruleOf(values: Pick<RecurringExpenseFormValues, "frequency" | "customIntervalValue" | "customIntervalUnit">) {
    return values.frequency === "CUSTOM"
        ? {
              frequency: values.frequency,
              intervalValue: parseWhole(values.customIntervalValue),
              intervalUnit: values.customIntervalUnit,
          }
        : { frequency: values.frequency, intervalValue: null, intervalUnit: null };
}

const MAX_NAME_LENGTH = 120;
const MAX_AMOUNT = 1_000_000_000_000;

/**
 * Field-by-field errors. `withSchedule` is false for Edit, where the
 * recurrence is changed only through Change schedule.
 */
export function recurringExpenseFormErrors(
    values: RecurringExpenseFormValues,
    options: { withSchedule: boolean }
): RecurringExpenseFormErrors {
    const errors: RecurringExpenseFormErrors = {};

    if (!values.name.trim()) {
        errors.name = "Enter a name.";
    } else if (values.name.trim().length > MAX_NAME_LENGTH) {
        errors.name = `Keep the name under ${MAX_NAME_LENGTH} characters.`;
    }

    if (values.financeType === "") {
        errors.financeType = "Choose Personal or Business.";
    } else if (values.financeType === "BUSINESS" && !values.businessEntityId) {
        errors.businessEntityId = "Choose the Business Entity this expense belongs to.";
    }

    const amount = parseAmount(values.expectedAmount);

    if (values.expectedAmount.trim() === "") {
        errors.expectedAmount = "Enter the expected amount.";
    } else if (!Number.isFinite(amount) || amount <= 0) {
        errors.expectedAmount = "Enter an amount greater than zero.";
    } else if (amount >= MAX_AMOUNT) {
        errors.expectedAmount = "The amount is too large.";
    }

    if (!values.currencyId) {
        errors.currencyId = "Choose a currency.";
    }

    if (values.subcategoryId && !values.categoryId) {
        errors.subcategoryId = "Choose a category first.";
    }

    if (options.withSchedule) {
        if (values.frequency === "CUSTOM") {
            const value = parseWhole(values.customIntervalValue);
            const intervalError = Number.isNaN(value)
                ? "Enter a whole number."
                : recurrenceIntervalError({ unit: values.customIntervalUnit, value });

            if (intervalError) {
                errors.customIntervalValue = intervalError;
            }
        } else {
            const ruleError = recurrenceRuleError(ruleOf(values));

            if (ruleError) {
                errors.frequency = ruleError;
            }
        }

        if (!isIsoDate(values.firstDueDate)) {
            errors.firstDueDate = "Choose the first due date.";
        }

        if (values.endDate) {
            if (!isIsoDate(values.endDate)) {
                errors.endDate = "Enter a valid end date.";
            } else if (isIsoDate(values.firstDueDate) && values.endDate < values.firstDueDate) {
                errors.endDate = "The end date can't be before the first due date.";
            }
        }
    }

    if (values.reminderEnabled) {
        const days = reminderDaysOf(values);
        const reminderError =
            days === null
                ? `Enter a whole number of days (1-${MAX_REMINDER_LEAD_DAYS}).`
                : reminderLeadDaysError(days);

        if (reminderError) {
            errors.reminderCustomDays = reminderError;
        }
    }

    return errors;
}

/** The definition fields to save (both Add and Edit). */
export function formToFields(values: RecurringExpenseFormValues): RecurringExpenseFieldsInput {
    const days = reminderDaysOf(values);
    const keepDays = days !== null && reminderLeadDaysError(days) === null;

    return {
        name: values.name.trim(),
        description: values.description.trim() || null,
        financeType: values.financeType as RecurringExpenseFinanceType,
        // Ownership is explicit: a Personal expense never keeps an entity.
        businessEntityId: values.financeType === "BUSINESS" ? values.businessEntityId || null : null,
        expectedAmount: parseAmount(values.expectedAmount),
        currencyId: values.currencyId,
        categoryId: values.categoryId || null,
        subcategoryId: values.categoryId ? values.subcategoryId || null : null,
        paymentAccountId: values.paymentAccountId || null,
        notes: values.notes.trim() || null,
        reminderEnabled: values.reminderEnabled,
        // A disabled reminder keeps its lead time so turning it back on restores it.
        reminderDaysBefore: keepDays ? days : null,
    };
}

export function formToInput(values: RecurringExpenseFormValues): RecurringExpenseInput {
    const rule = ruleOf(values);

    return {
        ...formToFields(values),
        frequency: rule.frequency,
        intervalValue: rule.intervalValue,
        intervalUnit: rule.intervalUnit,
        firstDueDate: values.firstDueDate,
        endDate: values.endDate || null,
    };
}

/** The first `count` due dates of a new schedule (for the form preview). */
export function previewDueDates(
    values: Pick<
        RecurringExpenseFormValues,
        "frequency" | "customIntervalValue" | "customIntervalUnit" | "firstDueDate" | "endDate"
    >,
    count: number
): string[] {
    const rule = ruleOf(values);

    if (recurrenceRuleError(rule) !== null || !isIsoDate(values.firstDueDate)) {
        return [];
    }

    const endDate = values.endDate && isIsoDate(values.endDate) ? values.endDate : null;

    if (endDate !== null && endDate < values.firstDueDate) {
        return [];
    }

    const schedule = {
        anchorDate: values.firstDueDate,
        anchorSequence: 1,
        interval: resolveRecurrenceInterval(rule),
        anchorDayOfMonth: null,
        endDate,
    };

    const dates: string[] = [];

    for (let sequence = 1; sequence <= count; sequence += 1) {
        const date = occurrenceDueDate(schedule, sequence);

        if (date === null) {
            break;
        }

        dates.push(date);
    }

    return dates;
}

// ---------------------------------------------------------------------
// Choices
// ---------------------------------------------------------------------

export interface FormOption {
    id: string;
    label: string;
    unavailable: boolean;
}

type CategoryLike = Pick<
    Category,
    "id" | "name" | "parentId" | "categoryType" | "financeScope" | "businessEntityId" | "isActive"
>;

function categoryFits(
    category: CategoryLike,
    financeType: RecurringExpenseFinanceType | "",
    businessEntityId: string
): boolean {
    if (!category.isActive || category.categoryType !== "EXPENSE") {
        return false;
    }

    if (financeType === "") {
        return true;
    }

    if (!financeScopeIncludes(category.financeScope, financeType)) {
        return false;
    }

    // A category kept for one Business Entity is offered only for it.
    return (
        financeType !== "BUSINESS" ||
        !category.businessEntityId ||
        !businessEntityId ||
        category.businessEntityId === businessEntityId
    );
}

function withSaved(
    options: FormOption[],
    all: readonly CategoryLike[],
    savedId: string | null | undefined
): FormOption[] {
    if (!savedId || options.some(option => option.id === savedId)) {
        return options;
    }

    const saved = all.find(category => category.id === savedId);

    return [
        { id: savedId, label: `${saved?.name ?? "Unknown category"} (unavailable)`, unavailable: true },
        ...options,
    ];
}

const byLabel = (a: FormOption, b: FormOption) => a.label.localeCompare(b.label);

/** Top-level Expense categories for the ownership; the saved one is always kept. */
export function categoryOptions(
    categories: readonly CategoryLike[],
    financeType: RecurringExpenseFinanceType | "",
    businessEntityId: string,
    savedId?: string | null
): FormOption[] {
    const options = categories
        .filter(category => category.parentId === null && categoryFits(category, financeType, businessEntityId))
        .map(category => ({ id: category.id, label: category.name, unavailable: false }))
        .sort(byLabel);

    return withSaved(options, categories, savedId);
}

export function subcategoryOptions(
    categories: readonly CategoryLike[],
    categoryId: string,
    financeType: RecurringExpenseFinanceType | "",
    businessEntityId: string,
    savedId?: string | null
): FormOption[] {
    if (!categoryId) {
        return [];
    }

    const options = categories
        .filter(category => category.parentId === categoryId && categoryFits(category, financeType, businessEntityId))
        .map(category => ({ id: category.id, label: category.name, unavailable: false }))
        .sort(byLabel);

    return withSaved(options, categories, savedId);
}

/**
 * After the ownership changes: keep the category / sub-category only if
 * they still fit it - never silently keep one from the other side.
 */
export function categoryAfterOwnershipChange(
    categories: readonly CategoryLike[],
    values: Pick<RecurringExpenseFormValues, "categoryId" | "subcategoryId">,
    financeType: RecurringExpenseFinanceType | "",
    businessEntityId: string
): Pick<RecurringExpenseFormValues, "categoryId" | "subcategoryId"> {
    const fits = (id: string) => {
        const category = categories.find(candidate => candidate.id === id);

        return category !== undefined && categoryFits(category, financeType, businessEntityId);
    };

    const categoryId = values.categoryId && fits(values.categoryId) ? values.categoryId : "";
    const subcategoryId =
        categoryId && values.subcategoryId && fits(values.subcategoryId) ? values.subcategoryId : "";

    return { categoryId, subcategoryId };
}

export interface AccountLike {
    id: string;
    name: string;
    currencyId: string;
    isActive: boolean;
    businessEntityName?: string;
}

/** Active accounts in the expense's currency; the saved one is always kept. */
export function paymentAccountOptions(
    accounts: readonly AccountLike[],
    currencyId: string,
    savedId?: string | null
): FormOption[] {
    const label = (account: AccountLike) =>
        account.businessEntityName ? `${account.name} · ${account.businessEntityName}` : account.name;

    const options = accounts
        .filter(account => account.isActive && account.currencyId === currencyId)
        .map(account => ({ id: account.id, label: label(account), unavailable: false }))
        .sort(byLabel);

    if (!savedId || options.some(option => option.id === savedId)) {
        return options;
    }

    const saved = accounts.find(account => account.id === savedId);
    const reason = saved && saved.currencyId !== currencyId ? "other currency" : "unavailable";

    return [
        { id: savedId, label: `${saved ? label(saved) : "Unknown account"} (${reason})`, unavailable: true },
        ...options,
    ];
}
