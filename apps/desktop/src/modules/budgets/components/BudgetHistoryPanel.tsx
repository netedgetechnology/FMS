import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { useMoneyFormatter } from "@/core/formatting";

import { BudgetService } from "../services";
import {
    summarizeBudgetHistory,
    type BudgetChangePreview,
    type BudgetChangeSummary,
    type BudgetConfirmation,
    type BudgetDriftChoice,
} from "../services/budgetChangePlanner";
import {
    detectBudgetDrift,
    formatBudgetPeriodRange,
    liveVersionsOf,
    monthEndOfIndex,
    monthIndexOf,
} from "../services/budgetVersions";
import type { Budget, BudgetHistory, BudgetVersionValues } from "../types";

import {
    BudgetChangeReview,
    type BudgetConfirmationState,
} from "./BudgetChangeReview";

// ---------------------------------------------------------------------
// Phase B1 - View Budget's read-only version history, Undo Last Change
// and the explicit resolution of a change made outside history.
// Nothing here edits or deletes a history row: undo and drift
// resolution each record a NEW change (atomic Rust command).
// ---------------------------------------------------------------------

export interface BudgetHistoryPanelProps {
    budget: Budget;
    /** Reload the page's budgets after a change. */
    onChanged?: () => Promise<void> | void;
}

type Action =
    | { type: "undo" }
    | { type: "drift"; choice: BudgetDriftChoice };

const DRIFT_CHOICES: { choice: BudgetDriftChoice; title: string; detail: string }[] = [
    {
        choice: "applyFromCurrent",
        title: "Apply the outside values from the current period",
        detail: "Earlier periods keep the values their history recorded.",
    },
    {
        choice: "correctAll",
        title: "Correct all history with the outside values",
        detail: "Every period, including completed ones, uses the outside values.",
    },
    {
        choice: "discard",
        title: "Discard the outside change",
        detail: "The budget returns to the values and details its history recorded.",
    },
];

const FIELD_LABEL: Record<keyof BudgetVersionValues, string> = {
    amount: "Amount",
    alertThreshold: "Alert",
    includeChildCategories: "Subcategories",
};

/** "Jul 2026" for a version's first month. */
function monthLabel(effectiveFrom: string): string {
    return formatBudgetPeriodRange({
        start: effectiveFrom,
        end: monthEndOfIndex(monthIndexOf(effectiveFrom)),
    });
}

export function BudgetHistoryPanel({
    budget,
    onChanged,
}: BudgetHistoryPanelProps) {
    const service = useMemo(() => new BudgetService(), []);
    const formatMoney = useMoneyFormatter();

    const [history, setHistory] = useState<BudgetHistory | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [action, setAction] = useState<Action | null>(null);
    const [preview, setPreview] = useState<BudgetChangePreview | null>(null);
    const [confirmations, setConfirmations] = useState<BudgetConfirmationState>({});
    const [busy, setBusy] = useState(false);

    const drift = detectBudgetDrift(budget);
    const live = liveVersionsOf(budget);

    const load = useCallback(async () => {
        try {
            setLoadError(null);
            setHistory(await service.getHistory(budget.id));
        } catch (error) {
            setLoadError(error instanceof Error ? error.message : "Could not load the budget's history.");
        }
    }, [budget.id, service]);

    useEffect(() => {
        void load();
        setAction(null);
        setPreview(null);
    }, [load, budget]);

    const summaries: BudgetChangeSummary[] = useMemo(
        () => (history ? summarizeBudgetHistory(history) : []),
        [history]
    );

    async function begin(next: Action) {
        try {
            setBusy(true);
            setAction(next);
            setConfirmations({});
            setPreview(
                next.type === "undo"
                    ? await service.previewUndo(budget.id)
                    : await service.previewDriftResolution(budget.id, next.choice)
            );
        } catch (error) {
            setAction(null);
            toast.error(error instanceof Error ? error.message : "Could not prepare this change.");
        } finally {
            setBusy(false);
        }
    }

    async function confirm() {
        if (!action) {
            return;
        }

        try {
            setBusy(true);

            if (action.type === "undo") {
                await service.undoLastChange(budget.id, {
                    confirmHistoricalChange: confirmations.historical,
                });
            } else {
                await service.resolveDrift(budget.id, action.choice, {
                    confirmHistoricalChange: confirmations.historical,
                    confirmCustomCorrection: confirmations.customCorrection,
                });
            }

            toast.success(action.type === "undo" ? "Change undone." : "Outside change resolved.");
            setAction(null);
            setPreview(null);
            await onChanged?.();
            await load();
        } catch (error) {
            const message = error instanceof Error ? error.message : "Could not save this change.";
            toast.error(message);
            setPreview(current => (current ? { ...current, blockedReason: message } : current));
        } finally {
            setBusy(false);
        }
    }

    const missing = preview
        ? preview.requires.filter(item => !confirmations[item as BudgetConfirmation])
        : [];
    const canConfirm = Boolean(preview && preview.kind && !preview.blockedReason && missing.length === 0);
    const valueText = (field: keyof BudgetVersionValues, value: number | boolean) =>
        field === "amount" ? formatMoney(Number(value)) : field === "alertThreshold" ? `${value}%` : value ? "Included" : "Not included";

    if (loadError) {
        return <div className="text-sm text-red-600">{loadError}</div>;
    }

    if (!history) {
        return <div className="text-sm text-slate-500">Loading history...</div>;
    }

    return (
        <div className="space-y-5" data-testid="budget-history-panel">
            {drift && (
                <div className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-4">
                    <div className="text-sm font-semibold text-amber-900">
                        Changed outside its version history
                    </div>
                    <ul className="text-sm text-amber-900">
                        {drift.versionFields.map(field => (
                            <li key={field}>
                                {FIELD_LABEL[field]}: recorded {valueText(field, drift.recordedValues[field])}, now {valueText(field, drift.externalValues[field])}
                            </li>
                        ))}
                        {drift.rowFields.map(field => (
                            <li key={field}>
                                {field}: recorded {String(drift.recordedRow[field] ?? "—")}, now {String(drift.externalRow[field] ?? "—")}
                            </li>
                        ))}
                    </ul>
                    <p className="text-xs text-amber-800">
                        Nothing is reconciled automatically. Choose how to resolve it - editing and undo stay blocked until then.
                    </p>
                    <div className="grid gap-2">
                        {DRIFT_CHOICES.map(option => (
                            <button
                                key={option.choice}
                                type="button"
                                disabled={busy}
                                onClick={() => void begin({ type: "drift", choice: option.choice })}
                                className={`rounded-lg border px-4 py-2.5 text-left text-sm disabled:opacity-50 ${
                                    action?.type === "drift" && action.choice === option.choice
                                        ? "border-amber-500 bg-white"
                                        : "border-amber-200 bg-white/70 hover:bg-white"
                                }`}
                            >
                                <span className="block font-medium text-slate-800">{option.title}</span>
                                <span className="block text-xs text-slate-500">{option.detail}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            <div>
                <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">
                    Values by period
                </div>
                {live.length === 0 ? (
                    <p className="text-sm text-slate-500">
                        No versions recorded yet - the budget's own values apply to every period until it is first changed.
                    </p>
                ) : (
                    <table className="w-full text-left text-sm">
                        <thead>
                            <tr className="text-xs text-slate-400">
                                <th className="py-1 font-medium">From</th>
                                <th className="py-1 font-medium">Amount</th>
                                <th className="py-1 font-medium">Alert</th>
                                {budget.categoryId && <th className="py-1 font-medium">Subcategories</th>}
                            </tr>
                        </thead>
                        <tbody>
                            {live.map(version => (
                                <tr key={version.id} className="border-t border-slate-100 text-slate-700">
                                    <td className="py-1.5">{monthLabel(version.effectiveFrom)}</td>
                                    <td className="py-1.5">{formatMoney(version.amount)}</td>
                                    <td className="py-1.5">{version.alertThreshold}%</td>
                                    {budget.categoryId && (
                                        <td className="py-1.5">{version.includeChildCategories ? "Included" : "Not included"}</td>
                                    )}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>

            <div>
                <div className="mb-2 flex items-center justify-between">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">
                        Change history
                    </div>
                    <button
                        type="button"
                        disabled={busy || Boolean(drift) || summaries.length === 0}
                        onClick={() => void begin({ type: "undo" })}
                        className="h-8 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 shadow-sm hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        Undo Last Change
                    </button>
                </div>

                {summaries.length === 0 ? (
                    <p className="text-sm text-slate-500">No changes recorded.</p>
                ) : (
                    <ol className="max-h-56 space-y-2 overflow-y-auto pr-1">
                        {summaries.map(summary => (
                            <li key={summary.change.id} className="rounded-lg border border-slate-100 px-3 py-2 text-sm">
                                <div className="flex items-center gap-2">
                                    <span className="font-medium text-slate-800">{summary.label}</span>
                                    {summary.change.effectiveFrom && (
                                        <span className="text-xs text-slate-500">from {monthLabel(summary.change.effectiveFrom)}</span>
                                    )}
                                    {summary.undone && (
                                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-500">Undone</span>
                                    )}
                                    <span className="ml-auto text-xs text-slate-400">
                                        #{summary.change.seq} · {summary.change.createdAt.slice(0, 10)}
                                    </span>
                                </div>
                                {summary.versionChanges.map(change => (
                                    <div key={change.effectiveFrom} className="text-xs text-slate-600">
                                        {monthLabel(change.effectiveFrom)}:{" "}
                                        {change.before ? formatMoney(change.before.amount) : "—"} →{" "}
                                        {change.after ? formatMoney(change.after.amount) : "retired"}
                                        {change.before && change.after && change.before.alertThreshold !== change.after.alertThreshold
                                            ? ` (alert ${change.before.alertThreshold}% → ${change.after.alertThreshold}%)`
                                            : ""}
                                        {change.before && change.after && change.before.includeChildCategories !== change.after.includeChildCategories
                                            ? ` (subcategories ${change.after.includeChildCategories ? "included" : "not included"})`
                                            : ""}
                                    </div>
                                ))}
                                {summary.rowChanges.map(change => (
                                    <div key={change.field} className="text-xs text-slate-600">
                                        {change.field}: {String(change.from ?? "—")} → {String(change.to ?? "—")}
                                    </div>
                                ))}
                                {summary.change.reason && (
                                    <div className="text-xs text-slate-400">{summary.change.reason}</div>
                                )}
                            </li>
                        ))}
                    </ol>
                )}
            </div>

            {action && preview && (
                <div className="space-y-3 rounded-xl border border-slate-200 px-4 py-4">
                    <BudgetChangeReview
                        preview={preview}
                        confirmations={confirmations}
                        onConfirmationChange={(item, value) => setConfirmations(c => ({ ...c, [item]: value }))}
                        disabled={busy}
                    />
                    <div className="flex justify-end gap-2">
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                                setAction(null);
                                setPreview(null);
                            }}
                            className="h-9 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            disabled={busy || !canConfirm}
                            onClick={() => void confirm()}
                            className="h-9 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {busy ? "Saving..." : action.type === "undo" ? "Undo Change" : "Resolve"}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
