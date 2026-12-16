import { useState, type ReactNode } from "react";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { useDateFormatter } from "@/core/formatting";

import {
    CYCLE_STATUS_CLASSES,
    CYCLE_STATUS_LABELS,
    dueCountdownLabel,
    FINANCE_TYPE_LABELS,
    historyCycles,
    RECURRING_EXPENSE_STATUS_CLASSES,
    RECURRING_EXPENSE_STATUS_LABELS,
    recurrenceLabel,
    type RecurringExpenseListRow,
} from "../services/recurringExpenseView";

import { DIALOG_CONTENT_CLASS, SECONDARY_BUTTON_CLASS } from "./formStyles";

export interface RecurringExpenseDetailsDialogProps {
    row: RecurringExpenseListRow | null;
    today: string;
    formatAmount: (amount: number, currencyId: string) => string;
    names: {
        category: (id: string | null) => string | null;
        entity: (id: string | null) => string | null;
        account: (id: string | null) => string | null;
    };
    onOpenChange: (open: boolean) => void;
    /** Opens the payments (linked transactions) of one cycle. */
    onOpenPayments: (occurrenceId: string) => void;
}

function Info({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div>
            <dt className="text-xs text-slate-500">{label}</dt>
            <dd className="mt-0.5 text-sm text-slate-800">{children}</dd>
        </div>
    );
}

export function RecurringExpenseDetailsDialog({ row, today, formatAmount, names, onOpenChange, onOpenPayments }: RecurringExpenseDetailsDialogProps) {
    const formatDate = useDateFormatter();
    const [showReplaced, setShowReplaced] = useState(false);

    const close = (next: boolean) => {
        onOpenChange(next);
        if (!next) {
            setShowReplaced(false);
        }
    };

    return (
        <Dialog open={row !== null} onOpenChange={close}>
            <DialogContent className={`${DIALOG_CONTENT_CLASS} w-[920px]`}>
                {row && (
                    <>
                        <DialogHeader className="shrink-0 px-7 pb-4 pt-5">
                            <div className="flex flex-wrap items-center gap-2 pr-8">
                                <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">{row.expense.name}</DialogTitle>
                                <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${RECURRING_EXPENSE_STATUS_CLASSES[row.expense.status]}`}>
                                    {RECURRING_EXPENSE_STATUS_LABELS[row.expense.status]}
                                </span>
                            </div>
                            <DialogDescription className="mt-1 text-sm text-slate-500">
                                {row.expense.description || `${recurrenceLabel(row.expense)} recurring expense`}
                            </DialogDescription>
                        </DialogHeader>

                        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto border-t border-slate-100 px-7 py-5">
                            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3" data-testid="re-details-info">
                                <Info label="Expected amount">{formatAmount(row.expense.expectedAmount, row.expense.currencyId)}</Info>
                                <Info label="Recurrence">{recurrenceLabel(row.expense)}</Info>
                                <Info label="Ownership">
                                    {FINANCE_TYPE_LABELS[row.expense.financeType]}
                                    {row.expense.financeType === "BUSINESS" && ` · ${names.entity(row.expense.businessEntityId) ?? "Unknown entity"}`}
                                </Info>
                                <Info label="First due date">{formatDate(row.expense.firstDueDate)}</Info>
                                <Info label="End date">{row.expense.endDate ? formatDate(row.expense.endDate) : "No end date"}</Info>
                                <Info label="Next due">
                                    {row.summary.nextDue
                                        ? `${formatDate(row.summary.nextDue.occurrence.dueDate)} (${dueCountdownLabel(row.summary.nextDue.occurrence.dueDate, today)})`
                                        : "—"}
                                </Info>
                                <Info label="Category">
                                    {names.category(row.expense.categoryId) ?? "—"}
                                    {row.expense.subcategoryId && ` › ${names.category(row.expense.subcategoryId) ?? "Unknown"}`}
                                </Info>
                                <Info label="Payment account">{names.account(row.expense.paymentAccountId) ?? "—"}</Info>
                                <Info label="Reminder">
                                    {row.expense.reminderEnabled && row.expense.reminderDaysBefore
                                        ? `${row.expense.reminderDaysBefore} ${row.expense.reminderDaysBefore === 1 ? "day" : "days"} before`
                                        : "Off"}
                                </Info>
                                {row.expense.status === "PAUSED" && row.expense.pausedAt && (
                                    <Info label="Paused since">{formatDate(row.expense.pausedAt)}</Info>
                                )}
                                {row.expense.notes && (
                                    <div className="col-span-2 sm:col-span-3">
                                        <Info label="Notes">
                                            <span className="whitespace-pre-wrap">{row.expense.notes}</span>
                                        </Info>
                                    </div>
                                )}
                            </dl>

                            <section aria-labelledby="re-history-heading" data-testid="re-cycle-history">
                                <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
                                    <div>
                                        <h3 id="re-history-heading" className="text-base font-semibold text-slate-900">Cycle history</h3>
                                        <p className="text-xs text-slate-500">
                                            {row.summary.cycleCount} {row.summary.cycleCount === 1 ? "cycle" : "cycles"} · {row.summary.paidCount} paid ·{" "}
                                            {row.summary.overdue.length} overdue. Paid amounts come from linked transactions.
                                        </p>
                                    </div>
                                    {row.summary.replacedCount > 0 && (
                                        <label className="flex items-center gap-2 text-xs text-slate-600">
                                            <input
                                                type="checkbox"
                                                className="h-4 w-4 rounded border-slate-300"
                                                checked={showReplaced}
                                                onChange={event => setShowReplaced(event.target.checked)}
                                                data-testid="re-show-replaced"
                                            />
                                            Show {row.summary.replacedCount} replaced {row.summary.replacedCount === 1 ? "cycle" : "cycles"}
                                        </label>
                                    )}
                                </div>

                                <div className="overflow-x-auto rounded-xl border border-slate-200">
                                    <table className="w-full min-w-[720px] text-left">
                                        <thead>
                                            <tr className="border-b border-slate-100 bg-slate-50/70">
                                                {["#", "Due date", "Expected", "Paid", "Remaining", "Status", "Payments"].map(heading => (
                                                    <th key={heading} className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                                                        {heading}
                                                    </th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {historyCycles(row.cycles, showReplaced).map(cycle => {
                                                const { occurrence, payment } = cycle;
                                                const moved = occurrence.dueDate !== occurrence.scheduledDueDate;
                                                const replaced = occurrence.resolution === "SUPERSEDED";

                                                return (
                                                    <tr
                                                        key={occurrence.id}
                                                        data-cycle-sequence={occurrence.sequence}
                                                        data-cycle-status={payment.status}
                                                        className={`border-b border-slate-100 last:border-0 ${replaced ? "text-slate-400" : ""}`}
                                                    >
                                                        <td className="px-4 py-2.5 text-sm text-slate-500">{occurrence.sequence}</td>
                                                        <td className="px-4 py-2.5 text-sm">
                                                            <span className={replaced ? "line-through" : "text-slate-800"}>{formatDate(occurrence.dueDate)}</span>
                                                            {moved && (
                                                                <span className="block text-xs text-slate-400">Scheduled {formatDate(occurrence.scheduledDueDate)}</span>
                                                            )}
                                                        </td>
                                                        <td className="px-4 py-2.5 text-sm">{formatAmount(occurrence.expectedAmount, occurrence.currencyId)}</td>
                                                        <td className="px-4 py-2.5 text-sm">
                                                            {formatAmount(payment.paidAmount, occurrence.currencyId)}
                                                            {payment.pendingAmount > 0 && (
                                                                <span className="block text-xs text-amber-600">
                                                                    +{formatAmount(payment.pendingAmount, occurrence.currencyId)} pending
                                                                </span>
                                                            )}
                                                        </td>
                                                        <td className="px-4 py-2.5 text-sm">
                                                            {payment.overpaidAmount > 0 ? (
                                                                <span className="text-blue-600">
                                                                    {formatAmount(payment.overpaidAmount, occurrence.currencyId)} over
                                                                </span>
                                                            ) : (
                                                                formatAmount(payment.remainingAmount, occurrence.currencyId)
                                                            )}
                                                        </td>
                                                        <td className="px-4 py-2.5">
                                                            <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${CYCLE_STATUS_CLASSES[payment.status]}`}>
                                                                {CYCLE_STATUS_LABELS[payment.status]}
                                                            </span>
                                                        </td>
                                                        <td className="px-4 py-2.5">
                                                            {(() => {
                                                                const live = cycle.links.filter(link => link.unlinkedAt === null).length;
                                                                const unlinked = cycle.links.length - live;
                                                                if (replaced && cycle.links.length === 0) {
                                                                    return <span className="text-xs text-slate-400">—</span>;
                                                                }
                                                                return (
                                                                    <button
                                                                        type="button"
                                                                        className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                                                                        onClick={() => onOpenPayments(occurrence.id)}
                                                                        data-testid="re-cycle-payments"
                                                                    >
                                                                        {live > 0 ? `${live} linked` : unlinked > 0 && replaced ? "History" : occurrence.resolution === null ? "Link payment" : "View"}
                                                                    </button>
                                                                );
                                                            })()}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                    {row.cycles.length === 0 && (
                                        <p className="px-4 py-6 text-center text-sm text-slate-500">No cycles recorded yet.</p>
                                    )}
                                </div>
                            </section>
                        </div>

                        <div className="flex justify-end border-t border-slate-100 px-7 py-4">
                            <button type="button" onClick={() => close(false)} className={SECONDARY_BUTTON_CLASS}>
                                Close
                            </button>
                        </div>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}
