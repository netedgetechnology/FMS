import { describe, expect, it } from "vitest";

import type { NormalizedTransactionCandidate } from "@financeos/import-engine";

import type { ImportBatch, ImportRow } from "../types";

import { ImportService } from "./ImportService";

// Service-level enforcement for statement memo lines (a row the
// statement's own legend marks as neither debit nor credit - see
// statementCodes.ts in @financeos/import-engine): importCandidates never
// creates a transaction for one unless it was explicitly included, even
// if the preview's skip set were bypassed. Also pins the existing per-row
// skip: skipped rows are excluded from the batch totals and from
// transaction creation.

function row(
    rowNumber: number,
    type: NormalizedTransactionCandidate["type"],
    amount: number,
    memo = false
): NormalizedTransactionCandidate {
    return {
        rowNumber,
        transactionDate: `2026-04-${String(rowNumber).padStart(2, "0")}`,
        payee: `Payee ${rowNumber}`,
        description: `Payee ${rowNumber}`,
        amount,
        type,
        referenceNumber: null,
        externalTransactionId: null,
        transactionType: null,
        balance: null,
        branch: null,
        counterparty: null,
        notes: null,
        statementCode: memo
            ? { code: "M", meaning: "Monthly Installments", memo: true }
            : undefined,
        rawData: memo ? { "Statement Code": "M" } : {},
    };
}

function makeService() {
    let batchRow: ImportBatch = {
        id: "batch-1",
        accountId: "account-1",
        importType: "CREDIT_CARD_PDF",
        sourceFileName: "card.pdf",
        status: "PENDING",
        totalRows: 0,
        importedRows: 0,
        duplicateRows: 0,
        failedRows: 0,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
    };

    const importRows = new Map<string, ImportRow>();
    const created: Array<Record<string, unknown>> = [];
    const duplicateChecks: number[] = [];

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
            async findDuplicate(
                _accountId: string,
                _date: string,
                _type: string,
                amount: number
            ) {
                duplicateChecks.push(amount);
                return amount === 100 ? { id: "existing-1" } : null;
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

    return {
        service,
        created,
        duplicateChecks,
        batch: () => batchRow,
        importRows: () => Array.from(importRows.values()),
    };
}

const statement = [
    row(1, "income", 100),
    row(2, "expense", 40),
    row(3, null, 10344.62, true), // memo line
    row(4, "expense", 131.95),
];

describe("importCandidates - statement memo lines", () => {
    it("never imports a memo line that was not explicitly included", async () => {
        const { service, created, batch, importRows } = makeService();

        // No skip set at all: the service leaves the memo line out itself.
        const result = await service.importCandidates(
            "account-1",
            "card.pdf",
            "CREDIT_CARD_PDF",
            statement
        );

        expect(result.status).not.toBe("FAILED");
        expect(created.map(request => request.amount)).toEqual([
            100, 40, 131.95,
        ]);
        expect(batch().totalRows).toBe(3);
        expect(batch().importedRows).toBe(3);
        expect(
            importRows().some(
                importRow => importRow.rowNumber === 3
            )
        ).toBe(false);
    });

    it("imports a memo line only when explicitly included with a chosen direction", async () => {
        const { service, created, batch } = makeService();

        const result = await service.importCandidates(
            "account-1",
            "card.pdf",
            "CREDIT_CARD_PDF",
            statement.map(candidate =>
                candidate.rowNumber === 3
                    ? { ...candidate, type: "expense" as const }
                    : candidate
            ),
            null,
            undefined,
            undefined,
            { includedMemoRowNumbers: new Set([3]) }
        );

        expect(result.status).not.toBe("FAILED");
        expect(created.map(request => request.amount)).toEqual([
            100, 40, 10344.62, 131.95,
        ]);
        expect(batch().totalRows).toBe(4);
    });

    it("an included memo line with no direction fails validation and creates no transaction", async () => {
        const { service, created } = makeService();

        const result = await service.importCandidates(
            "account-1",
            "card.pdf",
            "CREDIT_CARD_PDF",
            statement,
            null,
            undefined,
            undefined,
            { includedMemoRowNumbers: new Set([3]) }
        );

        // The existing invalid-statement path (createFailedBatch): the
        // batch records the errors, and no transaction is written at all.
        expect(result.status).toBe("COMPLETED_WITH_ERRORS");
        expect(result.importedRows).toBe(0);
        expect(created).toEqual([]);
    });

    it("a user-skipped row is excluded from totals and transaction creation", async () => {
        const { service, created, batch } = makeService();

        await service.importCandidates(
            "account-1",
            "card.pdf",
            "CREDIT_CARD_PDF",
            statement,
            null,
            undefined,
            undefined,
            { skippedRowNumbers: new Set([2]) }
        );

        expect(created.map(request => request.amount)).toEqual([
            100, 131.95,
        ]);
        expect(batch().totalRows).toBe(2);
        expect(batch().importedRows).toBe(2);
    });
});

describe("preview duplicate detection with a memo line", () => {
    it("still checks every other row (a memo line never switches it off)", async () => {
        const { service, duplicateChecks } = makeService();

        const duplicates = await (
            service as unknown as {
                findDuplicates(
                    accountId: string,
                    candidates: NormalizedTransactionCandidate[]
                ): Promise<Map<number, string>>;
            }
        ).findDuplicates("account-1", statement);

        expect(duplicateChecks).toEqual([100, 40, 131.95]);
        expect(Array.from(duplicates)).toEqual([[1, "existing-1"]]);
    });
});
