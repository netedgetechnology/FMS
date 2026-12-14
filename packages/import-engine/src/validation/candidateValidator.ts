import type {
    NormalizedTransactionCandidate,
    ImportValidationResult,
} from "../types";
import { describeStatementCode } from "../parser/statementCodes";

// Why a row's type is missing. A row the statement marked with its own
// non-C/D posting code says so (and never guesses what it means); every
// other row keeps the generic message.
function typeErrorMessage(
    candidate: NormalizedTransactionCandidate
): string {
    const code = candidate.statementCode;

    if (!code) {
        return "Transaction type could not be determined.";
    }

    if (code.uncoded) {
        return "Uncoded line: the statement prints no Debit/Credit code for this row, although its legend codes every posting, so it is not counted as a debit or credit. Choose Income or Expense to include it - this may double-count another transaction.";
    }

    if (code.memo) {
        return `Memo line, ${describeStatementCode(code)}: the statement does not count it as a debit or credit. Choose Income or Expense to include it - this may double-count the original transaction.`;
    }

    return `Transaction type could not be determined: the statement marks this row with ${describeStatementCode(code)}, which is not a debit or credit marker. Check the statement and choose Income or Expense.`;
}

export function validateCandidates(
    candidates: NormalizedTransactionCandidate[]
): ImportValidationResult {
    const errors = [];

    for (const candidate of candidates) {
        if (
            !candidate.transactionDate
        ) {
            errors.push({
                rowNumber: candidate.rowNumber,
                field: "transactionDate",
                message:
                    "Transaction date is required.",
            });
        }

        if (
            !candidate.payee &&
            !candidate.description
        ) {
            errors.push({
                rowNumber: candidate.rowNumber,
                field: "payee",
                message:
                    "Payee or description is required.",
            });
        }

        if (
            candidate.amount === null ||
            candidate.amount <= 0
        ) {
            errors.push({
                rowNumber: candidate.rowNumber,
                field: "amount",
                message:
                    "A valid positive amount is required.",
            });
        }

        if (!candidate.type) {
            errors.push({
                rowNumber: candidate.rowNumber,
                field: "type",
                message:
                    typeErrorMessage(candidate),
            });
        }
    }

    return {
        valid: errors.length === 0,
        errors,
    };
}
