import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import {
    processPdfText,
    type NormalizedTransactionCandidate,
} from "@financeos/import-engine";

import type { ImportBatch, ImportRow } from "../types";
import { ImportService } from "../services/ImportService";
import { learningKeyForCandidate } from "../services/learningKey";

import {
    applyPreviewOverrides,
    createEmptyPreviewOverrides,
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
    SEEDED_ACTIVE_PAYMENT_TYPE_OPTIONS,
    SEEDED_PAYMENT_TYPE_LIST,
} from "@/modules/payment-types/testing/seededPaymentTypes";

// ---------------------------------------------------------------------
// Uncoded statement lines in the Import Preview and the import itself.
//
// The August 2025 card statement printed "TRANSFER TO MERCHANT EMI
// 87,363.17" with no posting code; its type error blocked the whole
// import. It is now an uncoded line (see statementCodes.ts in
// @financeos/import-engine), handled by the memo-line flow: skipped by
// default (import no longer blocked), included only explicitly after
// the double-counting warning, and then only with a manual direction.
// Runs the page's real derivation (as ImportsPage.memoLines.test.ts)
// and the real ImportService.importCandidates.
// ---------------------------------------------------------------------

const STATEMENT = [
    "TEST CARD STATEMENT",
    "C=Credit ; D=Debit; FP=Flexipay; M=Monthly Installments; T=Temporary Credit.",
    "Transaction Details Date Amount",
    "11 Aug 25 PAYMENT RECEIVED 000000000TESTPAY000003 50,000.00 C",
    "12 Aug 25 #TEST ELECTRONICS AHMEDABAD IN (Pay in EMIs) 93,098.00 D",
    "14 Aug 25 TRANSFER TO MERCHANT EMI 87,363.17",
    "15 Aug 25 FP EMI 01/09(EXCL TAX 148.94) 10,043.72 M",
    "15 Aug 25 INTEREST ON EMI 827.47 D",
].join("\n");

const preview = processPdfText(STATEMENT, "CREDIT_CARD_PDF");
const UNCODED_ROW = 3;
const M_ROW = 4;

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
        skipped,
        candidates,
        errors,
        readyRows,
        state: memoLineState(UNCODED_ROW, memoRows, skipped),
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

describe("uncoded line - preview", () => {
    it("is skipped by default and no longer blocks the import", () => {
        const result = derive();

        expect(preview.candidates[UNCODED_ROW - 1]!.statementCode).toEqual({
            code: "",
            meaning: null,
            memo: true,
            uncoded: true,
        });
        expect(result.state).toBe("skipped");
        expect(Array.from(result.skipped).sort()).toEqual([UNCODED_ROW, M_ROW]);
        expect(result.errors).toEqual([]);
        expect(result.readyRows).toBe(3);
        expect(result.blocking).toBeNull();
    });

    it("once explicitly included it needs a manual direction before import", () => {
        const included = includeMemoLine(
            createEmptyPreviewOverrides(),
            UNCODED_ROW
        );
        const result = derive(included);

        expect(result.state).toBe("included");
        expect(result.candidates[UNCODED_ROW - 1]!.type).toBeNull();
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]!.message).toMatch(/^Uncoded line: /);
        expect(result.blocking).not.toBeNull();

        const withDirection = derive(
            setMemoLineDirection(included, UNCODED_ROW, "expense")
        );

        expect(withDirection.candidates[UNCODED_ROW - 1]!.type).toBe("expense");
        expect(withDirection.errors).toEqual([]);
        expect(withDirection.readyRows).toBe(4);
    });

    it("skipping it again drops the direction", () => {
        const back = skipMemoLine(
            setMemoLineDirection(
                includeMemoLine(createEmptyPreviewOverrides(), UNCODED_ROW),
                UNCODED_ROW,
                "income"
            ),
            UNCODED_ROW
        );

        expect(derive(back).state).toBe("skipped");
        expect(back.direction.has(UNCODED_ROW)).toBe(false);
    });

    it("the M memo line and the D/C rows are unaffected", () => {
        const m = preview.candidates[M_ROW - 1]!;

        expect(m.statementCode).toEqual({
            code: "M",
            meaning: "Monthly Installments",
            memo: true,
        });
        expect(
            preview.candidates
                .filter(candidate => !candidate.statementCode)
                .map(candidate => [candidate.amount, candidate.type])
        ).toEqual([
            [50000, "income"],
            [93098, "expense"],
            [827.47, "expense"],
        ]);
    });
});

describe("uncoded line - learning key", () => {
    it("has its own memo key, never an ordinary D/C or M key", () => {
        const uncoded = preview.candidates[UNCODED_ROW - 1]!;

        expect(learningKeyForCandidate(uncoded)).toBe(
            "MEMO:UNCODED|TRANSFER TO MERCHANT EMI"
        );
        expect(
            learningKeyForCandidate({ ...uncoded, type: "expense" })
        ).toBe("MEMO:UNCODED|TRANSFER TO MERCHANT EMI");
        expect(learningKeyForCandidate(preview.candidates[M_ROW - 1]!)).toBe(
            "MEMO:M|FP EMI #/#(EXCL TAX #.#)"
        );
    });
});

describe("uncoded line - preview row", () => {
    const noop = () => {};
    const render = (extra: Partial<ImportPreviewRowProps>) =>
        renderToStaticMarkup(
            createElement(
                "table",
                null,
                createElement(
                    "tbody",
                    null,
                    createElement(ImportPreviewRow, {
                        candidate: preview.candidates[UNCODED_ROW - 1]!,
                        displayNumber: UNCODED_ROW,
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
                    })
                )
            )
        ).replace(/<!-- -->/g, "");

    it("a skipped uncoded line says the statement printed no code", () => {
        const html = render({ memoLine: "skipped" });

        expect(html).toContain("Skipped - uncoded statement line.");
        expect(html).toContain("prints no Debit/Credit code");
        expect(html).toContain("It will not be imported.");
        expect(html).toContain("Include row…");
    });

    it("an included uncoded line warns about double-counting and asks for a direction", () => {
        const html = render({ memoLine: "included" });

        expect(html).toContain("Uncoded line included manually.");
        expect(html).toContain("may double-count");
        expect(html).toContain("Choose…");
    });
});

// The real importCandidates with in-memory stores.
function makeService() {
    let batchRow: ImportBatch = {
        id: "batch-1",
        accountId: "card",
        importType: "CREDIT_CARD_PDF",
        sourceFileName: "card.pdf",
        status: "PENDING",
        totalRows: 0,
        importedRows: 0,
        duplicateRows: 0,
        failedRows: 0,
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
    };
    const importRows = new Map<string, ImportRow>();
    const created: Array<Record<string, unknown>> = [];
    const service = new ImportService();

    Object.defineProperty(service, "batchRepository", {
        value: {
            async getById() {
                return batchRow;
            },
            async create(request: Partial<ImportBatch>) {
                batchRow = { ...batchRow, ...request } as ImportBatch;
            },
            async update(request: Partial<ImportBatch> & { id: string }) {
                batchRow = { ...batchRow, ...request } as ImportBatch;
            },
        },
    });
    Object.defineProperty(service, "rowRepository", {
        value: {
            async getByBatchId() {
                return Array.from(importRows.values());
            },
            async create(row: ImportRow) {
                importRows.set(row.id, row);
                return row;
            },
            async update(request: Partial<ImportRow> & { id: string }) {
                const existing = importRows.get(request.id);

                if (existing) {
                    importRows.set(request.id, { ...existing, ...request });
                }
            },
        },
    });
    Object.defineProperty(service, "transactionRepository", {
        value: {
            async findDuplicate() {
                return null;
            },
        },
    });
    Object.defineProperty(service, "transactionService", {
        value: {
            async create(request: Record<string, unknown>) {
                created.push(request);
                return `txn-${created.length}`;
            },
            async findDuplicate() {
                return null;
            },
        },
    });
    Object.defineProperty(service, "counterpartyRuleRepository", {
        value: {
            async findByAccountAndPattern() {
                return null;
            },
            async upsert() {
                return null;
            },
        },
    });

    return { service, created, batch: () => batchRow };
}

const withType = (
    rowNumber: number,
    type: NormalizedTransactionCandidate["type"]
) =>
    preview.candidates.map(candidate =>
        candidate.rowNumber === rowNumber ? { ...candidate, type } : candidate
    );

describe("uncoded line - import", () => {
    it("left skipped, it creates no transaction and is not in the totals", async () => {
        const { service, created, batch } = makeService();

        await service.importCandidates(
            "card",
            "card.pdf",
            "CREDIT_CARD_PDF",
            preview.candidates
        );

        expect(created.map(request => request.amount)).toEqual([
            50000, 93098, 827.47,
        ]);
        expect(batch().totalRows).toBe(3);
        expect(batch().importedRows).toBe(3);
    });

    it("even with a direction set, it is dropped unless explicitly included", async () => {
        const { service, created } = makeService();

        await service.importCandidates(
            "card",
            "card.pdf",
            "CREDIT_CARD_PDF",
            withType(UNCODED_ROW, "expense")
        );

        expect(created.some(request => request.amount === 87363.17)).toBe(
            false
        );
    });

    it("included without a direction, nothing at all is created", async () => {
        const { service, created } = makeService();

        const result = await service.importCandidates(
            "card",
            "card.pdf",
            "CREDIT_CARD_PDF",
            preview.candidates,
            null,
            undefined,
            undefined,
            { includedMemoRowNumbers: new Set([UNCODED_ROW]) }
        );

        expect(result.importedRows).toBe(0);
        expect(created).toEqual([]);
    });

    it("explicitly included with a chosen direction, it is imported as chosen", async () => {
        const { service, created, batch } = makeService();

        await service.importCandidates(
            "card",
            "card.pdf",
            "CREDIT_CARD_PDF",
            withType(UNCODED_ROW, "expense"),
            null,
            undefined,
            undefined,
            { includedMemoRowNumbers: new Set([UNCODED_ROW]) }
        );

        expect(created.map(request => request.amount)).toEqual([
            50000, 93098, 87363.17, 827.47,
        ]);
        expect(batch().totalRows).toBe(4);
    });
});
