// Generic transaction-table detection for spreadsheet statements.
//
// Bank/card exports routinely surround the transaction table with other
// content: account details above it (often laid out as "Label : Value"
// cells spread across several columns), and a statement summary, legends
// or disclaimers below it. Counting how wide each row is (the older
// tableDetector.findHeaderRow heuristic) cannot tell those apart from the
// table when the metadata happens to be as wide as the table.
//
// This module instead:
//   1. recognizes a header row by WHAT its cells say - using exactly the
//      same column vocabulary that later maps the columns (see
//      classifyColumnHeader/detectCsvColumns) - requiring at least a
//      date column and an amount column (Amount / Debit / Credit);
//   2. validates the rows under that header by their DATA - a
//      transaction row has a date in the header's date column and an
//      amount in one of its amount columns;
//   3. ends the table where transaction rows stop (summary, disclaimers,
//      a different table), while keeping incomplete rows that sit INSIDE
//      the table (so they surface as validation errors instead of being
//      silently dropped) and skipping repeated header rows/page breaks;
//   4. scores every plausible table so the caller can pick the strongest
//      one across all worksheets - and ask the user when two are about
//      equally plausible.
//
// It never uses fixed row/column positions, bank names, or any other
// statement-specific knowledge. It works on already-split rows
// (string[][]), so it is independent of the file format.

import type {
    TableDetectionConfidence,
} from "../types";

import {
    classifyColumnHeader,
    detectCsvColumns,
    type ColumnMappingField,
} from "./columnDetector";

import {
    isEmptyMoney,
    parseMoney,
} from "../normalizer/moneyNormalizer";

import {
    isNumericLikeField,
} from "./tableDetector";

// Inside a table, at most this many consecutive non-transaction,
// non-blank rows are tolerated (e.g. a wrapped narration line or a row
// with a missing date) before the table is considered to have ended.
const MAX_INTERIOR_NOISE_ROWS = 3;

// After the table appears to end, look this far ahead for the same
// table resuming (a page break: page footer/header lines, usually
// followed by a repeated column header).
const PAGE_BREAK_LOOKAHEAD_ROWS = 40;

// An alternative table at least this large (relative to the chosen
// one's transaction-row count) is "about as plausible" - the user must
// confirm which table to import.
const COMPETING_TABLE_RATIO = 0.5;

// Share of a table's rows that must be complete transaction rows for
// high confidence.
const HIGH_CONFIDENCE_TRANSACTION_RATIO = 0.8;

const MONTHS =
    "jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec";

const TIME_SUFFIX =
    "(?:[ T]\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:\\s?[ap]m)?(?:z|[+-]\\d{2}:?\\d{2})?)?";

const DATE_PATTERNS: RegExp[] = [
    // 2025-11-21, 2025/11/21 (also Excel date cells, rendered ISO)
    new RegExp(
        `^\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}${TIME_SUFFIX}$`,
        "i"
    ),
    // 21/11/2025, 21-11-25, 21.11.2025
    new RegExp(
        `^\\d{1,2}[-/.]\\d{1,2}[-/.](?:\\d{4}|\\d{2})${TIME_SUFFIX}$`,
        "i"
    ),
    // 21 Nov 2025, 21-Nov-25, 21/Nov/2025, 21Nov2025
    new RegExp(
        `^\\d{1,2}[-/. ]?(?:${MONTHS})[a-z]*\\.?[-/. ,]*(?:\\d{4}|\\d{2})${TIME_SUFFIX}$`,
        "i"
    ),
    // Nov 21, 2025
    new RegExp(
        `^(?:${MONTHS})[a-z]*\\.?[-/ ]\\d{1,2},?[-/ ]\\d{4}${TIME_SUFFIX}$`,
        "i"
    ),
];

// The whole cell is a date (never "Statement date: 21 Nov 2025").
export function isDateCell(value: string): boolean {
    const text = value.trim();

    return (
        text.length > 0 &&
        DATE_PATTERNS.some(pattern =>
            pattern.test(text)
        )
    );
}

// The whole cell is a non-zero money value (0 / "-" / "" are "no
// amount" in a split Debit/Credit layout).
function isAmountCell(value: string): boolean {
    const money = parseMoney(value);

    return (
        money.kind === "value" &&
        !isEmptyMoney(money)
    );
}

const MONEY_FIELDS: ReadonlySet<ColumnMappingField> =
    new Set(["amount", "debit", "credit"]);

const TEXT_FIELDS: ReadonlySet<ColumnMappingField> =
    new Set(["description", "payee"]);

function normalizeCell(value: string): string {
    return value
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
}

function lastNonEmptyIndex(cells: string[]): number {
    for (
        let index = cells.length - 1;
        index >= 0;
        index -= 1
    ) {
        if (cells[index]?.trim()) {
            return index;
        }
    }

    return -1;
}

interface HeaderAnalysis {
    // Header cells up to the last non-empty one.
    headers: string[];
    dateColumns: number[];
    primaryDateColumn: number;
    moneyColumns: number[];
    recognizedCount: number;
    hasTextColumn: boolean;
}

// A row is a transaction header when its cells name (at least) a date
// column and an amount column, plus at least one more recognized
// transaction field - and none of its cells is itself a value (a date or
// a number), which rules out data rows.
export function analyzeHeaderRow(
    cells: string[]
): HeaderAnalysis | null {
    const width = lastNonEmptyIndex(cells) + 1;

    if (width < 2) {
        return null;
    }

    const headers = cells
        .slice(0, width)
        .map(cell => cell ?? "");

    const nonEmpty = headers.filter(cell =>
        cell.trim()
    );

    if (
        nonEmpty.length < 2 ||
        nonEmpty.some(
            cell =>
                isDateCell(cell) ||
                isNumericLikeField(cell)
        )
    ) {
        return null;
    }

    const fields = headers.map(header =>
        // "Label :" cells are key/value metadata, never column titles.
        /:\s*$/.test(header)
            ? null
            : classifyColumnHeader(header)?.field ??
              null
    );

    const dateColumns: number[] = [];
    const moneyColumnSet = new Set<number>();
    let recognizedCount = 0;
    let hasTextColumn = false;

    fields.forEach((field, index) => {
        if (!field) {
            return;
        }

        recognizedCount += 1;

        if (field === "date") {
            dateColumns.push(index);
        }

        if (MONEY_FIELDS.has(field)) {
            moneyColumnSet.add(index);
        }

        if (TEXT_FIELDS.has(field)) {
            hasTextColumn = true;
        }
    });

    if (
        dateColumns.length === 0 ||
        moneyColumnSet.size === 0 ||
        recognizedCount < 3
    ) {
        return null;
    }

    // The same column the mapping step will use as "date" (a
    // transaction date preferred over a value date).
    const mapping = detectCsvColumns({
        headers,
        rows: [],
    }).mapping;

    const mappedDate = mapping.date
        ? headers.indexOf(mapping.date)
        : -1;

    return {
        headers,
        dateColumns,
        primaryDateColumn:
            mappedDate >= 0
                ? mappedDate
                : dateColumns[0],
        moneyColumns: [...moneyColumnSet],
        recognizedCount,
        hasTextColumn,
    };
}

type RowKind =
    | "blank"
    | "transaction"
    // A date but no amount: an incomplete row inside the table.
    | "partial"
    // A dated opening/closing/brought-forward balance line with no
    // amount: part of the statement, but not a transaction.
    | "balance-line"
    | "repeated-header"
    // A different transaction header: another table starts here.
    | "other-header"
    | "noise";

function isRepeatedHeader(
    cells: string[],
    header: HeaderAnalysis
): boolean {
    let compared = 0;
    let matched = 0;

    header.headers.forEach((title, index) => {
        if (!title.trim()) {
            return;
        }

        compared += 1;

        if (
            normalizeCell(cells[index] ?? "") ===
            normalizeCell(title)
        ) {
            matched += 1;
        }
    });

    return (
        compared > 0 &&
        matched / compared >= 0.8
    );
}

// Statement balance lines (not transactions): "Opening Balance",
// "Closing Balance", "Balance B/F", "Brought Forward", a bare "B/F"/"C/F".
const BALANCE_LINE =
    /\b(?:opening|closing)\s+bal(?:ance)?\b|\bbal(?:ance)?\s+(?:b\/f|c\/f|brought|carried|forward)\b|\b(?:brought|carried)\s+forward\b|^\s*(?:b\/f|c\/f)\s*$/i;

function classifyRow(
    cells: string[],
    header: HeaderAnalysis
): RowKind {
    // Empty, or only separator characters ("*****", "-----", "====")
    // that some exports draw under the header / after the last row.
    if (!cells.some(cell => /[\p{L}\p{N}]/u.test(cell))) {
        return "blank";
    }

    const hasDate = isDateCell(
        cells[header.primaryDateColumn] ?? ""
    );

    const hasAmount =
        header.moneyColumns.some(column =>
            isAmountCell(cells[column] ?? "")
        );

    if (hasDate && hasAmount) {
        return "transaction";
    }

    if (hasDate) {
        return cells.some(cell =>
            BALANCE_LINE.test(cell)
        )
            ? "balance-line"
            : "partial";
    }

    if (isRepeatedHeader(cells, header)) {
        return "repeated-header";
    }

    if (analyzeHeaderRow(cells)) {
        return "other-header";
    }

    return "noise";
}

export interface DetectedTransactionTable {
    headerIndex: number;
    headers: string[];
    // Indexes (into the scanned rows) of the rows that belong to the
    // table body, in order - transaction rows plus incomplete rows
    // inside the table. Never blank rows or repeated headers.
    bodyIndexes: number[];
    transactionRowCount: number;
    lastIndex: number;
    confidence: TableDetectionConfidence;
    score: number;
}

// Where the table resumes after what looks like its end: a repeated
// header followed by transactions, or transactions directly (a page
// footer/header in between). null when it really ended.
function findResumeIndex(
    rows: string[][],
    from: number,
    header: HeaderAnalysis
): number | null {
    const limit = Math.min(
        rows.length,
        from + PAGE_BREAK_LOOKAHEAD_ROWS
    );

    for (let index = from; index < limit; index += 1) {
        const kind = classifyRow(rows[index], header);

        if (kind === "other-header") {
            return null;
        }

        if (kind === "transaction") {
            return index;
        }
    }

    return null;
}

function walkTableBody(
    rows: string[][],
    headerIndex: number,
    header: HeaderAnalysis
): {
    bodyIndexes: number[];
    transactionRowCount: number;
    lastIndex: number;
} {
    const bodyIndexes: number[] = [];
    let transactionRowCount = 0;
    let lastIndex = headerIndex;

    // Rows seen since the last transaction/partial row, committed only
    // if the table continues past them.
    let pending: number[] = [];
    let pendingNoise = 0;
    let pendingCrossesPageBreak = false;

    let index = headerIndex + 1;

    while (index < rows.length) {
        const kind = classifyRow(rows[index], header);

        if (
            kind === "transaction" ||
            kind === "partial"
        ) {
            if (!pendingCrossesPageBreak) {
                for (const pendingIndex of pending) {
                    const pendingKind = classifyRow(
                        rows[pendingIndex],
                        header
                    );

                    if (pendingKind === "noise") {
                        bodyIndexes.push(pendingIndex);
                    }
                }
            }

            bodyIndexes.push(index);

            if (kind === "transaction") {
                transactionRowCount += 1;
            }

            lastIndex = index;
            pending = [];
            pendingNoise = 0;
            pendingCrossesPageBreak = false;
            index += 1;
            continue;
        }

        if (kind === "other-header") {
            break;
        }

        if (kind === "repeated-header") {
            pending.push(index);
            pendingCrossesPageBreak = true;
            pendingNoise = 0;
            index += 1;
            continue;
        }

        if (
            kind === "blank" ||
            kind === "balance-line"
        ) {
            pending.push(index);
            index += 1;
            continue;
        }

        pending.push(index);
        pendingNoise += 1;

        if (pendingNoise > MAX_INTERIOR_NOISE_ROWS) {
            const resume = findResumeIndex(
                rows,
                index + 1,
                header
            );

            if (resume === null) {
                break;
            }

            // A page break: the rows in between are page furniture,
            // not part of the table.
            pendingCrossesPageBreak = true;
            pendingNoise = 0;
            index = resume;
            continue;
        }

        index += 1;
    }

    return {
        bodyIndexes,
        transactionRowCount,
        lastIndex,
    };
}

function evaluateTableAt(
    rows: string[][],
    headerIndex: number,
    header: HeaderAnalysis
): DetectedTransactionTable {
    const body = walkTableBody(
        rows,
        headerIndex,
        header
    );

    const noiseRows =
        body.bodyIndexes.length -
        body.transactionRowCount;

    const transactionRatio =
        body.bodyIndexes.length === 0
            ? 0
            : body.transactionRowCount /
              body.bodyIndexes.length;

    const confidence: TableDetectionConfidence =
        body.transactionRowCount === 0
            ? "low"
            : header.hasTextColumn &&
                transactionRatio >=
                    HIGH_CONFIDENCE_TRANSACTION_RATIO
              ? "high"
              : "medium";

    // Mostly "how many real transaction rows does this table explain",
    // then how well its header is recognized.
    const score =
        body.transactionRowCount * 10 +
        header.recognizedCount * 3 +
        (header.hasTextColumn ? 5 : 0) -
        noiseRows;

    // Columns the table's rows actually use beyond the header (data
    // under an untitled column) stay part of the table.
    const dataWidth = Math.max(
        header.headers.length,
        ...body.bodyIndexes.map(
            index =>
                lastNonEmptyIndex(rows[index]) + 1
        )
    );

    const headers = Array.from(
        { length: dataWidth },
        (_, column) =>
            header.headers[column] ?? ""
    );

    return {
        headerIndex,
        headers,
        bodyIndexes: body.bodyIndexes,
        transactionRowCount:
            body.transactionRowCount,
        lastIndex: body.lastIndex,
        confidence,
        score,
    };
}

// Every plausible transaction table in one sheet's rows, best first.
// Overlapping candidates (e.g. a repeated header inside a table) are
// collapsed into the stronger one.
export function detectTransactionTables(
    rows: string[][]
): DetectedTransactionTable[] {
    const candidates: DetectedTransactionTable[] = [];

    rows.forEach((cells, index) => {
        const header = analyzeHeaderRow(cells);

        if (header) {
            candidates.push(
                evaluateTableAt(rows, index, header)
            );
        }
    });

    candidates.sort((a, b) => b.score - a.score);

    const accepted: DetectedTransactionTable[] = [];

    for (const candidate of candidates) {
        const overlaps = accepted.some(
            other =>
                (candidate.headerIndex >=
                    other.headerIndex &&
                    candidate.headerIndex <=
                        other.lastIndex) ||
                (other.headerIndex >=
                    candidate.headerIndex &&
                    other.headerIndex <=
                        candidate.lastIndex)
        );

        if (!overlaps) {
            accepted.push(candidate);
        }
    }

    return accepted;
}

// The table under an explicitly chosen header row. Uses the header's
// vocabulary to validate rows when it has one; otherwise reads the
// consistently-wide run of rows under it (the user knows better than the
// vocabulary here).
export function buildTableAtHeader(
    rows: string[][],
    headerIndex: number
): DetectedTransactionTable {
    const cells = rows[headerIndex] ?? [];
    const header = analyzeHeaderRow(cells);

    if (header) {
        return evaluateTableAt(
            rows,
            headerIndex,
            header
        );
    }

    const width = lastNonEmptyIndex(cells) + 1;
    const minWidth = Math.max(2, width - 1);
    const bodyIndexes: number[] = [];

    for (
        let index = headerIndex + 1;
        index < rows.length;
        index += 1
    ) {
        const rowWidth = rows[index].filter(cell =>
            cell.trim()
        ).length;

        if (rowWidth === 0) {
            continue;
        }

        if (
            lastNonEmptyIndex(rows[index]) + 1 <
            minWidth
        ) {
            break;
        }

        bodyIndexes.push(index);
    }

    return {
        headerIndex,
        headers: cells.slice(0, Math.max(width, 0)),
        bodyIndexes,
        transactionRowCount: 0,
        lastIndex:
            bodyIndexes[bodyIndexes.length - 1] ?? headerIndex,
        confidence: "low",
        score: 0,
    };
}

// Whether an alternative table is about as plausible as the chosen one.
export function isCompetingTable(
    chosenTransactionRows: number,
    alternativeTransactionRows: number
): boolean {
    return (
        alternativeTransactionRows > 0 &&
        alternativeTransactionRows >=
            Math.max(
                1,
                Math.ceil(
                    chosenTransactionRows *
                        COMPETING_TABLE_RATIO
                )
            )
    );
}
