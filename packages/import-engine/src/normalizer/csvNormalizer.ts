import type {
    CsvColumnMapping,
    CsvRow,
    NormalizedTransactionCandidate,
} from "../types";

import {
    detectTransactionChannel,
    normalizeTransactionChannel,
} from "./transactionChannelDetector";

import {
    parseBalance,
    resolveCanonicalAmount,
} from "./moneyNormalizer";

function cleanText(value: unknown): string {
    if (
        value === null ||
        value === undefined
    ) {
        return "";
    }

    return String(value)
        .replace(/\u00a0/g, " ")
        .trim();
}

const MONTH_NUMBERS: Record<string, number> = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    oct: 10,
    nov: 11,
    dec: 12,
};

function toFullYear(year: string): number {
    if (year.length === 4) {
        return Number(year);
    }

    return Number(year) >= 70
        ? 1900 + Number(year)
        : 2000 + Number(year);
}

function isoDate(
    year: number,
    month: number,
    day: number
): string | null {
    const date = new Date(
        Date.UTC(year, month - 1, day)
    );

    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
    ) {
        return null;
    }

    return [
        String(year),
        String(month).padStart(2, "0"),
        String(day).padStart(2, "0"),
    ].join("-");
}

// Statement date shapes parsed explicitly (day-first, as Indian bank
// statements print them) instead of through the engine-dependent
// `new Date(text)`: month-name dates ("21 Nov 2025", "21-Nov-25",
// "Nov 21, 2025") and day-first numeric dates with a trailing time
// ("21/11/2025 10:30:00"), which `new Date` would read month-first.
function normalizeExplicitDate(
    raw: string
): string | null {
    const text = raw
        .replace(
            /[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s?[ap]m)?$/i,
            ""
        )
        .trim();

    const dmy = text.match(
        /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/
    );

    if (dmy && text !== raw) {
        return isoDate(
            toFullYear(dmy[3]),
            Number(dmy[2]),
            Number(dmy[1])
        );
    }

    const dayMonthName = text.match(
        /^(\d{1,2})[-/. ]?([a-z]{3})[a-z]*\.?[-/. ,]*(\d{4}|\d{2})$/i
    );

    if (dayMonthName) {
        const month =
            MONTH_NUMBERS[
                dayMonthName[2].toLowerCase()
            ];

        return month
            ? isoDate(
                  toFullYear(dayMonthName[3]),
                  month,
                  Number(dayMonthName[1])
              )
            : null;
    }

    const monthNameDay = text.match(
        /^([a-z]{3})[a-z]*\.?[-/ ](\d{1,2}),?[-/ ](\d{4})$/i
    );

    if (monthNameDay) {
        const month =
            MONTH_NUMBERS[
                monthNameDay[1].toLowerCase()
            ];

        return month
            ? isoDate(
                  Number(monthNameDay[3]),
                  month,
                  Number(monthNameDay[2])
              )
            : null;
    }

    return null;
}

export type NumericDateOrder =
    | "day-first"
    | "month-first";

const NUMERIC_DATE =
    /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s?[ap]m)?)?$/i;

// Day-first is the default (how Indian bank statements print dates). A
// column is read month-first only when its own values prove it: no value
// has a first part above 12, and at least one has a second part above 12
// (e.g. "03/13/2026"). Decided once per column, so every row of a
// statement is read the same way.
export function detectNumericDateOrder(
    values: unknown[]
): NumericDateOrder {
    let firstAbove12 = false;
    let secondAbove12 = false;

    for (const value of values) {
        const match = cleanText(value).match(
            NUMERIC_DATE
        );

        if (!match) {
            continue;
        }

        if (Number(match[1]) > 12) {
            firstAbove12 = true;
        }

        if (Number(match[2]) > 12) {
            secondAbove12 = true;
        }
    }

    return !firstAbove12 && secondAbove12
        ? "month-first"
        : "day-first";
}

function normalizeDate(
    value: unknown,
    order: NumericDateOrder = "day-first"
): string | null {
    const raw = cleanText(value);

    if (!raw) {
        return null;
    }

    const isoMatch = raw.match(
        /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/
    );

    if (isoMatch) {
        // An impossible date (2026-02-31) is null - surfaced as a
        // validation error, never passed on as a date string.
        return isoDate(
            Number(isoMatch[1]),
            Number(isoMatch[2]),
            Number(isoMatch[3])
        );
    }

    // All-numeric d/m/y (or m/d/y) - with "/", "-" or "." separators and
    // an optional time. Read in the order detected for the whole column
    // (see detectNumericDateOrder); never through `new Date`, which reads
    // "01.03.2026" month-first.
    const numeric = raw.match(NUMERIC_DATE);

    if (numeric) {
        const first = Number(numeric[1]);
        const second = Number(numeric[2]);

        return order === "month-first"
            ? isoDate(
                  toFullYear(numeric[3]),
                  first,
                  second
              )
            : isoDate(
                  toFullYear(numeric[3]),
                  second,
                  first
              );
    }

    const explicit = normalizeExplicitDate(raw);

    if (explicit) {
        return explicit;
    }

    const parsed = new Date(raw);

    if (Number.isNaN(parsed.getTime())) {
        return null;
    }

    return [
        String(parsed.getFullYear()),
        String(
            parsed.getMonth() + 1
        ).padStart(2, "0"),
        String(
            parsed.getDate()
        ).padStart(2, "0"),
    ].join("-");
}

function createHeaderIndex(
    headers: string[]
): Map<string, number> {
    const index =
        new Map<string, number>();

    headers.forEach(
        (header, columnIndex) => {
            index.set(
                header,
                columnIndex
            );
        }
    );

    return index;
}

function getValue(
    row: CsvRow,
    mapping: CsvColumnMapping,
    field: keyof CsvColumnMapping,
    headerIndex: Map<string, number>
): string {
    const header = mapping[field];

    if (!header) {
        return "";
    }

    const index =
        headerIndex.get(header);

    if (
        index === undefined ||
        index >= row.values.length
    ) {
        return "";
    }

    return cleanText(
        row.values[index]
    );
}

function buildRawData(
    row: CsvRow,
    headers: string[]
): Record<string, string> {
    const rawData: Record<
        string,
        string
    > = {};

    headers.forEach(
        (header, index) => {
            rawData[header] =
                cleanText(
                    row.values[index]
                );
        }
    );

    return rawData;
}

// Identifies the source format and account kind. It never changes how a
// row's amount/direction is resolved - that is a property of the data
// (DR/CR markers, signs, which column a value sits in), handled for every
// value below by the shared normalizer/moneyNormalizer.ts layer. This
// package has no PDF- or Excel-specific (let alone bank/provider-specific)
// parsing logic for any of these values - they all flow through the same
// universal, bank-agnostic extraction (see parser/pdfParser.ts,
// parser/excelParser.ts).
export type CsvImportType =
    | "BANK_CSV"
    | "BANK_EXCEL"
    | "BANK_PDF"
    | "CREDIT_CARD_CSV"
    | "CREDIT_CARD_PDF"
    | "CREDIT_CARD_EXCEL";

// Every Amount / Debit+Credit / Withdrawal+Deposit / DR-CR / signed
// representation is resolved by the one shared normalization layer
// (normalizer/moneyNormalizer.ts), so CSV, Excel and PDF imports can never
// disagree about what a given cell means. The import type does not change
// the sign convention: a DR/CR marker, an explicit sign, or the column a
// value sits in is what decides direction.
function resolveAmountAndType(
    row: CsvRow,
    mapping: CsvColumnMapping,
    headerIndex: Map<string, number>
): {
    amount: number | null;
    type:
        | "income"
        | "expense"
        | "transfer"
        | null;
} {
    const resolved =
        resolveCanonicalAmount({
            amount: getValue(
                row,
                mapping,
                "amount",
                headerIndex
            ),
            debit: getValue(
                row,
                mapping,
                "debit",
                headerIndex
            ),
            credit: getValue(
                row,
                mapping,
                "credit",
                headerIndex
            ),
            typeText: getValue(
                row,
                mapping,
                "type",
                headerIndex
            ),
            hasDebitCreditColumns:
                Boolean(
                    mapping.debit &&
                        mapping.credit
                ),
        });

    return {
        amount: resolved.amount,
        type: resolved.type,
    };
}

export function normalizeCsvRows(
    rows: CsvRow[],
    mapping: CsvColumnMapping,
    headers: string[],
    // Kept for API stability; see CsvImportType.
    _importType: CsvImportType = "BANK_CSV"
): NormalizedTransactionCandidate[] {
    const headerIndex =
        createHeaderIndex(headers);

    const dateOrder =
        detectNumericDateOrder(
            rows.map(row =>
                getValue(
                    row,
                    mapping,
                    "date",
                    headerIndex
                )
            )
        );

    return rows.map(row => {
        const description =
            getValue(
                row,
                mapping,
                "description",
                headerIndex
            );

        const payee =
            getValue(
                row,
                mapping,
                "payee",
                headerIndex
            );

        const referenceNumber =
            getValue(
                row,
                mapping,
                "referenceNumber",
                headerIndex
            );

        const externalTransactionId =
            getValue(
                row,
                mapping,
                "externalTransactionId",
                headerIndex
            );

        const resolved =
            resolveAmountAndType(
                row,
                mapping,
                headerIndex
            );

        const balance =
            parseBalance(
                getValue(
                    row,
                    mapping,
                    "balance",
                    headerIndex
                )
            );

        const branch =
            getValue(
                row,
                mapping,
                "branch",
                headerIndex
            );

        // An explicit "Mode"/"Channel" source column (rare) is
        // authoritative when mapped; otherwise fall back to detecting the
        // channel from whatever narration text is available. Never
        // derived from - and never overwrites - the DR/CR direction
        // resolved above.
        const transactionType =
            mapping.transactionType
                ? normalizeTransactionChannel(
                      getValue(
                          row,
                          mapping,
                          "transactionType",
                          headerIndex
                      )
                  )
                : detectTransactionChannel(
                      description,
                      payee,
                      referenceNumber
                  );

        return {
            rowNumber:
                row.rowNumber,

            transactionDate:
                normalizeDate(
                    getValue(
                        row,
                        mapping,
                        "date",
                        headerIndex
                    ),
                    dateOrder
                ),

            payee:
                payee ||
                description,

            description,

            amount:
                resolved.amount,

            type:
                resolved.type,

            referenceNumber:
                referenceNumber ||
                null,

            externalTransactionId:
                externalTransactionId ||
                null,

            balance,

            branch:
                branch || null,

            transactionType,

            // Filled in by the desktop layer (learned counterparty
            // association) and/or manual per-row entry, never here.
            counterparty: null,

            // Independent from description; filled in only via manual
            // per-row entry.
            notes: null,

            rawData:
                buildRawData(
                    row,
                    headers
                ),
        };
    });
}



