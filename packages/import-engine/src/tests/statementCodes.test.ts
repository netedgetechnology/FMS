import { describe, expect, it } from "vitest";

import {
    isMemoMeaning,
    memoCodesOf,
    parseStatementCodeLegend,
    withStatementCodes,
} from "../parser/statementCodes";
import { validateCandidates } from "../validation";
import { processPdfText } from "../pipeline";
import type {
    CsvDocument,
    NormalizedTransactionCandidate,
} from "../types";

const LEGEND =
    "C=Credit ; D=Debit; EN=Encash; FP=Flexipay; BT=Balance Transfer; M=Monthly Installments; TAD=Total Amount Due; T=Temporary Credit.";

describe("parseStatementCodeLegend", () => {
    it("reads every CODE=Meaning entry of a statement's legend", () => {
        const legend = parseStatementCodeLegend([
            "some header",
            LEGEND,
        ]);

        expect(legend && Object.fromEntries(legend)).toEqual({
            C: "Credit",
            D: "Debit",
            EN: "Encash",
            FP: "Flexipay",
            BT: "Balance Transfer",
            M: "Monthly Installments",
            TAD: "Total Amount Due",
            T: "Temporary Credit",
        });
    });

    it("is null unless the legend defines C as Credit and D as Debit", () => {
        expect(
            parseStatementCodeLegend([
                "FP=Flexipay; M=Monthly Installments",
            ]),
        ).toBeNull();

        expect(
            parseStatementCodeLegend([
                "C=Cash; D=Draft; M=Monthly Installments",
            ]),
        ).toBeNull();

        expect(parseStatementCodeLegend([])).toBeNull();
    });

    it("ignores a lone CODE=value that is not part of a legend", () => {
        expect(
            parseStatementCodeLegend([
                "C=Credit",
                "D=Debit",
                "M=Monthly Installments",
            ]),
        ).toBeNull();
    });
});

describe("memo meanings", () => {
    it("accepts only instalment meanings", () => {
        for (const meaning of [
            "Monthly Installments",
            "Monthly Instalments",
            "Installment",
            "EMI",
            "EMIs",
        ]) {
            expect(isMemoMeaning(meaning)).toBe(true);
        }

        for (const meaning of [
            "Credit",
            "Debit",
            "Temporary Credit",
            "Flexipay",
            "Encash",
            "Balance Transfer",
            "Total Amount Due",
            "Easy Money Draft",
            "Installment Credit",
        ]) {
            expect(isMemoMeaning(meaning)).toBe(false);
        }
    });

    it("never makes C or D a memo code", () => {
        const legend = new Map([
            ["C", "Credit"],
            ["D", "Debit"],
            ["M", "Monthly Installments"],
            ["FP", "Flexipay"],
        ]);

        expect(memoCodesOf(legend)).toEqual(["M"]);
    });
});

describe("withStatementCodes", () => {
    const candidate = (
        rowNumber: number,
    ): NormalizedTransactionCandidate => ({
        rowNumber,
        transactionDate: "2026-04-15",
        payee: "x",
        description: "x",
        amount: 10,
        type: null,
        referenceNumber: null,
        externalTransactionId: null,
        transactionType: null,
        balance: null,
        branch: null,
        counterparty: null,
        notes: null,
        rawData: {},
    });

    it("leaves every candidate untouched on a document without a legend", () => {
        const document: CsvDocument = {
            headers: ["Date", "Statement Code"],
            rows: [{ rowNumber: 1, values: ["x", "M"] }],
        };
        const candidates = [candidate(1)];

        expect(withStatementCodes(document, candidates)).toBe(
            candidates,
        );
    });

    it("never changes amount or type", () => {
        const document: CsvDocument = {
            headers: ["Date", "Statement Code"],
            rows: [
                { rowNumber: 1, values: ["x", "M"] },
                { rowNumber: 2, values: ["x", ""] },
                { rowNumber: 3, values: ["x", ""] },
            ],
            statementCodes: {
                column: "Statement Code",
                legend: {
                    C: "Credit",
                    D: "Debit",
                    M: "Monthly Installments",
                },
                memoCodes: ["M"],
            },
        };

        // Row 2: an ordinary D row (its direction came from its marker).
        // Row 3: no code and no direction at all - an uncoded line.
        const [memo, plain, uncoded] = withStatementCodes(document, [
            candidate(1),
            { ...candidate(2), type: "expense" },
            candidate(3),
        ]);

        expect(memo?.statementCode).toEqual({
            code: "M",
            meaning: "Monthly Installments",
            memo: true,
        });
        expect(memo?.amount).toBe(10);
        expect(memo?.type).toBeNull();
        expect(plain?.statementCode).toBeUndefined();
        expect(plain?.type).toBe("expense");
        expect(uncoded?.statementCode).toEqual({
            code: "",
            meaning: null,
            memo: true,
            uncoded: true,
        });
        expect(uncoded?.amount).toBe(10);
        expect(uncoded?.type).toBeNull();
    });
});

describe("validation messages", () => {
    const text = (code: string, legend: boolean) =>
        [
            "TEST CARD STATEMENT",
            ...(legend ? [LEGEND] : []),
            "Transaction Details Date Amount",
            "01 Apr 26 PAYMENT RECEIVED 000000000TESTPAY000009 1,000.00 C",
            `15 Apr 26 PLAN LINE 500.00 ${code}`,
        ].join("\n");

    it("explains a memo line and the double-counting risk", () => {
        const result = processPdfText(text("M", true), "CREDIT_CARD_PDF");

        expect(result.validation.errors).toEqual([
            {
                rowNumber: 2,
                field: "type",
                message:
                    "Memo line, code M (Monthly Installments): the statement does not count it as a debit or credit. Choose Income or Expense to include it - this may double-count the original transaction.",
            },
        ]);
    });

    it("names an unknown code but never resolves it", () => {
        const result = processPdfText(text("Q", true), "CREDIT_CARD_PDF");

        expect(result.candidates[1]?.type).toBeNull();
        expect(result.candidates[1]?.statementCode).toEqual({
            code: "Q",
            meaning: null,
            memo: false,
        });
        expect(result.validation.errors[0]?.message).toBe(
            "Transaction type could not be determined: the statement marks this row with code Q, which is not a debit or credit marker. Check the statement and choose Income or Expense.",
        );
    });

    it("keeps the generic message without a legend", () => {
        const result = processPdfText(text("M", false), "CREDIT_CARD_PDF");

        expect(result.document.headers).not.toContain("Statement Code");
        expect(result.candidates[1]?.statementCode).toBeUndefined();
        expect(result.validation.errors[0]?.message).toBe(
            "Transaction type could not be determined.",
        );
    });

    it("a memo line with a chosen direction validates like any row", () => {
        const result = processPdfText(text("M", true), "CREDIT_CARD_PDF");

        expect(
            validateCandidates([
                { ...result.candidates[1]!, type: "expense" },
            ]).errors,
        ).toEqual([]);
    });
});
