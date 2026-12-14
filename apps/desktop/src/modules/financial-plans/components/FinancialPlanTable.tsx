import { useState } from "react";
import { useDateFormatter } from "@/core/formatting";
import {
    Archive,
    ArchiveRestore,
    Eye,
    GripVertical,
    Layers,
    Pencil,
    ShieldAlert,
    Trash2,
    UserCheck,
} from "lucide-react";

import type { Currency } from "@/modules/currencies/types";
import type { FinancialPlan } from "../types";
import type { PlanCalcResult } from "../services";
import {
    getFinancialPlanSubcategoryLabel,
    getPlanPeriodTypeLabel,
    getPlanTypeLabel,
} from "../constants";
import {
    canRestorePlan,
    getPlanHeadlineActual,
    getPlanStatusClasses,
} from "../services";
import { usePlanRowReorder } from "./planRowReorder";

/** Manual drag-and-drop ordering of the rows of ONE order section. */
export interface PlanTableReorder {
    /** False shows the handles disabled, with `disabledReason` as their tooltip. */
    enabled: boolean;
    disabledReason?: string;
    /** Section name for screen readers, e.g. "Personal Financial Plans". */
    sectionLabel: string;
    /** The section's complete new order (every row of this table). */
    onReorder: (orderedIds: string[]) => void;
}

export interface FinancialPlanTableProps {
    plans: FinancialPlan[];
    currencies: Map<string, Currency>;
    /** Batched, list-level actuals (one getAllPlanActuals call). */
    actualsByPlanId?: ReadonlyMap<
        string,
        PlanCalcResult
    >;
    actualsLoading?: boolean;
    /** Plan ids that need attention (incomplete / integrity). */
    attentionPlanIds?: ReadonlySet<string>;
    onView: (plan: FinancialPlan) => void;
    onEdit: (plan: FinancialPlan) => void;
    onDelete: (plan: FinancialPlan) => void;
    onManageComponents: (plan: FinancialPlan) => void;
    onArchiveToggle: (plan: FinancialPlan) => void;
    /**
     * Shown for Unclassified / Needs Review plans only: opens the explicit
     * Assign Ownership dialog. Omit to hide the action.
     */
    onAssignOwnership?: (plan: FinancialPlan) => void;
    /** Adds a drag handle column. Omit for sections that are not ordered (Unclassified). */
    reorder?: PlanTableReorder;
}

function formatAmount(
    amount: number | null,
    currency?: Currency
) {
    if (amount === null || amount === undefined) {
        return "—";
    }

    return new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: currency?.code || "INR",
        maximumFractionDigits: 2,
    }).format(Number(amount));
}

export function FinancialPlanTable({
    plans,
    currencies,
    actualsByPlanId,
    actualsLoading = false,
    attentionPlanIds,
    onView,
    onEdit,
    onDelete,
    onManageComponents,
    onArchiveToggle,
    onAssignOwnership,
    reorder,
}: FinancialPlanTableProps) {
    const formatDate = useDateFormatter();
    const [announcement, setAnnouncement] = useState("");
    const planIds = plans.map(plan => plan.id);
    const reorderEnabled = Boolean(reorder?.enabled) && plans.length > 1;
    const rowReorder = usePlanRowReorder({
        ids: planIds,
        enabled: reorderEnabled,
        onReorder: (orderedIds, movedId, toIndex) => {
            const moved = plans.find(plan => plan.id === movedId);
            setAnnouncement(
                `${moved?.name ?? "Plan"} moved to position ${toIndex + 1} of ${orderedIds.length}.`
            );
            reorder?.onReorder(orderedIds);
        },
    });
    const handleTitle = !reorder
        ? ""
        : !reorder.enabled
          ? reorder.disabledReason ?? "Reordering is unavailable right now."
          : plans.length < 2
            ? "Only one plan in this section - nothing to reorder."
            : "Drag to reorder, or focus and use the arrow keys";
    return (
        <div className="overflow-x-auto">
            {reorder && (
                <div aria-live="polite" className="sr-only" data-testid="plan-reorder-announcement">
                    {announcement}
                </div>
            )}
            <table className="w-full text-left">
                <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/70">
                        {reorder && (
                            <th className="w-8 py-3 pl-3 pr-0">
                                <span className="sr-only">Order</span>
                            </th>
                        )}
                        <th className="px-5 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Plan
                        </th>
                        <th className="px-5 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Type
                        </th>
                        <th className="px-5 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Period
                        </th>
                        <th className="px-5 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Target
                        </th>
                        <th className="px-5 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Current
                        </th>
                        <th className="px-5 py-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Status
                        </th>
                        <th className="px-5 py-3 text-right text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Actions
                        </th>
                    </tr>
                </thead>

                <tbody ref={rowReorder.tbodyRef}>
                    {plans.map((plan, index) => {
                        const currency =
                            currencies.get(
                                plan.currencyId
                            );

                        const result =
                            actualsByPlanId?.get(
                                plan.id
                            );
                        const headline = result
                            ? getPlanHeadlineActual(
                                  result,
                                  currency
                              )
                            : null;
                        const needsAttention =
                            attentionPlanIds?.has(
                                plan.id
                            ) ?? false;

                        const dragging = rowReorder.dragId === plan.id;
                        const showLineBefore =
                            rowReorder.dragId !== null && rowReorder.insertion === index;
                        const showLineAfter =
                            rowReorder.dragId !== null &&
                            index === plans.length - 1 &&
                            rowReorder.insertion === plans.length;

                        return (
                            <tr
                                key={plan.id}
                                data-plan-row={plan.id}
                                data-dragging={dragging ? "true" : undefined}
                                className={`border-b border-slate-100 last:border-b-0 ${
                                    dragging ? "bg-blue-50/70 opacity-70" : ""
                                } ${
                                    showLineBefore
                                        ? "shadow-[inset_0_2px_0_0_#3b82f6]"
                                        : showLineAfter
                                          ? "shadow-[inset_0_-2px_0_0_#3b82f6]"
                                          : ""
                                }`}
                            >
                                {reorder && (
                                    <td className="w-8 py-4 pl-3 pr-0 align-middle">
                                        <button
                                            type="button"
                                            data-reorder-handle={plan.id}
                                            aria-disabled={!reorderEnabled}
                                            aria-label={`Reorder ${plan.name} in ${reorder.sectionLabel}, position ${index + 1} of ${plans.length}. Use the up and down arrow keys to move.`}
                                            title={handleTitle}
                                            onPointerDown={event => rowReorder.handlePointerDown(event, plan.id)}
                                            onPointerMove={rowReorder.handlePointerMove}
                                            onPointerUp={rowReorder.handlePointerUp}
                                            onPointerCancel={rowReorder.handlePointerCancel}
                                            onKeyDown={event => rowReorder.handleKeyDown(event, plan.id)}
                                            onClick={event => event.stopPropagation()}
                                            className={`inline-flex h-7 w-6 touch-none items-center justify-center rounded-md text-slate-400 outline-none focus-visible:ring-2 focus-visible:ring-blue-300 ${
                                                reorderEnabled
                                                    ? dragging
                                                        ? "cursor-grabbing text-blue-600"
                                                        : "cursor-grab hover:bg-slate-100 hover:text-slate-600"
                                                    : "cursor-not-allowed opacity-40"
                                            }`}
                                        >
                                            <GripVertical size={16} aria-hidden="true" />
                                        </button>
                                    </td>
                                )}
                                <td className="px-5 py-4">
                                    <div className="flex items-center gap-1.5 text-sm font-medium text-slate-900">
                                        {plan.name}
                                        {needsAttention && (
                                            <span
                                                title="This plan needs attention"
                                                className="inline-flex text-amber-600"
                                            >
                                                <ShieldAlert
                                                    size={
                                                        13
                                                    }
                                                />
                                            </span>
                                        )}
                                    </div>

                                    <div className="mt-1 text-xs text-slate-400">
                                        {currency?.code ||
                                            plan.currencyId}
                                    </div>
                                </td>

                                <td className="px-5 py-4 text-sm text-slate-600">
                                    <div>
                                        {getPlanTypeLabel(
                                            plan.planType
                                        )}
                                    </div>
                                    <div className="mt-1 text-xs text-slate-400">
                                        {getFinancialPlanSubcategoryLabel(
                                            plan.planCategory,
                                            plan.planSubcategory
                                        )}
                                    </div>
                                </td>

                                <td className="px-5 py-4 text-sm text-slate-600">
                                    <div>
                                        {formatDate(plan.startDate)}
                                        {plan.endDate
                                            ? ` → ${formatDate(plan.endDate)}`
                                            : ""}
                                    </div>
                                    <div className="mt-1 text-xs text-slate-400">
                                        {getPlanPeriodTypeLabel(
                                            plan.periodType
                                        )}
                                    </div>
                                </td>

                                <td className="px-5 py-4 text-sm font-medium text-slate-800">
                                    {formatAmount(
                                        plan.targetAmount,
                                        currency
                                    )}
                                </td>

                                <td className="px-5 py-4 text-sm text-slate-800">
                                    {headline ? (
                                        <>
                                            <div className="font-medium">
                                                {
                                                    headline.value
                                                }
                                            </div>
                                            <div className="mt-1 text-xs text-slate-400">
                                                {
                                                    headline.label
                                                }
                                            </div>
                                        </>
                                    ) : actualsLoading ? (
                                        <span className="text-xs text-slate-300">
                                            …
                                        </span>
                                    ) : (
                                        <>
                                            <div className="font-medium">
                                                {formatAmount(
                                                    0,
                                                    currency
                                                )}
                                            </div>
                                            <div className="mt-1 text-xs text-slate-400">
                                                Current position
                                            </div>
                                        </>
                                    )}
                                </td>

                                <td className="px-5 py-4">
                                    <span
                                        className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${getPlanStatusClasses(
                                            plan.status
                                        )}`}
                                    >
                                        {plan.status}
                                    </span>
                                </td>

                                <td className="px-5 py-4">
                                    <div className="flex justify-end gap-1">
                                        {onAssignOwnership && (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    onAssignOwnership(plan)
                                                }
                                                title="Assign Personal or Business ownership"
                                                aria-label={`Assign ownership for ${plan.name}`}
                                                className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 hover:text-slate-900"
                                            >
                                                <UserCheck size={14} />
                                                Assign
                                            </button>
                                        )}

                                        <button
                                            type="button"
                                            onClick={() =>
                                                onView(plan)
                                            }
                                            title="View financial plan"
                                            aria-label={`View ${plan.name}`}
                                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                                        >
                                            <Eye size={15} />
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() =>
                                                onManageComponents(plan)
                                            }
                                            title="Manage plan components"
                                            aria-label={`Manage components for ${plan.name}`}
                                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                                        >
                                            <Layers size={15} />
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() =>
                                                onEdit(plan)
                                            }
                                            title="Edit financial plan"
                                            aria-label={`Edit ${plan.name}`}
                                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                                        >
                                            <Pencil size={15} />
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() =>
                                                onArchiveToggle(plan)
                                            }
                                            title={
                                                canRestorePlan(plan)
                                                    ? "Restore financial plan"
                                                    : "Archive financial plan"
                                            }
                                            aria-label={
                                                canRestorePlan(plan)
                                                    ? `Restore ${plan.name}`
                                                    : `Archive ${plan.name}`
                                            }
                                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                                        >
                                            {canRestorePlan(plan) ? (
                                                <ArchiveRestore size={15} />
                                            ) : (
                                                <Archive size={15} />
                                            )}
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() =>
                                                onDelete(plan)
                                            }
                                            title="Delete financial plan"
                                            aria-label={`Delete ${plan.name}`}
                                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-red-200 bg-white text-red-600 transition-colors hover:bg-red-50"
                                        >
                                            <Trash2 size={15} />
                                        </button>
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
