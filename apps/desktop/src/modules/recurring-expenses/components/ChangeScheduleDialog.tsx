import { useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { useDateFormatter } from "@/core/formatting";

import type { RecurringExpenseService } from "../services/RecurringExpenseService";
import {
    addDays,
    isIsoDate,
    RECURRENCE_FREQUENCIES,
    RECURRENCE_INTERVAL_UNITS,
    recurrenceIntervalError,
    type RecurrenceFrequency,
    type RecurrenceIntervalUnit,
} from "../services/recurrence";
import { parseAmount, previewDueDates, ruleOf } from "../services/recurringExpenseForm";
import {
    planScheduleChange,
    RECURRING_FREQUENCY_LABELS,
    recurrenceLabel,
    type RecurringExpenseListRow,
} from "../services/recurringExpenseView";

import {
    DIALOG_CONTENT_CLASS,
    ERROR_CLASS,
    FIELD_CLASS,
    HINT_CLASS,
    LABEL_CLASS,
    PRIMARY_BUTTON_CLASS,
    SECONDARY_BUTTON_CLASS,
} from "./formStyles";

export interface ChangeScheduleDialogProps {
    row: RecurringExpenseListRow | null;
    service: RecurringExpenseService;
    today: string;
    formatAmount: (amount: number, currencyId: string) => string;
    onOpenChange: (open: boolean) => void;
    onSaved: () => Promise<void> | void;
}

export function ChangeScheduleDialog(props: ChangeScheduleDialogProps) {
    const { row, onOpenChange } = props;
    const [saving, setSaving] = useState(false);

    return (
        <Dialog
            open={row !== null}
            onOpenChange={next => {
                if (!saving) {
                    onOpenChange(next);
                }
            }}
        >
            <DialogContent showCloseButton={!saving} className={DIALOG_CONTENT_CLASS}>
                {row && <ChangeScheduleBody key={row.expense.id} {...props} row={row} saving={saving} setSaving={setSaving} />}
            </DialogContent>
        </Dialog>
    );
}

function ChangeScheduleBody({
    row,
    service,
    today,
    formatAmount,
    onOpenChange,
    onSaved,
    saving,
    setSaving,
}: ChangeScheduleDialogProps & {
    row: RecurringExpenseListRow;
    saving: boolean;
    setSaving: (saving: boolean) => void;
}) {
    const formatDate = useDateFormatter();
    const { expense } = row;
    const plan = useMemo(() => planScheduleChange(row.cycles, today), [row.cycles, today]);

    const [frequency, setFrequency] = useState<RecurrenceFrequency>(expense.frequency);
    const [intervalValue, setIntervalValue] = useState(String(expense.intervalValue));
    const [intervalUnit, setIntervalUnit] = useState<RecurrenceIntervalUnit>(expense.intervalUnit);
    const [dueDate, setDueDate] = useState(plan.replaced[0]?.occurrence.dueDate ?? today);
    const [endDate, setEndDate] = useState(expense.endDate ?? "");
    const [amount, setAmount] = useState(String(expense.expectedAmount));
    const [submitted, setSubmitted] = useState(false);

    const values = { frequency, customIntervalValue: intervalValue, customIntervalUnit: intervalUnit };
    const earliest = plan.lastKeptScheduledDate ? addDays(plan.lastKeptScheduledDate, 1) : null;

    const errors: Record<string, string> = {};

    if (frequency === "CUSTOM") {
        const value = /^\d+$/.test(intervalValue.trim()) ? Number(intervalValue) : Number.NaN;
        const error = Number.isNaN(value) ? "Enter a whole number." : recurrenceIntervalError({ unit: intervalUnit, value });

        if (error) {
            errors.interval = error;
        }
    }

    if (!isIsoDate(dueDate)) {
        errors.dueDate = "Choose the next due date.";
    } else if (earliest && dueDate < earliest) {
        errors.dueDate = `Choose a date after ${formatDate(plan.lastKeptScheduledDate)} - the last cycle that is kept.`;
    }

    if (endDate && (!isIsoDate(endDate) || (isIsoDate(dueDate) && endDate < dueDate))) {
        errors.endDate = "The end date can't be before the next due date.";
    }

    const parsedAmount = parseAmount(amount);

    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        errors.amount = "Enter an amount greater than zero.";
    }

    const preview = Object.keys(errors).length === 0
        ? previewDueDates({ ...values, firstDueDate: dueDate, endDate }, 4)
        : [];

    const paidKept = plan.kept.filter(cycle => cycle.payment.status === "PAID").length;
    const overdueKept = plan.kept.filter(cycle => cycle.payment.isOverdue).length;

    async function handleSubmit(event: FormEvent) {
        event.preventDefault();
        setSubmitted(true);

        if (Object.keys(errors).length > 0 || plan.blockedBy) {
            return;
        }

        const rule = ruleOf(values);

        try {
            setSaving(true);
            await service.changeSchedule(expense.id, {
                dueDate,
                frequency: rule.frequency,
                intervalValue: rule.intervalValue,
                intervalUnit: rule.intervalUnit,
                endDate: endDate || null,
                expectedAmount: parsedAmount !== expense.expectedAmount ? parsedAmount : null,
            });
            toast.success("Schedule changed. Earlier cycles were kept as they were.");
            await onSaved();
            onOpenChange(false);
        } catch (error) {
            console.error("Failed to change the schedule:", error);
            toast.error(error instanceof Error ? error.message : "Failed to change the schedule.");
        } finally {
            setSaving(false);
        }
    }

    const shown = (key: string) => (submitted ? errors[key] : undefined);

    return (
        <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col" data-testid="change-schedule-form">
            <DialogHeader className="shrink-0 px-7 pb-4 pt-5">
                <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">Change Schedule</DialogTitle>
                <DialogDescription className="mt-1 text-sm text-slate-500">
                    {expense.name} - currently {recurrenceLabel(expense).toLowerCase()}. The new schedule applies from the next
                    unpaid cycle due today or later.
                </DialogDescription>
            </DialogHeader>

            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto border-t border-slate-100 px-7 py-5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="schedule-change-impact">
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 px-4 py-3">
                        <p className="text-sm font-medium text-emerald-800">
                            {plan.kept.length} {plan.kept.length === 1 ? "cycle is" : "cycles are"} kept unchanged
                        </p>
                        <p className="mt-0.5 text-xs text-emerald-700">
                            {paidKept} paid · {overdueKept} overdue - dates and amounts stay as recorded.
                        </p>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
                        <p className="text-sm font-medium text-slate-800">
                            {plan.replaced.length === 0
                                ? "No upcoming cycle is replaced"
                                : `${plan.replaced.length} upcoming ${plan.replaced.length === 1 ? "cycle is" : "cycles are"} replaced`}
                        </p>
                        <p className="mt-0.5 text-xs text-slate-500">
                            {plan.replaced.length === 0
                                ? "The new schedule continues after the recorded cycles."
                                : `${plan.replaced.map(cycle => formatDate(cycle.occurrence.dueDate)).join(", ")} - kept in history as Replaced.`}
                        </p>
                    </div>
                </div>

                {plan.blockedBy && (
                    <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600" role="alert">
                        Cycle due {formatDate(plan.blockedBy.occurrence.dueDate)} has a linked payment, so the schedule can't be
                        changed from there.
                    </p>
                )}

                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                    <div className="space-y-2">
                        <label htmlFor="cs-frequency" className={LABEL_CLASS}>Frequency</label>
                        <select
                            id="cs-frequency"
                            value={frequency}
                            onChange={event => setFrequency(event.target.value as RecurrenceFrequency)}
                            disabled={saving}
                            className={FIELD_CLASS}
                        >
                            {RECURRENCE_FREQUENCIES.map(value => (
                                <option key={value} value={value}>{RECURRING_FREQUENCY_LABELS[value]}</option>
                            ))}
                        </select>
                    </div>

                    {frequency === "CUSTOM" ? (
                        <div className="space-y-2">
                            <label htmlFor="cs-interval" className={LABEL_CLASS}>Repeat every</label>
                            <div className="flex gap-2">
                                <input
                                    id="cs-interval"
                                    inputMode="numeric"
                                    value={intervalValue}
                                    onChange={event => setIntervalValue(event.target.value)}
                                    disabled={saving}
                                    className={`${FIELD_CLASS} w-28`}
                                />
                                <select
                                    value={intervalUnit}
                                    onChange={event => setIntervalUnit(event.target.value as RecurrenceIntervalUnit)}
                                    disabled={saving}
                                    className={FIELD_CLASS}
                                    aria-label="Interval unit"
                                >
                                    {RECURRENCE_INTERVAL_UNITS.map(unit => (
                                        <option key={unit} value={unit}>{unit.charAt(0) + unit.slice(1).toLowerCase()}s</option>
                                    ))}
                                </select>
                            </div>
                            {shown("interval") && <p className={ERROR_CLASS}>{shown("interval")}</p>}
                        </div>
                    ) : (
                        <div className="hidden sm:block" />
                    )}

                    <div className="space-y-2">
                        <label htmlFor="cs-due" className={LABEL_CLASS}>Next Due Date <span className="text-red-500">*</span></label>
                        <input
                            id="cs-due"
                            type="date"
                            value={dueDate}
                            min={earliest ?? undefined}
                            onChange={event => setDueDate(event.target.value)}
                            disabled={saving}
                            className={FIELD_CLASS}
                        />
                        {shown("dueDate") ? (
                            <p className={ERROR_CLASS} role="alert">{shown("dueDate")}</p>
                        ) : (
                            earliest && <p className={HINT_CLASS}>After {formatDate(plan.lastKeptScheduledDate)}, the last kept cycle.</p>
                        )}
                    </div>

                    <div className="space-y-2">
                        <label htmlFor="cs-end" className={LABEL_CLASS}>End Date</label>
                        <input
                            id="cs-end"
                            type="date"
                            value={endDate}
                            onChange={event => setEndDate(event.target.value)}
                            disabled={saving}
                            className={FIELD_CLASS}
                        />
                        {shown("endDate") ? <p className={ERROR_CLASS}>{shown("endDate")}</p> : <p className={HINT_CLASS}>Optional.</p>}
                    </div>

                    <div className="space-y-2">
                        <label htmlFor="cs-amount" className={LABEL_CLASS}>Expected Amount</label>
                        <input
                            id="cs-amount"
                            inputMode="decimal"
                            value={amount}
                            onChange={event => setAmount(event.target.value)}
                            disabled={saving}
                            className={FIELD_CLASS}
                        />
                        {shown("amount") ? (
                            <p className={ERROR_CLASS}>{shown("amount")}</p>
                        ) : (
                            <p className={HINT_CLASS}>For the new cycles. Currently {formatAmount(expense.expectedAmount, expense.currencyId)}.</p>
                        )}
                    </div>
                </div>

                {preview.length > 0 && (
                    <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3" data-testid="cs-due-preview">
                        <p className="text-xs font-medium text-slate-600">New due dates</p>
                        <p className="mt-1 text-sm text-slate-800">{preview.map(date => formatDate(date)).join("  ·  ")}</p>
                    </div>
                )}
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-100 px-7 py-4">
                <button type="button" onClick={() => onOpenChange(false)} disabled={saving} className={SECONDARY_BUTTON_CLASS}>
                    Cancel
                </button>
                <button type="submit" disabled={saving || plan.blockedBy !== null} className={PRIMARY_BUTTON_CLASS} data-testid="cs-submit">
                    {saving ? "Saving..." : "Change Schedule"}
                </button>
            </div>
        </form>
    );
}
