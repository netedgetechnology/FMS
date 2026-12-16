import { useState } from "react";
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
import type { RecurringExpenseListRow } from "../services/recurringExpenseView";

import {
    DANGER_BUTTON_CLASS,
    PRIMARY_BUTTON_CLASS,
    SECONDARY_BUTTON_CLASS,
    SMALL_DIALOG_CONTENT_CLASS,
} from "./formStyles";

export type RecurringExpenseAction = "PAUSE" | "COMPLETE" | "DISCONTINUE" | "DELETE";

export interface PendingAction {
    action: RecurringExpenseAction;
    row: RecurringExpenseListRow;
}

const COPY: Record<
    RecurringExpenseAction,
    { title: string; confirm: string; busy: string; done: string; danger: boolean }
> = {
    PAUSE: { title: "Pause Recurring Expense", confirm: "Pause", busy: "Pausing...", done: "Recurring expense paused.", danger: false },
    COMPLETE: { title: "Mark as Completed", confirm: "Mark Completed", busy: "Saving...", done: "Recurring expense completed.", danger: false },
    DISCONTINUE: { title: "Discontinue Recurring Expense", confirm: "Discontinue", busy: "Saving...", done: "Recurring expense discontinued.", danger: true },
    DELETE: { title: "Delete Recurring Expense", confirm: "Delete", busy: "Deleting...", done: "Recurring expense deleted.", danger: true },
};

/** What each action does - every one keeps recorded cycles and never touches a transaction. */
export function actionExplanation(action: RecurringExpenseAction, futureOpenCycles: number, overdueCycles: number): string[] {
    const keptHistory = "Past cycles, overdue cycles and payment history are kept.";
    const future =
        futureOpenCycles === 0
            ? "There are no unpaid cycles after today to close."
            : `${futureOpenCycles} unpaid ${futureOpenCycles === 1 ? "cycle" : "cycles"} due after today will be closed and kept in history as Replaced.`;

    switch (action) {
        case "PAUSE":
            return [
                "No new cycles are created while it is paused.",
                "Cycles already recorded stay as they are. You choose how to restart when you resume.",
            ];
        case "COMPLETE":
            return ["Use this when the obligation finished as planned.", future, keptHistory];
        case "DISCONTINUE":
            return ["Use this when you stopped or cancelled it before its end.", future, keptHistory];
        case "DELETE":
            return [
                "The expense and its cycles are removed from your lists. No transaction is changed or deleted.",
                overdueCycles > 0
                    ? `It still has ${overdueCycles} overdue ${overdueCycles === 1 ? "cycle" : "cycles"} - consider Discontinue to keep it visible.`
                    : "Not possible while payments are linked to it - Discontinue it instead.",
            ];
    }
}

export interface RecurringExpenseActionDialogProps {
    pending: PendingAction | null;
    service: RecurringExpenseService;
    today: string;
    onOpenChange: (open: boolean) => void;
    onDone: () => Promise<void> | void;
}

export function RecurringExpenseActionDialog({ pending, service, today, onOpenChange, onDone }: RecurringExpenseActionDialogProps) {
    const formatDate = useDateFormatter();
    const [saving, setSaving] = useState(false);

    const copy = pending ? COPY[pending.action] : null;
    const futureOpen = pending
        ? pending.row.cycles.filter(
              cycle =>
                  cycle.occurrence.resolution === null &&
                  cycle.occurrence.dueDate > today &&
                  cycle.payment.status !== "PAID" &&
                  !cycle.links.some(link => link.unlinkedAt === null)
          ).length
        : 0;

    async function handleConfirm() {
        if (!pending || !copy) {
            return;
        }

        try {
            setSaving(true);
            const id = pending.row.expense.id;

            switch (pending.action) {
                case "PAUSE":
                    await service.pause(id);
                    break;
                case "COMPLETE":
                    await service.complete(id);
                    break;
                case "DISCONTINUE":
                    await service.discontinue(id);
                    break;
                case "DELETE":
                    await service.delete(id);
                    break;
            }

            toast.success(copy.done);
            await onDone();
            setSaving(false);
            onOpenChange(false);
        } catch (error) {
            console.error(`Failed to ${pending.action.toLowerCase()}:`, error);
            toast.error(error instanceof Error ? error.message : "The change could not be saved.");
            setSaving(false);
        }
    }

    return (
        <Dialog
            open={pending !== null}
            onOpenChange={next => {
                if (!saving) {
                    onOpenChange(next);
                }
            }}
        >
            <DialogContent showCloseButton={!saving} className={SMALL_DIALOG_CONTENT_CLASS}>
                {pending && copy && (
                    <>
                        <DialogHeader className="px-7 pb-4 pt-6">
                            <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">{copy.title}</DialogTitle>
                            <DialogDescription className="mt-1 text-sm leading-6 text-slate-500">
                                {pending.row.expense.name}
                            </DialogDescription>
                        </DialogHeader>

                        <div className="border-t border-slate-100 px-7 py-5" data-testid="action-explanation">
                            <ul className="space-y-2 text-sm text-slate-600">
                                {actionExplanation(pending.action, futureOpen, pending.row.summary.overdue.length).map(line => (
                                    <li key={line} className="flex gap-2">
                                        <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-400" />
                                        <span>{line}</span>
                                    </li>
                                ))}
                            </ul>
                            {pending.action === "PAUSE" && pending.row.summary.nextDue && (
                                <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
                                    The cycle due {formatDate(pending.row.summary.nextDue.occurrence.dueDate)} is already recorded
                                    and stays.
                                </p>
                            )}
                        </div>

                        <div className="flex items-center justify-end gap-3 border-t border-slate-100 px-7 py-4">
                            <button type="button" onClick={() => onOpenChange(false)} disabled={saving} className={SECONDARY_BUTTON_CLASS}>
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={handleConfirm}
                                disabled={saving}
                                className={copy.danger ? DANGER_BUTTON_CLASS : PRIMARY_BUTTON_CLASS}
                                data-testid="action-confirm"
                            >
                                {saving ? copy.busy : copy.confirm}
                            </button>
                        </div>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}
