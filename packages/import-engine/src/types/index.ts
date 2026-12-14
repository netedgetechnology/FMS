export interface CsvRow {
    rowNumber: number;
    values: string[];
}

export interface CsvDocument {
    headers: string[];
    rows: CsvRow[];
    // How the transaction table was located (spreadsheet imports only -
    // see parser/transactionTableDetector.ts). Optional and plain data,
    // so a document from any other source, or an older saved draft,
    // simply has none.
    tableDetection?: TableDetectionInfo;
    // The statement's own posting-code legend (PDF imports only - see
    // parser/statementCodes.ts). Absent on every document without one.
    statementCodes?: StatementCodeInfo;
}

// A statement's posting-code legend ("C=Credit ; D=Debit; M=Monthly
// Installments ...") as read from the document itself.
export interface StatementCodeInfo {
    // The document column holding each row's printed code.
    column: string;
    // Every code the legend defines -> its printed meaning.
    legend: Record<string, string>;
    // The codes the legend establishes as memo lines (neither debit nor
    // credit; left out of the statement's own balance arithmetic).
    memoCodes: string[];
}

// The posting code printed on one row (other than a C/D direction
// marker), kept exactly as printed.
export interface StatementCode {
    code: string;
    // The legend's meaning for the code; null when the legend doesn't
    // define it.
    meaning: string | null;
    // True only when the legend reliably establishes the row as a memo
    // line - see parser/statementCodes.ts. Unknown codes are never memo.
    memo: boolean;
    // True for an UNCODED line: a row printed with no posting code at all
    // (code "") on a statement whose legend codes every posting, and with
    // no other direction evidence. Not a debit or credit by the
    // statement's own coding, so it is handled as a memo line (memo is
    // also true) - see parser/statementCodes.ts.
    uncoded?: boolean;
}

export type TableDetectionConfidence =
    | "high"
    | "medium"
    | "low";

// One plausible transaction table found in a workbook - the chosen one,
// or an alternative the user may pick instead.
export interface TableCandidateSummary {
    sheetName: string;
    // 1-based row number in the worksheet, as the spreadsheet itself
    // numbers it.
    headerRowNumber: number;
    headers: string[];
    // Rows with a recognizable date AND amount under the header's own
    // date/amount columns.
    transactionRowCount: number;
    confidence: TableDetectionConfidence;
}

export interface TableDetectionInfo
    extends TableCandidateSummary {
    // "vocabulary": header recognized by its column names and its rows
    // validated by their data. "structure": no recognizable header -
    // fell back to the longest consistently-wide run of rows.
    // "user": the user chose this sheet/header row explicitly.
    method: "vocabulary" | "structure" | "user";
    // Rows handed to normalization (transaction rows plus any incomplete
    // rows inside the table, which surface as validation errors rather
    // than being dropped).
    bodyRowCount: number;
    firstBodyRowNumber: number | null;
    lastBodyRowNumber: number | null;
    // True when the result must not be imported until the user confirms
    // the sheet/header row (low confidence, or another table is about as
    // plausible).
    requiresConfirmation: boolean;
    reason: string | null;
    // Other plausible tables (other sheets/regions), best first.
    alternatives: TableCandidateSummary[];
    // Content-sniffed workbook container format.
    fileFormat: SpreadsheetFileFormat;
}

export type SpreadsheetFileFormat =
    | "ooxml-zip"
    | "biff-cfb"
    | "spreadsheetml-xml"
    | "html-table"
    | "delimited-text";

// The transaction *channel* - how the money moved (UPI/IMPS/NEFT/RTGS/
// Cash/Cheque/Credit Card). Distinct from and never derived from DR/CR
// direction: direction says money in vs. money out (-> the existing
// "type" field, income/expense/transfer); channel says which rail
// carried it. Optional. CREDIT_CARD is a generic payment rail like every
// other value here (not a card network or issuer) - independent of, and
// never derived from, an account's own AccountType.CREDIT_CARD.
export type TransactionChannel =
    | "UPI"
    | "IMPS"
    | "NEFT"
    | "RTGS"
    | "CASH"
    | "CHEQUE"
    | "EMANDATE"
    | "NET_BANKING"
    | "MOBILE_APP"
    | "CREDIT_CARD";

export interface NormalizedTransactionCandidate {
    rowNumber: number;
    transactionDate: string | null;
    payee: string;
    description: string;
    amount: number | null;
    type: "income" | "expense" | "transfer" | null;
    referenceNumber: string | null;
    // The source statement's own transaction ID, from an explicit mapped
    // "Transaction ID" column only - never auto-detected (see
    // ColumnMappingField/HEADER_RULES in columnDetector.ts) and never
    // used for duplicate matching (see TransactionRepository.findDuplicate,
    // which only ever considers referenceNumber). Distinct from
    // referenceNumber, which stays the general reference/UTR/cheque-number
    // field.
    externalTransactionId: string | null;
    // The transaction channel (see TransactionChannel) - from an explicit
    // mapped source column when provided, otherwise auto-detected from
    // description/payee/reference text. Never affects amount, type
    // (direction), or balance.
    transactionType: TransactionChannel | null;
    // Informational only (e.g. running/closing balance from the source
    // statement) - not part of the canonical Transaction schema and never
    // written to it. Carried through for preview/audit visibility.
    balance: number | null;
    // The bank branch a transaction was processed at (from a mapped
    // source column). Persisted with the canonical transaction.
    branch: string | null;
    // The person/company on the other side of the transaction. Always
    // null from normalization itself - the import-engine has no learning
    // state; the desktop layer fills this in from previously-confirmed
    // counterparty associations (see @financeos import service) and/or a
    // per-row manual entry, which always wins.
    counterparty: string | null;
    // Free-form, user-editable transaction note. Independent from
    // `description` (the source narration) - always null from
    // normalization itself; filled in only via per-row manual entry.
    notes: string | null;
    // The FinWea category (Categories module id) the imported
    // transaction is saved under, or null/absent for Uncategorized.
    // Never set by normalization - the import-engine knows nothing about
    // categories; the desktop layer fills it in from a previously-learned
    // rule and/or a per-row manual selection in the Import Preview.
    categoryId?: string | null;
    // The posting code the statement printed after the amount when it is
    // not a C/D direction marker (e.g. "M"), and what the statement's own
    // legend says it means. Absent/null for every other row. A memo line
    // (statementCode.memo) is neither a debit nor a credit: its type is
    // left null and the desktop preview skips it by default.
    statementCode?: StatementCode | null;
    rawData: Record<string, string>;
}

export interface CsvColumnMapping {
    date?: string;
    description?: string;
    payee?: string;
    amount?: string;
    debit?: string;
    credit?: string;
    type?: string;
    referenceNumber?: string;
    balance?: string;
    branch?: string;
    transactionType?: string;
    // Manual-only mapping target for the source statement's own
    // "Transaction ID" column - never auto-detected (see
    // ColumnMappingField in columnDetector.ts).
    externalTransactionId?: string;
}

export interface LoanScheduleColumnMapping {
    installmentNumber?: string;
    dueDate?: string;
    paymentDate?: string;
    emi?: string;
    principal?: string;
    interest?: string;
    outstandingPrincipal?: string;
    outstandingBalance?: string;
    /** Optional: the principal outstanding at the START of the instalment. */
    openingPrincipal?: string;
    loanNumber?: string;
    description?: string;
    referenceNumber?: string;
}

export interface NormalizedLoanScheduleCandidate {
    rowNumber: number;
    installmentNumber: number | null;
    dueDate: string | null;
    paymentDate: string | null;
    emi: number | null;
    principal: number | null;
    interest: number | null;
    outstandingPrincipal: number | null;
    /** The lender's opening principal for the row; null/absent when not given. */
    openingPrincipal?: number | null;
    loanNumber: string | null;
    description: string;
    referenceNumber: string | null;
    rawData: Record<string, string>;
}

export interface ImportValidationError {
    rowNumber: number;
    field?: string;
    message: string;
}

export interface ImportValidationResult {
    valid: boolean;
    errors: ImportValidationError[];
}
