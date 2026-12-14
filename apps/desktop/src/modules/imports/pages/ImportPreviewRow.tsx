import { Fragment, memo, useCallback, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Wand2 } from "lucide-react";

import {
    describeStatementCode,
    type NormalizedTransactionCandidate,
} from "@financeos/import-engine";

import { signedTransactionAmount } from "@/core/formatting";
import {
    paymentTypeOptionsFor,
    type PaymentType,
    type PaymentTypeOption,
} from "@/modules/payment-types";
import type { Category } from "@/modules/categories/types";

import {
    parseCorrectedAmount,
    type BalanceRowReview,
} from "./importBalanceReview";
import type { MemoLineState } from "./importMemoLines";
import {
    UNCATEGORIZED_OPTION_VALUE,
    withRowCategory,
    type ImportCategoryGroup,
    type ImportCategoryOption,
} from "./importCategoryOptions";
import { ImportCategoryPicker } from "./ImportCategoryPicker";

// ---------------------------------------------------------------------
// One row of the Import Preview table.
//
// Performance (see ImportsPage.perf.test.ts): the preview must stay
// responsive at 5,000+ rows. Each row's Category <select> alone holds
// every category option (~100+), so re-rendering all rows means
// hundreds of thousands of elements. (The Category column is now a
// two-level picker whose list is built only while it is open - see
// ImportCategoryPicker - but the rules below still apply.) Hence:
// - React.memo: a row re-renders only when one of ITS props changes.
//   Every prop is a primitive or a reference ImportsPage keeps stable
//   (unchanged candidate objects are reused, handlers never change
//   identity, option lists are per-direction and memoized).
// - The live, per-keystroke Payee/Notes text is local state here, so
//   typing re-renders only this row - never ImportsPage or any other
//   row. The committed value reaches ImportsPage only on blur (exactly
//   as before: see handlePayeeOverrideCommit / handleNotesOverrideCommit),
//   and the draft is dropped at that moment, so what's shown is always
//   either the text being typed or the committed/propagated value.
// ---------------------------------------------------------------------

// One shared formatter: building an Intl.NumberFormat is expensive, and
// this runs once per row. Same options -> identical output.
const AMOUNT_FORMATTER = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
    signDisplay: "exceptZero",
});

// INR amount with an explicit sign: income gets a leading "+" (via
// signedTransactionAmount + signDisplay), everything else unchanged.
export function formatAmount(amount: number): string {
    return AMOUNT_FORMATTER.format(Number(amount ?? 0));
}

// A running balance as printed (negative = overdrawn), no forced "+".
const BALANCE_FORMATTER = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
});

export function formatBalance(value: number): string {
    return BALANCE_FORMATTER.format(value);
}

const DIFFERENCE_FORMATTER = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    signDisplay: "exceptZero",
});

// The short, user-facing headline for a balance mismatch. Exact meaning
// of every figure: see BalanceMismatch in @financeos/import-engine.
export function balanceMismatchHeadline(
    review: BalanceRowReview
): string {
    const mismatch = review.current ?? review.detected;

    if (mismatch.kind === "direction") {
        const moved =
            mismatch.statementMovement < 0 ? "went down" : "went up";
        const shown =
            mismatch.type === "income" ? "Income" : "Expense";

        return `Direction does not match the statement: the balance ${moved}, but this row is ${shown}.`;
    }

    return `Amount does not match the statement: the balance moved by ${formatBalance(
        Math.abs(mismatch.statementMovement)
    )}, but this row's amount is ${formatBalance(mismatch.amount)}.`;
}

export interface ImportPreviewRowProps {
    candidate: NormalizedTransactionCandidate;
    /** Sequential display position (1, 2, 3, ...). */
    displayNumber: number;
    hasErrors: boolean;
    isDuplicate: boolean;
    /**
     * The row's category is a Transfer category (or its type is
     * "transfer"): it will be imported as a Transfer - neither income nor
     * expense - keeping its Debit/Credit side as the transfer's direction.
     */
    isTransfer: boolean;
    indicatorState: "green" | "blue" | "blank";
    indicatorClickable: boolean;
    hasMatchedLearnedRule: boolean;
    importing: boolean;
    /** The row's Credit/Debit direction's options (memoized per direction). */
    directionCategoryOptions: readonly ImportCategoryOption[];
    categories: readonly Category[];
    categoriesLoading: boolean;
    /**
     * Every loaded category's picker group for the import's account (see
     * resolveImportCategoryGroups) - places a row's current category that
     * isn't one of its normal choices in its effective group. Optional:
     * without it, such a category falls back to its own stored type.
     */
    categoryGroups?: ReadonlyMap<string, ImportCategoryGroup>;
    /**
     * Payment Type master list (Settings -> Payment Types): the active
     * types offered by this row's Type select, and the full list (for the
     * label of an inactive value the row already has). Both are kept
     * stable by ImportsPage, so they never re-render rows on their own.
     */
    paymentTypeOptions: readonly PaymentTypeOption[];
    paymentTypes: readonly PaymentType[];
    onToggleSelfLearning: (rowNumber: number) => void;
    onPayeeCommit: (rowNumber: number, value: string) => void;
    onTransactionTypeChange: (
        rowNumber: number,
        value: string
    ) => void;
    onCategoryChange: (rowNumber: number, value: string) => void;
    onNotesCommit: (rowNumber: number, value: string) => void;
    onViewDescription: (description: string) => void;
    /**
     * PDF running-balance review - present ONLY for a row flagged as a
     * balance mismatch (undefined for every normal row, which therefore
     * renders exactly as before). See importBalanceReview.ts.
     */
    balanceReview?: BalanceRowReview;
    onBalanceDirectionChange?: (
        rowNumber: number,
        direction: "income" | "expense"
    ) => void;
    onBalanceAmountCommit?: (rowNumber: number, amount: number) => void;
    onBalanceSkipToggle?: (rowNumber: number) => void;
    /**
     * Statement memo line (see importMemoLines.ts) - present ONLY for a
     * row the statement's own legend marks as neither debit nor credit:
     * "skipped" (the default) or "included" (explicitly, after the
     * double-counting warning). undefined for every other row.
     */
    memoLine?: MemoLineState;
    onMemoLineInclude?: (rowNumber: number) => void;
    onMemoLineSkip?: (rowNumber: number) => void;
    onMemoLineDirectionChange?: (
        rowNumber: number,
        direction: "income" | "expense" | ""
    ) => void;
    /**
     * Keyword of the Custom Import Rule applied to this row, if any -
     * shows the Custom Rule icon beside the Payee.
     */
    customRuleKeyword?: string;
    /**
     * Why a matching Custom Import Rule's category was not applied to this
     * row (its category is locked to the other direction) - shown under
     * the Category select so the user picks one.
     */
    customRuleCategoryNotice?: string;
}

function ImportPreviewRowComponent({
    candidate,
    displayNumber,
    hasErrors,
    isDuplicate,
    isTransfer,
    indicatorState,
    indicatorClickable,
    hasMatchedLearnedRule,
    importing,
    directionCategoryOptions,
    categories,
    categoriesLoading,
    categoryGroups,
    paymentTypeOptions,
    paymentTypes,
    onToggleSelfLearning,
    onPayeeCommit,
    onTransactionTypeChange,
    onCategoryChange,
    onNotesCommit,
    onViewDescription,
    balanceReview,
    onBalanceDirectionChange,
    onBalanceAmountCommit,
    onBalanceSkipToggle,
    memoLine,
    onMemoLineInclude,
    onMemoLineSkip,
    onMemoLineDirectionChange,
    customRuleKeyword,
    customRuleCategoryNotice,
}: ImportPreviewRowProps) {
    // Live text while typing; null = show the committed value.
    const [payeeDraft, setPayeeDraft] = useState<string | null>(null);
    const [notesDraft, setNotesDraft] = useState<string | null>(null);
    const [amountDraft, setAmountDraft] = useState<string | null>(null);

    const skipped =
        balanceReview?.status === "skipped" || memoLine === "skipped";

    const categoryOptions = useMemo(
        () =>
            withRowCategory(
                directionCategoryOptions,
                candidate.categoryId,
                categories,
                categoriesLoading,
                categoryGroups
            ),
        [
            directionCategoryOptions,
            candidate.categoryId,
            categories,
            categoriesLoading,
            categoryGroups,
        ]
    );

    // The picker's onChange - same contract as the old <select>: a
    // category id, or "" for No category.
    const handleCategoryChange = useCallback(
        (value: string) =>
            onCategoryChange(
                candidate.rowNumber,
                value
            ),
        [onCategoryChange, candidate.rowNumber]
    );

    // Active Payment Types, plus this row's own value if that type is
    // inactive (shown, never silently cleared).
    const typeOptions = useMemo(
        () =>
            paymentTypeOptionsFor(
                paymentTypeOptions,
                paymentTypes,
                candidate.transactionType
            ),
        [paymentTypeOptions, paymentTypes, candidate.transactionType]
    );

    const amountColorClass =
        candidate.amount == null || isTransfer
            ? "text-slate-800"
            : candidate.type === "income"
                ? "text-emerald-600"
                : candidate.type === "expense"
                    ? "text-red-600"
                    : "text-slate-800";

    const mainRow = (
        <tr
            className={
                skipped
                    ? "bg-slate-50 text-slate-400 opacity-60"
                    : hasErrors
                        ? "bg-red-50/50"
                        : isDuplicate
                            ? "bg-amber-50/50"
                            : "hover:bg-slate-50"
            }
        >
            <td className="px-2 py-4 text-center">
                <button
                    type="button"
                    onClick={() =>
                        indicatorClickable &&
                        onToggleSelfLearning(candidate.rowNumber)
                    }
                    disabled={importing || !indicatorClickable}
                    aria-pressed={
                        indicatorClickable
                            ? indicatorState !== "blank"
                            : undefined
                    }
                    aria-label={
                        !indicatorClickable
                            ? "No learned rule for this transaction"
                            : indicatorState === "blank"
                                ? "Learning disabled for this transaction on this import"
                                : hasMatchedLearnedRule
                                    ? customRuleKeyword
                                        ? "Custom import rule applied to this transaction"
                                        : "Existing learned rule applied to this transaction"
                                    : "New rule learned from your edits this import"
                    }
                    title={
                        !indicatorClickable
                            ? "No learned rule for this transaction"
                            : indicatorState === "blank"
                                ? "Learning disabled for this transaction on this import — click to re-enable"
                                : hasMatchedLearnedRule
                                    ? customRuleKeyword
                                        ? "Custom import rule applied to this transaction — click to disable for this import"
                                        : "Existing learned rule applied to this transaction — click to disable for this import"
                                    : "New rule learned from your edits this import — will be saved when you import. Click to disable."
                    }
                    className="inline-flex items-center justify-center rounded-full p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {indicatorState === "green" ? (
                        <CheckCircle2
                            size={16}
                            className="text-emerald-600"
                        />
                    ) : indicatorState === "blue" ? (
                        <CheckCircle2
                            size={16}
                            className="text-blue-600"
                        />
                    ) : (
                        <span className="block h-4 w-4" />
                    )}
                </button>
            </td>

            <td className="px-4 py-4 text-sm font-medium text-slate-700">
                {
                    // Sequential display position (1, 2, 3, ...) in the
                    // preview - independent of candidate.rowNumber, which
                    // stays the original CSV physical row and continues to
                    // back errors, overrides, and duplicate/import tracking.
                    displayNumber
                }
            </td>

            <td className="px-4 py-4 text-sm text-slate-600">
                {candidate.transactionDate ?? "—"}
            </td>

            <td className="px-4 py-4 text-sm">
                {/* Payee input, then (when a custom rule applied) its icon as
                    the next sibling - outside the input, one small gap after
                    it. The input shrinks (min-w-0 flex-1) so the icon never
                    overlaps it, however narrow the cell. */}
                <div
                    data-testid="payee-field"
                    className="flex w-full max-w-[240px] items-center gap-1"
                >
                    <input
                        type="text"
                        value={payeeDraft ?? candidate.payee ?? ""}
                        onChange={event => setPayeeDraft(event.target.value)}
                        onBlur={event => {
                            onPayeeCommit(
                                candidate.rowNumber,
                                event.target.value
                            );
                            setPayeeDraft(null);
                        }}
                        placeholder="—"
                        disabled={importing}
                        title={candidate.payee || undefined}
                        className="block min-w-0 max-w-[220px] flex-1 rounded-lg border border-transparent bg-transparent px-1.5 py-1 text-sm font-medium text-slate-800 outline-none transition hover:border-slate-200 focus:border-slate-400 focus:bg-white disabled:bg-slate-50"
                    />
                    {customRuleKeyword && (
                        <span
                            role="img"
                            data-testid="custom-rule-icon"
                            aria-label="Custom import rule applied to this transaction"
                            title="Custom import rule applied to this transaction"
                            className="inline-flex shrink-0 items-center text-violet-600"
                        >
                            <Wand2 size={14} aria-hidden="true" />
                        </span>
                    )}
                </div>

                {candidate.description && (
                    <button
                        type="button"
                        onClick={() =>
                            candidate.description &&
                            onViewDescription(candidate.description)
                        }
                        className="mt-0.5 block max-w-[220px] truncate px-1.5 text-left text-[11px] text-slate-400 underline-offset-2 hover:underline"
                        title="Click to view full text"
                    >
                        {candidate.description}
                    </button>
                )}
            </td>

            <td className="px-4 py-4 text-sm">
                <select
                    value={candidate.transactionType ?? ""}
                    onChange={event =>
                        onTransactionTypeChange(
                            candidate.rowNumber,
                            event.target.value
                        )
                    }
                    disabled={importing}
                    className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700 outline-none transition focus:border-slate-400 disabled:bg-slate-50"
                >
                    <option value="">—</option>
                    {typeOptions.map(option => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                </select>
            </td>

            <td
                className={`px-4 py-4 text-right text-sm font-semibold ${amountColorClass}`}
            >
                {candidate.amount == null
                    ? "—"
                    : memoLine && candidate.type === null
                        ? // A memo line has no direction: shown unsigned,
                          // never as an implied "+" credit.
                          formatBalance(candidate.amount)
                        : formatAmount(
                              signedTransactionAmount(
                                  candidate.amount,
                                  candidate.type
                              )
                          )}

                {memoLine === "included" && (
                    <div className="mt-1.5 flex items-center justify-end">
                        <select
                            value={candidate.type ?? ""}
                            onChange={event =>
                                onMemoLineDirectionChange?.(
                                    candidate.rowNumber,
                                    event.target.value as
                                        | "income"
                                        | "expense"
                                        | ""
                                )
                            }
                            disabled={importing}
                            aria-label="Income or Expense for this memo line"
                            className="h-7 rounded-md border border-amber-300 bg-white px-1.5 text-xs font-medium text-slate-700 outline-none focus:border-amber-500 disabled:bg-slate-50"
                        >
                            <option value="">Choose…</option>
                            <option value="income">Income</option>
                            <option value="expense">Expense</option>
                        </select>
                    </div>
                )}

                {balanceReview && !skipped && (
                    <div className="mt-1.5 flex items-center justify-end gap-1.5">
                        <select
                            value={candidate.type ?? ""}
                            onChange={event =>
                                onBalanceDirectionChange?.(
                                    candidate.rowNumber,
                                    event.target.value as
                                        | "income"
                                        | "expense"
                                )
                            }
                            disabled={importing}
                            aria-label="Income or Expense"
                            className="h-7 rounded-md border border-slate-200 bg-white px-1.5 text-xs font-medium text-slate-700 outline-none focus:border-slate-400 disabled:bg-slate-50"
                        >
                            <option value="income">Income</option>
                            <option value="expense">Expense</option>
                        </select>

                        <input
                            type="text"
                            inputMode="decimal"
                            value={
                                amountDraft ??
                                (candidate.amount ?? 0).toFixed(2)
                            }
                            onChange={event =>
                                setAmountDraft(event.target.value)
                            }
                            onBlur={event => {
                                const corrected = parseCorrectedAmount(
                                    event.target.value
                                );

                                if (corrected !== null) {
                                    onBalanceAmountCommit?.(
                                        candidate.rowNumber,
                                        corrected
                                    );
                                }

                                // An invalid entry is discarded, never
                                // coerced - the committed amount stays.
                                setAmountDraft(null);
                            }}
                            onKeyDown={event => {
                                if (event.key === "Enter") {
                                    event.currentTarget.blur();
                                }
                            }}
                            disabled={importing}
                            aria-label="Corrected amount"
                            className="h-7 w-24 rounded-md border border-slate-200 bg-white px-1.5 text-right text-xs font-medium text-slate-700 outline-none focus:border-slate-400 disabled:bg-slate-50"
                        />
                    </div>
                )}

                {isTransfer && (
                    <div
                        className="mt-0.5 text-[11px] font-medium text-slate-500"
                        title="Imported as a Transfer: neither income nor expense. It still moves this account's balance in this direction."
                    >
                        Transfer
                        {candidate.type === "income"
                            ? " · In"
                            : candidate.type === "expense"
                                ? " · Out"
                                : ""}
                    </div>
                )}
            </td>

            <td className="px-4 py-4 text-sm">
                <ImportCategoryPicker
                    value={
                        candidate.categoryId ?? UNCATEGORIZED_OPTION_VALUE
                    }
                    options={categoryOptions}
                    direction={candidate.type}
                    disabled={importing}
                    categoriesLoading={categoriesLoading}
                    onChange={handleCategoryChange}
                />

                {customRuleCategoryNotice && (
                    <p
                        role="note"
                        data-testid="custom-rule-category-notice"
                        className="mt-1 w-40 text-[11px] leading-snug text-amber-700"
                    >
                        {customRuleCategoryNotice}
                    </p>
                )}
            </td>

            <td className="px-4 py-4 text-sm">
                <input
                    type="text"
                    value={notesDraft ?? candidate.notes ?? ""}
                    onChange={event => setNotesDraft(event.target.value)}
                    onBlur={event => {
                        onNotesCommit(
                            candidate.rowNumber,
                            event.target.value
                        );
                        setNotesDraft(null);
                    }}
                    placeholder="—"
                    disabled={importing}
                    className="h-8 w-36 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700 outline-none transition focus:border-slate-400 disabled:bg-slate-50"
                />
            </td>
        </tr>
    );

    if (!balanceReview && !memoLine) {
        return mainRow;
    }

    return (
        <Fragment>
            {mainRow}
            {balanceReview && (
                <BalanceReviewLine
                    review={balanceReview}
                    rowNumber={candidate.rowNumber}
                    importing={importing}
                    onSkipToggle={onBalanceSkipToggle}
                />
            )}
            {memoLine && (
                <MemoLineReviewLine
                    state={memoLine}
                    candidate={candidate}
                    importing={importing}
                    onInclude={onMemoLineInclude}
                    onSkip={onMemoLineSkip}
                />
            )}
        </Fragment>
    );
}

// The explanation line under a statement memo line. Skipped by default;
// "Include row" first shows the double-counting warning, and only
// "Include anyway" there actually includes it.
function MemoLineReviewLine({
    state,
    candidate,
    importing,
    onInclude,
    onSkip,
}: {
    state: MemoLineState;
    candidate: NormalizedTransactionCandidate;
    importing: boolean;
    onInclude?: (rowNumber: number) => void;
    onSkip?: (rowNumber: number) => void;
}) {
    const [confirming, setConfirming] = useState(false);

    const code = candidate.statementCode
        ? describeStatementCode(candidate.statementCode)
        : "a memo code";

    const included = state === "included";

    // What the statement says about the row: a code its legend defines as
    // neither debit nor credit, or no code at all (an uncoded line).
    const nature = candidate.statementCode?.uncoded
        ? "The statement prints no Debit/Credit code for this row, although its legend codes every posting - it may be an internal or informational entry, not a debit or credit."
        : `The statement marks this row with ${code}: not a debit or credit, and not part of the statement balance.`;

    const tone = included || confirming
        ? "border-amber-200 bg-amber-50 text-amber-800"
        : "border-slate-200 bg-slate-50 text-slate-600";

    return (
        <tr data-memo-line={confirming ? "confirming" : state}>
            <td colSpan={8} className="px-4 pb-3 pt-0">
                <div
                    role={included || confirming ? "alert" : "status"}
                    className={`flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border px-3 py-2 text-xs ${tone}`}
                >
                    <span className="inline-flex items-start gap-1.5">
                        <AlertTriangle size={14} className="mt-px shrink-0" />
                        <span>
                            {included ? (
                                <>
                                    <span className="font-semibold">
                                        {candidate.statementCode?.uncoded
                                            ? "Uncoded line included manually."
                                            : "Memo line included manually."}
                                    </span>{" "}
                                    {nature} Importing it may double-count the
                                    original transaction. Choose Income or
                                    Expense, or skip it again.
                                </>
                            ) : confirming ? (
                                <>
                                    <span className="font-semibold">
                                        {candidate.statementCode?.uncoded
                                            ? "Include this uncoded line?"
                                            : "Include this memo line?"}
                                    </span>{" "}
                                    It will create a transaction for an amount
                                    the statement does not add to the
                                    balance, which may double-count the original
                                    transaction. You will need to choose Income
                                    or Expense.
                                </>
                            ) : (
                                <>
                                    <span className="font-semibold">
                                        {candidate.statementCode?.uncoded
                                            ? "Skipped - uncoded statement line."
                                            : "Skipped - statement memo line."}
                                    </span>{" "}
                                    {nature} It will not be imported.
                                </>
                            )}
                        </span>
                    </span>

                    <span className="ml-auto inline-flex gap-2">
                        {included ? (
                            <button
                                type="button"
                                onClick={() => onSkip?.(candidate.rowNumber)}
                                disabled={importing}
                                className="rounded-md border border-current px-2 py-0.5 font-semibold transition hover:bg-white/60 disabled:opacity-50"
                            >
                                Skip row
                            </button>
                        ) : confirming ? (
                            <>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setConfirming(false);
                                        onInclude?.(candidate.rowNumber);
                                    }}
                                    disabled={importing}
                                    className="rounded-md border border-current px-2 py-0.5 font-semibold transition hover:bg-white/60 disabled:opacity-50"
                                >
                                    Include anyway
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setConfirming(false)}
                                    disabled={importing}
                                    className="rounded-md px-2 py-0.5 font-semibold transition hover:bg-white/60 disabled:opacity-50"
                                >
                                    Cancel
                                </button>
                            </>
                        ) : (
                            <button
                                type="button"
                                onClick={() => setConfirming(true)}
                                disabled={importing}
                                className="rounded-md border border-current px-2 py-0.5 font-semibold transition hover:bg-white/60 disabled:opacity-50"
                            >
                                Include row…
                            </button>
                        )}
                    </span>
                </div>
            </td>
        </tr>
    );
}

// The explanation line under a flagged row: what is wrong, the exact
// figures, and the one-click Skip / Include action.
function BalanceReviewLine({
    review,
    rowNumber,
    importing,
    onSkipToggle,
}: {
    review: BalanceRowReview;
    rowNumber: number;
    importing: boolean;
    onSkipToggle?: (rowNumber: number) => void;
}) {
    const mismatch = review.current ?? review.detected;

    const tone =
        review.status === "mismatch"
            ? "border-red-200 bg-red-50 text-red-800"
            : review.status === "corrected"
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-slate-200 bg-slate-50 text-slate-600";

    const headline =
        review.status === "corrected"
            ? `Corrected - this row now matches the statement balance of ${formatBalance(
                  mismatch.statementBalance
              )}.`
            : review.status === "skipped"
                ? "Skipped - this row will not be imported."
                : balanceMismatchHeadline(review);

    const figures: Array<[string, string]> = [
        ["Previous balance", formatBalance(mismatch.previousBalance)],
        [
            mismatch.type === "income" ? "+ Income" : "- Expense",
            formatBalance(mismatch.amount),
        ],
        ["Expected balance", formatBalance(mismatch.expectedBalance)],
        ["Statement balance", formatBalance(mismatch.statementBalance)],
        ["Difference", DIFFERENCE_FORMATTER.format(mismatch.difference)],
    ];

    return (
        <tr data-balance-review={review.status}>
            <td colSpan={8} className="px-4 pb-3 pt-0">
                <div
                    role={review.status === "mismatch" ? "alert" : "status"}
                    className={`flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border px-3 py-2 text-xs ${tone}`}
                >
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                        {review.status === "corrected" ? (
                            <CheckCircle2 size={14} />
                        ) : (
                            <AlertTriangle size={14} />
                        )}
                        {headline}
                    </span>

                    {review.status === "mismatch" &&
                        figures.map(([label, value]) => (
                            <span key={label} className="whitespace-nowrap">
                                {label}{" "}
                                <span className="font-semibold tabular-nums">
                                    {value}
                                </span>
                            </span>
                        ))}

                    {review.status !== "corrected" && (
                        <button
                            type="button"
                            onClick={() => onSkipToggle?.(rowNumber)}
                            disabled={importing}
                            className="ml-auto rounded-md border border-current px-2 py-0.5 font-semibold transition hover:bg-white/60 disabled:opacity-50"
                        >
                            {review.status === "skipped"
                                ? "Include row"
                                : "Skip row"}
                        </button>
                    )}
                </div>
            </td>
        </tr>
    );
}

export const ImportPreviewRow = memo(ImportPreviewRowComponent);
