import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { NormalizedTransactionCandidate } from "@financeos/import-engine";

import type { ImportDraftRecord } from "../types";
import {
    ImportService,
    reapplyCustomImportRulesIfChanged,
    type LearnedTransactionPatternRule,
    type TransactionPatternRuleStore,
} from "../services/ImportService";

import {
    applyPreviewOverrides,
    includeMemoLineWithLearnedDirection,
    withRefreshedMemoLineLearning,
} from "./ImportsPage";
import {
    IMPORT_DRAFT_FORMAT_VERSION,
    parseImportDraft,
} from "./importDraft";
import {
    effectiveSkippedRowNumbers,
    memoLineRowNumbers,
    memoLineState,
    setMemoLineDirection,
} from "./importMemoLines";

// ---------------------------------------------------------------------
// Resuming an Import Draft refreshes its memo lines' learning.
//
// Regression (2026-12-08): the February SBI card draft was saved before
// memo-line learning existed. Resuming it put the saved preview back
// unchanged - row 17 ("FP EMI 07/09(EXCL TAX 70.32)", code M) had no
// learned values and no learned direction - so "Include anyway" filled in
// nothing. Resuming now looks the memo lines up again with the CURRENT
// rules (read-only); the user's own edits still win; nothing is included
// automatically; nothing is written or imported.
//
// Runs the page's real resume derivation in the order handleResumeDraft
// uses it: parseImportDraft -> ImportService.resolveMemoLineLearning ->
// withRefreshedMemoLineLearning -> reapplyCustomImportRulesIfChanged,
// then the page's applyPreviewOverrides and Include handler logic.
// ---------------------------------------------------------------------

const ACCOUNT = "card-account";
const LOAN_INSTALLMENT = "loan-installment";
const PATTERN = "FP EMI #/#(EXCL TAX #.#)";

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

function row(
    rowNumber: number,
    overrides: Partial<NormalizedTransactionCandidate> = {}
): NormalizedTransactionCandidate {
    return {
        rowNumber,
        transactionDate: "2026-02-15",
        payee: "FP EMI 07/09(EXCL TAX 70.32)",
        description: "FP EMI 07/09(EXCL TAX 70.32)",
        amount: 10344.62,
        type: null,
        referenceNumber: null,
        externalTransactionId: null,
        balance: null,
        branch: null,
        transactionType: null,
        counterparty: null,
        notes: null,
        rawData: {
            Date: "15 Feb 26",
            Description: "FP EMI 07/09(EXCL TAX 70.32)",
            Amount: "10344.62",
            "Statement Code": "M",
        },
        ...overrides,
    };
}

// Row 17 exactly as the pre-fix draft stored it: parsed, nothing learned.
const MEMO_ROW = row(17, {
    statementCode: { code: "M", meaning: "Monthly Installments", memo: true },
});
// An ordinary debit row with the same narration - never touched.
const DEBIT_ROW = row(16, {
    type: "expense",
    rawData: { Description: "FP EMI 07/09(EXCL TAX 70.32)" },
});

interface DraftEdits {
    transactionType?: Array<[number, string]>;
    payee?: Array<[number, string]>;
    notes?: Array<[number, string]>;
    categoryId?: Array<[number, string]>;
    direction?: Array<[number, string]>;
    includedMemoLines?: number[];
}

// A draft record in the exact shape the pre-fix app saved: no
// learnedMemoDirections, nothing learned on row 17.
function preFixDraft(
    edits: DraftEdits = {},
    customRuleApplications: unknown[] = []
): ImportDraftRecord {
    const candidates = [DEBIT_ROW, MEMO_ROW];

    return {
        id: "draft-feb",
        formatVersion: IMPORT_DRAFT_FORMAT_VERSION,
        accountId: ACCOUNT,
        importType: "CREDIT_CARD_PDF",
        fileName: "CardStatement_2026-02-15.pdf",
        rowCount: candidates.length,
        createdAt: "2026-12-08T17:39:46.433Z",
        updatedAt: "2026-12-08T18:05:14.369Z",
        previewJson: JSON.stringify({
            document: { headers: ["Date", "Description"], rows: [] },
            mapping: { date: "Date", description: "Description" },
            candidates,
            validation: { valid: false, errors: [] },
            duplicates: [],
            matchedLearnedRuleRowNumbers: [],
            customRuleState: {
                candidatesBeforeCustomRules: candidates,
                learnedRuleRowNumbers: [],
                applications: customRuleApplications,
            },
        }),
        stateJson: JSON.stringify({
            accountId: ACCOUNT,
            importType: "CREDIT_CARD_PDF",
            file: { name: "CardStatement_2026-02-15.pdf" },
            mappingName: "SBI Card",
            matchedMapping: null,
            overrides: {
                transactionType: edits.transactionType ?? [],
                payee: edits.payee ?? [],
                notes: edits.notes ?? [],
                categoryId: edits.categoryId ?? [],
                direction: edits.direction ?? [],
                amount: [],
                skipped: [],
                includedMemoLines: edits.includedMemoLines ?? [],
            },
            selfLearningDisabledRows: [],
            categoryScope: null,
            showAffectedRowsOnly: false,
        }),
    };
}

// The rule the live DB holds (learned before memo keys existed).
const LIVE_RULES: Record<string, LearnedTransactionPatternRule> = {
    [`DEBIT|${PATTERN}`]: {
        counterparty: "FP EMI 08/09(EXCL TAX 47.18)",
        type: "CREDIT_CARD",
        notes: "EMI of HP Laptop",
        categoryId: LOAN_INSTALLMENT,
    },
};

// An ImportService whose stores record any write - resuming must make none.
function makeService(rules = LIVE_RULES) {
    const writes: string[] = [];
    const service = new ImportService();
    const fail = (what: string) => async () => {
        writes.push(what);
        throw new Error(`${what} must not be called while resuming`);
    };

    const store: TransactionPatternRuleStore = {
        async findByAccountAndPattern(accountId, pattern) {
            return accountId === ACCOUNT ? rules[pattern] ?? null : null;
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

    return { service, writes };
}

// handleResumeDraft's derivation, step for step.
async function resume(
    record: ImportDraftRecord,
    service: ImportService
) {
    const parsed = parseImportDraft(record);
    const learning = await service.resolveMemoLineLearning(
        parsed.state.accountId,
        parsed.preview.candidates
    );
    const restored = withRefreshedMemoLineLearning(parsed, learning);

    return {
        parsed,
        restored,
        preview: reapplyCustomImportRulesIfChanged(restored.preview, []),
        overrides: restored.state.overrides,
    };
}

function shownRow(
    resumed: Awaited<ReturnType<typeof resume>>,
    overrides = resumed.overrides
) {
    return applyPreviewOverrides(resumed.preview.candidates, overrides).find(
        candidate => candidate.rowNumber === 17
    )!;
}

describe("resuming a draft saved before memo-line learning", () => {
    it("1-2. restores it and rebuilds the learned direction from current rules", async () => {
        const record = preFixDraft();

        // The draft itself really is the pre-fix shape.
        expect(JSON.parse(record.previewJson)).not.toHaveProperty(
            "learnedMemoDirections"
        );

        const resumed = await resume(record, makeService().service);

        expect(resumed.parsed.preview.learnedMemoDirections).toBeUndefined();
        expect(Array.from(resumed.preview.learnedMemoDirections ?? [])).toEqual(
            [[17, "expense"]]
        );
        expect(resumed.preview.matchedLearnedRuleRowNumbers.has(17)).toBe(
            true
        );
    });

    it("5. fills fields with no manual edit from the learned rule", async () => {
        const resumed = await resume(preFixDraft(), makeService().service);
        const shown = shownRow(resumed);

        expect(shown.transactionType).toBe("CREDIT_CARD");
        expect(shown.categoryId).toBe(LOAN_INSTALLMENT);
        expect(shown.notes).toBe("EMI of HP Laptop");
        // The legacy rule's Payee is only a narration - the row keeps its own.
        expect(shown.payee).toBe("FP EMI 07/09(EXCL TAX 70.32)");
    });

    it("4. keeps every manual Payment Type / Category / Notes / Payee edit", async () => {
        // The live draft's edits, plus a manual category to prove it wins.
        const resumed = await resume(
            preFixDraft({
                transactionType: [[17, "EMANDATE"]],
                payee: [[17, "FP EMI"]],
                notes: [[17, "My own note"]],
                categoryId: [[17, "other-category"]],
                includedMemoLines: [17],
            }),
            makeService().service
        );
        const shown = shownRow(resumed);

        expect(shown.transactionType).toBe("EMANDATE");
        expect(shown.payee).toBe("FP EMI");
        expect(shown.notes).toBe("My own note");
        expect(shown.categoryId).toBe("other-category");
        expect(resumed.overrides.transactionType.get(17)).toBe("EMANDATE");
    });

    it("4. a field the user cleared stays cleared", async () => {
        const resumed = await resume(
            preFixDraft({ transactionType: [[17, ""]], categoryId: [[17, ""]] }),
            makeService().service
        );
        const shown = shownRow(resumed);

        expect(shown.transactionType).toBeNull();
        expect(shown.categoryId).toBeNull();
        expect(shown.notes).toBe("EMI of HP Laptop");
    });

    it("a custom rule's field keeps the custom rule's value", async () => {
        const record = preFixDraft({}, [
            [17, { ruleIdByField: { transactionType: "rule-1" }, ruleIds: ["rule-1"], keyword: "FP EMI" }],
        ]);
        const preview = JSON.parse(record.previewJson);
        preview.candidates[1].transactionType = "MOBILE_APP";
        record.previewJson = JSON.stringify(preview);

        const parsed = parseImportDraft(record);
        const restored = withRefreshedMemoLineLearning(
            parsed,
            await makeService().service.resolveMemoLineLearning(
                ACCOUNT,
                parsed.preview.candidates
            )
        );
        const shown = restored.preview.candidates[1]!;

        expect(shown.transactionType).toBe("MOBILE_APP");
        expect(shown.categoryId).toBe(LOAN_INSTALLMENT);
    });

    it("6. the memo line stays skipped and is never included automatically", async () => {
        const resumed = await resume(preFixDraft(), makeService().service);
        const memoRows = memoLineRowNumbers(resumed.preview.candidates);
        const skipped = effectiveSkippedRowNumbers(
            resumed.overrides.skipped,
            memoRows,
            resumed.overrides.includedMemoLines
        );

        expect(memoLineState(17, memoRows, skipped)).toBe("skipped");
        expect(resumed.overrides.includedMemoLines.size).toBe(0);
        // A skipped memo line never gets a direction, even with one learned.
        expect(resumed.overrides.direction.size).toBe(0);
        expect(resumed.preview.learnedMemoDirections?.get(17)).toBe("expense");
        expect(shownRow(resumed).type).toBeNull();
    });

    it("never alters the parsed statement data or the ordinary row", async () => {
        const resumed = await resume(preFixDraft(), makeService().service);
        const [debit, memo] = resumed.preview.candidates;

        expect(debit).toEqual(DEBIT_ROW);
        expect(memo!.description).toBe(MEMO_ROW.description);
        expect(memo!.amount).toBe(MEMO_ROW.amount);
        expect(memo!.transactionDate).toBe(MEMO_ROW.transactionDate);
        expect(memo!.type).toBeNull();
        expect(memo!.rawData).toEqual(MEMO_ROW.rawData);
        expect(memo!.statementCode).toEqual(MEMO_ROW.statementCode);
        expect(resumed.preview.document).toEqual(
            resumed.parsed.preview.document
        );
    });

    it("ambiguous legacy rules: nothing learned is applied or offered", async () => {
        const resumed = await resume(
            preFixDraft(),
            makeService({
                ...LIVE_RULES,
                [`CREDIT|${PATTERN}`]: LIVE_RULES[`DEBIT|${PATTERN}`]!,
            }).service
        );

        expect(resumed.preview.candidates[1]).toEqual(MEMO_ROW);
        expect(resumed.preview.learnedMemoDirections?.size ?? 0).toBe(0);
    });

    it("no learned rule: the restored draft is returned unchanged", async () => {
        const record = preFixDraft();
        const parsed = parseImportDraft(record);
        const restored = withRefreshedMemoLineLearning(
            parsed,
            await makeService({}).service.resolveMemoLineLearning(
                ACCOUNT,
                parsed.preview.candidates
            )
        );

        expect(restored).toBe(parsed);
    });

    it("8. resuming writes nothing: no rule, batch, row or transaction", async () => {
        const { service, writes } = makeService();

        await resume(preFixDraft({ includedMemoLines: [17] }), service);

        expect(writes).toEqual([]);

        const body = functionBody("handleResumeDraft");

        expect(body).not.toMatch(
            /importCandidates|runImportWithDraft|executeCandidates|draftStore\.(save|delete)|clearAllLearnedRules/
        );
    });
});

describe("ImportsPage Include handler after resuming", () => {
    it("3/7. Include anyway pre-fills the refreshed learned direction", async () => {
        const resumed = await resume(preFixDraft(), makeService().service);

        // Before including: no direction anywhere.
        expect(resumed.overrides.direction.has(17)).toBe(false);

        const included = includeMemoLineWithLearnedDirection(
            resumed.overrides,
            resumed.preview.learnedMemoDirections,
            17
        );

        expect(included.includedMemoLines.has(17)).toBe(true);
        expect(included.direction.get(17)).toBe("expense");
        expect(shownRow(resumed, included).type).toBe("expense");

        // Still the user's to change.
        const changed = setMemoLineDirection(included, 17, "income");
        expect(shownRow(resumed, changed).type).toBe("income");
    });

    it("the live draft's state: a memo line ALREADY included with no direction gets the learned one on resume", async () => {
        // Exactly the live draft: included earlier (warning confirmed),
        // E-Mandate chosen by hand, no Income/Expense.
        const resumed = await resume(
            preFixDraft({
                transactionType: [[17, "EMANDATE"]],
                payee: [[17, "FP EMI"]],
                includedMemoLines: [17],
            }),
            makeService().service
        );

        expect(resumed.overrides.direction.get(17)).toBe("expense");
        expect(resumed.overrides.includedMemoLines.has(17)).toBe(true);

        const shown = shownRow(resumed);
        expect(shown.type).toBe("expense");
        // The manual Payment Type and Payee are kept.
        expect(shown.transactionType).toBe("EMANDATE");
        expect(shown.payee).toBe("FP EMI");
        expect(shown.categoryId).toBe(LOAN_INSTALLMENT);
    });

    it("a direction the user already chose is never replaced", async () => {
        const resumed = await resume(
            preFixDraft({ direction: [[17, "income"]], includedMemoLines: [17] }),
            makeService().service
        );

        expect(
            includeMemoLineWithLearnedDirection(
                resumed.overrides,
                resumed.preview.learnedMemoDirections,
                17
            ).direction.get(17)
        ).toBe("income");
    });

    it("the page wires both: resume refreshes before restoring, Include reads the preview", () => {
        const resume = functionBody("handleResumeDraft");
        const refresh = resume.indexOf(".resolveMemoLineLearning(");
        const restore = resume.indexOf("withRefreshedMemoLineLearning(");

        expect(refresh).toBeGreaterThan(-1);
        expect(restore).toBeGreaterThan(refresh);
        expect(restore).toBeLessThan(resume.indexOf("draftSaver.markWritten("));
        expect(restore).toBeLessThan(resume.indexOf("setPreview("));
        expect(resume).toContain("setPreviewOverrides(state.overrides)");

        expect(pageSource).toContain(
            "const learnedMemoDirections = preview?.learnedMemoDirections;"
        );
        expect(functionBody("handleMemoLineInclude")).toMatch(
            /includeMemoLineWithLearnedDirection\(\s*previous,\s*learnedMemoDirections,\s*rowNumber\s*\)/
        );
        expect(functionBody("handleMemoLineInclude")).toContain(
            "[learnedMemoDirections]"
        );
    });
});
