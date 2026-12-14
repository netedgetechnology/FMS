import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import {
    processPdfText,
    type NormalizedTransactionCandidate,
} from "@financeos/import-engine";

import {
    applyPreviewOverrides,
    createEmptyPreviewOverrides,
    hasManualPreviewOverride,
    resolveImportBlockingError,
    type PreviewOverrides,
} from "./ImportsPage";
import {
    combinePreviewErrors,
    countReadyRows,
} from "./importBalanceReview";
import {
    effectiveSkippedRowNumbers,
    includeMemoLine,
    memoLineRowNumbers,
    memoLineState,
    setMemoLineDirection,
    skipMemoLine,
    withoutResolvedMemoLineErrors,
} from "./importMemoLines";
import {
    ImportPreviewRow,
    type ImportPreviewRowProps,
} from "./ImportPreviewRow";
import {
    decodeDraftState,
    encodeDraftState,
    type ImportDraftState,
} from "./importDraft";
import {
    SEEDED_ACTIVE_PAYMENT_TYPE_OPTIONS,
    SEEDED_PAYMENT_TYPE_LIST,
} from "@/modules/payment-types/testing/seededPaymentTypes";

// ---------------------------------------------------------------------
// Statement memo lines in the Import Preview (see importMemoLines.ts).
//
// Runs the page's real derivation in the order ImportsPage uses it, on a
// synthetic credit-card statement whose legend defines M=Monthly
// Installments:
//   memoLineRowNumbers -> effectiveSkippedRowNumbers
//   -> applyPreviewOverrides -> combinePreviewErrors / countReadyRows
//   -> resolveImportBlockingError
// ---------------------------------------------------------------------

const STATEMENT = [
    "TEST CARD STATEMENT",
    "C=Credit ; D=Debit; FP=Flexipay; M=Monthly Installments; T=Temporary Credit.",
    "Transaction Details Date Amount",
    "01 Apr 26 PAYMENT RECEIVED 000000000TESTPAY000005 20,000.00 C",
    "13 Apr 26 ONLINE STORE PURCHASE CITY IN 2,450.00 D",
    "15 Apr 26 FP EMI 09/09(EXCL TAX 23.75) 5,250.40 M",
    "15 Apr 26 INTEREST ON EMI 65.20 D",
].join("\n");

const preview = processPdfText(STATEMENT, "CREDIT_CARD_PDF");
const MEMO_ROW = 3;

function derive(overrides: PreviewOverrides = createEmptyPreviewOverrides()) {
    const memoRows = memoLineRowNumbers(preview.candidates);
    const skipped = effectiveSkippedRowNumbers(
        overrides.skipped,
        memoRows,
        overrides.includedMemoLines
    );
    const candidates = applyPreviewOverrides(preview.candidates, overrides);
    const errors = combinePreviewErrors(
        withoutResolvedMemoLineErrors(
            preview.validation.errors,
            candidates,
            memoRows
        ),
        skipped,
        []
    );
    const errorRowNumbers = new Set(errors.map(error => error.rowNumber));
    const readyRows = countReadyRows(
        candidates,
        errorRowNumbers,
        new Map(),
        skipped
    );

    return {
        memoRows,
        skipped,
        candidates,
        errors,
        readyRows,
        memoState: memoLineState(MEMO_ROW, memoRows, skipped),
        blocking: resolveImportBlockingError({
            hasAccount: true,
            hasFile: true,
            hasPreview: true,
            errorRows: errorRowNumbers.size,
            readyRows,
            balanceMismatchRows: 0,
        }),
    };
}

describe("memo line - default", () => {
    it("the engine marks only the M row as a memo line, with its code kept raw", () => {
        const memo = preview.candidates[MEMO_ROW - 1]!;

        expect(memo.type).toBeNull();
        expect(memo.amount).toBe(5250.4);
        expect(memo.statementCode).toEqual({
            code: "M",
            meaning: "Monthly Installments",
            memo: true,
        });
        expect(memo.rawData["Statement Code"]).toBe("M");
        expect(Array.from(memoLineRowNumbers(preview.candidates))).toEqual([
            MEMO_ROW,
        ]);
    });

    it("is skipped by default: no error, not Ready, import not blocked", () => {
        const result = derive();

        expect(result.memoState).toBe("skipped");
        expect(Array.from(result.skipped)).toEqual([MEMO_ROW]);
        expect(result.errors).toEqual([]);
        expect(result.readyRows).toBe(3);
        expect(result.blocking).toBeNull();
    });

    it("the default comes from the rows, so a fresh override state is not a manual edit", () => {
        expect(
            hasManualPreviewOverride(MEMO_ROW, createEmptyPreviewOverrides())
        ).toBe(false);
    });

    it("a statement without memo lines keeps the user's own skip set object", () => {
        const skipped = new Set([2]);

        expect(
            effectiveSkippedRowNumbers(skipped, new Set(), new Set())
        ).toBe(skipped);
    });
});

describe("memo line - explicit inclusion", () => {
    it("once included, it needs Income or Expense before the import can run", () => {
        const included = includeMemoLine(
            createEmptyPreviewOverrides(),
            MEMO_ROW
        );
        const result = derive(included);

        expect(result.memoState).toBe("included");
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]!.rowNumber).toBe(MEMO_ROW);
        expect(result.errors[0]!.message).toContain("may double-count");
        expect(result.readyRows).toBe(3);
        expect(result.blocking).not.toBeNull();
        expect(hasManualPreviewOverride(MEMO_ROW, included)).toBe(true);
    });

    it("with a chosen direction it becomes Ready like any row", () => {
        const overrides = setMemoLineDirection(
            includeMemoLine(createEmptyPreviewOverrides(), MEMO_ROW),
            MEMO_ROW,
            "expense"
        );
        const result = derive(overrides);

        expect(result.candidates[MEMO_ROW - 1]!.type).toBe("expense");
        expect(result.candidates[MEMO_ROW - 1]!.amount).toBe(5250.4);
        expect(result.errors).toEqual([]);
        expect(result.readyRows).toBe(4);
        expect(result.blocking).toBeNull();
    });

    it("skipping it again restores the default and drops the chosen direction", () => {
        const included = setMemoLineDirection(
            includeMemoLine(createEmptyPreviewOverrides(), MEMO_ROW),
            MEMO_ROW,
            "income"
        );
        const skippedAgain = skipMemoLine(included, MEMO_ROW);
        const result = derive(skippedAgain);

        expect(result.memoState).toBe("skipped");
        expect(skippedAgain.direction.has(MEMO_ROW)).toBe(false);
        expect(skippedAgain.includedMemoLines.has(MEMO_ROW)).toBe(false);
        expect(result.candidates[MEMO_ROW - 1]!.type).toBeNull();
        expect(result.errors).toEqual([]);
    });
});

describe("memo line - resolved type errors", () => {
    it("only the included memo line's own type error is cleared, never another row's", () => {
        const errors = [
            { rowNumber: MEMO_ROW, field: "type", message: "memo" },
            { rowNumber: MEMO_ROW, field: "transactionDate", message: "date" },
            { rowNumber: 2, field: "type", message: "other" },
        ];
        const candidates = preview.candidates.map(candidate =>
            candidate.rowNumber === MEMO_ROW || candidate.rowNumber === 2
                ? { ...candidate, type: "expense" as const }
                : candidate
        );

        expect(
            withoutResolvedMemoLineErrors(
                errors,
                candidates,
                memoLineRowNumbers(preview.candidates)
            )
        ).toEqual([errors[1], errors[2]]);
    });
});

describe("memo line - draft save and restore", () => {
    function state(overrides: PreviewOverrides): ImportDraftState {
        return {
            accountId: "account-1",
            importType: "CREDIT_CARD_PDF",
            file: {
                name: "card.pdf",
                size: null,
                lastModified: null,
                fingerprint: null,
            },
            mappingName: "",
            matchedMapping: null,
            overrides,
            selfLearningDisabledRows: new Map(),
            categoryScope: null,
            showAffectedRowsOnly: false,
        };
    }

    const roundTrip = (draft: ImportDraftState) =>
        decodeDraftState(
            JSON.parse(JSON.stringify(encodeDraftState(draft)))
        );

    it("restores an explicitly included memo line", () => {
        const restored = roundTrip(
            state(includeMemoLine(createEmptyPreviewOverrides(), MEMO_ROW))
        );

        expect(Array.from(restored.overrides.includedMemoLines)).toEqual([
            MEMO_ROW,
        ]);
    });

    it("a draft saved before memo lines existed restores with every memo line skipped", () => {
        const json = JSON.parse(
            JSON.stringify(encodeDraftState(state(createEmptyPreviewOverrides())))
        );
        delete json.overrides.includedMemoLines;

        const restored = decodeDraftState(json);

        expect(restored.overrides.includedMemoLines.size).toBe(0);
        expect(
            memoLineState(
                MEMO_ROW,
                memoLineRowNumbers(preview.candidates),
                effectiveSkippedRowNumbers(
                    restored.overrides.skipped,
                    memoLineRowNumbers(preview.candidates),
                    restored.overrides.includedMemoLines
                )
            )
        ).toBe("skipped");
    });
});

describe("memo line - preview row", () => {
    function props(
        candidate: NormalizedTransactionCandidate,
        extra: Partial<ImportPreviewRowProps> = {}
    ): ImportPreviewRowProps {
        const noop = () => {};

        return {
            candidate,
            displayNumber: 1,
            hasErrors: false,
            isDuplicate: false,
            isTransfer: false,
            indicatorState: "blank",
            indicatorClickable: false,
            hasMatchedLearnedRule: false,
            importing: false,
            directionCategoryOptions: [],
            categories: [],
            categoriesLoading: false,
            paymentTypeOptions: SEEDED_ACTIVE_PAYMENT_TYPE_OPTIONS,
            paymentTypes: SEEDED_PAYMENT_TYPE_LIST,
            onToggleSelfLearning: noop,
            onPayeeCommit: noop,
            onTransactionTypeChange: noop,
            onCategoryChange: noop,
            onNotesCommit: noop,
            onViewDescription: noop,
            ...extra,
        };
    }

    const render = (p: ImportPreviewRowProps) =>
        renderToStaticMarkup(
            createElement(
                "table",
                null,
                createElement("tbody", null, createElement(ImportPreviewRow, p))
            )
        ).replace(/<!-- -->/g, "");

    const memo = preview.candidates[MEMO_ROW - 1]!;

    it("a skipped memo line explains why, shows the amount unsigned, and offers Include", () => {
        const html = render(props(memo, { memoLine: "skipped" }));

        expect(html).toContain('data-memo-line="skipped"');
        expect(html).toContain("Skipped - statement memo line.");
        expect(html).toContain("code M (Monthly Installments)");
        expect(html).toContain("It will not be imported.");
        expect(html).toContain("Include row…");
        expect(html).not.toContain("Include anyway");
        expect(html).toContain("₹5,250.40");
        expect(html).not.toContain("+₹5,250.40");
        expect(html).not.toContain("Income or Expense for this memo line");
    });

    it("an included memo line warns about double-counting and asks for a direction", () => {
        const html = render(props(memo, { memoLine: "included" }));

        expect(html).toContain('data-memo-line="included"');
        expect(html).toContain("Memo line included manually.");
        expect(html).toContain("may double-count");
        expect(html).toContain("Income or Expense for this memo line");
        expect(html).toContain("Choose…");
        expect(html).toContain("Skip row");
    });

    it("any other row renders exactly one row with no memo line", () => {
        const html = render(props(preview.candidates[0]!));

        expect(html.match(/<tr/g)).toHaveLength(1);
        expect(html).not.toContain("data-memo-line");
    });
});
