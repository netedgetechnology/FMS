import { useMoneyFormatter, useDateFormatter } from "@/core/formatting";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";

import {
    currentBudgetValues,
    liveVersionsOf,
    localToday,
} from "../services/budgetVersions";
import type { Budget } from "../types";

import { BudgetHistoryPanel } from "./BudgetHistoryPanel";

export interface ViewBudgetDialogProps {
    budget: Budget | null;
    currencyCode?: string;
    categoryName?: string;
    businessEntityName?: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** Phase B1: reload budgets after an undo or drift resolution. */
    onChanged?: () => Promise<void> | void;
}

function formatPeriod(
    periodType: Budget["periodType"]
) {
    switch (periodType) {
        case "MONTHLY":
            return "Monthly";
        case "QUARTERLY":
            return "Quarterly";
        case "YEARLY":
            return "Yearly";
        case "CUSTOM":
            return "Custom";
        default:
            return periodType;
    }
}

function Detail({
    label,
    value,
}: {
    label: string;
    value: string;
}) {
    return (
        <div className="space-y-1">
            <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">
                {label}
            </div>

            <div className="text-sm text-slate-800">
                {value || "—"}
            </div>
        </div>
    );
}

export function ViewBudgetDialog({
    budget,
    currencyCode,
    categoryName,
    businessEntityName,
    open,
    onOpenChange,
    onChanged,
}: ViewBudgetDialogProps) {
    const formatMoney = useMoneyFormatter();
    const formatDate = useDateFormatter();

    if (!budget) {
        return null;
    }

    // Phase B1: the values in force today.
    const current = currentBudgetValues(budget, localToday());

    return (
        <Dialog
            open={open}
            onOpenChange={onOpenChange}
        >
            <DialogContent
                showCloseButton
                className="
                    flex
                    w-[680px]
                    max-w-[calc(100vw-48px)]
                    max-h-[calc(100vh-48px)]
                    flex-col
                    gap-0
                    overflow-hidden
                    rounded-[28px]
                    border border-slate-100
                    bg-white
                    p-0
                    shadow-lg
                "
            >
                <DialogHeader className="px-7 pb-5 pt-6">
                    <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">
                        Budget Details
                    </DialogTitle>

                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        View budget information.
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 overflow-y-auto border-t border-slate-100 px-7 py-6">
                    <div className="grid grid-cols-2 gap-x-8 gap-y-6">
                        <Detail
                            label="Budget Name"
                            value={budget.name}
                        />

                        <Detail
                            label="Status"
                            value={
                                budget.isActive
                                    ? "Active"
                                    : "Inactive"
                            }
                        />

                        <Detail
                            label="Category"
                            value={
                                categoryName ||
                                "All Categories"
                            }
                        />

                        {budget.categoryId ? (
                            <Detail
                                label="Subcategories"
                                value={
                                    current.includeChildCategories
                                        ? "Included"
                                        : "Not included"
                                }
                            />
                        ) : null}

                        <Detail
                            label="Business Entity"
                            value={
                                businessEntityName ||
                                "Personal Finance"
                            }
                        />

                        <Detail
                            label="Budget Amount"
                            value={formatMoney(current.amount)}
                        />

                        <Detail
                            label="Period"
                            value={formatPeriod(
                                budget.periodType
                            )}
                        />

                        <Detail
                            label="Currency"
                            value={
                                currencyCode ||
                                budget.currencyId
                            }
                        />

                        <Detail
                            label={
                                liveVersionsOf(budget).length > 1
                                    ? "Current Alert Threshold"
                                    : "Alert Threshold"
                            }
                            value={`${current.alertThreshold}%`}
                        />

                        <Detail
                            label="Start Date"
                            value={formatDate(
                                budget.startDate
                            )}
                        />

                        <Detail
                            label="End Date"
                            value={formatDate(
                                budget.endDate
                            )}
                        />

                        <Detail
                            label="Created"
                            value={
                                budget.createdAt || "—"
                            }
                        />

                        <Detail
                            label="Updated"
                            value={
                                budget.updatedAt || "—"
                            }
                        />
                    </div>

                    {/* Phase B1: only once budget history exists. */}
                    {budget.history && (
                        <div className="mt-6 border-t border-slate-100 pt-5">
                            <div className="mb-3 text-sm font-semibold text-slate-800">
                                Version History
                            </div>
                            <BudgetHistoryPanel
                                budget={budget}
                                onChanged={onChanged}
                            />
                        </div>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
