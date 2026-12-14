import { describe, expect, it } from "vitest";

import type { NormalizedTransactionCandidate } from "@financeos/import-engine";

import {
    applyPreviewOverrides,
    createEmptyPreviewOverrides,
} from "../pages/ImportsPage";
import {
    decodeDraftPreview,
    encodeDraftPreview,
    type ImportDraftPreview,
} from "../pages/importDraft";
import {
    effectiveSkippedRowNumbers,
    includeMemoLine,
    memoLineRowNumbers,
    memoLineState,
    setMemoLineDirection,
    skipMemoLine,
} from "../pages/importMemoLines";
import type { ImportBatch, ImportRow } from "../types";

import {
    enrichCandidatesWithLearnedRulesDetailed,
    ImportService,
    learnRuleFromCandidate,
    type LearnedTransactionPatternRule,
    type TransactionPatternRuleStore,
} from "./ImportService";
import {
    learnMemoLineDirection,
    learningKeyForCandidate,
    memoDirectionKeyFor,
    resolveMemoLineRule,
} from "./learningKey";

// ---------------------------------------------------------------------
// Self-learning for statement memo lines (SBI "M" = Monthly Installments).
//
// Regression: an included + classified "FP EMI 08/09(EXCL TAX 47.18)" was
// learned under "DEBIT|..." (the direction the user picked), while the
// next statement's "FP EMI 07/09(EXCL TAX 70.32)" - a memo line with no
// direction - looked up "UNKNOWN|..." and found nothing. Memo lines now
// learn and look up "MEMO:<code>|<pattern>", with the chosen Income/
// Expense stored beside it; legacy DEBIT/CREDIT rules are recovered only
// when unambiguous; memo rules never touch ordinary D/C rows.
// ---------------------------------------------------------------------

const ACCOUNT = "card-account";
const CATEGORY = "loan-installment";
const PATTERN = "FP EMI #/#(EXCL TAX #.#)";
const MEMO_KEY = `MEMO:M|${PATTERN}`;
const DIRECTION_KEY = `MEMO-DIRECTION:M|${PATTERN}`;

const MEMO_CODE = {
    code: "M",
    meaning: "Monthly Installments",
    memo: true,
} as const;

function candidate(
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
        transactionType: null,
        balance: null,
        branch: null,
        counterparty: null,
        notes: null,
        categoryId: null,
        rawData: {},
        ...overrides,
    };
}

// A memo line exactly as the parser hands it over: no direction.
function memoRow(
    rowNumber: number,
    description = "FP EMI 07/09(EXCL TAX 70.32)"
): NormalizedTransactionCandidate {
    return candidate(rowNumber, {
        description,
        payee: description,
        statementCode: { ...MEMO_CODE },
        rawData: { "Statement Code": "M" },
    });
}

// An ordinary statement row with the very same narration ("D" row).
function debitRow(rowNumber: number): NormalizedTransactionCandidate {
    return candidate(rowNumber, { type: "expense" });
}

// counterparty_rules in memory: same UNIQUE(account, pattern) and
// COALESCE-on-null upsert semantics as CounterpartyRuleRepository.
function memoryStore(
    seed: Record<string, LearnedTransactionPatternRule> = {}
) {
    const rules = new Map<string, LearnedTransactionPatternRule>(
        Object.entries(seed).map(([pattern, rule]) => [
            `${ACCOUNT}|${pattern}`,
            { ...rule },
        ])
    );
    const writes: string[] = [];

    const store: TransactionPatternRuleStore = {
        async findByAccountAndPattern(accountId, pattern) {
            return rules.get(`${accountId}|${pattern}`) ?? null;
        },
        async upsert(accountId, pattern, payee, type, notes, categoryId) {
            const key = `${accountId}|${pattern}`;
            const existing = rules.get(key);

            writes.push(pattern);
            rules.set(key, {
                counterparty: payee,
                type: type ?? existing?.type ?? null,
                notes: notes ?? existing?.notes ?? null,
                categoryId: categoryId ?? existing?.categoryId ?? null,
            });

            return null;
        },
    };

    const get = (pattern: string) => rules.get(`${ACCOUNT}|${pattern}`);

    return { store, writes, get, size: () => rules.size };
}

// The rule the live DB holds today (learned 2026-12-08 under the old key).
const LEGACY_RULE: LearnedTransactionPatternRule = {
    counterparty: "FP EMI 08/09(EXCL TAX 47.18)",
    type: "CREDIT_CARD",
    notes: "EMI of HP Laptop",
    categoryId: CATEGORY,
};

// What the user did to the March row in the preview: include it (after
// the warning), choose Expense, Payment Type, Category and Notes.
function classifiedMarchRow(): NormalizedTransactionCandidate {
    const baseline = memoRow(4, "FP EMI 08/09(EXCL TAX 47.18)");
    let overrides = includeMemoLine(createEmptyPreviewOverrides(), 4);

    overrides = setMemoLineDirection(overrides, 4, "expense");
    overrides.transactionType.set(4, "CREDIT_CARD");
    overrides.categoryId.set(4, CATEGORY);
    overrides.notes.set(4, "EMI of HP Laptop");

    return applyPreviewOverrides([baseline], overrides)[0]!;
}

describe("memo-line learning key", () => {
    it("is MEMO:<code>|<pattern> whatever the row's direction", () => {
        expect(learningKeyForCandidate(memoRow(1))).toBe(MEMO_KEY);
        expect(
            learningKeyForCandidate({ ...memoRow(1), type: "expense" })
        ).toBe(MEMO_KEY);
        expect(
            learningKeyForCandidate({ ...memoRow(1), type: "income" })
        ).toBe(MEMO_KEY);
    });

    it("is the same key at import (direction chosen) and at preview (none)", () => {
        expect(learningKeyForCandidate(classifiedMarchRow())).toBe(
            learningKeyForCandidate(memoRow(17))
        );
    });

    it("matches across months (instalment number and tax collapse)", () => {
        expect(
            learningKeyForCandidate(
                memoRow(1, "FP EMI 08/09(EXCL TAX 47.18)")
            )
        ).toBe(learningKeyForCandidate(memoRow(2)));
    });

    it("never equals an ordinary D/C row's key with the same narration", () => {
        expect(learningKeyForCandidate(debitRow(1))).toBe(`DEBIT|${PATTERN}`);
        expect(learningKeyForCandidate(memoRow(1))).not.toBe(
            learningKeyForCandidate(debitRow(1))
        );
        expect(memoDirectionKeyFor(debitRow(1))).toBeNull();
        expect(memoDirectionKeyFor(memoRow(1))).toBe(DIRECTION_KEY);
    });

    it("a non-memo statement code keeps the ordinary key", () => {
        const unknownCode = candidate(1, {
            statementCode: { code: "X", meaning: null, memo: false },
        });

        expect(learningKeyForCandidate(unknownCode)).toBe(
            `UNKNOWN|${PATTERN}`
        );
    });
});

describe("cross-month memo learning (import, then the next statement's preview)", () => {
    it("learns the memo rule + direction at import and restores them on the next preview, still skipped", async () => {
        const { store, writes, get } = memoryStore();
        const march = classifiedMarchRow();

        await learnRuleFromCandidate(
            ACCOUNT,
            march,
            store,
            memoRow(4, "FP EMI 08/09(EXCL TAX 47.18)")
        );
        await learnMemoLineDirection(store, ACCOUNT, march);

        expect(writes).toEqual([MEMO_KEY, DIRECTION_KEY]);
        expect(get(MEMO_KEY)).toMatchObject({
            type: "CREDIT_CARD",
            notes: "EMI of HP Laptop",
            categoryId: CATEGORY,
        });
        expect(get(DIRECTION_KEY)?.counterparty).toBe("expense");
        // Nothing under an ordinary D/C key.
        expect(get(`DEBIT|${PATTERN}`)).toBeUndefined();

        // February's statement: row 17, a fresh memo line.
        const february = [debitRow(16), memoRow(17)];
        const enriched = await enrichCandidatesWithLearnedRulesDetailed(
            ACCOUNT,
            february,
            store
        );
        const row17 = enriched.candidates[1]!;

        expect(row17.transactionType).toBe("CREDIT_CARD");
        expect(row17.categoryId).toBe(CATEGORY);
        expect(row17.notes).toBe("EMI of HP Laptop");
        // Direction is NOT applied to the row; it stays a skipped memo line.
        expect(row17.type).toBeNull();
        expect(row17.statementCode?.memo).toBe(true);
        expect(enriched.matchedRowNumbers.has(17)).toBe(true);
        expect(Array.from(enriched.learnedMemoDirections ?? [])).toEqual([
            [17, "expense"],
        ]);

        const overrides = createEmptyPreviewOverrides();
        const memoRows = memoLineRowNumbers(enriched.candidates);
        const skipped = effectiveSkippedRowNumbers(
            overrides.skipped,
            memoRows,
            overrides.includedMemoLines
        );

        expect(memoLineState(17, memoRows, skipped)).toBe("skipped");
        expect(overrides.direction.has(17)).toBe(false);
    });

    it("the ordinary D row with the same narration is untouched by the memo rule", async () => {
        const { store } = memoryStore({
            [MEMO_KEY]: LEGACY_RULE,
            [DIRECTION_KEY]: {
                counterparty: "expense",
                type: null,
                notes: null,
            },
        });

        const enriched = await enrichCandidatesWithLearnedRulesDetailed(
            ACCOUNT,
            [debitRow(16)],
            store
        );

        expect(enriched.candidates[0]).toEqual(debitRow(16));
        expect(enriched.matchedRowNumbers.size).toBe(0);
        expect(enriched.learnedMemoDirections?.size ?? 0).toBe(0);
    });

    it("an ordinary D row's correction is learned under DEBIT, never the memo key", async () => {
        const { store, writes } = memoryStore();

        await learnRuleFromCandidate(
            ACCOUNT,
            { ...debitRow(16), categoryId: CATEGORY },
            store,
            debitRow(16)
        );
        expect(await learnMemoLineDirection(store, ACCOUNT, debitRow(16))).toBe(
            false
        );

        expect(writes).toEqual([`DEBIT|${PATTERN}`]);
    });
});

describe("legacy DEBIT/CREDIT rule recovery for memo lines", () => {
    it("recovers the single legacy rule (the live DEBIT rule) with its direction", async () => {
        const { store, writes } = memoryStore({
            [`DEBIT|${PATTERN}`]: LEGACY_RULE,
        });

        const enriched = await enrichCandidatesWithLearnedRulesDetailed(
            ACCOUNT,
            [memoRow(17)],
            store
        );
        const row17 = enriched.candidates[0]!;

        expect(row17.transactionType).toBe("CREDIT_CARD");
        expect(row17.categoryId).toBe(CATEGORY);
        expect(row17.notes).toBe("EMI of HP Laptop");
        expect(row17.type).toBeNull();
        // The legacy narration Payee is a raw narration: the row keeps its own.
        expect(row17.payee).toBe("FP EMI 07/09(EXCL TAX 70.32)");
        expect(enriched.learnedMemoDirections?.get(17)).toBe("expense");
        // Read-only: the legacy rule is neither rewritten nor copied.
        expect(writes).toEqual([]);
    });

    it("a single legacy CREDIT rule implies Income", async () => {
        const { store } = memoryStore({
            [`CREDIT|${PATTERN}`]: LEGACY_RULE,
        });

        const resolved = await resolveMemoLineRule(store, ACCOUNT, memoRow(1));

        expect(resolved?.source).toBe("legacy");
        expect(resolved?.direction).toBe("income");
    });

    it("applies nothing when both DEBIT and CREDIT legacy rules exist", async () => {
        const { store } = memoryStore({
            [`DEBIT|${PATTERN}`]: LEGACY_RULE,
            [`CREDIT|${PATTERN}`]: { ...LEGACY_RULE, categoryId: "other" },
        });

        const enriched = await enrichCandidatesWithLearnedRulesDetailed(
            ACCOUNT,
            [memoRow(17)],
            store
        );

        expect(enriched.candidates[0]).toEqual(memoRow(17));
        expect(enriched.matchedRowNumbers.size).toBe(0);
        expect(enriched.learnedMemoDirections?.size ?? 0).toBe(0);
    });

    it("a memo rule wins over any legacy rule", async () => {
        const { store } = memoryStore({
            [MEMO_KEY]: { ...LEGACY_RULE, categoryId: "memo-category" },
            [`DEBIT|${PATTERN}`]: LEGACY_RULE,
            [`CREDIT|${PATTERN}`]: LEGACY_RULE,
        });

        const resolved = await resolveMemoLineRule(store, ACCOUNT, memoRow(1));

        expect(resolved?.source).toBe("memo");
        expect(resolved?.rule?.categoryId).toBe("memo-category");
        // No direction stored for the memo rule yet: none offered.
        expect(resolved?.direction).toBeNull();
    });

    it("legacy rules are never consulted for an ordinary row", async () => {
        expect(
            await resolveMemoLineRule(memoryStore().store, ACCOUNT, debitRow(1))
        ).toBeNull();
    });
});

describe("learned memo direction", () => {
    it("is written only when it differs from what is already learned", async () => {
        const { store, writes, get } = memoryStore({
            [`DEBIT|${PATTERN}`]: LEGACY_RULE,
        });

        // Expense is already implied by the single legacy DEBIT rule.
        expect(
            await learnMemoLineDirection(store, ACCOUNT, {
                ...memoRow(1),
                type: "expense",
            })
        ).toBe(false);
        expect(writes).toEqual([]);

        // A genuine change is stored under the memo direction key only.
        expect(
            await learnMemoLineDirection(store, ACCOUNT, {
                ...memoRow(1),
                type: "income",
            })
        ).toBe(true);
        expect(writes).toEqual([DIRECTION_KEY]);
        expect(get(DIRECTION_KEY)?.counterparty).toBe("income");
        expect(get(`DEBIT|${PATTERN}`)).toEqual(LEGACY_RULE);
    });

    it("is pre-filled only by the explicit include, never over a chosen direction", () => {
        const empty = createEmptyPreviewOverrides();

        // Before including: nothing is set.
        expect(empty.direction.has(17)).toBe(false);

        const included = includeMemoLine(empty, 17, "expense");
        expect(included.includedMemoLines.has(17)).toBe(true);
        expect(included.direction.get(17)).toBe("expense");

        const chosen = setMemoLineDirection(
            includeMemoLine(empty, 17),
            17,
            "income"
        );
        expect(includeMemoLine(chosen, 17, "expense").direction.get(17)).toBe(
            "income"
        );

        // No learned direction: the user must still choose.
        expect(includeMemoLine(empty, 17).direction.has(17)).toBe(false);
        // Skipping again drops the pre-filled direction.
        expect(skipMemoLine(included, 17).direction.has(17)).toBe(false);
    });
});

describe("import draft keeps the learned memo directions", () => {
    function preview(
        learnedMemoDirections?: Map<number, "income" | "expense">
    ): ImportDraftPreview {
        return {
            document: { headers: ["Date"], rows: [] },
            mapping: {},
            candidates: [memoRow(17)],
            validation: { valid: false, errors: [] },
            duplicates: new Map(),
            matchedLearnedRuleRowNumbers: new Set([17]),
            ...(learnedMemoDirections ? { learnedMemoDirections } : {}),
        } as unknown as ImportDraftPreview;
    }

    it("round-trips them", () => {
        const decoded = decodeDraftPreview(
            JSON.parse(
                JSON.stringify(
                    encodeDraftPreview(preview(new Map([[17, "expense"]])))
                )
            )
        );

        expect(Array.from(decoded.learnedMemoDirections ?? [])).toEqual([
            [17, "expense"],
        ]);
    });

    it("restores a draft saved before they existed", () => {
        const decoded = decodeDraftPreview(
            JSON.parse(JSON.stringify(encodeDraftPreview(preview())))
        );

        expect(decoded.learnedMemoDirections).toBeUndefined();
    });
});

// ---------------------------------------------------------------------
// End to end through ImportService.importCandidates: only an explicitly
// included memo line learns; a skipped one never writes anything.
// ---------------------------------------------------------------------

function makeService(store: TransactionPatternRuleStore) {
    let batchRow: ImportBatch = {
        id: "batch-1",
        accountId: ACCOUNT,
        importType: "CREDIT_CARD_PDF",
        sourceFileName: "card.pdf",
        status: "PENDING",
        totalRows: 0,
        importedRows: 0,
        duplicateRows: 0,
        failedRows: 0,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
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
            async create(importRow: ImportRow) {
                importRows.set(importRow.id, importRow);
                return importRow;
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
    Object.defineProperty(service, "customRuleRepository", {
        value: {
            async getByAccount() {
                return [];
            },
            async getAll() {
                return [];
            },
        },
    });
    Object.defineProperty(service, "counterpartyRuleRepository", {
        value: store,
    });

    return { service, created };
}

describe("importCandidates - memo-line learning", () => {
    it("an included, classified memo line learns its memo rule and direction", async () => {
        const { store, writes, get } = memoryStore();
        const { service } = makeService(store);
        const baseline = memoRow(4, "FP EMI 08/09(EXCL TAX 47.18)");

        await service.importCandidates(
            ACCOUNT,
            "card.pdf",
            "CREDIT_CARD_PDF",
            [classifiedMarchRow()],
            null,
            undefined,
            new Map([[4, baseline]]),
            { includedMemoRowNumbers: new Set([4]) }
        );

        expect(writes).toEqual([MEMO_KEY, DIRECTION_KEY]);
        expect(get(MEMO_KEY)?.categoryId).toBe(CATEGORY);
        expect(get(DIRECTION_KEY)?.counterparty).toBe("expense");
    });

    it("a memo line left skipped learns nothing and creates nothing", async () => {
        const { store, writes } = memoryStore();
        const { service, created } = makeService(store);

        await service.importCandidates(
            ACCOUNT,
            "card.pdf",
            "CREDIT_CARD_PDF",
            [classifiedMarchRow()],
            null,
            undefined,
            undefined,
            {}
        );

        expect(writes).toEqual([]);
        expect(created).toEqual([]);
    });

    it("a per-row Self-Learning opt-out also skips the memo direction", async () => {
        const { store, writes } = memoryStore();
        const { service } = makeService(store);

        await service.importCandidates(
            ACCOUNT,
            "card.pdf",
            "CREDIT_CARD_PDF",
            [classifiedMarchRow()],
            null,
            new Set([4]),
            undefined,
            { includedMemoRowNumbers: new Set([4]) }
        );

        expect(writes).toEqual([]);
    });
});
