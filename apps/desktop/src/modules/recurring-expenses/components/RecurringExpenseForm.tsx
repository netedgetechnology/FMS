import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Briefcase, CalendarClock, User } from "lucide-react";

import { Switch } from "@/components/ui/switch";
import { useDateFormatter } from "@/core/formatting";
import { useAccounts } from "@/modules/accounts/hooks/useAccounts";
import { useBusinessEntities } from "@/modules/business-entities/hooks";
import { useCategories } from "@/modules/categories/hooks";
import type { Currency } from "@/modules/currencies/types";

import type { RecurringExpense, RecurringExpenseFinanceType } from "../types";
import {
    MAX_INTERVAL_VALUE,
    MAX_REMINDER_LEAD_DAYS,
    RECURRENCE_FREQUENCIES,
    RECURRENCE_INTERVAL_UNITS,
    REMINDER_LEAD_DAY_PRESETS,
    type RecurrenceFrequency,
    type RecurrenceIntervalUnit,
} from "../services/recurrence";
import {
    categoryAfterOwnershipChange,
    categoryOptions,
    paymentAccountOptions,
    previewDueDates,
    recurringExpenseFormErrors,
    subcategoryOptions,
    type RecurringExpenseFormErrors,
    type RecurringExpenseFormValues,
    type ReminderPreset,
} from "../services/recurringExpenseForm";
import {
    currencyChangeToSend,
    FINANCE_TYPE_LABELS,
    RECURRING_FREQUENCY_LABELS,
    recurrenceLabel,
    type CurrencyChangeImpact,
} from "../services/recurringExpenseView";
import type { CurrencyChangeChoice } from "../repositories/recurringExpenseAtomic";

import {
    ERROR_CLASS,
    FIELD_CLASS,
    HINT_CLASS,
    LABEL_CLASS,
    PRIMARY_BUTTON_CLASS,
    SECONDARY_BUTTON_CLASS,
    SECTION_TITLE_CLASS,
    TEXTAREA_CLASS,
} from "./formStyles";

const FINANCE_TYPE_DESCRIPTIONS: Record<RecurringExpenseFinanceType, string> = {
    PERSONAL: "Your own or your household's expense.",
    BUSINESS: "An expense of one of your Business Entities.",
};

const UNIT_LABELS: Record<RecurrenceIntervalUnit, string> = {
    DAY: "Days",
    WEEK: "Weeks",
    MONTH: "Months",
    YEAR: "Years",
};

export interface RecurringExpenseFormSubmit {
    values: RecurringExpenseFormValues;
    /** Edit only: also give unpaid upcoming cycles the new amount (same currency). */
    applyToUpcoming: boolean;
    /** Edit only, when the currency changes: which unpaid cycles move to it. */
    currencyChange: CurrencyChangeChoice | null;
}

export interface RecurringExpenseFormProps {
    mode: "create" | "edit";
    initialValues: RecurringExpenseFormValues;
    currencies: readonly Currency[];
    /** Edit only. */
    expense?: RecurringExpense;
    /** Edit only: unpaid, unlinked cycles due today or later. */
    upcomingOpenCycles?: number;
    /** Edit only: the cycles a currency change would touch. */
    currencyImpact?: CurrencyChangeImpact;
    saving: boolean;
    submitLabel: string;
    onSubmit: (submit: RecurringExpenseFormSubmit) => Promise<void> | void;
    onCancel: () => void;
    /** Edit only, when the expense can be rescheduled. */
    onChangeSchedule?: () => void;
}

function Field({
    label,
    htmlFor,
    required,
    error,
    hint,
    className = "",
    children,
    testId,
}: {
    label: string;
    htmlFor?: string;
    required?: boolean;
    error?: string;
    hint?: ReactNode;
    className?: string;
    children: ReactNode;
    testId?: string;
}) {
    return (
        <div className={`space-y-2 ${className}`} data-testid={testId}>
            <label htmlFor={htmlFor} className={LABEL_CLASS}>
                {label}
                {required && <span className="text-red-500"> *</span>}
            </label>
            {children}
            {error ? <p className={ERROR_CLASS} role="alert">{error}</p> : hint ? <p className={HINT_CLASS}>{hint}</p> : null}
        </div>
    );
}

export function RecurringExpenseForm({
    mode,
    initialValues,
    currencies,
    expense,
    upcomingOpenCycles = 0,
    currencyImpact = { upcoming: 0, overdue: 0, linked: 0 },
    saving,
    submitLabel,
    onSubmit,
    onCancel,
    onChangeSchedule,
}: RecurringExpenseFormProps) {
    const formatDate = useDateFormatter();
    const { categories, loading: categoriesLoading } = useCategories();
    const { accounts, loading: accountsLoading } = useAccounts();
    const { businessEntities, loading: entitiesLoading } = useBusinessEntities();

    const [values, setValues] = useState<RecurringExpenseFormValues>(initialValues);
    const [submitted, setSubmitted] = useState(false);
    const [applyToUpcoming, setApplyToUpcoming] = useState(true);
    const [currencyChoice, setCurrencyChoice] = useState<CurrencyChangeChoice | "">("");

    const withSchedule = mode === "create";
    const errors: RecurringExpenseFormErrors = useMemo(
        () => recurringExpenseFormErrors(values, { withSchedule }),
        [values, withSchedule]
    );
    const shown = (field: keyof RecurringExpenseFormValues) => (submitted ? errors[field] : undefined);

    const set = <K extends keyof RecurringExpenseFormValues>(field: K, value: RecurringExpenseFormValues[K]) =>
        setValues(current => ({ ...current, [field]: value }));

    // ---- ownership ----
    const entityOptions = useMemo(
        () =>
            businessEntities
                .filter(entity => entity.isActive || entity.id === initialValues.businessEntityId)
                .map(entity => ({
                    id: entity.id,
                    label: entity.isActive ? entity.name : `${entity.name} (inactive)`,
                }))
                .sort((a, b) => a.label.localeCompare(b.label)),
        [businessEntities, initialValues.businessEntityId]
    );

    const chooseOwnership = (financeType: RecurringExpenseFinanceType, businessEntityId: string) =>
        setValues(current => ({
            ...current,
            financeType,
            businessEntityId,
            ...categoryAfterOwnershipChange(categories, current, financeType, businessEntityId),
        }));

    const chooseFinanceType = (financeType: RecurringExpenseFinanceType) =>
        // Any change of side clears the entity: it is always picked explicitly.
        chooseOwnership(
            financeType,
            financeType === values.financeType && financeType === "BUSINESS" ? values.businessEntityId : ""
        );

    // ---- choices ----
    const categoryChoices = useMemo(
        () => categoryOptions(categories, values.financeType, values.businessEntityId, initialValues.categoryId),
        [categories, values.financeType, values.businessEntityId, initialValues.categoryId]
    );
    const subcategoryChoices = useMemo(
        () =>
            subcategoryOptions(
                categories,
                values.categoryId,
                values.financeType,
                values.businessEntityId,
                values.categoryId === initialValues.categoryId ? initialValues.subcategoryId : null
            ),
        [categories, values.categoryId, values.financeType, values.businessEntityId, initialValues.categoryId, initialValues.subcategoryId]
    );
    const accountChoices = useMemo(
        () =>
            paymentAccountOptions(
                accounts,
                values.currencyId,
                values.currencyId === initialValues.currencyId ? initialValues.paymentAccountId : null
            ),
        [accounts, values.currencyId, initialValues.currencyId, initialValues.paymentAccountId]
    );

    const preview = useMemo(() => (withSchedule ? previewDueDates(values, 4) : []), [values, withSchedule]);

    const currencyChanged = mode === "edit" && values.currencyId !== initialValues.currencyId;
    const amountChanged =
        mode === "edit" && !currencyChanged && values.expectedAmount.trim() !== initialValues.expectedAmount.trim();
    const codeOf = (id: string) => currencies.find(currency => currency.id === id)?.code ?? id;
    const oldCode = codeOf(initialValues.currencyId);
    const newCode = codeOf(values.currencyId);
    // A currency change never leaves an unpaid cycle in the old currency by
    // accident: when overdue unpaid cycles exist the user must choose.
    const currencyToSend = currencyChanged ? currencyChangeToSend(currencyImpact, currencyChoice) : null;
    const currencyChoiceError =
        currencyChanged && currencyToSend === undefined ? "Choose what happens to the unpaid cycles." : undefined;
    const plural = (count: number, one: string, many: string) => (count === 1 ? one : `${count} ${many}`);

    async function handleSubmit(event: FormEvent) {
        event.preventDefault();
        setSubmitted(true);

        if (Object.keys(errors).length > 0 || currencyChoiceError) {
            return;
        }

        await onSubmit({
            values,
            applyToUpcoming: amountChanged && applyToUpcoming,
            currencyChange: currencyToSend ?? null,
        });
    }

    return (
        <form onSubmit={handleSubmit} noValidate className="space-y-6" data-testid="recurring-expense-form">
            {/* ---- Details ---- */}
            <section className="space-y-4">
                <h3 className={SECTION_TITLE_CLASS}>Details</h3>
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                    <Field label="Name" htmlFor="re-name" required error={shown("name")} className="sm:col-span-2">
                        <input
                            id="re-name"
                            value={values.name}
                            onChange={event => set("name", event.target.value)}
                            placeholder="e.g. Health insurance premium"
                            disabled={saving}
                            className={FIELD_CLASS}
                        />
                    </Field>

                    <Field label="Description" htmlFor="re-description" className="sm:col-span-2">
                        <input
                            id="re-description"
                            value={values.description}
                            onChange={event => set("description", event.target.value)}
                            placeholder="Optional"
                            disabled={saving}
                            className={FIELD_CLASS}
                        />
                    </Field>
                </div>
            </section>

            {/* ---- Ownership ---- */}
            <section className="space-y-4" data-testid="re-ownership">
                <h3 className={SECTION_TITLE_CLASS}>Ownership</h3>
                <div className="space-y-2">
                    <span id="re-finance-type-label" className={LABEL_CLASS}>
                        Finance Type <span className="text-red-500">*</span>
                    </span>
                    <div role="radiogroup" aria-labelledby="re-finance-type-label" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {(["PERSONAL", "BUSINESS"] as const).map(financeType => {
                            const selected = values.financeType === financeType;
                            const Icon = financeType === "PERSONAL" ? User : Briefcase;
                            const accent =
                                financeType === "PERSONAL"
                                    ? selected
                                        ? "border-blue-500 bg-blue-50/60 ring-1 ring-blue-500"
                                        : "hover:border-blue-300"
                                    : selected
                                      ? "border-violet-500 bg-violet-50/60 ring-1 ring-violet-500"
                                      : "hover:border-violet-300";
                            const iconAccent =
                                financeType === "PERSONAL" ? "bg-blue-100 text-blue-700" : "bg-violet-100 text-violet-700";

                            return (
                                <button
                                    key={financeType}
                                    type="button"
                                    role="radio"
                                    aria-checked={selected}
                                    data-finance-type={financeType}
                                    disabled={saving}
                                    onClick={() => chooseFinanceType(financeType)}
                                    className={`flex items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-slate-300 focus-visible:ring-offset-1 disabled:opacity-50 ${accent}`}
                                >
                                    <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${iconAccent}`}>
                                        <Icon size={16} />
                                    </span>
                                    <span className="min-w-0">
                                        <span className="block text-sm font-medium text-slate-800">
                                            {FINANCE_TYPE_LABELS[financeType]}
                                        </span>
                                        <span className="block text-xs text-slate-500">
                                            {FINANCE_TYPE_DESCRIPTIONS[financeType]}
                                        </span>
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                    {shown("financeType") && <p className={ERROR_CLASS} role="alert">{shown("financeType")}</p>}
                </div>

                {values.financeType === "BUSINESS" && (
                    <Field
                        label="Business Entity"
                        htmlFor="re-entity"
                        required
                        error={shown("businessEntityId")}
                        testId="re-business-entity"
                        hint={
                            !entitiesLoading && entityOptions.length === 0
                                ? "No active Business Entities. Add one under Business Entities first."
                                : undefined
                        }
                    >
                        <select
                            id="re-entity"
                            value={values.businessEntityId}
                            onChange={event => chooseOwnership("BUSINESS", event.target.value)}
                            disabled={saving || entitiesLoading}
                            className={FIELD_CLASS}
                        >
                            <option value="">
                                {entitiesLoading ? "Loading business entities..." : "Select a business entity"}
                            </option>
                            {entityOptions.map(option => (
                                <option key={option.id} value={option.id}>
                                    {option.label}
                                </option>
                            ))}
                        </select>
                    </Field>
                )}
            </section>

            {/* ---- Amount & category ---- */}
            <section className="space-y-4">
                <h3 className={SECTION_TITLE_CLASS}>Amount &amp; category</h3>
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                    <Field label="Expected Amount" htmlFor="re-amount" required error={shown("expectedAmount")}>
                        <input
                            id="re-amount"
                            inputMode="decimal"
                            value={values.expectedAmount}
                            onChange={event => set("expectedAmount", event.target.value)}
                            placeholder="0.00"
                            disabled={saving}
                            className={FIELD_CLASS}
                        />
                    </Field>

                    <Field label="Currency" htmlFor="re-currency" required error={shown("currencyId")}>
                        <select
                            id="re-currency"
                            value={values.currencyId}
                            onChange={event =>
                                setValues(current => ({
                                    ...current,
                                    currencyId: event.target.value,
                                    // An account in another currency can't pay it.
                                    paymentAccountId: accounts.some(
                                        account =>
                                            account.id === current.paymentAccountId &&
                                            account.currencyId === event.target.value
                                    )
                                        ? current.paymentAccountId
                                        : "",
                                }))
                            }
                            disabled={saving}
                            className={FIELD_CLASS}
                        >
                            <option value="">Select a currency</option>
                            {currencies.map(currency => (
                                <option key={currency.id} value={currency.id}>
                                    {currency.code} - {currency.name}
                                </option>
                            ))}
                        </select>
                    </Field>

                    {amountChanged && upcomingOpenCycles > 0 && (
                        <div className="sm:col-span-2 rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3" data-testid="re-apply-upcoming">
                            <label className="flex items-start gap-3 text-sm text-slate-700">
                                <input
                                    type="checkbox"
                                    className="mt-0.5 h-4 w-4 rounded border-slate-300"
                                    checked={applyToUpcoming}
                                    disabled={saving}
                                    onChange={event => setApplyToUpcoming(event.target.checked)}
                                />
                                <span>
                                    Also update {upcomingOpenCycles === 1 ? "the unpaid upcoming cycle" : `the ${upcomingOpenCycles} unpaid upcoming cycles`}.
                                    <span className="block text-xs text-slate-500">
                                        Paid, overdue and past cycles always keep the amount they were recorded with.
                                    </span>
                                </span>
                            </label>
                        </div>
                    )}

                    {currencyChanged &&
                        currencyImpact.upcoming + currencyImpact.overdue + currencyImpact.linked > 0 && (
                        <div
                            className="sm:col-span-2 space-y-2 rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3 text-sm text-slate-700"
                            data-testid="re-currency-change"
                        >
                            <p className="font-medium text-slate-800">
                                Changing the currency from {oldCode} to {newCode}
                            </p>
                            {currencyImpact.overdue > 0 ? (
                                <div role="radiogroup" aria-label="Unpaid cycles" className="space-y-2">
                                    <label className="flex items-start gap-3">
                                        <input
                                            type="radio"
                                            name="re-currency-change"
                                            value="UPCOMING_ONLY"
                                            className="mt-0.5 h-4 w-4"
                                            checked={currencyChoice === "UPCOMING_ONLY"}
                                            disabled={saving}
                                            onChange={() => setCurrencyChoice("UPCOMING_ONLY")}
                                        />
                                        <span>
                                            Move only the upcoming unpaid cycles
                                            {currencyImpact.upcoming > 0 ? ` (${currencyImpact.upcoming})` : " (none)"} to {newCode} at the new amount.
                                            <span className="block text-xs text-slate-500">
                                                {plural(currencyImpact.overdue, "The overdue cycle stays", "overdue cycles stay")} owed in {oldCode} at the recorded amount.
                                            </span>
                                        </span>
                                    </label>
                                    <label className="flex items-start gap-3">
                                        <input
                                            type="radio"
                                            name="re-currency-change"
                                            value="ALL_OPEN"
                                            className="mt-0.5 h-4 w-4"
                                            checked={currencyChoice === "ALL_OPEN"}
                                            disabled={saving}
                                            onChange={() => setCurrencyChoice("ALL_OPEN")}
                                        />
                                        <span>
                                            Move all {currencyImpact.upcoming + currencyImpact.overdue} unpaid cycles to {newCode} at the new amount, including the overdue {currencyImpact.overdue === 1 ? "one" : "ones"}.
                                        </span>
                                    </label>
                                    {submitted && currencyChoiceError && (
                                        <p className={ERROR_CLASS} role="alert">{currencyChoiceError}</p>
                                    )}
                                </div>
                            ) : currencyImpact.upcoming > 0 ? (
                                <p>
                                    {plural(currencyImpact.upcoming, "The upcoming unpaid cycle moves", "upcoming unpaid cycles move")} to {newCode} at the new amount.
                                </p>
                            ) : null}
                            {currencyImpact.linked > 0 && (
                                <p>
                                    {plural(currencyImpact.linked, "The cycle with a linked payment keeps", "cycles with linked payments keep")} {oldCode} - the currency {currencyImpact.linked === 1 ? "its payment is" : "their payments are"} in.
                                </p>
                            )}
                            <p className="text-xs text-slate-500">
                                Paid, skipped and replaced cycles never change, and recorded amounts are never converted.
                            </p>
                        </div>
                    )}

                    <Field
                        label="Category"
                        htmlFor="re-category"
                        hint={values.financeType === "" ? "Choose Personal or Business to see the categories that fit." : undefined}
                    >
                        <select
                            id="re-category"
                            value={values.categoryId}
                            onChange={event =>
                                setValues(current => ({ ...current, categoryId: event.target.value, subcategoryId: "" }))
                            }
                            disabled={saving || categoriesLoading}
                            className={FIELD_CLASS}
                        >
                            <option value="">{categoriesLoading ? "Loading categories..." : "No category"}</option>
                            {categoryChoices.map(option => (
                                <option key={option.id} value={option.id}>
                                    {option.label}
                                </option>
                            ))}
                        </select>
                    </Field>

                    <Field label="Sub-category" htmlFor="re-subcategory" error={shown("subcategoryId")}>
                        <select
                            id="re-subcategory"
                            value={values.subcategoryId}
                            onChange={event => set("subcategoryId", event.target.value)}
                            disabled={saving || !values.categoryId || subcategoryChoices.length === 0}
                            className={FIELD_CLASS}
                        >
                            <option value="">
                                {!values.categoryId
                                    ? "Choose a category first"
                                    : subcategoryChoices.length === 0
                                      ? "No sub-categories"
                                      : "No sub-category"}
                            </option>
                            {subcategoryChoices.map(option => (
                                <option key={option.id} value={option.id}>
                                    {option.label}
                                </option>
                            ))}
                        </select>
                    </Field>

                    <Field
                        label="Payment Account"
                        htmlFor="re-account"
                        className="sm:col-span-2"
                        hint="Optional - the account you usually pay it from. Accounts in the expense's currency are listed."
                    >
                        <select
                            id="re-account"
                            value={values.paymentAccountId}
                            onChange={event => set("paymentAccountId", event.target.value)}
                            disabled={saving || accountsLoading || !values.currencyId}
                            className={FIELD_CLASS}
                        >
                            <option value="">{accountsLoading ? "Loading accounts..." : "No payment account"}</option>
                            {accountChoices.map(option => (
                                <option key={option.id} value={option.id}>
                                    {option.label}
                                </option>
                            ))}
                        </select>
                    </Field>
                </div>
            </section>

            {/* ---- Recurrence ---- */}
            <section className="space-y-4" data-testid="re-recurrence">
                <h3 className={SECTION_TITLE_CLASS}>Recurrence</h3>

                {withSchedule ? (
                    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                        <Field label="Frequency" htmlFor="re-frequency" required error={shown("frequency")}>
                            <select
                                id="re-frequency"
                                value={values.frequency}
                                onChange={event => set("frequency", event.target.value as RecurrenceFrequency)}
                                disabled={saving}
                                className={FIELD_CLASS}
                            >
                                {RECURRENCE_FREQUENCIES.map(frequency => (
                                    <option key={frequency} value={frequency}>
                                        {RECURRING_FREQUENCY_LABELS[frequency]}
                                    </option>
                                ))}
                            </select>
                        </Field>

                        {values.frequency === "CUSTOM" ? (
                            <Field label="Repeat every" htmlFor="re-interval" required error={shown("customIntervalValue")}>
                                <div className="flex gap-2">
                                    <input
                                        id="re-interval"
                                        inputMode="numeric"
                                        value={values.customIntervalValue}
                                        onChange={event => set("customIntervalValue", event.target.value)}
                                        disabled={saving}
                                        className={`${FIELD_CLASS} w-28`}
                                        aria-label="Interval value"
                                    />
                                    <select
                                        value={values.customIntervalUnit}
                                        onChange={event => set("customIntervalUnit", event.target.value as RecurrenceIntervalUnit)}
                                        disabled={saving}
                                        className={FIELD_CLASS}
                                        aria-label="Interval unit"
                                    >
                                        {RECURRENCE_INTERVAL_UNITS.map(unit => (
                                            <option key={unit} value={unit}>
                                                {UNIT_LABELS[unit]} (max {MAX_INTERVAL_VALUE[unit]})
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            </Field>
                        ) : (
                            <div className="hidden sm:block" />
                        )}

                        <Field
                            label="First Due Date"
                            htmlFor="re-first-due"
                            required
                            error={shown("firstDueDate")}
                            hint="Earlier dates are allowed: past cycles are created and shown as overdue until paid."
                        >
                            <input
                                id="re-first-due"
                                type="date"
                                value={values.firstDueDate}
                                onChange={event => set("firstDueDate", event.target.value)}
                                disabled={saving}
                                className={FIELD_CLASS}
                            />
                        </Field>

                        <Field label="End Date" htmlFor="re-end" error={shown("endDate")} hint="Optional - no cycle is due after it.">
                            <input
                                id="re-end"
                                type="date"
                                value={values.endDate}
                                onChange={event => set("endDate", event.target.value)}
                                disabled={saving}
                                className={FIELD_CLASS}
                            />
                        </Field>

                        {preview.length > 0 && (
                            <div className="sm:col-span-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3" data-testid="re-due-preview">
                                <p className="text-xs font-medium text-slate-600">First due dates</p>
                                <p className="mt-1 text-sm text-slate-800">
                                    {preview.map(date => formatDate(date)).join("  ·  ")}
                                    {preview.length === 4 && values.endDate === "" ? "  · …" : ""}
                                </p>
                            </div>
                        )}
                    </div>
                ) : (
                    expense && (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3" data-testid="re-schedule-summary">
                            <div className="flex items-start gap-3">
                                <span className="mt-0.5 flex h-8 w-8 items-center justify-center rounded-lg bg-white text-slate-600">
                                    <CalendarClock size={16} />
                                </span>
                                <div>
                                    <p className="text-sm font-medium text-slate-800">{recurrenceLabel(expense)}</p>
                                    <p className="text-xs text-slate-500">
                                        First due {formatDate(expense.firstDueDate)}
                                        {expense.endDate ? ` · Ends ${formatDate(expense.endDate)}` : " · No end date"}
                                    </p>
                                </div>
                            </div>
                            {onChangeSchedule ? (
                                <button type="button" onClick={onChangeSchedule} disabled={saving} className={SECONDARY_BUTTON_CLASS}>
                                    Change schedule…
                                </button>
                            ) : (
                                <p className="text-xs text-slate-500">
                                    {expense.status === "PAUSED"
                                        ? "Resume the expense to change its schedule."
                                        : "This expense has ended - its schedule is fixed."}
                                </p>
                            )}
                        </div>
                    )
                )}
            </section>

            {/* ---- Reminders ---- */}
            <section className="space-y-4" data-testid="re-reminders">
                <h3 className={SECTION_TITLE_CLASS}>Reminders</h3>
                <div className="flex items-center justify-between gap-4 rounded-xl border border-slate-200 px-4 py-3">
                    <div>
                        <p className="text-sm font-medium text-slate-800">Enable Reminders</p>
                        <p className="text-xs text-slate-500">
                            Upcoming, due today, overdue and partially paid reminders in the notification bell. Off: no reminders for this expense.
                        </p>
                    </div>
                    <Switch
                        checked={values.reminderEnabled}
                        disabled={saving}
                        onCheckedChange={checked => set("reminderEnabled", checked)}
                    />
                </div>

                {values.reminderEnabled && (
                    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                        <Field label="Upcoming reminder" htmlFor="re-reminder" required hint="How early the Upcoming reminder appears.">
                            <select
                                id="re-reminder"
                                value={values.reminderPreset}
                                onChange={event => set("reminderPreset", event.target.value as ReminderPreset)}
                                disabled={saving}
                                className={FIELD_CLASS}
                            >
                                {REMINDER_LEAD_DAY_PRESETS.map(days => (
                                    <option key={days} value={String(days)}>
                                        {days === 1 ? "1 day before" : `${days} days before`}
                                    </option>
                                ))}
                                <option value="CUSTOM">Custom…</option>
                            </select>
                        </Field>

                        {values.reminderPreset === "CUSTOM" && (
                            <Field label="Days before" htmlFor="re-reminder-days" required error={shown("reminderCustomDays")} hint={`1 to ${MAX_REMINDER_LEAD_DAYS} days.`}>
                                <input
                                    id="re-reminder-days"
                                    inputMode="numeric"
                                    value={values.reminderCustomDays}
                                    onChange={event => set("reminderCustomDays", event.target.value)}
                                    disabled={saving}
                                    className={FIELD_CLASS}
                                />
                            </Field>
                        )}
                    </div>
                )}
            </section>

            {/* ---- Notes ---- */}
            <section className="space-y-4">
                <Field label="Notes" htmlFor="re-notes">
                    <textarea
                        id="re-notes"
                        rows={3}
                        value={values.notes}
                        onChange={event => set("notes", event.target.value)}
                        disabled={saving}
                        className={TEXTAREA_CLASS}
                    />
                </Field>
            </section>

            {submitted && Object.keys(errors).length > 0 && (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600" role="alert">
                    Please fix the highlighted fields.
                </p>
            )}

            <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-5">
                <button type="button" onClick={onCancel} disabled={saving} className={SECONDARY_BUTTON_CLASS}>
                    Cancel
                </button>
                <button type="submit" disabled={saving} className={PRIMARY_BUTTON_CLASS} data-testid="re-submit">
                    {saving ? "Saving..." : submitLabel}
                </button>
            </div>
        </form>
    );
}
