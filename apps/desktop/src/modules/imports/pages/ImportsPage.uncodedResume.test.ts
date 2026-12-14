import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
    processPdfText,
    type NormalizedTransactionCandidate,
} from "@financeos/import-engine";

import type { CustomImportRule, ImportDraftRecord } from "../types";
import {
    ImportService,
    reapplyCustomImportRules,
    reapplyCustomImportRulesIfChanged,
    type CsvPreviewResultWithLearning,
    type TransactionPatternRuleStore,
} from "../services/ImportService";

import {
    applyPreviewOverrides,
    createEmptyPreviewOverrides,
    resolveImportBlockingError,
    withRefreshedMemoLineLearning,
    type PreviewOverrides,
} from "./ImportsPage";
import {
    IMPORT_DRAFT_FORMAT_VERSION,
    encodeDraftPreview,
    encodeDraftState,
    parseImportDraft,
    withRefreshedStatementCodes,
    type RestoredImportDraft,
} from "./importDraft";
import {
    combinePreviewErrors,
    countReadyRows,
} from "./importBalanceReview";
import {
    effectiveSkippedRowNumbers,
    memoLineRowNumbers,
    memoLineState,
    withoutResolvedMemoLineErrors,
} from "./importMemoLines";

// ---------------------------------------------------------------------
// Resuming an Import Draft saved before uncoded lines existed.
//
// Regression (2026-12-09): the August 2025 card-statement draft was saved
// at 00:26, before the uncoded-line classification (00:40). Its row 55,
// "TRANSFER TO MERCHANT EMI 87,363.17" (printed with no posting code),
// was saved with no statementCode and the generic "Transaction type could
// not be determined." error - and resuming put that back verbatim, so the
// screen showed 56 Ready / 1 Error and blocked the import although a
// fresh preview classifies the row as a skipped uncoded line.
//
// Resuming now re-runs the statement-code classification on the SAVED
// document (withRefreshedStatementCodes) before the memo-line learning
// refresh. Runs handleResumeDraft's derivation step for step and the
// page's own Ready / error derivation.
// ---------------------------------------------------------------------

const ACCOUNT = "card-account";
const LEGEND =
    "C=Credit ; D=Debit; EN=Encash; FP=Flexipay; EMD=Easy Money Draft; BT=Balance Transfer; M=Monthly Installments; TAD=Total Amount Due; T=Temporary Credit.";
const GENERIC = "Transaction type could not be determined.";

const UNCODED_ROW = 55;
const M_ROW = 7;

function letters(n: number): string {
    let out = "";

    for (let value = n; value > 0; value = Math.floor((value - 1) / 26)) {
        out = String.fromCharCode(65 + ((value - 1) % 26)) + out;
    }

    return out;
}

// 57 rows laid out like the real August 2025 statement: the M instalment
// line at row 7, the uncoded transfer at row 55.
function augustStatement(legend: string | null = LEGEND): string {
    const rows = [
        "11 Aug 25 PAYMENT RECEIVED 000000000TESTPAY000003 1,00,000.00 C",
        "12 Aug 25 #TEST ELECTRONICS AHMEDABAD IN (Pay in EMIs) 93,098.00 D",
        "13 Aug 25 WORKSTATUS GURUGRAM IN 941.64 D",
        "13 Aug 25 TEST CAFE AHMEDABAD IN 250.00 D",
        "13 Aug 25 TEST PHARMACY AHMEDABAD IN 410.00 D",
        "14 Aug 25 MANUFACTURER CASHBACK CR 5,734.83 C",
        "15 Aug 25 FP EMI 01/09(EXCL TAX 148.94) 10,043.72 M",
    ];

    for (let n = 8; n <= 54; n++) {
        rows.push(`14 Aug 25 TEST SHOP ${letters(n)} AHMEDABAD IN ${100 + n}.00 D`);
    }

    rows.push(
        "14 Aug 25 TRANSFER TO MERCHANT EMI 87,363.17",
        "14 Aug 25 SHREE GAS STATION AHMEDABAD IN 591.48 D",
        "15 Aug 25 FIN CHARGE ON RETAIL (EXCL TAX 1543.66) 8,575.89 D"
    );

    return [
        "TEST CARD STATEMENT",
        ...(legend ? [legend] : []),
        "Transaction Details Date Amount",
        ...rows,
    ].join("\n");
}

const RULE: CustomImportRule = {
    id: "rule-workstatus",
    accountId: ACCOUNT,
    keyword: "WORKSTATUS",
    payee: "Workstatus",
    notes: "Desktop Monitoring Software",
    categoryId: null,
    transactionType: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
};

// The preview exactly as the page builds it today (engine + custom rule).
function currentPreview(legend: string | null = LEGEND): CsvPreviewResultWithLearning {
    const result = processPdfText(augustStatement(legend), "CREDIT_CARD_PDF");

    return reapplyCustomImportRules(
        {
            ...result,
            duplicates: new Map(),
            matchedLearnedRuleRowNumbers: new Set(),
            customRuleState: {
                candidatesBeforeCustomRules: result.candidates,
                learnedRuleRowNumbers: new Set(),
                applications: new Map(),
            },
        } as CsvPreviewResultWithLearning,
        [RULE]
    );
}

// The same preview in the shape the app saved before uncoded lines
// existed: the uncoded row has no statementCode (in both saved row lists)
// and the generic type error. Document, mapping and every other row are
// exactly what the current parser produces (verified on the real file:
// all 57 document rows identical).
function preFixPreview(): CsvPreviewResultWithLearning {
    const preview = currentPreview();
    const strip = (candidates: NormalizedTransactionCandidate[]) =>
        candidates.map(candidate => {
            if (candidate.rowNumber !== UNCODED_ROW) {
                return candidate;
            }

            const { statementCode: _dropped, ...rest } = candidate;

            return rest as NormalizedTransactionCandidate;
        });

    return {
        ...preview,
        candidates: strip(preview.candidates),
        validation: {
            ...preview.validation,
            errors: preview.validation.errors.map(error =>
                error.rowNumber === UNCODED_ROW
                    ? { ...error, message: GENERIC }
                    : error
            ),
        },
        customRuleState: {
            ...preview.customRuleState!,
            candidatesBeforeCustomRules: strip(
                preview.customRuleState!.candidatesBeforeCustomRules
            ),
        },
    };
}

// The user's edits as in the live draft (row 7 included as Expense, a
// category on row 55) plus a manual edit of every other kind.
function userEdits(extra: Partial<PreviewOverrides> = {}): PreviewOverrides {
    return {
        ...createEmptyPreviewOverrides(),
        payee: new Map([[2, "Navdeep Electronics"]]),
        transactionType: new Map([[4, "UPI"]]),
        notes: new Map([[5, "Medicines"]]),
        categoryId: new Map([
            [UNCODED_ROW, "cat-emi"],
            [10, "cat-shopping"],
        ]),
        direction: new Map([[M_ROW, "expense"]]),
        includedMemoLines: new Set([M_ROW]),
        ...extra,
    };
}

function draftRecord(
    preview: CsvPreviewResultWithLearning,
    overrides: PreviewOverrides = userEdits()
): ImportDraftRecord {
    return {
        id: "draft-aug",
        formatVersion: IMPORT_DRAFT_FORMAT_VERSION,
        accountId: ACCOUNT,
        importType: "CREDIT_CARD_PDF",
        fileName: "CardStatement_2025-08-15.pdf",
        rowCount: preview.candidates.length,
        createdAt: "2026-12-08T18:56:09.444Z",
        updatedAt: "2026-12-09T15:50:25.935Z",
        previewJson: JSON.stringify(encodeDraftPreview(preview)),
        stateJson: JSON.stringify(
            encodeDraftState({
                accountId: ACCOUNT,
                importType: "CREDIT_CARD_PDF",
                file: {
                    name: "CardStatement_2025-08-15.pdf",
                    size: null,
                    lastModified: null,
                    fingerprint: null,
                },
                mappingName: "SBI Card",
                matchedMapping: null,
                overrides,
                selfLearningDisabledRows: new Map(),
                categoryScope: null,
                showAffectedRowsOnly: false,
            })
        ),
    };
}

// An ImportService whose stores record every lookup and refuse any write.
function makeService() {
    const writes: string[] = [];
    const lookups: string[] = [];
    const service = new ImportService();
    const fail = (what: string) => async () => {
        writes.push(what);
        throw new Error(`${what} must not be called while resuming`);
    };

    const store: TransactionPatternRuleStore = {
        async findByAccountAndPattern(_accountId, pattern) {
            lookups.push(pattern);
            return null;
        },
        upsert: fail("rule upsert"),
    };

    Object.defineProperty(service, "counterpartyRuleRepository", {
        value: { ...store, deleteAll: fail("rule deleteAll") },
    });
    Object.defineProperty(service, "transactionService", {
        value: { create: fail("transaction create") },
    });
    Object.defineProperty(service, "transactionRepository", {
        value: { create: fail("transaction create") },
    });
    Object.defineProperty(service, "batchRepository", {
        value: { create: fail("batch create"), update: fail("batch update") },
    });
    Object.defineProperty(service, "rowRepository", {
        value: { create: fail("row create"), update: fail("row update") },
    });

    return { service, writes, lookups };
}

// handleResumeDraft's derivation, step for step. `refresh: false` = the
// behaviour before this fix.
async function resume(
    record: ImportDraftRecord,
    service: ImportService,
    refresh = true
) {
    const parsed = parseImportDraft(record);
    const refreshed = refresh ? withRefreshedStatementCodes(parsed) : parsed;
    const learning = await service.resolveMemoLineLearning(
        refreshed.state.accountId,
        refreshed.preview.candidates
    );
    const restored = withRefreshedMemoLineLearning(refreshed, learning);

    return {
        parsed,
        refreshed,
        preview: reapplyCustomImportRulesIfChanged(restored.preview, [RULE]),
        overrides: restored.state.overrides,
    };
}

// The page's Ready / error derivation (as ImportsPage.uncodedLines.test.ts).
function derive(
    preview: { candidates: NormalizedTransactionCandidate[]; validation: { errors: { rowNumber: number; field?: string; message: string }[] } },
    overrides: PreviewOverrides
) {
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
        candidates,
        skipped,
        errors,
        readyRows,
        uncodedState: memoLineState(UNCODED_ROW, memoRows, skipped),
        mState: memoLineState(M_ROW, memoRows, skipped),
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

function withoutStatementCode(candidate: NormalizedTransactionCandidate) {
    const { statementCode: _code, ...rest } = candidate;

    return rest;
}

const byRow = (
    candidates: readonly NormalizedTransactionCandidate[],
    rowNumber: number
) => candidates.find(candidate => candidate.rowNumber === rowNumber)!;

describe("fixture sanity", () => {
    it("the current parser makes row 55 uncoded and row 7 an M memo line; the fixture is the pre-fix shape", () => {
        const current = currentPreview();
        const old = preFixPreview();

        expect(current.candidates).toHaveLength(57);
        expect(byRow(current.candidates, UNCODED_ROW)).toMatchObject({
            description: "TRANSFER TO MERCHANT EMI",
            amount: 87363.17,
            type: null,
            statementCode: { code: "", memo: true, uncoded: true },
        });
        expect(byRow(current.candidates, M_ROW).statementCode).toEqual({
            code: "M",
            meaning: "Monthly Installments",
            memo: true,
        });
        expect(old.document.statementCodes?.memoCodes).toEqual(["M"]);

        const saved = JSON.parse(draftRecord(old).previewJson);
        const saved55 = saved.candidates.find(
            (candidate: { rowNumber: number }) => candidate.rowNumber === UNCODED_ROW
        );

        expect(saved55).not.toHaveProperty("statementCode");
        expect(
            saved.validation.errors.filter(
                (error: { rowNumber: number }) => error.rowNumber === UNCODED_ROW
            )
        ).toEqual([{ rowNumber: UNCODED_ROW, field: "type", message: GENERIC }]);
    });
});

describe("resuming an August 2025 draft saved before uncoded lines", () => {
    it("baseline: without the refresh it reproduces the reported screen (56 Ready, 1 Error, generic message)", async () => {
        const resumed = await resume(
            draftRecord(preFixPreview()),
            makeService().service,
            false
        );
        const shown = derive(resumed.preview, resumed.overrides);

        expect(shown.readyRows).toBe(56);
        expect(shown.errors).toEqual([
            { rowNumber: UNCODED_ROW, field: "type", message: GENERIC },
        ]);
        expect(shown.uncodedState).toBeUndefined();
        expect(shown.blocking).not.toBeNull();
    });

    it("1-2. row 55 becomes an uncoded line, skipped by default", async () => {
        const resumed = await resume(draftRecord(preFixPreview()), makeService().service);
        const shown = derive(resumed.preview, resumed.overrides);

        expect(byRow(resumed.preview.candidates, UNCODED_ROW).statementCode).toEqual({
            code: "",
            meaning: null,
            memo: true,
            uncoded: true,
        });
        expect(
            byRow(
                resumed.preview.customRuleState!.candidatesBeforeCustomRules,
                UNCODED_ROW
            ).statementCode
        ).toEqual({ code: "", meaning: null, memo: true, uncoded: true });
        expect(shown.uncodedState).toBe("skipped");
        expect(shown.skipped.has(UNCODED_ROW)).toBe(true);
        expect(resumed.overrides.includedMemoLines.has(UNCODED_ROW)).toBe(false);
    });

    it("3. the old generic error is replaced by the uncoded-line message, and it no longer counts", async () => {
        const resumed = await resume(draftRecord(preFixPreview()), makeService().service);
        const rowErrors = resumed.preview.validation.errors.filter(
            error => error.rowNumber === UNCODED_ROW
        );

        expect(rowErrors).toHaveLength(1);
        expect(rowErrors[0]!.field).toBe("type");
        expect(rowErrors[0]!.message).toMatch(/^Uncoded line: /);
        expect(
            resumed.preview.validation.errors.some(error => error.message === GENERIC)
        ).toBe(false);
        // Exactly what a fresh preview holds for every row.
        expect(resumed.preview.validation.errors).toEqual(
            currentPreview().validation.errors
        );
        expect(derive(resumed.preview, resumed.overrides).errors).toEqual([]);
    });

    it("4. Ready / error counts are recalculated: 56 Ready, 0 errors, import no longer blocked", async () => {
        const resumed = await resume(draftRecord(preFixPreview()), makeService().service);
        const shown = derive(resumed.preview, resumed.overrides);

        // 57 rows - row 55 skipped (uncoded) = 56; row 7 included as Expense.
        expect(shown.readyRows).toBe(56);
        expect(shown.errors).toEqual([]);
        expect(shown.blocking).toBeNull();
        expect(Array.from(shown.skipped)).toEqual([UNCODED_ROW]);

        // Same counts as a fresh preview with the same edits.
        const fresh = derive(currentPreview(), userEdits());

        expect(fresh.readyRows).toBe(shown.readyRows);
        expect(fresh.errors).toEqual(shown.errors);
    });

    it("5. every manual edit and memo-line decision is kept", async () => {
        const resumed = await resume(draftRecord(preFixPreview()), makeService().service);
        const { overrides } = resumed;
        const shown = derive(resumed.preview, overrides);

        expect(Array.from(overrides.payee)).toEqual([[2, "Navdeep Electronics"]]);
        expect(Array.from(overrides.transactionType)).toEqual([[4, "UPI"]]);
        expect(Array.from(overrides.notes)).toEqual([[5, "Medicines"]]);
        expect(Array.from(overrides.categoryId)).toEqual([
            [UNCODED_ROW, "cat-emi"],
            [10, "cat-shopping"],
        ]);
        expect(Array.from(overrides.direction)).toEqual([[M_ROW, "expense"]]);
        expect(Array.from(overrides.includedMemoLines)).toEqual([M_ROW]);

        expect(shown.mState).toBe("included");
        expect(byRow(shown.candidates, M_ROW).type).toBe("expense");
        expect(byRow(shown.candidates, 2).payee).toBe("Navdeep Electronics");
        expect(byRow(shown.candidates, 4).transactionType).toBe("UPI");
        expect(byRow(shown.candidates, 5).notes).toBe("Medicines");
        expect(byRow(shown.candidates, 10).categoryId).toBe("cat-shopping");
        // The custom rule's values survive resume.
        expect(byRow(shown.candidates, 3)).toMatchObject({
            payee: "Workstatus",
            notes: "Desktop Monitoring Software",
        });
        expect(resumed.preview.customRuleState!.applications.has(3)).toBe(true);
    });

    it("previously skipped lines are not included; a direction chosen on the old error row does not include it", async () => {
        for (const extra of [
            { skipped: new Set([UNCODED_ROW]) },
            { direction: new Map<number, "income" | "expense">([[M_ROW, "expense"], [UNCODED_ROW, "expense"]]) },
        ]) {
            const resumed = await resume(
                draftRecord(preFixPreview(), userEdits(extra)),
                makeService().service
            );
            const shown = derive(resumed.preview, resumed.overrides);

            expect(resumed.overrides.includedMemoLines.has(UNCODED_ROW)).toBe(false);
            expect(shown.uncodedState).toBe("skipped");
            expect(shown.skipped.has(UNCODED_ROW)).toBe(true);
            expect(shown.errors).toEqual([]);
        }
    });

    it("6. ordinary D/C rows and the M memo row are untouched; no amount, date, description or reference changes", async () => {
        const record = draftRecord(preFixPreview());
        const resumed = await resume(record, makeService().service);
        const saved = resumed.parsed.preview;
        const refreshed = resumed.refreshed.preview;

        refreshed.candidates.forEach((candidate, index) => {
            const before = saved.candidates[index]!;

            if (candidate.rowNumber === UNCODED_ROW) {
                expect(withoutStatementCode(candidate)).toEqual(before);
            } else {
                // Same object: not even re-created.
                expect(candidate).toBe(before);
            }
        });
        refreshed.customRuleState!.candidatesBeforeCustomRules.forEach(
            (candidate, index) => {
                const before =
                    saved.customRuleState!.candidatesBeforeCustomRules[index]!;

                if (candidate.rowNumber === UNCODED_ROW) {
                    expect(withoutStatementCode(candidate)).toEqual(before);
                } else {
                    expect(candidate).toBe(before);
                }
            }
        );

        // Every other row's error (row 7's M memo message) kept as saved.
        expect(
            refreshed.validation.errors.filter(error => error.rowNumber !== UNCODED_ROW)
        ).toEqual(
            saved.validation.errors.filter(error => error.rowNumber !== UNCODED_ROW)
        );
        expect(refreshed.document).toBe(saved.document);
        expect(refreshed.mapping).toBe(saved.mapping);
        expect(byRow(refreshed.candidates, M_ROW).statementCode).toEqual({
            code: "M",
            meaning: "Monthly Installments",
            memo: true,
        });
        expect(byRow(refreshed.candidates, 3).type).toBe("expense");
        expect(byRow(refreshed.candidates, 1).type).toBe("income");
    });

    it("memo-line learning now covers the refreshed line (its own MEMO:UNCODED key)", async () => {
        const without = makeService();
        await resume(draftRecord(preFixPreview()), without.service, false);
        const withFix = makeService();
        await resume(draftRecord(preFixPreview()), withFix.service);

        expect(without.lookups.some(key => key.startsWith("MEMO:UNCODED|"))).toBe(false);
        expect(withFix.lookups.some(key => key.startsWith("MEMO:UNCODED|"))).toBe(true);
    });
});

describe("drafts that need no refresh keep existing behaviour", () => {
    it("7. a draft without a statement-code legend is returned unchanged", () => {
        const preview = currentPreview(null);

        expect(preview.document.statementCodes).toBeUndefined();

        const parsed = parseImportDraft(draftRecord(preview));
        const refreshed = withRefreshedStatementCodes(parsed);

        expect(refreshed).toBe(parsed);
        expect(byRow(refreshed.preview.candidates, UNCODED_ROW).statementCode).toBeUndefined();
        expect(
            refreshed.preview.validation.errors.find(error => error.rowNumber === UNCODED_ROW)?.message
        ).toBe(GENERIC);
    });

    it("a draft saved by the current classifier is returned unchanged", () => {
        const parsed = parseImportDraft(draftRecord(currentPreview()));

        expect(withRefreshedStatementCodes(parsed)).toBe(parsed);
    });

    it("a draft without custom-rule state is refreshed on its rows only", () => {
        const { customRuleState: _state, ...old } = preFixPreview();
        const parsed = parseImportDraft(
            draftRecord(old as CsvPreviewResultWithLearning)
        );
        const refreshed: RestoredImportDraft = withRefreshedStatementCodes(parsed);

        expect(refreshed.preview.customRuleState).toBeUndefined();
        expect(
            byRow(refreshed.preview.candidates, UNCODED_ROW).statementCode?.uncoded
        ).toBe(true);
    });
});

describe("8. resuming imports nothing and writes nothing", () => {
    const pageSource = readFileSync(
        path.join(__dirname, "ImportsPage.tsx"),
        "utf8"
    ).replace(/\r\n/g, "\n");

    function functionBody(name: string): string {
        const start = pageSource.indexOf(`const ${name} = `);

        expect(start).toBeGreaterThan(-1);

        const next = pageSource.indexOf("\n    const ", start + 1);

        return pageSource.slice(start, next === -1 ? undefined : next);
    }

    it("no rule, batch, row or transaction write during the resume derivation", async () => {
        const { service, writes } = makeService();

        await resume(draftRecord(preFixPreview()), service);

        expect(writes).toEqual([]);
    });

    it("handleResumeDraft refreshes statement codes before memo learning, and never imports or saves the draft", () => {
        const body = functionBody("handleResumeDraft");
        const refresh = body.indexOf("withRefreshedStatementCodes(");
        const parse = body.indexOf("parseImportDraft(record)");
        const learning = body.indexOf(".resolveMemoLineLearning(");

        expect(refresh).toBeGreaterThan(-1);
        expect(parse).toBeGreaterThan(refresh);
        expect(learning).toBeGreaterThan(parse);
        expect(body).not.toMatch(
            /importCandidates|runImportWithDraft|executeCandidates|draftStore\.(save|delete)|saveFull|saveState|clearAllLearnedRules/
        );
        // The refreshed preview is marked as already written, not saved.
        expect(body).toContain("draftSaver.markWritten(");
    });
});
