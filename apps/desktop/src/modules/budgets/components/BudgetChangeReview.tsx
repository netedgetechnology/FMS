import { useMoneyFormatter } from "@/core/formatting";

import type {
    BudgetChangePreview,
    BudgetConfirmation,
    BudgetRowChange,
    BudgetValueChange,
} from "../services/budgetChangePlanner";
import { summarizeBudgetPeriods } from "../services/budgetVersions";

// ---------------------------------------------------------------------
// Phase B1 - what a budget change will do, shown BEFORE it is saved:
// where it applies, the values and details it changes, the completed
// periods it would alter, and the confirmations it needs. Shared by
// Edit Budget, Undo Last Change and drift resolution.
// ---------------------------------------------------------------------

export type BudgetConfirmationState = Partial<Record<BudgetConfirmation, boolean>>;

export interface BudgetChangeReviewProps {
    preview: BudgetChangePreview;
    confirmations: BudgetConfirmationState;
    onConfirmationChange: (item: BudgetConfirmation, value: boolean) => void;
    /** Names for category / entity / currency ids in row changes. */
    describeRowValue?: (field: BudgetRowChange["field"], value: BudgetRowChange["to"]) => string;
    disabled?: boolean;
}

const ROW_FIELD_LABELS: Record<BudgetRowChange["field"], string> = {
    name: "Name",
    categoryId: "Category",
    businessEntityId: "Business entity",
    currencyId: "Currency",
    periodType: "Period",
    startDate: "Start date",
    endDate: "End date",
    isActive: "Status",
};

const VALUE_FIELD_LABELS: Record<BudgetValueChange["field"], string> = {
    amount: "Amount",
    alertThreshold: "Alert threshold",
    includeChildCategories: "Subcategories",
};

export function confirmationText(
    item: BudgetConfirmation,
    preview: BudgetChangePreview
): string {
    switch (item) {
        case "historical":
            if (preview.kind === "IDENTITY_CORRECTION") {
                return "I understand this corrects the budget's identity across ALL of its history - every past period is recalculated.";
            }

            return preview.affectedCompletedPeriods.length > 0
                ? `I understand this changes completed periods: ${summarizeBudgetPeriods(preview.affectedCompletedPeriods)}.`
                : "I understand this applies to every period of this budget's history.";
        case "rename":
            return "Rename this budget (its figures do not change).";
        case "customCorrection":
            return "Correct this custom budget's single period, which has already started.";
        case "currentPeriodSuccessor":
            return "Move the current period, and the spending already recorded in it, to the new budget.";
    }
}

export function BudgetChangeReview({
    preview,
    confirmations,
    onConfirmationChange,
    describeRowValue,
    disabled = false,
}: BudgetChangeReviewProps) {
    const formatMoney = useMoneyFormatter();

    const valueText = (change: BudgetValueChange, value: number | boolean) => {
        switch (change.field) {
            case "amount":
                return formatMoney(Number(value));
            case "alertThreshold":
                return `${value}%`;
            case "includeChildCategories":
                return value ? "Included" : "Not included";
        }
    };

    const rowText = (change: BudgetRowChange, value: BudgetRowChange["to"]) => {
        if (change.field === "isActive") {
            return value ? "Active" : "Inactive";
        }

        if (value === null || value === "") {
            return "—";
        }

        return describeRowValue ? describeRowValue(change.field, value) : String(value);
    };

    return (
        <div className="space-y-4" data-testid="budget-change-review">
            {preview.effectiveSummary && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-medium text-slate-800">
                    {preview.effectiveSummary}
                </div>
            )}

            {(preview.valueChanges.length > 0 || preview.rowChanges.length > 0) && (
                <ul className="space-y-1 text-sm text-slate-700">
                    {preview.valueChanges.map(change => (
                        <li key={change.field}>
                            <span className="text-slate-500">{VALUE_FIELD_LABELS[change.field]}:</span>{" "}
                            {valueText(change, change.from)} → <span className="font-medium">{valueText(change, change.to)}</span>
                        </li>
                    ))}
                    {preview.rowChanges.map(change => (
                        <li key={change.field}>
                            <span className="text-slate-500">{ROW_FIELD_LABELS[change.field]}:</span>{" "}
                            {rowText(change, change.from)} → <span className="font-medium">{rowText(change, change.to)}</span>
                        </li>
                    ))}
                </ul>
            )}

            {preview.warnings.map(warning => (
                <div key={warning} className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
                    {warning}
                </div>
            ))}

            {preview.blockedReason && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                    {preview.blockedReason}
                </div>
            )}

            {!preview.blockedReason && preview.requires.length > 0 && (
                <div className="space-y-2">
                    {preview.requires.map(item => (
                        <label
                            key={item}
                            className={
                                item === "historical"
                                    ? "flex items-start gap-3 rounded-lg border border-red-200 bg-red-50/60 px-4 py-3 text-sm text-red-800"
                                    : "flex items-start gap-3 rounded-lg border border-slate-200 px-4 py-3 text-sm text-slate-700"
                            }
                        >
                            <input
                                type="checkbox"
                                className="mt-0.5 h-4 w-4 rounded border-slate-300"
                                checked={Boolean(confirmations[item])}
                                disabled={disabled}
                                onChange={event => onConfirmationChange(item, event.target.checked)}
                            />
                            <span>{confirmationText(item, preview)}</span>
                        </label>
                    ))}
                </div>
            )}
        </div>
    );
}
