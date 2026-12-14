import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PDFParse } from "pdf-parse";
import { describe, expect, it } from "vitest";

import { isMemoLine, isUncodedLine } from "../parser/statementCodes";
import { processPdfText } from "../pipeline";
import type { NormalizedTransactionCandidate } from "../types";

// ---------------------------------------------------------------------
// Uncoded lines and wrapped coded rows on statements with a posting-code
// legend (see parser/statementCodes.ts and wrappedRowContinuation in
// parser/pdfParser.ts).
//
// The two synthetic statements reproduce the structure of two real card
// statements (cardholder and personal payee names replaced):
//   - August 2025: "TRANSFER TO MERCHANT EMI 87,363.17" printed with no
//     code - a purchase moved into an instalment plan, excluded from the
//     statement's own totals. Must become an uncoded line: no direction,
//     skipped by default, never a transaction on its own.
//   - July 2025: "HOME AFFAIRS ... 1,211.73 AUD (Pay in" wrapped onto
//     "EMIs) 68,277.92 D". Must be ONE debit of 68,277.92 whose
//     narration keeps the foreign amount.
// Nothing here (or in the code under test) keys on a bank, description
// or amount: the negative cases use the same lines with the structure
// changed.
// ---------------------------------------------------------------------

const LEGEND =
    "C=Credit ; D=Debit; EN=Encash; FP=Flexipay; EMD=Easy Money Draft; BT=Balance Transfer; M=Monthly Installments; TAD=Total Amount Due; T=Temporary Credit.";

function statement(rows: string[], legend: string | null = LEGEND): string {
    return [
        "TEST CARD STATEMENT",
        ...(legend ? [legend] : []),
        "Transaction Details Date Amount",
        ...rows,
    ].join("\n");
}

function parse(text: string) {
    return processPdfText(text, "CREDIT_CARD_PDF");
}

function total(
    candidates: NormalizedTransactionCandidate[],
    type: "income" | "expense",
): number {
    return (
        Math.round(
            candidates
                .filter((candidate) => candidate.type === type)
                .reduce(
                    (sum, candidate) =>
                        sum + Math.round((candidate.amount ?? 0) * 100),
                    0,
                ),
        ) / 100
    );
}

const AUGUST = statement([
    "11 Aug 25 PAYMENT RECEIVED 000000000TESTPAY000003 1,00,000.00 C",
    "12 Aug 25 #TEST ELECTRONICS AHMEDABAD IN (Pay in EMIs) 93,098.00 D",
    "13 Aug 25 WORKSTATUS GURUGRAM IN 941.64 D",
    "14 Aug 25 TRANSFER TO MERCHANT EMI 87,363.17",
    "14 Aug 25 MANUFACTURER CASHBACK CR 5,734.83 C",
    "15 Aug 25 FP EMI 01/09(EXCL TAX 148.94) 10,043.72 M",
    "15 Aug 25 FIN CHARGE ON RETAIL (EXCL TAX 1543.66) 8,575.89 D",
    "FORGN CURR MARKUP DB (EXCL TAX 345.06) 1,916.94 D",
]);

const JULY = statement([
    "21 Jun 25 SHREE GAS STATION AHMEDABAD IN 569.64 D",
    "21 Jun 25 HOME AFFAIRS - ONLINE SOUTHPORT AU 1,211.73 AUD (Pay in",
    "EMIs) 68,277.92 D",
    "22 Jun 25 ASEGO IN MUMBAI IN 2,415.00 D",
]);

describe("August 2025 shape - uncoded line", () => {
    const result = parse(AUGUST);
    const rows = result.candidates;
    const uncoded = rows.find(
        (row) => row.description === "TRANSFER TO MERCHANT EMI",
    )!;

    it("is an uncoded line with no direction and its printed data intact", () => {
        expect(uncoded.type).toBeNull();
        expect(uncoded.amount).toBe(87363.17);
        expect(uncoded.transactionDate).toBe("2025-08-14");
        expect(uncoded.statementCode).toEqual({
            code: "",
            meaning: null,
            memo: true,
            uncoded: true,
        });
        expect(isUncodedLine(uncoded)).toBe(true);
        expect(isMemoLine(uncoded)).toBe(true);
        // The document row is kept exactly as extracted: no code printed.
        expect(uncoded.rawData["Statement Code"]).toBe("");
        expect(uncoded.rawData.Description).toBe("TRANSFER TO MERCHANT EMI");
        expect(uncoded.rawData.Amount).toBe("87363.17");
        expect(uncoded.rawData.Type).toBe("");
    });

    it("explains itself in validation instead of a bare type error", () => {
        const errors = result.validation.errors.filter(
            (error) => error.rowNumber === uncoded.rowNumber,
        );

        expect(errors).toHaveLength(1);
        expect(errors[0]!.message).toMatch(/^Uncoded line: /);
        expect(errors[0]!.message).toContain("may double-count");
    });

    it("leaves every coded row exactly as before: D/C directions, M memo, undated fee", () => {
        expect(rows).toHaveLength(8);
        expect(rows.filter(isUncodedLine)).toEqual([uncoded]);

        const memo = rows.find((row) => row.statementCode?.code === "M")!;
        expect(memo.statementCode).toEqual({
            code: "M",
            meaning: "Monthly Installments",
            memo: true,
        });
        expect(memo.type).toBeNull();

        // The undated fee below a coded D row stays its own posting.
        const markup = rows.find((row) =>
            row.description.startsWith("FORGN CURR MARKUP"),
        )!;
        expect(markup.type).toBe("expense");
        expect(markup.amount).toBe(1916.94);
        expect(markup.statementCode).toBeUndefined();

        expect(total(rows, "expense")).toBe(
            93098 + 941.64 + 8575.89 + 1916.94,
        );
        expect(total(rows, "income")).toBe(100000 + 5734.83);
    });
});

describe("July 2025 shape - wrapped coded row", () => {
    const rows = parse(JULY).candidates;

    it("joins the wrapped line into one debit of 68,277.92", () => {
        expect(rows).toHaveLength(3);

        const joined = rows[1]!;

        expect(joined.transactionDate).toBe("2025-06-21");
        expect(joined.type).toBe("expense");
        expect(joined.amount).toBe(68277.92);
        expect(joined.description).toBe(
            "HOME AFFAIRS - ONLINE SOUTHPORT AU 1,211.73 AUD (Pay in EMIs)",
        );
        expect(joined.statementCode).toBeUndefined();
        expect(joined.rawData.Amount).toBe("68277.92");
        expect(joined.rawData.Type).toBe("DR");
    });

    it("never leaves an uncoded line or a fragment behind, and leaves neighbours alone", () => {
        expect(rows.some(isUncodedLine)).toBe(false);
        expect(rows.some((row) => row.description === "EMIs)")).toBe(false);
        expect(rows[0]).toMatchObject({ amount: 569.64, type: "expense" });
        expect(rows[2]).toMatchObject({
            description: "ASEGO IN MUMBAI IN",
            amount: 2415,
            type: "expense",
        });
        expect(total(rows, "expense")).toBe(569.64 + 68277.92 + 2415);
    });

    it("joins a wrapped row that ends in a legend code as that code's row", () => {
        const memoRows = parse(
            statement([
                "15 Aug 25 FP EMI 01/09(EXCL TAX 148.94) PLAN 10.00 AUD (Pay",
                "in EMIs) 10,043.72 M",
            ]),
        ).candidates;

        expect(memoRows).toHaveLength(1);
        expect(memoRows[0]!.amount).toBe(10043.72);
        expect(memoRows[0]!.statementCode).toMatchObject({
            code: "M",
            memo: true,
        });
        expect(isUncodedLine(memoRows[0]!)).toBe(false);
    });
});

describe("negative cases - nothing unrelated is joined or classified", () => {
    it("a coded row is never joined with the marked line below it", () => {
        const rows = parse(
            statement([
                "15 Aug 25 FIN CHARGE ON RETAIL 8,575.89 D",
                "FORGN CURR MARKUP DB 1,916.94 D",
            ]),
        ).candidates;

        expect(rows.map((row) => [row.amount, row.type])).toEqual([
            [8575.89, "expense"],
            [1916.94, "expense"],
        ]);
    });

    it("an uncoded row followed by a new dated row stays uncoded (not joined)", () => {
        const rows = parse(
            statement([
                "14 Aug 25 TRANSFER TO MERCHANT EMI 87,363.17",
                "14 Aug 25 SHREE GAS STATION AHMEDABAD IN 591.48 D",
            ]),
        ).candidates;

        expect(rows).toHaveLength(2);
        expect(isUncodedLine(rows[0]!)).toBe(true);
        expect(rows[0]!.amount).toBe(87363.17);
        expect(rows[1]).toMatchObject({ amount: 591.48, type: "expense" });
    });

    it("a narration-only line below an uncoded row is not a continuation", () => {
        const rows = parse(
            statement([
                "14 Aug 25 TRANSFER TO MERCHANT EMI 87,363.17",
                "BOOKED UNDER PLAN REFERENCE",
                "15 Aug 25 INTEREST ON EMI 827.47 D",
            ]),
        ).candidates;

        expect(rows).toHaveLength(2);
        expect(isUncodedLine(rows[0]!)).toBe(true);
        expect(rows[0]!.description).toBe("TRANSFER TO MERCHANT EMI");
    });

    it("a marked line that is not directly below is never joined", () => {
        const rows = parse(
            statement([
                "21 Jun 25 HOME AFFAIRS - ONLINE SOUTHPORT AU 1,211.73 AUD (Pay in",
                "SEE OVERLEAF",
                "EMIs) 68,277.92 D",
                "22 Jun 25 ASEGO IN MUMBAI IN 2,415.00 D",
            ]),
        ).candidates;

        expect(rows[0]!.amount).toBe(1211.73);
        expect(isUncodedLine(rows[0]!)).toBe(true);
        expect(rows.some((row) => row.amount === 68277.92)).toBe(true);
    });

    it("a continuation ending in a code the legend does not define is not joined", () => {
        const rows = parse(
            statement([
                "21 Jun 25 HOME AFFAIRS - ONLINE SOUTHPORT AU 1,211.73 AUD (Pay in",
                "EMIs) 68,277.92 X",
            ]),
        ).candidates;

        expect(rows).toHaveLength(1);
        expect(rows[0]!.amount).toBe(1211.73);
        expect(isUncodedLine(rows[0]!)).toBe(true);
    });

    it("an unknown printed code stays an unresolved code, never an uncoded line", () => {
        const [row] = parse(
            statement(["14 Aug 25 SOME ADJUSTMENT 500.00 X"]),
        ).candidates;

        expect(row!.type).toBeNull();
        expect(row!.statementCode).toEqual({
            code: "X",
            meaning: null,
            memo: false,
        });
        expect(isUncodedLine(row!)).toBe(false);
        expect(isMemoLine(row!)).toBe(false);
    });

    it("a defined non-memo code (e.g. T=Temporary Credit) is not an uncoded line", () => {
        const [row] = parse(
            statement(["14 Aug 25 PROVISIONAL CREDIT 500.00 T"]),
        ).candidates;

        expect(row!.statementCode).toEqual({
            code: "T",
            meaning: "Temporary Credit",
            memo: false,
        });
    });

    it("without a legend nothing is joined or classified (unchanged behaviour)", () => {
        const rows = parse(
            statement(
                [
                    "21 Jun 25 HOME AFFAIRS - ONLINE SOUTHPORT AU 1,211.73 AUD (Pay in",
                    "EMIs) 68,277.92 D",
                    "14 Aug 25 TRANSFER TO MERCHANT EMI 87,363.17",
                ],
                null,
            ),
        ).candidates;

        expect(rows.map((row) => [row.amount, row.type])).toEqual([
            [1211.73, null],
            [68277.92, "expense"],
            [87363.17, null],
        ]);
        expect(rows.every((row) => !row.statementCode)).toBe(true);
    });
});

// ---------------------------------------------------------------------
// Opt-in: the real statements (personal data - never committed). Point
// FINWEA_CARD_PDF_DIR at the folder holding CardStatement_2025-07-15.pdf
// and CardStatement_2025-08-15.pdf. Skipped when unset.
// ---------------------------------------------------------------------

const realDir = process.env.FINWEA_CARD_PDF_DIR ?? "";
const realFile = (name: string) => join(realDir, name);
const hasReal =
    !!realDir &&
    existsSync(realFile("CardStatement_2025-07-15.pdf")) &&
    existsSync(realFile("CardStatement_2025-08-15.pdf"));

async function realStatement(name: string) {
    const parser = new PDFParse({
        data: new Uint8Array(readFileSync(realFile(name))),
    });

    try {
        return parse((await parser.getText()).text);
    } finally {
        await parser.destroy();
    }
}

describe.skipIf(!hasReal)("real SBI card statements (FINWEA_CARD_PDF_DIR)", () => {
    it("August 2025: the 87,363.17 transfer is the only uncoded line; totals match the statement", async () => {
        const result = await realStatement("CardStatement_2025-08-15.pdf");
        const uncoded = result.candidates.filter(isUncodedLine);

        expect(uncoded).toHaveLength(1);
        expect(uncoded[0]).toMatchObject({
            description: "TRANSFER TO MERCHANT EMI",
            amount: 87363.17,
            type: null,
            transactionDate: "2025-08-14",
        });
        // Purchases & Other Debits 2,06,687.90 + Fee, Taxes & Interest
        // 13,474.78; Payments, Reversals & other Credits 2,05,740.71.
        expect(total(result.candidates, "expense")).toBe(220162.68);
        expect(total(result.candidates, "income")).toBe(205740.71);
        expect(
            result.validation.errors
                .map((error) => error.rowNumber)
                .every((rowNumber) =>
                    isMemoLine(result.candidates[rowNumber - 1]!),
                ),
        ).toBe(true);
    });

    it("July 2025: HOME AFFAIRS is one 68,277.92 debit; totals match the statement", async () => {
        const result = await realStatement("CardStatement_2025-07-15.pdf");
        const homeAffairs = result.candidates.filter((row) =>
            row.description.startsWith("HOME AFFAIRS"),
        );

        expect(homeAffairs).toHaveLength(1);
        expect(homeAffairs[0]).toMatchObject({
            amount: 68277.92,
            type: "expense",
            transactionDate: "2025-06-21",
        });
        expect(homeAffairs[0]!.description).toContain("1,211.73 AUD (Pay in EMIs)");
        expect(result.candidates.some(isUncodedLine)).toBe(false);
        // Purchases 1,59,586.88 + Fee, Taxes & Interest 3,105.54;
        // Credits 78,042.63.
        expect(total(result.candidates, "expense")).toBe(162692.42);
        expect(total(result.candidates, "income")).toBe(78042.63);
        expect(result.validation.errors).toEqual([]);
    });
});
