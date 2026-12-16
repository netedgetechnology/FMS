import { useState } from "react";
import {
    Ban,
    Briefcase,
    CalendarClock,
    CircleCheck,
    Eye,
    MoreHorizontal,
    Pause,
    Pencil,
    Play,
    Trash2,
    User,
    type LucideIcon,
} from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useDateFormatter } from "@/core/formatting";

import {
    CYCLE_STATUS_CLASSES,
    CYCLE_STATUS_LABELS,
    dueCountdownLabel,
    FINANCE_TYPE_LABELS,
    RECURRING_EXPENSE_STATUS_CLASSES,
    RECURRING_EXPENSE_STATUS_LABELS,
    recurrenceLabel,
    recurringExpenseActions,
    type RecurringExpenseListRow,
} from "../services/recurringExpenseView";

import { ICON_BUTTON_CLASS } from "./formStyles";

export type RowAction = "VIEW" | "EDIT" | "PAUSE" | "RESUME" | "CHANGE_SCHEDULE" | "COMPLETE" | "DISCONTINUE" | "DELETE";

export interface RecurringExpenseTableProps {
    rows: readonly RecurringExpenseListRow[];
    today: string;
    formatAmount: (amount: number, currencyId: string) => string;
    categoryName: (id: string | null) => string | null;
    entityName: (id: string | null) => string | null;
    onAction: (action: RowAction, row: RecurringExpenseListRow) => void;
}

const HEAD = "px-5 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500";

function ActionButton({
    icon: Icon,
    label,
    onClick,
    danger,
    testId,
}: {
    icon: LucideIcon;
    label: string;
    onClick: () => void;
    danger?: boolean;
    testId: string;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            title={label}
            aria-label={label}
            data-action={testId}
            className={
                danger
                    ? "inline-flex h-8 w-8 items-center justify-center rounded-lg border border-red-200 bg-white text-red-600 transition-colors hover:bg-red-50"
                    : ICON_BUTTON_CLASS
            }
        >
            <Icon size={15} />
        </button>
    );
}

function MenuItem({
    icon: Icon,
    label,
    onClick,
    danger,
    testId,
}: {
    icon: LucideIcon;
    label: string;
    onClick: () => void;
    danger?: boolean;
    testId: string;
}) {
    return (
        <button
            type="button"
            role="menuitem"
            onClick={onClick}
            data-action={testId}
            className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                danger ? "text-red-600 hover:bg-red-50" : "text-slate-700 hover:bg-slate-50"
            }`}
        >
            <Icon size={15} className="shrink-0" />
            {label}
        </button>
    );
}

/** Change schedule, Complete, Discontinue and Delete - the less frequent actions. */
function MoreActions({ row, onAction }: { row: RecurringExpenseListRow; onAction: RecurringExpenseTableProps["onAction"] }) {
    const [open, setOpen] = useState(false);
    const actions = recurringExpenseActions(row.expense);
    const choose = (action: RowAction) => {
        setOpen(false);
        onAction(action, row);
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                aria-label={`More actions for ${row.expense.name}`}
                title="More actions"
                data-action="more"
                className={`${ICON_BUTTON_CLASS} aria-expanded:bg-slate-100`}
            >
                <MoreHorizontal size={15} />
            </PopoverTrigger>
            <PopoverContent align="end" role="menu" aria-label={`Actions for ${row.expense.name}`} className="w-56 border border-slate-200 bg-white p-1.5 shadow-lg">
                {actions.changeSchedule && (
                    <MenuItem icon={CalendarClock} label="Change schedule" testId="change-schedule" onClick={() => choose("CHANGE_SCHEDULE")} />
                )}
                {actions.complete && (
                    <MenuItem icon={CircleCheck} label="Mark completed" testId="complete" onClick={() => choose("COMPLETE")} />
                )}
                {actions.discontinue && (
                    <MenuItem icon={Ban} label="Discontinue" testId="discontinue" onClick={() => choose("DISCONTINUE")} />
                )}
                {(actions.changeSchedule || actions.complete || actions.discontinue) && <div className="my-1 border-t border-slate-100" />}
                <MenuItem icon={Trash2} label="Delete" testId="delete" danger onClick={() => choose("DELETE")} />
            </PopoverContent>
        </Popover>
    );
}

export function RecurringExpenseTable({ rows, today, formatAmount, categoryName, entityName, onAction }: RecurringExpenseTableProps) {
    const formatDate = useDateFormatter();

    return (
        <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white" data-testid="recurring-expense-table">
            <table className="w-full min-w-[920px] text-left">
                <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/70">
                        <th className={HEAD}>Expense</th>
                        <th className={HEAD}>Ownership</th>
                        <th className={`${HEAD} text-right`}>Amount</th>
                        <th className={HEAD}>Next due</th>
                        <th className={HEAD}>Payment</th>
                        <th className={HEAD}>Status</th>
                        <th className={`${HEAD} text-right`}>Actions</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map(row => {
                        const { expense, summary } = row;
                        const actions = recurringExpenseActions(expense);
                        const name = expense.name;
                        const category = categoryName(expense.categoryId);
                        const subcategory = categoryName(expense.subcategoryId);
                        const overdue = summary.overdue.length;
                        const current = summary.nextDue;

                        return (
                            <tr key={expense.id} data-expense-id={expense.id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50/50">
                                <td className="max-w-[240px] px-5 py-4">
                                    <button
                                        type="button"
                                        onClick={() => onAction("VIEW", row)}
                                        className="block max-w-full truncate text-left text-sm font-semibold text-slate-900 hover:underline"
                                    >
                                        {name}
                                    </button>
                                    <p className="truncate text-xs text-slate-500">
                                        {[category, subcategory].filter(Boolean).join(" › ") || expense.description || "No category"}
                                    </p>
                                </td>

                                <td className="px-5 py-4">
                                    <span
                                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${
                                            expense.financeType === "PERSONAL" ? "bg-blue-50 text-blue-700" : "bg-violet-50 text-violet-700"
                                        }`}
                                    >
                                        {expense.financeType === "PERSONAL" ? <User size={12} /> : <Briefcase size={12} />}
                                        {FINANCE_TYPE_LABELS[expense.financeType]}
                                    </span>
                                    {expense.financeType === "BUSINESS" && (
                                        <p className="mt-1 max-w-[180px] truncate text-xs text-slate-500">
                                            {entityName(expense.businessEntityId) ?? "Unknown entity"}
                                        </p>
                                    )}
                                </td>

                                <td className="whitespace-nowrap px-5 py-4 text-right">
                                    <span className="block text-sm font-medium text-slate-900">
                                        {formatAmount(expense.expectedAmount, expense.currencyId)}
                                    </span>
                                    <span className="block text-xs text-slate-500">{recurrenceLabel(expense)}</span>
                                </td>

                                <td className="whitespace-nowrap px-5 py-4 text-sm">
                                    {expense.status === "PAUSED" ? (
                                        <span className="text-slate-500">
                                            Paused{expense.pausedAt ? ` since ${formatDate(expense.pausedAt)}` : ""}
                                        </span>
                                    ) : current ? (
                                        <>
                                            <span className="text-slate-800">{formatDate(current.occurrence.dueDate)}</span>
                                            <span className="block text-xs text-slate-500">
                                                {dueCountdownLabel(current.occurrence.dueDate, today)}
                                            </span>
                                        </>
                                    ) : (
                                        <span className="text-slate-400">—</span>
                                    )}
                                </td>

                                <td className="px-5 py-4">
                                    {overdue > 0 ? (
                                        <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${CYCLE_STATUS_CLASSES.OVERDUE}`} data-testid="overdue-badge">
                                            {overdue} overdue
                                        </span>
                                    ) : current ? (
                                        <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${CYCLE_STATUS_CLASSES[current.payment.status]}`}>
                                            {CYCLE_STATUS_LABELS[current.payment.status]}
                                        </span>
                                    ) : (
                                        <span className="text-sm text-slate-400">—</span>
                                    )}
                                    {overdue > 0 && (
                                        <p className="mt-1 text-xs text-red-600">
                                            {[...summary.overdueRemainingByCurrency]
                                                .map(([currencyId, amount]) => formatAmount(amount, currencyId))
                                                .join(" + ")}{" "}
                                            due
                                        </p>
                                    )}
                                </td>

                                <td className="px-5 py-4">
                                    <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${RECURRING_EXPENSE_STATUS_CLASSES[expense.status]}`}>
                                        {RECURRING_EXPENSE_STATUS_LABELS[expense.status]}
                                    </span>
                                </td>

                                <td className="px-5 py-4">
                                    <div className="flex justify-end gap-1">
                                        <ActionButton icon={Eye} label={`View ${name}`} testId="view" onClick={() => onAction("VIEW", row)} />
                                        <ActionButton icon={Pencil} label={`Edit ${name}`} testId="edit" onClick={() => onAction("EDIT", row)} />
                                        {actions.pause && (
                                            <ActionButton icon={Pause} label={`Pause ${name}`} testId="pause" onClick={() => onAction("PAUSE", row)} />
                                        )}
                                        {actions.resume && (
                                            <ActionButton icon={Play} label={`Resume ${name}`} testId="resume" onClick={() => onAction("RESUME", row)} />
                                        )}
                                        <MoreActions row={row} onAction={onAction} />
                                    </div>
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}
