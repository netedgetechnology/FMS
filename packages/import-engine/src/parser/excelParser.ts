import * as XLSX from "xlsx";

import type {
    CsvDocument,
    CsvRow,
    SpreadsheetFileFormat,
    TableCandidateSummary,
    TableDetectionInfo,
} from "../types";

import { findHeaderRow } from "./tableDetector";

import {
    buildTableAtHeader,
    detectTransactionTables,
    isCompetingTable,
    type DetectedTransactionTable,
} from "./transactionTableDetector";

import {
    decryptAgileWorkbook,
    isAgileEncryptedWorkbook,
} from "./excelAgileDecryption";

// Why a password can fail in three different ways. Two libraries are
// involved, at two different stages:
//
// - Modern .xlsx "Encrypt with Password" files use ECMA-376 Agile
//   Encryption ([MS-OFFCRYPTO] 2.3.4.10) - the installed xlsx@0.18.5
//   (SheetJS Community Edition) build can detect these but never
//   decrypt them (no decrypt_agile routine at all in this build). See
//   resolveExcelWorkbookContent below: a supplied password is tried
//   against excelAgileDecryption.ts's own real Agile decryption
//   FIRST, before ever reaching xlsx.read - so "required"/"incorrect"
//   for THIS format come from that module's own verifier check, not
//   from xlsx's error text.
// - Everything else funnels through xlsx.read itself (verified against
//   its source):
//   - "required": no password was supplied for a protected file.
//   - "incorrect": a password was supplied and rejected. Only reachable
//     for the legacy BIFF (.xls) XOR-obfuscation scheme ("Method1"),
//     the one format xlsx.read itself can genuinely decrypt.
//   - "unsupported": the file's protection was detected but can never
//     be decrypted here, no matter what password is tried - legacy
//     .xls RC4/RC4-CryptoAPI encryption, or ECMA-376 Standard
//     Encryption (2.3.4.5 - an older, less common sibling of Agile;
//     genuinely unimplemented on both sides of this file). Retrying
//     can never succeed here - the UI must report this as a
//     limitation, not prompt for another attempt.
export type ExcelPasswordErrorReason =
    | "required"
    | "incorrect"
    | "unsupported";

export class ExcelPasswordError extends Error {
    reason: ExcelPasswordErrorReason;

    constructor(
        reason: ExcelPasswordErrorReason,
        message: string
    ) {
        super(message);
        this.name = "ExcelPasswordError";
        this.reason = reason;
    }
}

const UNSUPPORTED_PROTECTION_MESSAGE =
    "This file's password protection isn't supported. Please save an unprotected copy and try again.";

// Translates the exact error xlsx@0.18.5 throws for a protected
// workbook (see ExcelPasswordErrorReason above) into a typed
// ExcelPasswordError - never guesses at a password's correctness beyond
// what the library itself reports. Returns null for anything else (a
// genuinely corrupt/unrelated file), which the caller re-throws
// unchanged. Kept as its own pure function (rather than inlined in a
// try/catch around XLSX.read) so the three-way classification is
// directly testable against the library's own documented/verified
// error contract, without needing a real encrypted file fixture.
export function classifyExcelReadError(
    err: unknown,
    passwordProvided: boolean
): ExcelPasswordError | null {
    const message =
        err instanceof Error
            ? err.message
            : String(err);

    if (message === "Password is incorrect") {
        return new ExcelPasswordError(
            "incorrect",
            "The password is incorrect."
        );
    }

    if (message === "Encryption scheme unsupported") {
        return new ExcelPasswordError(
            "unsupported",
            UNSUPPORTED_PROTECTION_MESSAGE
        );
    }

    if (message === "File is password-protected") {
        // A password was supplied yet this exact message recurred
        // unchanged - only the unconditional CFB "/encryption" check
        // (modern .xlsx) behaves this way; the legacy BIFF path always
        // throws a different message once a password is given (see
        // above). Never treat this as "incorrect" - no password will
        // ever get past it.
        if (passwordProvided) {
            return new ExcelPasswordError(
                "unsupported",
                UNSUPPORTED_PROTECTION_MESSAGE
            );
        }

        return new ExcelPasswordError(
            "required",
            "This file is password-protected."
        );
    }

    return null;
}

function readWorkbook(
    content: ArrayBuffer,
    xlsxOptions: XLSX.ParsingOptions,
    password: string | undefined
): XLSX.WorkBook {
    try {
        return XLSX.read(content, {
            ...xlsxOptions,
            password,
        });
    } catch (err) {
        throw (
            classifyExcelReadError(
                err,
                Boolean(password)
            ) ?? err
        );
    }
}

function cellToString(value: unknown): string {
    if (value === null || value === undefined) {
        return "";
    }

    if (value instanceof Date) {
        // SheetJS (cellDates) builds a date cell in LOCAL time, often a
        // millisecond short of midnight (serial-to-date float error,
        // e.g. 1 Aug 2026 -> 31 Jul 23:59:59.999 local). Round to the
        // nearest second, then read the local calendar date.
        // toISOString() would also convert to UTC and shift the date a
        // day back anywhere east of UTC (e.g. IST).
        const local = new Date(
            Math.round(value.getTime() / 1000) * 1000
        );

        return [
            String(local.getFullYear()),
            String(local.getMonth() + 1).padStart(2, "0"),
            String(local.getDate()).padStart(2, "0"),
        ].join("-");
    }

    return String(value).trim();
}

// XLSX.utils.sheet_to_json pads every row out to the sheet's full
// column width regardless of how much content that row actually has -
// so a single-value metadata row (e.g. "Name :- NETEDGE TECHNOLOGY")
// looks exactly as "wide" as the real transaction rows unless this
// trailing padding is stripped first. A CSV/TSV line with no delimiter
// in it never has this artifact (splitDelimitedLine simply returns one
// field for it) - so this trimming is Excel-specific input
// normalization for findHeaderRow's benefit, not a change to the shared
// heuristic itself, and it never touches the headers/rows actually
// returned below (those keep their true, untrimmed cell positions).
function trimTrailingEmpty(
    fields: string[]
): string[] {
    let end = fields.length;

    while (
        end > 0 &&
        fields[end - 1] === ""
    ) {
        end -= 1;
    }

    return fields.slice(0, end);
}

export interface ExcelParseOptions {
    sheetName?: string;
    // Memory-only for the duration of this call - never stored on the
    // returned CsvDocument/workbook, never logged.
    password?: string;
    // 1-based worksheet row the user chose as the transaction header
    // (in `sheetName`, or the first sheet). Overrides detection.
    headerRowNumber?: number;
}

// Thrown when the bytes are not a spreadsheet this parser can read
// (e.g. a PDF or other binary renamed to .xls) - reported as a
// limitation instead of being misread as text.
export class UnsupportedSpreadsheetFormatError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "UnsupportedSpreadsheetFormatError";
    }
}

function startsWithBytes(
    bytes: Uint8Array,
    signature: number[]
): boolean {
    return signature.every(
        (byte, index) => bytes[index] === byte
    );
}

// Identifies the workbook container from its content, never its file
// extension: banks commonly serve SpreadsheetML (XML) or an HTML table
// under a ".xls" name. Every format accepted here is one the installed
// SheetJS build reads natively; anything else is rejected up front.
export function detectSpreadsheetFormat(
    content: ArrayBuffer
): SpreadsheetFileFormat {
    const bytes = new Uint8Array(
        content,
        0,
        Math.min(content.byteLength, 4096)
    );

    if (bytes.length === 0) {
        throw new UnsupportedSpreadsheetFormatError(
            "The file is empty."
        );
    }

    if (startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])) {
        return "ooxml-zip";
    }

    if (
        startsWithBytes(
            bytes,
            [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
        )
    ) {
        return "biff-cfb";
    }

    const utf16 =
        startsWithBytes(bytes, [0xff, 0xfe])
            ? "utf-16le"
            : startsWithBytes(bytes, [0xfe, 0xff])
              ? "utf-16be"
              : null;

    if (!utf16 && bytes.includes(0)) {
        throw new UnsupportedSpreadsheetFormatError(
            "This file is not a supported spreadsheet (Excel .xlsx/.xls, XML Spreadsheet, HTML table or delimited text)."
        );
    }

    const text = new TextDecoder(utf16 ?? "utf-8")
        .decode(bytes)
        .replace(/^﻿/, "")
        .trimStart()
        .toLowerCase();

    if (text.startsWith("%pdf")) {
        throw new UnsupportedSpreadsheetFormatError(
            "This file is a PDF, not a spreadsheet. Import it as a PDF statement instead."
        );
    }

    if (
        text.includes(
            "urn:schemas-microsoft-com:office:spreadsheet"
        )
    ) {
        return "spreadsheetml-xml";
    }

    if (/<(?:html|table)[\s>]/.test(text)) {
        return "html-table";
    }

    if (text.startsWith("<?xml") || text.startsWith("<")) {
        throw new UnsupportedSpreadsheetFormatError(
            "This XML/markup file is not a spreadsheet format FinWea can read."
        );
    }

    return "delimited-text";
}

interface SheetRows {
    sheetName: string;
    rows: string[][];
    // Worksheet row number of rows[0].
    firstRowNumber: number;
}

function readSheetRows(
    workbook: XLSX.WorkBook,
    sheetName: string
): SheetRows {
    const worksheet = workbook.Sheets[sheetName];

    const firstRowNumber = worksheet?.["!ref"]
        ? XLSX.utils.decode_range(worksheet["!ref"])
              .s.r + 1
        : 1;

    const rawRows = worksheet
        ? XLSX.utils.sheet_to_json<unknown[]>(
              worksheet,
              {
                  header: 1,
                  defval: "",
                  raw: true,
                  // Keeps rows[i] <-> worksheet row
                  // (firstRowNumber + i) aligned.
                  blankrows: true,
              },
          )
        : [];

    return {
        sheetName,
        rows: rawRows.map(row =>
            row.map(cellToString)
        ),
        firstRowNumber,
    };
}

interface LocatedTable {
    sheet: SheetRows;
    table: DetectedTransactionTable;
}

function summarize(
    located: LocatedTable
): TableCandidateSummary {
    return {
        sheetName: located.sheet.sheetName,
        headerRowNumber:
            located.sheet.firstRowNumber +
            located.table.headerIndex,
        headers: located.table.headers.filter(
            header => header.trim()
        ),
        transactionRowCount:
            located.table.transactionRowCount,
        confidence: located.table.confidence,
    };
}

// The pre-existing heuristic, kept only for sheets whose header names
// aren't recognized at all: the row explaining the longest consistently
// wide run of rows (see findHeaderRow), falling back to row 0. Its
// result always requires the user's confirmation.
function structuralTable(
    sheet: SheetRows
): DetectedTransactionTable {
    const detection = findHeaderRow(
        sheet.rows.map(trimTrailingEmpty)
    );

    const headerIndex =
        detection?.headerIndex ?? 0;

    const headers = sheet.rows[headerIndex] ?? [];

    const bodyEndIndex =
        detection?.bodyLength == null
            ? sheet.rows.length
            : Math.min(
                  sheet.rows.length,
                  headerIndex + 1 + detection.bodyLength
              );

    const bodyIndexes: number[] = [];

    for (
        let index = headerIndex + 1;
        index < bodyEndIndex;
        index += 1
    ) {
        if (
            headers.some(
                (_, column) =>
                    (sheet.rows[index][column] ?? "") !== ""
            )
        ) {
            bodyIndexes.push(index);
        }
    }

    return {
        headerIndex,
        headers,
        bodyIndexes,
        transactionRowCount: 0,
        lastIndex:
            bodyIndexes[bodyIndexes.length - 1] ?? headerIndex,
        confidence: "low",
        score: 0,
    };
}

export function parseExcel(
    content: ArrayBuffer,
    options: ExcelParseOptions = {},
): CsvDocument {
    const fileFormat =
        detectSpreadsheetFormat(content);

    const workbook = readWorkbook(
        content,
        {
            type: "array",
            cellDates: true,
        },
        options.password
    );

    if (workbook.SheetNames.length === 0) {
        throw new Error("The Excel workbook does not contain any sheets.");
    }

    if (
        options.sheetName !== undefined &&
        !workbook.Sheets[options.sheetName]
    ) {
        throw new Error(
            `Excel sheet "${options.sheetName}" was not found.`,
        );
    }

    const sheets = workbook.SheetNames.map(name =>
        readSheetRows(workbook, name)
    );

    // Sheets the result may come from: the requested one, or all.
    const inScope = options.sheetName === undefined
        ? sheets
        : sheets.filter(
              sheet =>
                  sheet.sheetName === options.sheetName
          );

    // Bank-generated exports surround the transaction table with
    // account details, summaries and disclaimers, and may hold several
    // sheets - never assume row 0 or sheet 0. Every recognizable
    // transaction table in the workbook, strongest first (see
    // transactionTableDetector.ts).
    const located: LocatedTable[] = sheets
        .flatMap(sheet =>
            detectTransactionTables(sheet.rows).map(
                table => ({ sheet, table })
            )
        )
        .sort(
            (a, b) => b.table.score - a.table.score
        );

    let chosen: LocatedTable | null = null;
    let method: TableDetectionInfo["method"];

    if (options.headerRowNumber !== undefined) {
        const sheet = inScope[0];
        const headerIndex =
            options.headerRowNumber -
            sheet.firstRowNumber;

        if (
            !Number.isInteger(headerIndex) ||
            headerIndex < 0 ||
            headerIndex >= sheet.rows.length
        ) {
            throw new Error(
                `Row ${options.headerRowNumber} is not in sheet "${sheet.sheetName}".`,
            );
        }

        chosen = {
            sheet,
            table: buildTableAtHeader(
                sheet.rows,
                headerIndex
            ),
        };
        method = "user";
    } else {
        chosen =
            located.find(candidate =>
                inScope.includes(candidate.sheet)
            ) ?? null;
        method = "vocabulary";
    }

    if (!chosen) {
        const sheet = inScope[0];

        if (sheet.rows.length === 0) {
            return {
                headers: [],
                rows: [],
            };
        }

        chosen = {
            sheet,
            table: structuralTable(sheet),
        };
        method = "structure";
    }

    const { sheet, table } = chosen;

    const rows: CsvRow[] = table.bodyIndexes.map(
        index => ({
            rowNumber: sheet.firstRowNumber + index,
            values: table.headers.map(
                (_, column) =>
                    sheet.rows[index][column] ?? "",
            ),
        })
    );

    const alternatives = located
        .filter(
            candidate =>
                !(
                    candidate.sheet === sheet &&
                    candidate.table.headerIndex ===
                        table.headerIndex
                ) &&
                candidate.table.transactionRowCount > 0
        )
        .slice(0, 5);

    const chosenSummary = summarize(chosen);

    const competing =
        method === "vocabulary"
            ? alternatives.find(
                  candidate =>
                      inScope.includes(candidate.sheet) &&
                      isCompetingTable(
                          table.transactionRowCount,
                          candidate.table
                              .transactionRowCount
                      )
              )
            : undefined;

    let reason: string | null = null;

    if (method === "structure") {
        reason =
            "No transaction header (a date column and an amount, debit or credit column) was recognized. Choose the header row to use.";
    } else if (
        method === "vocabulary" &&
        table.transactionRowCount === 0
    ) {
        reason =
            "A transaction header was found, but no rows under it have both a date and an amount.";
    } else if (competing) {
        const other = summarize(competing);

        reason = `Another table (sheet "${other.sheetName}", row ${other.headerRowNumber}, ${other.transactionRowCount} transaction rows) also looks like transactions. Confirm which one to import.`;
    }

    return {
        headers: table.headers,
        rows,
        tableDetection: {
            ...chosenSummary,
            method,
            bodyRowCount: rows.length,
            firstBodyRowNumber:
                rows[0]?.rowNumber ?? null,
            lastBodyRowNumber:
                rows[rows.length - 1]?.rowNumber ?? null,
            requiresConfirmation: reason !== null,
            reason,
            alternatives:
                alternatives.map(summarize),
            fileFormat,
        },
    };
}

export function getExcelSheetNames(
    content: ArrayBuffer,
    password?: string,
): string[] {
    const workbook = readWorkbook(
        content,
        {
            type: "array",
            bookSheets: true,
        },
        password
    );

    return workbook.SheetNames;
}

// Resolves the ArrayBuffer that parseExcel/getExcelSheetNames should
// actually read: for an Agile-Encryption-protected .xlsx (the common,
// modern "Encrypt with Password" case - see excelAgileDecryption.ts),
// this performs real decryption and returns the plain OOXML ZIP bytes,
// so every downstream step (parseExcel, header detection, column
// mapping, preview) runs completely unchanged, exactly as it would for
// a file that was never protected. Every other case - an unprotected
// file, a legacy XOR/RC4 .xls, ECMA-376 Standard Encryption, or a
// corrupt file - is returned unchanged, deferring entirely to
// parseExcel/getExcelSheetNames's own existing readWorkbook/
// classifyExcelReadError handling (unaffected by this function).
export async function resolveExcelWorkbookContent(
    content: ArrayBuffer,
    password?: string,
): Promise<ArrayBuffer> {
    if (!isAgileEncryptedWorkbook(content)) {
        return content;
    }

    if (!password) {
        throw new ExcelPasswordError(
            "required",
            "This file is password-protected."
        );
    }

    return await decryptAgileWorkbook(
        content,
        password
    );
}
