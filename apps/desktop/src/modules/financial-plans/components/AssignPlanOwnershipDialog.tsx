import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Briefcase, Info, User } from "lucide-react";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { useDateFormatter, useMoneyFormatter } from "@/core/formatting";
import { useBusinessEntities } from "@/modules/business-entities/hooks";
import type { Currency } from "@/modules/currencies/types";

import {
    PLAN_FINANCE_TYPES,
    PLAN_FINANCE_TYPE_DESCRIPTIONS,
    PLAN_FINANCE_TYPE_LABELS,
    getPlanTypeLabel,
} from "../constants";
import { PlanOwnershipHintRepository } from "../repositories/PlanOwnershipHintRepository";
import {
    FinancialPlanService,
    describePlanOwnershipHints,
    type PlanOwnershipHint,
} from "../services";
import type { FinancialPlan, PlanFinanceType } from "../types";

import {
    businessEntityAfterFinanceTypeChange,
    planBusinessEntityOptions,
} from "./planOwnershipForm";

export interface AssignPlanOwnershipDialogProps {
    plan: FinancialPlan | null;
    currency?: Currency;
    linkedGoalName?: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSuccess?: () => Promise<void> | void;
}

const FIELD_CLASS =
    "h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50";

/**
 * Explicit ownership assignment for an Unclassified / Needs Review plan.
 * Nothing is preselected; the hints are informational only. Saving writes
 * Finance Type + Business Entity and nothing else.
 */
export function AssignPlanOwnershipDialog({
    plan,
    currency,
    linkedGoalName,
    open,
    onOpenChange,
    onSuccess,
}: AssignPlanOwnershipDialogProps) {
    const formatMoney = useMoneyFormatter();
    const formatDate = useDateFormatter();
    const { businessEntities, loading: entitiesLoading } = useBusinessEntities();

    const [financeType, setFinanceType] = useState<PlanFinanceType | "">("");
    const [entityId, setEntityId] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [hints, setHints] = useState<PlanOwnershipHint[] | null>(null);

    // Fresh, empty choice every time the dialog opens for a plan.
    useEffect(() => {
        if (!open || !plan) return;
        setFinanceType("");
        setEntityId("");
        setError(null);
        setHints(null);

        let cancelled = false;
        new PlanOwnershipHintRepository()
            .listForPlan(plan.id)
            .then(rows => {
                if (!cancelled) setHints(describePlanOwnershipHints(rows));
            })
            .catch(loadError => {
                console.error("Failed to load ownership hints:", loadError);
                if (!cancelled) setHints([]);
            });
        return () => {
            cancelled = true;
        };
    }, [open, plan]);

    const entityOptions = useMemo(
        () => planBusinessEntityOptions(businessEntities, plan?.businessEntityId),
        [businessEntities, plan?.businessEntityId]
    );

    if (!plan) {
        return null;
    }

    const choose = (next: PlanFinanceType) => {
        setEntityId(current => businessEntityAfterFinanceTypeChange(financeType, next, current));
        setFinanceType(next);
        setError(null);
    };

    async function save() {
        if (!plan) return;
        if (financeType === "") {
            setError("Choose Personal or Business.");
            return;
        }
        if (financeType === "BUSINESS" && !entityId) {
            setError("Select the Business Entity that owns this plan.");
            return;
        }

        try {
            setSaving(true);
            await new FinancialPlanService().setOwnership(plan.id, {
                financeType,
                businessEntityId: financeType === "BUSINESS" ? entityId : null,
            });
            await onSuccess?.();
            toast.success("Plan ownership assigned.");
            onOpenChange(false);
        } catch (saveError) {
            console.error("Failed to assign plan ownership:", saveError);
            const message = saveError instanceof Error ? saveError.message : "Failed to assign plan ownership.";
            setError(message);
            toast.error(message);
        } finally {
            setSaving(false);
        }
    }

    return (
        <Dialog
            open={open}
            onOpenChange={next => {
                if (!saving) onOpenChange(next);
            }}
        >
            <DialogContent
                showCloseButton={!saving}
                className="flex w-[640px] max-w-[calc(100vw-48px)] max-h-[calc(100vh-48px)] flex-col gap-0 overflow-hidden rounded-[28px] border border-slate-100 bg-white p-0 shadow-lg"
                data-testid="assign-ownership-dialog"
            >
                <DialogHeader className="shrink-0 px-7 pb-4 pt-5">
                    <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">
                        Assign Ownership
                    </DialogTitle>
                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        Choose whether this plan is Personal or owned by a Business Entity. Only the plan&apos;s
                        ownership changes; its target, dates, components, linked goal and actuals stay as they are.
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 space-y-5 overflow-y-auto border-t border-slate-100 px-7 py-5">
                    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border border-slate-100 bg-slate-50/60 p-4 text-sm">
                        <div className="col-span-2">
                            <dt className="text-xs text-slate-500">Plan</dt>
                            <dd className="font-medium text-slate-900">{plan.name}</dd>
                        </div>
                        <div>
                            <dt className="text-xs text-slate-500">Type</dt>
                            <dd className="text-slate-800">{getPlanTypeLabel(plan.planType)}</dd>
                        </div>
                        <div>
                            <dt className="text-xs text-slate-500">Target</dt>
                            <dd className="text-slate-800">
                                {plan.targetAmount === null
                                    ? "—"
                                    : formatMoney(Number(plan.targetAmount), currency?.code ?? plan.currencyId)}
                            </dd>
                        </div>
                        <div>
                            <dt className="text-xs text-slate-500">Start</dt>
                            <dd className="text-slate-800">{formatDate(plan.startDate)}</dd>
                        </div>
                        <div>
                            <dt className="text-xs text-slate-500">Linked Goal</dt>
                            <dd className="text-slate-800">{plan.goalId ? linkedGoalName ?? "Linked goal" : "—"}</dd>
                        </div>
                    </dl>

                    <div className="space-y-2">
                        <p id="assign-finance-type-label" className="text-sm font-medium text-slate-700">
                            Finance Type <span className="text-red-500">*</span>
                        </p>
                        <div
                            role="radiogroup"
                            aria-labelledby="assign-finance-type-label"
                            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                        >
                            {PLAN_FINANCE_TYPES.map(type => {
                                const selected = financeType === type;
                                const Icon = type === "PERSONAL" ? User : Briefcase;
                                const accent =
                                    type === "PERSONAL"
                                        ? selected
                                            ? "border-blue-500 bg-blue-50/60 ring-1 ring-blue-500"
                                            : "hover:border-blue-300"
                                        : selected
                                          ? "border-violet-500 bg-violet-50/60 ring-1 ring-violet-500"
                                          : "hover:border-violet-300";
                                return (
                                    <button
                                        key={type}
                                        type="button"
                                        role="radio"
                                        aria-checked={selected}
                                        data-finance-type={type}
                                        disabled={saving}
                                        onClick={() => choose(type)}
                                        className={`flex items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-slate-300 focus-visible:ring-offset-1 disabled:opacity-50 ${accent}`}
                                    >
                                        <span
                                            className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                                                type === "PERSONAL"
                                                    ? "bg-blue-100 text-blue-700"
                                                    : "bg-violet-100 text-violet-700"
                                            }`}
                                        >
                                            <Icon size={16} />
                                        </span>
                                        <span>
                                            <span className="block text-sm font-medium text-slate-800">
                                                {PLAN_FINANCE_TYPE_LABELS[type]}
                                            </span>
                                            <span className="block text-xs text-slate-500">
                                                {PLAN_FINANCE_TYPE_DESCRIPTIONS[type]}
                                            </span>
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>

                    {financeType === "BUSINESS" && (
                        <div className="space-y-2">
                            <label htmlFor="assign-business-entity" className="text-sm font-medium text-slate-700">
                                Business Entity <span className="text-red-500">*</span>
                            </label>
                            <select
                                id="assign-business-entity"
                                value={entityId}
                                onChange={event => {
                                    setEntityId(event.target.value);
                                    setError(null);
                                }}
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
                        </div>
                    )}

                    <div className="rounded-xl border border-slate-200 bg-white p-4" data-testid="ownership-hints">
                        <div className="flex items-center gap-2 text-sm font-medium text-slate-700">
                            <Info size={15} className="text-slate-400" />
                            Hints (not used to classify)
                        </div>
                        {hints === null ? (
                            <p className="mt-2 text-xs text-slate-400">Loading hints...</p>
                        ) : hints.length === 0 ? (
                            <p className="mt-2 text-xs text-slate-500">
                                This plan isn&apos;t connected to any account, category, loan or investment with a
                                known owner.
                            </p>
                        ) : (
                            <ul className="mt-2 space-y-1.5 text-xs text-slate-600">
                                {hints.map(hint => (
                                    <li key={hint.key} className="flex gap-2">
                                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-slate-400" />
                                        <span>{hint.text}</span>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <p className="mt-3 text-xs text-slate-400">
                            Nothing is selected for you. You decide the plan&apos;s ownership.
                        </p>
                    </div>

                    {error && <p className="text-xs text-red-500">{error}</p>}
                </div>

                <div className="flex shrink-0 items-center justify-end gap-3 border-t border-slate-100 px-7 py-4">
                    <button
                        type="button"
                        onClick={() => onOpenChange(false)}
                        disabled={saving}
                        className="h-9 rounded-lg border border-slate-300 bg-white px-5 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-50"
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        onClick={() => void save()}
                        disabled={saving}
                        className="h-9 rounded-lg bg-slate-900 px-5 text-sm font-medium text-white shadow-sm hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {saving ? "Saving..." : "Assign Ownership"}
                    </button>
                </div>
            </DialogContent>
        </Dialog>
    );
}
