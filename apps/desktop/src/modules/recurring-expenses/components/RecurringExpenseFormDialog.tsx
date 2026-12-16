import { useState } from "react";
import { toast } from "sonner";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import type { Currency } from "@/modules/currencies/types";

import type { RecurringExpenseService } from "../services/RecurringExpenseService";
import {
    emptyRecurringExpenseForm,
    expenseToFormValues,
    formToFields,
    formToInput,
} from "../services/recurringExpenseForm";
import {
    currencyChangeImpact,
    recurringExpenseActions,
    upcomingOpenCycles,
    type RecurringExpenseListRow,
} from "../services/recurringExpenseView";

import { DIALOG_CONTENT_CLASS } from "./formStyles";
import { RecurringExpenseForm, type RecurringExpenseFormSubmit } from "./RecurringExpenseForm";

export interface RecurringExpenseFormDialogProps {
    /** null = Add; a row = Edit that expense. */
    editing: RecurringExpenseListRow | null;
    open: boolean;
    service: RecurringExpenseService;
    currencies: readonly Currency[];
    defaultCurrencyId: string;
    today: string;
    onOpenChange: (open: boolean) => void;
    onSaved: () => Promise<void> | void;
    onChangeSchedule: (row: RecurringExpenseListRow) => void;
}

export function RecurringExpenseFormDialog({
    editing,
    open,
    service,
    currencies,
    defaultCurrencyId,
    today,
    onOpenChange,
    onSaved,
    onChangeSchedule,
}: RecurringExpenseFormDialogProps) {
    const [saving, setSaving] = useState(false);

    const mode = editing ? "edit" : "create";
    const upcoming = editing ? upcomingOpenCycles(editing.cycles, today) : [];
    const currencyImpact = editing ? currencyChangeImpact(editing.cycles, today) : undefined;

    async function handleSubmit({ values, applyToUpcoming, currencyChange }: RecurringExpenseFormSubmit) {
        try {
            setSaving(true);

            if (editing) {
                await service.update(editing.expense.id, formToFields(values), {
                    applyToOpenFromSequence:
                        applyToUpcoming && upcoming.length > 0
                            ? Math.min(...upcoming.map(cycle => cycle.occurrence.sequence))
                            : null,
                    currencyChange,
                });
                toast.success("Recurring expense updated.");
            } else {
                await service.create(formToInput(values));
                toast.success("Recurring expense created.");
            }

            await onSaved();
            onOpenChange(false);
        } catch (error) {
            console.error("Failed to save recurring expense:", error);
            toast.error(error instanceof Error ? error.message : "Failed to save the recurring expense.");
        } finally {
            setSaving(false);
        }
    }

    return (
        <Dialog
            open={open}
            onOpenChange={next => {
                if (!saving) {
                    onOpenChange(next);
                }
            }}
        >
            <DialogContent showCloseButton={!saving} className={DIALOG_CONTENT_CLASS}>
                <DialogHeader className="shrink-0 px-7 pb-4 pt-5">
                    <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">
                        {editing ? "Edit Recurring Expense" : "Add Recurring Expense"}
                    </DialogTitle>
                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        {editing
                            ? "Change the details of this expense. Recorded cycles keep their dates and amounts."
                            : "An expected payment that repeats - insurance, rent, subscriptions, fees. No transaction is created."}
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 overflow-y-auto border-t border-slate-100 px-7 py-5">
                    {open && (
                        <RecurringExpenseForm
                            // A fresh form every time the dialog opens.
                            key={editing?.expense.id ?? "new"}
                            mode={mode}
                            initialValues={
                                editing ? expenseToFormValues(editing.expense) : emptyRecurringExpenseForm(defaultCurrencyId)
                            }
                            currencies={currencies}
                            expense={editing?.expense}
                            upcomingOpenCycles={upcoming.length}
                            currencyImpact={currencyImpact}
                            saving={saving}
                            submitLabel={editing ? "Save Changes" : "Create Recurring Expense"}
                            onSubmit={handleSubmit}
                            onCancel={() => onOpenChange(false)}
                            onChangeSchedule={
                                editing && recurringExpenseActions(editing.expense).changeSchedule
                                    ? () => onChangeSchedule(editing)
                                    : undefined
                            }
                        />
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
