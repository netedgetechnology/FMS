import type {
    CsvDocument,
    NormalizedTransactionCandidate,
    StatementCode,
    StatementCodeInfo,
} from "../types";

// ---------------------------------------------------------------------
// Statement posting codes.
//
// Some statements (typically credit cards) print a short code after each
// row's amount instead of a Debit/Credit column - "1,299.00 D",
// "50,000.00 C" - and define those codes in a legend printed on the
// statement itself, e.g.
//
//   C=Credit ; D=Debit; FP=Flexipay; M=Monthly Installments; T=Temporary Credit.
//
// C and D are direction markers and are handled by the normal DR/CR
// logic. Any other code says, by the statement's own definition, that
// the row is NOT a debit or a credit. What such a row is depends on the
// code's meaning, so a code is only ever classified when that meaning is
// reliably established:
//
//   - the document must carry a legend that defines C as Credit and D as
//     Debit (so the trailing letters are provably this statement's
//     posting codes, not narration), and
//   - the code must be defined in that same legend, with a meaning from
//     MEMO_MEANING_RE: an instalment of an EMI/instalment plan.
//
// An instalment line is a memo: the purchase it repays was already
// debited when it was made, so the statement leaves the line out of its
// own balance arithmetic (verified on real statements: Total Outstanding
// = previous balance + D rows - C rows, to the rupee, in every period
// with such lines). Importing it would count the same money twice.
//
// Every other code - undefined in the legend, or defined with any other
// meaning - stays unresolved for manual review. Nothing here ever names
// a bank, a file or a description.
//
// Uncoded lines. On a statement with such a legend every posting carries
// a code (C, D or another legend code). A row printed with NO code at
// all, and with no other direction evidence (no sign, no Debit/Credit
// column, no running balance), is therefore not a debit or a credit by
// the statement's own coding - e.g. a balance moved into an instalment
// plan, listed for information. It is never given a direction: it is
// handled exactly like a memo line (statementCode.uncoded, memo true),
// skipped by default and only ever imported when the user explicitly
// includes it and chooses Income or Expense. A wrapped row whose code
// sits on its next line is joined BEFORE this (see pdfParser.ts), so it
// keeps its real code.
// ---------------------------------------------------------------------

export type StatementCodeLegend = ReadonlyMap<string, string>;

// The document column that keeps each row's printed code, exactly as
// printed. Present only on documents that have a code legend.
export const STATEMENT_CODE_COLUMN = "Statement Code";

// A posting code as printed after the amount: 1-3 capital letters.
export const STATEMENT_CODE_TOKEN_RE = /^[A-Z]{1,3}$/;

// "CODE=Meaning" - one legend entry.
const LEGEND_ENTRY_RE =
    /^([A-Z]{1,3})\s*=\s*([A-Za-z][A-Za-z .&'/-]*?)\.?$/;

const CREDIT_MEANING_RE = /^credits?$/i;
const DEBIT_MEANING_RE = /^debits?$/i;

// Meanings that establish a code as an instalment memo line.
const MEMO_MEANING_RE =
    /^(?:monthly\s+|emi\s+)?(?:instal{1,2}ments?|emis?)$/i;

// The statement's own code legend: every "CODE=Meaning" entry on lines
// holding at least two entries separated by ";". Returned only when the
// legend defines C as Credit and D as Debit - otherwise null, and no
// code is ever read from the document.
export function parseStatementCodeLegend(
    lines: readonly string[],
): StatementCodeLegend | null {
    const legend = new Map<string, string>();

    for (const line of lines) {
        const parts = line
            .split(";")
            .map((part) => part.replace(/\s+/g, " ").trim())
            .filter(Boolean);

        if (parts.length < 2) {
            continue;
        }

        const entries = parts
            .map((part) => part.match(LEGEND_ENTRY_RE))
            .filter(
                (match): match is RegExpMatchArray =>
                    match !== null,
            );

        if (entries.length < 2) {
            continue;
        }

        for (const entry of entries) {
            const code = entry[1];
            const meaning = entry[2]?.trim();

            if (code && meaning && !legend.has(code)) {
                legend.set(code, meaning);
            }
        }
    }

    const credit = legend.get("C");
    const debit = legend.get("D");

    if (
        !credit ||
        !debit ||
        !CREDIT_MEANING_RE.test(credit) ||
        !DEBIT_MEANING_RE.test(debit)
    ) {
        return null;
    }

    return legend;
}

export function isMemoMeaning(meaning: string): boolean {
    return MEMO_MEANING_RE.test(meaning.trim());
}

// The codes the legend establishes as memo lines.
export function memoCodesOf(
    legend: StatementCodeLegend,
): string[] {
    return Array.from(legend.entries())
        .filter(
            ([code, meaning]) =>
                code !== "C" &&
                code !== "D" &&
                isMemoMeaning(meaning),
        )
        .map(([code]) => code)
        .sort();
}

export function statementCodeInfoOf(
    legend: StatementCodeLegend,
): StatementCodeInfo {
    return {
        column: STATEMENT_CODE_COLUMN,
        legend: Object.fromEntries(legend),
        memoCodes: memoCodesOf(legend),
    };
}

// Attaches each row's printed statement code (and whether it is a
// confirmed memo line) to its candidate, and marks every uncoded line
// (see above). Other rows without a code, and every document without a
// code legend, are returned unchanged. Never touches amount, type or any
// other field.
export function withStatementCodes(
    document: CsvDocument,
    candidates: NormalizedTransactionCandidate[],
): NormalizedTransactionCandidate[] {
    const info = document.statementCodes;

    if (!info) {
        return candidates;
    }

    const column = document.headers.indexOf(info.column);

    if (column < 0) {
        return candidates;
    }

    const codeByRow = new Map<number, string>();

    for (const row of document.rows) {
        const code = String(row.values[column] ?? "").trim();

        if (code) {
            codeByRow.set(row.rowNumber, code);
        }
    }

    const memoCodes = new Set(info.memoCodes);

    return candidates.map((candidate) => {
        const code = codeByRow.get(candidate.rowNumber);

        if (!code) {
            return isUncodedRow(candidate)
                ? {
                      ...candidate,
                      statementCode: {
                          code: "",
                          meaning: null,
                          memo: true,
                          uncoded: true,
                      },
                  }
                : candidate;
        }

        const statementCode: StatementCode = {
            code,
            meaning: info.legend[code] ?? null,
            memo: memoCodes.has(code),
        };

        return { ...candidate, statementCode };
    });
}

// A dated row with an amount but no code and no direction from any
// evidence (the parser leaves type null only then).
function isUncodedRow(candidate: NormalizedTransactionCandidate): boolean {
    return (
        candidate.type === null &&
        !!candidate.transactionDate &&
        candidate.amount !== null &&
        candidate.amount > 0
    );
}

export function isUncodedLine(
    candidate: Pick<NormalizedTransactionCandidate, "statementCode">,
): boolean {
    return candidate.statementCode?.uncoded === true;
}

export function isMemoLine(
    candidate: Pick<NormalizedTransactionCandidate, "statementCode">,
): boolean {
    return candidate.statementCode?.memo === true;
}

// "code M (Monthly Installments)" / "code X" / "no posting code".
export function describeStatementCode(code: StatementCode): string {
    if (code.uncoded) {
        return "no posting code";
    }

    return code.meaning
        ? `code ${code.code} (${code.meaning})`
        : `code ${code.code}`;
}
