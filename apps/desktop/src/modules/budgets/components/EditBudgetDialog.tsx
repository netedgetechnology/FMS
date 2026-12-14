import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { useBusinessEntities } from "@/modules/business-entities/hooks";
import { useCategories } from "@/modules/categories/hooks";
import { useCurrencies } from "@/modules/currencies/hooks";

import {
    BudgetChangeConfirmationError,
    BudgetService,
} from "../services";
import {
    describeBudgetEffectivePeriod,
    type BudgetChangePreview,
    type BudgetConfirmation,
    type BudgetRowChange,
} from "../services/budgetChangePlanner";
import {
    currentBudgetValues,
    detectBudgetDrift,
    localToday,
} from "../services/budgetVersions";
import type {
    Budget,
    BudgetUpdateHistoryOptions,
    UpdateBudgetRequest,
} from "../types";
import type { BudgetFormValues } from "../validation";

import { BudgetForm } from "./BudgetForm";
import {
    BudgetChangeReview,
    type BudgetConfirmationState,
} from "./BudgetChangeReview";

export interface EditBudgetDialogProps {
    budget: Budget | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSuccess?: () => Promise<void> | void;
}

// Phase B1: the form shows the values in force today (the current
// period's version), not merely the latest stored copy.
function getDefaultValues(
    budget: Budget
): Partial<BudgetFormValues> {
    const current = currentBudgetValues(budget, localToday());

    return {
        name: budget.name,
        categoryId: budget.categoryId ?? "",
        businessEntityId:
            budget.businessEntityId ?? "",
        amount: current.amount,
        periodType: budget.periodType,
        startDate: budget.startDate,
        endDate: budget.endDate ?? "",
        currencyId: budget.currencyId,
        alertThreshold:
            current.alertThreshold,
        isActive: budget.isActive,
        includeChildCategories:
            current.includeChildCategories,
    };
}

function toRequest(
    budget: Budget,
    values: BudgetFormValues,
    historyOptions?: BudgetUpdateHistoryOptions
): UpdateBudgetRequest {
    return {
        id: budget.id,
        ...values,
        categoryId: values.categoryId || null,
        businessEntityId: values.businessEntityId || null,
        endDate: values.endDate || null,
        historyOptions,
    };
}

type Choice = Pick<
    BudgetUpdateHistoryOptions,
    "mode" | "identityMode" | "successorStart" | "effectiveMonth"
>;

const CONFIRMATION_OPTION: Record<
    BudgetConfirmation,
    keyof BudgetUpdateHistoryOptions
> = {
    historical: "confirmHistoricalChange",
    rename: "confirmRename",
    customCorrection: "confirmCustomCorrection",
    currentPeriodSuccessor: "confirmCurrentPeriodSuccessor",
};

export function confirmationOptions(
    confirmations: BudgetConfirmationState
): BudgetUpdateHistoryOptions {
    const options: BudgetUpdateHistoryOptions = {};

    for (const [item, value] of Object.entries(confirmations)) {
        if (value) {
            (options as Record<string, unknown>)[
                CONFIRMATION_OPTION[item as BudgetConfirmation]
            ] = true;
        }
    }

    return options;
}

export function EditBudgetDialog({
    budget,
    open,
    onOpenChange,
    onSuccess,
}: EditBudgetDialogProps) {
    const service = useMemo(() => new BudgetService(), []);

    const { categories } = useCategories();
    const { businessEntities } = useBusinessEntities();
    const { currencies } = useCurrencies();

    const [loading, setLoading] = useState(false);
    const [submitError, setSubmitError] =
        useState<string | null>(null);

    // Phase B1 review step.
    const [historyAvailable, setHistoryAvailable] =
        useState(false);
    const [pending, setPending] =
        useState<BudgetFormValues | null>(null);
    const [choice, setChoice] = useState<Choice>({
        mode: "default",
    });
    const [confirmations, setConfirmations] =
        useState<BudgetConfirmationState>({});
    const [preview, setPreview] =
        useState<BudgetChangePreview | null>(null);

    useEffect(() => {
        if (!open) {
            setPending(null);
            setPreview(null);
            setChoice({ mode: "default" });
            setConfirmations({});
            return;
        }

        let cancelled = false;

        void service
            .isHistoryAvailable()
            .then(available => {
                if (!cancelled) {
                    setHistoryAvailable(available);
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setHistoryAvailable(false);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [open, service]);

    const defaultValues = useMemo(
        () =>
            budget
                ? pending ?? getDefaultValues(budget)
                : undefined,
        [budget, pending]
    );

    const drift = budget ? detectBudgetDrift(budget) : null;

    async function refreshPreview(
        values: BudgetFormValues,
        nextChoice: Choice,
        nextConfirmations: BudgetConfirmationState
    ) {
        if (!budget) {
            return;
        }

        try {
            setLoading(true);
            setSubmitError(null);
            setPreview(
                await service.previewUpdate(
                    toRequest(budget, values, {
                        ...nextChoice,
                        ...confirmationOptions(nextConfirmations),
                    })
                )
            );
        } catch (error) {
            setSubmitError(
                error instanceof Error
                    ? error.message
                    : "Could not check this change."
            );
        } finally {
            setLoading(false);
        }
    }

    async function save(
        values: BudgetFormValues,
        historyOptions?: BudgetUpdateHistoryOptions
    ) {
        if (!budget) {
            return;
        }

        try {
            setLoading(true);
            setSubmitError(null);

            await service.update(
                toRequest(budget, values, historyOptions)
            );

            await onSuccess?.();

            toast.success(
                "Budget updated successfully."
            );

            onOpenChange(false);
        } catch (error) {
            console.error(
                "Failed to update budget:",
                error
            );

            if (error instanceof BudgetChangeConfirmationError) {
                setPreview(error.preview);
                return;
            }

            const message =
                error instanceof Error
                    ? error.message
                    : "Failed to update budget.";

            setSubmitError(message);
            toast.error(message);
        } finally {
            setLoading(false);
        }
    }

    async function handleSubmit(
        values: BudgetFormValues
    ) {
        // Before migration 057 there is no history: save as before.
        if (!historyAvailable) {
            await save(values);
            return;
        }

        // Phase B2: a month already selected is kept when the form is
        // reviewed again - it is never changed behind the user's back.
        const initialChoice: Choice = {
            mode: "default",
            effectiveMonth: choice.effectiveMonth,
        };

        setPending(values);
        setChoice(initialChoice);
        setConfirmations({});
        await refreshPreview(values, initialChoice, {});
    }

    function updateChoice(next: Choice) {
        setChoice(next);
        setConfirmations({});

        if (pending) {
            void refreshPreview(pending, next, {});
        }
    }

    function updateConfirmation(
        item: BudgetConfirmation,
        value: boolean
    ) {
        const next = { ...confirmations, [item]: value };
        setConfirmations(next);

        if (pending) {
            void refreshPreview(pending, choice, next);
        }
    }

    const describeRowValue = (
        field: BudgetRowChange["field"],
        value: BudgetRowChange["to"]
    ): string => {
        const id = String(value);

        switch (field) {
            case "categoryId":
                return categories.find(c => String(c.id) === id)?.name ?? id;
            case "businessEntityId":
                return businessEntities.find(e => String(e.id) === id)?.name ?? id;
            case "currencyId":
                return currencies.find(c => String(c.id) === id)?.code ?? id;
            default:
                return id;
        }
    };

    if (!budget) {
        return null;
    }

    const reviewing = pending !== null && preview !== null;
    const canSave =
        reviewing &&
        preview.kind !== null &&
        !preview.blockedReason &&
        !preview.needsIdentityChoice &&
        preview.missing.length === 0;
    const showModeChoice =
        reviewing &&
        choice.identityMode !== "successor" &&
        (preview.valueChanges.length > 0 ||
            preview.rowChanges.some(c => c.field === "endDate") ||
            choice.mode === "correctAll");
    // Phase B2: the effective-month selection, for a default edit of a
    // recurring budget's values (the planner decides when it applies).
    const showEffectiveMonth =
        showModeChoice &&
        choice.mode !== "correctAll" &&
        (preview.effectivePeriod !== undefined ||
            choice.effectiveMonth !== undefined);
    const effectivePeriod = reviewing ? preview.effectivePeriod : undefined;

    return (
        <Dialog
            open={open}
            onOpenChange={open => {
                if (!loading) {
                    if (!open) {
                        setSubmitError(null);
                    }

                    onOpenChange(open);
                }
            }}
        >
            <DialogContent
                showCloseButton={!loading}
                className="
                    flex
                    w-[760px]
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
                <DialogHeader className="shrink-0 px-7 pb-4 pt-5">
                    <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">
                        {reviewing ? "Review Budget Change" : "Edit Budget"}
                    </DialogTitle>

                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        {reviewing
                            ? "Check where this change applies before saving. Completed periods keep their values unless you choose otherwise."
                            : "Update the budget details."}
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 overflow-y-auto border-t border-slate-100 px-7 py-5">
                    {submitError && (
                        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                            {submitError}
                        </div>
                    )}

                    {drift && !reviewing && (
                        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                            This budget was changed outside its version history. Open View Budget and resolve that change before editing it.
                        </div>
                    )}

                    {!reviewing && (
                        <BudgetForm
                            defaultValues={defaultValues}
                            loading={loading}
                            submitLabel={historyAvailable ? "Review Change" : "Save Changes"}
                            onSubmit={handleSubmit}
                            onCancel={() =>
                                onOpenChange(false)
                            }
                            lockStartDate={historyAvailable}
                        />
                    )}

                    {reviewing && (
                        <div className="space-y-5">
                            {preview.identityChanged && (
                                <fieldset className="space-y-2">
                                    <legend className="mb-2 text-sm font-semibold text-slate-800">
                                        The category, business entity, currency or period type changed
                                    </legend>

                                    <ChoiceRow
                                        name="identity"
                                        checked={choice.identityMode === "successor"}
                                        disabled={loading || !preview.successorAvailable}
                                        onSelect={() => updateChoice({ mode: "default", identityMode: "successor", successorStart: "next" })}
                                        title="End this budget and create a new one"
                                        detail={
                                            preview.successorAvailable
                                                ? "The current budget keeps its history unchanged; the new budget starts at a period boundary."
                                                : "Only available while a recurring budget is in progress."
                                        }
                                    />
                                    <ChoiceRow
                                        name="identity"
                                        checked={choice.identityMode === "correct"}
                                        disabled={loading}
                                        onSelect={() => updateChoice({ ...choice, identityMode: "correct", successorStart: undefined })}
                                        title="Correct this budget's identity across ALL history"
                                        detail="Every past period is recalculated for the new details. Use only to fix a mistake."
                                        danger
                                    />
                                </fieldset>
                            )}

                            {choice.identityMode === "successor" && (
                                <fieldset className="space-y-2">
                                    <legend className="mb-2 text-sm font-semibold text-slate-800">
                                        New budget starts
                                    </legend>
                                    <ChoiceRow
                                        name="successorStart"
                                        checked={choice.successorStart !== "current"}
                                        disabled={loading}
                                        onSelect={() => updateChoice({ ...choice, successorStart: "next" })}
                                        title="With the next period (recommended)"
                                        detail="The current period stays with this budget."
                                    />
                                    <ChoiceRow
                                        name="successorStart"
                                        checked={choice.successorStart === "current"}
                                        disabled={loading}
                                        onSelect={() => updateChoice({ ...choice, successorStart: "current" })}
                                        title="From the start of the current period"
                                        detail="The current period moves to the new budget."
                                    />
                                </fieldset>
                            )}

                            {showModeChoice && (
                                <fieldset className="space-y-2">
                                    <legend className="mb-2 text-sm font-semibold text-slate-800">
                                        Apply the change
                                    </legend>
                                    <ChoiceRow
                                        name="mode"
                                        checked={choice.mode !== "correctAll"}
                                        disabled={loading}
                                        onSelect={() => updateChoice({ ...choice, mode: "default" })}
                                        title={
                                            showEffectiveMonth
                                                ? "From a selected period (default: the current period)"
                                                : "From the current period (default)"
                                        }
                                        detail="Completed periods keep the values that applied to them."
                                    />

                                    {showEffectiveMonth && (
                                        <div
                                            className="ml-7 space-y-2 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm"
                                            data-testid="budget-effective-month"
                                        >
                                            <label className="flex flex-wrap items-center gap-3">
                                                <span className="font-medium text-slate-700">
                                                    Effective from month
                                                </span>
                                                <input
                                                    type="month"
                                                    className="h-9 rounded-lg border border-slate-300 px-3 text-sm text-slate-800"
                                                    value={
                                                        choice.effectiveMonth ??
                                                        effectivePeriod?.selectedMonth ??
                                                        ""
                                                    }
                                                    min={effectivePeriod?.earliestMonth}
                                                    max={effectivePeriod?.latestMonth ?? undefined}
                                                    disabled={loading}
                                                    onChange={event =>
                                                        updateChoice({
                                                            ...choice,
                                                            mode: "default",
                                                            effectiveMonth:
                                                                event.target.value || undefined,
                                                        })
                                                    }
                                                />
                                                {choice.effectiveMonth !== undefined && (
                                                    <button
                                                        type="button"
                                                        className="text-xs font-medium text-slate-600 underline hover:text-slate-900 disabled:opacity-50"
                                                        disabled={loading}
                                                        onClick={() =>
                                                            updateChoice({
                                                                ...choice,
                                                                mode: "default",
                                                                effectiveMonth: undefined,
                                                            })
                                                        }
                                                    >
                                                        Use the current period
                                                    </button>
                                                )}
                                            </label>

                                            {effectivePeriod && (
                                                <p
                                                    className="text-slate-700"
                                                    data-testid="budget-effective-period"
                                                >
                                                    {describeBudgetEffectivePeriod(
                                                        effectivePeriod,
                                                        budget.periodType
                                                    )}
                                                </p>
                                            )}

                                            <p className="text-xs text-slate-500">
                                                Earlier periods keep their existing values. Only the current period or a later one can be selected; use Correct All History to change completed periods.
                                            </p>
                                        </div>
                                    )}
                                    <ChoiceRow
                                        name="mode"
                                        checked={choice.mode === "correctAll"}
                                        disabled={loading}
                                        onSelect={() => updateChoice({ ...choice, mode: "correctAll" })}
                                        title="Correct All History"
                                        detail="The changed values apply to every period, including completed ones."
                                        danger
                                    />
                                </fieldset>
                            )}

                            <BudgetChangeReview
                                preview={preview}
                                confirmations={confirmations}
                                onConfirmationChange={updateConfirmation}
                                describeRowValue={describeRowValue}
                                disabled={loading}
                            />

                            <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-5">
                                <button
                                    type="button"
                                    onClick={() => setPreview(null)}
                                    disabled={loading}
                                    className="h-9 rounded-lg border border-slate-300 bg-white px-5 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-50"
                                >
                                    Back
                                </button>

                                <button
                                    type="button"
                                    disabled={loading || !canSave}
                                    onClick={() =>
                                        void save(pending, {
                                            ...choice,
                                            ...confirmationOptions(confirmations),
                                        })
                                    }
                                    className="h-9 rounded-lg bg-slate-900 px-5 text-sm font-medium text-white shadow-sm hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                    {loading
                                        ? "Saving..."
                                        : preview.kind === null
                                            ? "Nothing to save"
                                            : "Save Change"}
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}

function ChoiceRow({
    name,
    checked,
    disabled,
    onSelect,
    title,
    detail,
    danger = false,
}: {
    name: string;
    checked: boolean;
    disabled?: boolean;
    onSelect: () => void;
    title: string;
    detail: string;
    danger?: boolean;
}) {
    return (
        <label
            className={`flex cursor-pointer items-start gap-3 rounded-lg border px-4 py-3 text-sm ${
                checked
                    ? danger
                        ? "border-red-300 bg-red-50/60"
                        : "border-slate-400 bg-slate-50"
                    : "border-slate-200"
            } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
        >
            <input
                type="radio"
                name={name}
                className="mt-0.5 h-4 w-4"
                checked={checked}
                disabled={disabled}
                onChange={onSelect}
            />
            <span>
                <span className={`block font-medium ${danger ? "text-red-800" : "text-slate-800"}`}>
                    {title}
                </span>
                <span className="block text-xs text-slate-500">{detail}</span>
            </span>
        </label>
    );
}
