import { useMemo, useState } from "react";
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
import { addDays, isIsoDate } from "../services/recurrence";
import { planResume, type RecurringExpenseListRow } from "../services/recurringExpenseView";

import {
    ERROR_CLASS,
    FIELD_CLASS,
    PRIMARY_BUTTON_CLASS,
    SECONDARY_BUTTON_CLASS,
    SMALL_DIALOG_CONTENT_CLASS,
} from "./formStyles";

export interface ResumeRecurringExpenseDialogProps {
    row: RecurringExpenseListRow | null;
    service: RecurringExpenseService;
    today: string;
    onOpenChange: (open: boolean) => void;
    onSaved: () => Promise<void> | void;
}

export function ResumeRecurringExpenseDialog({ row, service, today, onOpenChange, onSaved }: ResumeRecurringExpenseDialogProps) {
    const formatDate = useDateFormatter();
    const [saving, setSaving] = useState(false);
    const [mode, setMode] = useState<"ORIGINAL" | "DATE">("ORIGINAL");
    const [dueDate, setDueDate] = useState("");
    const [submitted, setSubmitted] = useState(false);

    const plan = useMemo(() => (row ? planResume(row.expense, row.cycles, today) : null), [row, today]);
    const earliest = plan?.lastKeptScheduledDate ? addDays(plan.lastKeptScheduledDate, 1) : null;

    const dateError =
        mode !== "DATE"
            ? null
            : !isIsoDate(dueDate)
              ? "Choose the next due date."
              : earliest && dueDate < earliest
                ? `Choose a date after ${formatDate(plan?.lastKeptScheduledDate)} - the last recorded cycle.`
                : null;
    const originalUnavailable = mode === "ORIGINAL" && plan?.nextDueDate === null;

    const close = (next: boolean) => {
        if (!saving) {
            onOpenChange(next);
            if (!next) {
                setMode("ORIGINAL");
                setDueDate("");
                setSubmitted(false);
            }
        }
    };

    async function handleResume() {
        if (!row) {
            return;
        }

        setSubmitted(true);

        if (dateError || originalUnavailable) {
            return;
        }

        try {
            setSaving(true);
            await service.resume(row.expense.id, mode === "DATE" ? { dueDate } : {});
            toast.success("Recurring expense resumed.");
            await onSaved();
            setSaving(false);
            close(false);
        } catch (error) {
            console.error("Failed to resume:", error);
            toast.error(error instanceof Error ? error.message : "Failed to resume the recurring expense.");
            setSaving(false);
        }
    }

    return (
        <Dialog open={row !== null} onOpenChange={close}>
            <DialogContent showCloseButton={!saving} className={SMALL_DIALOG_CONTENT_CLASS}>
                {row && plan && (
                    <>
                        <DialogHeader className="px-7 pb-4 pt-6">
                            <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">Resume Recurring Expense</DialogTitle>
                            <DialogDescription className="mt-1 text-sm leading-6 text-slate-500">
                                {row.expense.name} was paused
                                {row.expense.pausedAt ? ` on ${formatDate(row.expense.pausedAt)}` : ""}. Cycles that fell inside
                                the pause are not created.
                            </DialogDescription>
                        </DialogHeader>

                        <div className="space-y-3 border-t border-slate-100 px-7 py-5" role="radiogroup" aria-label="Next due date">
                            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 px-4 py-3">
                                <input
                                    type="radio"
                                    name="resume-mode"
                                    className="mt-1"
                                    checked={mode === "ORIGINAL"}
                                    onChange={() => setMode("ORIGINAL")}
                                    disabled={saving}
                                />
                                <span>
                                    <span className="block text-sm font-medium text-slate-800">Continue on the original schedule</span>
                                    <span className="block text-xs text-slate-500" data-testid="resume-next-due">
                                        {plan.nextDueDate
                                            ? `Next due ${formatDate(plan.nextDueDate)}`
                                            : "The schedule's end date has passed - choose a date instead."}
                                    </span>
                                </span>
                            </label>

                            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 px-4 py-3">
                                <input
                                    type="radio"
                                    name="resume-mode"
                                    className="mt-1"
                                    checked={mode === "DATE"}
                                    onChange={() => setMode("DATE")}
                                    disabled={saving}
                                />
                                <span className="flex-1">
                                    <span className="block text-sm font-medium text-slate-800">Start again from a new due date</span>
                                    <span className="block text-xs text-slate-500">Later cycles follow the same recurrence from it.</span>
                                    {mode === "DATE" && (
                                        <input
                                            type="date"
                                            aria-label="New next due date"
                                            value={dueDate}
                                            min={earliest ?? undefined}
                                            onChange={event => setDueDate(event.target.value)}
                                            disabled={saving}
                                            className={`${FIELD_CLASS} mt-2`}
                                        />
                                    )}
                                </span>
                            </label>

                            {submitted && (dateError || originalUnavailable) && (
                                <p className={ERROR_CLASS} role="alert">
                                    {dateError ?? "Choose a new due date to resume."}
                                </p>
                            )}
                        </div>

                        <div className="flex items-center justify-end gap-3 border-t border-slate-100 px-7 py-4">
                            <button type="button" onClick={() => close(false)} disabled={saving} className={SECONDARY_BUTTON_CLASS}>
                                Cancel
                            </button>
                            <button type="button" onClick={handleResume} disabled={saving} className={PRIMARY_BUTTON_CLASS} data-testid="resume-submit">
                                {saving ? "Resuming..." : "Resume"}
                            </button>
                        </div>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}
