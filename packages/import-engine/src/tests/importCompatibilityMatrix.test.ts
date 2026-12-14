import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";

import { processCsv, processExcel } from "../pipeline";

// Universal Excel/CSV import compatibility matrix. Every fixture is
// synthetic (no real statement data, names or account numbers). Each
// scenario varies ONE dimension of the statement layout and checks the
// whole pipeline result: chosen header row, column mapping, the exact
// transactions (date, amount, direction) and validation errors.

type Cell = string | number | Date | null;

function xlsx(sheets: Record<string, Cell[][]>): ArrayBuffer {
    const book = XLSX.utils.book_new();

    for (const [name, rows] of Object.entries(sheets)) {
        XLSX.utils.book_append_sheet(
            book,
            XLSX.utils.aoa_to_sheet(rows, { cellDates: true }),
            name
        );
    }

    return XLSX.write(book, { type: "array", bookType: "xlsx" });
}

function xls(sheets: Record<string, Cell[][]>): ArrayBuffer {
    const book = XLSX.utils.book_new();

    for (const [name, rows] of Object.entries(sheets)) {
        XLSX.utils.book_append_sheet(
            book,
            XLSX.utils.aoa_to_sheet(rows, { cellDates: true }),
            name
        );
    }

    return XLSX.write(book, { type: "array", bookType: "biff8" });
}

type Tx = [string | null, number | null, string | null];

function summarize(
    result: ReturnType<typeof processExcel> | ReturnType<typeof processCsv>
) {
    return {
        header: result.document.tableDetection?.headerRowNumber ?? null,
        sheet: result.document.tableDetection?.sheetName ?? null,
        confirm: result.document.tableDetection?.requiresConfirmation ?? null,
        tx: result.candidates.map(
            (c): Tx => [c.transactionDate, c.amount, c.type]
        ),
        errors: result.validation.errors.length,
        mapping: result.mapping,
    };
}

function excel(sheets: Record<string, Cell[][]>, opts: { sheet?: string; header?: number } = {}) {
    return summarize(
        processExcel(xlsx(sheets), opts.sheet, "BANK_EXCEL", undefined, opts.header)
    );
}

// Three canonical transactions every layout below encodes.
const EXPECTED: Tx[] = [
    ["2026-03-01", 150.5, "expense"],
    ["2026-03-02", 2000, "income"],
    ["2026-03-05", 75, "expense"],
];

const META: Cell[][] = [
    ["SYNTHETIC BANK LTD"],
    [],
    ["Account Name :", null, "SYNTHETIC HOLDER", null, "Branch :", "SYNTHETIC BRANCH"],
    ["Account Number :", null, "XXXXXXXX0000", null, "IFSC :", "SYNT0000000"],
    ["Statement Period :", null, "01/03/2026 To 31/03/2026", null, "Currency :", "INR"],
    ["Opening Balance :", null, "1,000.00", null, "Customer ID :", "000000"],
    [],
];

function splitRows(
    header: string[],
    order: ("date" | "desc" | "dr" | "cr" | "bal" | "ref")[],
    dates: Cell[] = ["01/03/2026", "02/03/2026", "05/03/2026"],
    empty: Cell = ""
): Cell[][] {
    const data = [
        { date: dates[0], desc: "SYNTH SHOP", dr: 150.5, cr: empty, bal: 849.5, ref: "R0001" },
        { date: dates[1], desc: "SYNTH SALARY", dr: empty, cr: 2000, bal: 2849.5, ref: "R0002" },
        { date: dates[2], desc: "SYNTH CAFE", dr: 75, cr: empty, bal: 2774.5, ref: "R0003" },
    ];

    return [header, ...data.map(row => order.map(key => row[key]))];
}

const STD = ["Date", "Narration", "Withdrawal", "Deposit", "Balance"];
const STD_ORDER = ["date", "desc", "dr", "cr", "bal"] as const;

describe("matrix A - header position", () => {
    it("A1 header on row 1, column A", () => {
        const r = excel({ S: splitRows(STD, [...STD_ORDER]) });
        expect([r.header, r.tx, r.errors]).toEqual([1, EXPECTED, 0]);
    });

    it("A2 header after wide label:value metadata", () => {
        const r = excel({ S: [...META, ...splitRows(STD, [...STD_ORDER])] });
        expect([r.header, r.tx, r.errors]).toEqual([META.length + 1, EXPECTED, 0]);
    });

    it("A3 header offset to column D, row 12", () => {
        const pad = (row: Cell[]) => [null, null, null, ...row];
        const rows: Cell[][] = [
            ...Array.from({ length: 11 }, (_, i) => (i === 3 ? ["Statement of account"] : [])),
            ...splitRows(STD, [...STD_ORDER]).map(pad),
        ];
        const r = excel({ S: rows });
        expect([r.header, r.tx, r.errors]).toEqual([12, EXPECTED, 0]);
    });

    it("A4 header deep in the sheet (row 61) under long preamble text", () => {
        const rows: Cell[][] = [
            ...Array.from({ length: 60 }, (_, i) => [`Note ${i + 1}: synthetic terms and conditions text line`]),
            ...splitRows(STD, [...STD_ORDER]),
        ];
        const r = excel({ S: rows });
        expect([r.header, r.tx]).toEqual([61, EXPECTED]);
    });

    it("A5 two-line title block and a blank column between metadata and table", () => {
        const rows: Cell[][] = [
            ["STATEMENT OF ACCOUNT"],
            ["For the period 01-Mar-2026 to 31-Mar-2026"],
            [],
            [],
            ...splitRows(STD, [...STD_ORDER]),
        ];
        const r = excel({ S: rows });
        expect([r.header, r.tx]).toEqual([5, EXPECTED]);
    });
});

describe("matrix B - column names", () => {
    const cases: [string, string[], ("date" | "desc" | "dr" | "cr" | "bal" | "ref")[]][] = [
        ["B1 Txn Date / Description / Debit / Credit / Balance", ["Txn Date", "Description", "Debit", "Credit", "Balance"], ["date", "desc", "dr", "cr", "bal"]],
        ["B2 Posting Date / Transaction Details / Withdrawal Amt. / Deposit Amt. / Closing Balance", ["Posting Date", "Transaction Details", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance"], ["date", "desc", "dr", "cr", "bal"]],
        ["B3 Tran Date / Chq/Ref No / Particulars / Dr Amount / Cr Amount / Balance", ["Tran Date", "Chq/Ref No", "Particulars", "Dr Amount", "Cr Amount", "Balance"], ["date", "ref", "desc", "dr", "cr", "bal"]],
        ["B4 upper-case abbreviations TRAN DATE / CHQNO / PARTICULARS / DR / CR / BAL", ["TRAN DATE", "CHQNO", "PARTICULARS", "DR", "CR", "BAL"], ["date", "ref", "desc", "dr", "cr", "bal"]],
        ["B5 Withdrawal (Dr) / Deposit (Cr) qualifiers", ["Transaction Date", "Description", "Withdrawal (Dr)", "Deposit (Cr)", "Balance"], ["date", "desc", "dr", "cr", "bal"]],
        ["B6 currency suffixes Withdrawal Amount (INR ) / Deposit Amount (INR )", ["Value Date", "Transaction Remarks", "Withdrawal Amount (INR )", "Deposit Amount (INR )", "Balance (INR )"], ["date", "desc", "dr", "cr", "bal"]],
        ["B7 wrapped header cells (line breaks, non-breaking spaces)", ["Transaction\nDate", "Narration", "Withdrawal Amount", "Deposit\nAmount", "Closing\nBalance"], ["date", "desc", "dr", "cr", "bal"]],
        ["B8 Debit Amount / Credit Amount with Ref No./Cheque No.", ["Txn Date", "Description", "Ref No./Cheque No.", "Debit Amount", "Credit Amount", "Balance"], ["date", "desc", "ref", "dr", "cr", "bal"]],
        ["B9 Money Out / Money In", ["Date", "Description", "Money Out", "Money In", "Balance"], ["date", "desc", "dr", "cr", "bal"]],
        ["B10 Paid Out / Paid In", ["Date", "Details", "Paid out", "Paid in", "Balance"], ["date", "desc", "dr", "cr", "bal"]],
        ["B11 trailing spaces and mixed case", ["  DATE ", " Narration", "WITHDRAWAL ", "deposit", "Balance  "], ["date", "desc", "dr", "cr", "bal"]],
    ];

    for (const [name, header, order] of cases) {
        it(name, () => {
            const r = excel({ S: [...META, ...splitRows(header, order)] });
            expect([r.header, r.tx, r.errors]).toEqual([META.length + 1, EXPECTED, 0]);
        });
    }
});

describe("matrix C - column ordering", () => {
    it("C1 balance first, date last", () => {
        const r = excel({ S: splitRows(["Balance", "Deposit", "Withdrawal", "Narration", "Date"], ["bal", "cr", "dr", "desc", "date"]) });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("C2 credit column before debit column", () => {
        const r = excel({ S: splitRows(["Date", "Narration", "Credit", "Debit", "Balance"], ["date", "desc", "cr", "dr", "bal"]) });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("C3 value date before transaction date, with extra untitled and unrelated columns", () => {
        const rows: Cell[][] = [
            ["Sr No", "Value Date", "Transaction Date", "Branch", "Description", "Withdrawals", "Deposits", "Running Balance", ""],
            [1, "28/02/2026", "01/03/2026", "SYN", "SYNTH SHOP", 150.5, "", 849.5, "x"],
            [2, "02/03/2026", "02/03/2026", "SYN", "SYNTH SALARY", "", 2000, 2849.5, "y"],
            [3, "04/03/2026", "05/03/2026", "SYN", "SYNTH CAFE", 75, "", 2774.5, ""],
        ];
        const r = excel({ S: rows });
        expect([r.tx, r.errors, r.mapping.date]).toEqual([EXPECTED, 0, "Transaction Date"]);
    });
});

describe("matrix D - metadata", () => {
    it("D1 summary block with Opening/Closing Balance, Total Debits above the table", () => {
        const rows: Cell[][] = [
            ["Opening Balance", "Total Debits", "Total Credits", "Closing Balance"],
            ["1,000.00", "225.50", "2,000.00", "2,774.50"],
            [],
            ...splitRows(STD, [...STD_ORDER]),
        ];
        const r = excel({ S: rows });
        expect([r.header, r.tx, r.confirm]).toEqual([4, EXPECTED, false]);
    });

    it("D2 metadata with dates and amounts in label/value pairs", () => {
        const rows: Cell[][] = [
            ["Statement Date", "31/03/2026"],
            ["Date of Opening", "01/01/2020"],
            ["Available Amount", "2,774.50"],
            ["Date", "31/03/2026", "Amount Due", "0.00"],
            [],
            ...splitRows(STD, [...STD_ORDER]),
        ];
        const r = excel({ S: rows });
        expect([r.header, r.tx]).toEqual([6, EXPECTED]);
    });

    it("D3 metadata rows as wide as the table (old width-heuristic trap)", () => {
        const rows: Cell[][] = [
            ["Name", "SYNTHETIC", "Account", "XXXX0000", "Type", "SAVINGS"],
            ["Branch", "SYNTH", "IFSC", "SYNT000", "MICR", "000000"],
            ["Address", "LINE 1", "City", "SYNTH", "PIN", "000000"],
            ...splitRows(STD, [...STD_ORDER]),
        ];
        const r = excel({ S: rows });
        expect([r.header, r.tx]).toEqual([4, EXPECTED]);
    });
});

describe("matrix E - footers", () => {
    const body = splitRows(STD, [...STD_ORDER]);

    it("E1 totals row and closing summary after the table", () => {
        const r = excel({ S: [...body, ["Total", "", 225.5, 2000, ""], [], ["Closing Balance :", "2,774.50"]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("E2 disclaimers, end-of-statement marker and generated-on stamp", () => {
        const r = excel({
            S: [
                ...body,
                [],
                ["*** End of Statement ***"],
                ["This is a computer generated statement and does not require a signature."],
                ["Generated on 31/03/2026 10:15:00"],
                ["Unless the constituent notifies the bank of any discrepancy within 30 days..."],
            ],
        });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("E3 page footer + repeated header between pages", () => {
        const [header, a, b, c] = body;
        const r = excel({ S: [header, a, b, [], ["Page 1 of 2"], ["SYNTHETIC BANK LTD"], header, c, ["Page 2 of 2"]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("E4 dated Opening/Closing Balance rows with only a balance", () => {
        const [header, a, b, c] = body;
        const r = excel({
            S: [
                header,
                ["01/03/2026", "OPENING BALANCE", "", "", 1000],
                a, b, c,
                ["31/03/2026", "CLOSING BALANCE", "", "", 2774.5],
            ],
        });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("E5 'B/F' brought-forward row at the top of the table", () => {
        const [header, a, b, c] = body;
        const r = excel({ S: [header, ["01/03/2026", "B/F", "", "", 1000], a, b, c] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });
});

describe("matrix F - date formats", () => {
    const cases: [string, Cell[]][] = [
        ["F1 dd/mm/yyyy", ["01/03/2026", "02/03/2026", "05/03/2026"]],
        ["F2 dd-mm-yy", ["01-03-26", "02-03-26", "05-03-26"]],
        ["F3 dd-MMM-yyyy", ["01-Mar-2026", "02-Mar-2026", "05-Mar-2026"]],
        ["F4 dd MMM yy", ["01 Mar 26", "02 Mar 26", "05 Mar 26"]],
        ["F5 yyyy-mm-dd", ["2026-03-01", "2026-03-02", "2026-03-05"]],
        ["F6 real Excel date cells", [new Date(2026, 2, 1), new Date(2026, 2, 2), new Date(2026, 2, 5)]],
        ["F7 dd/mm/yyyy hh:mm:ss", ["01/03/2026 09:15:00", "02/03/2026 23:59:59", "05/03/2026 00:00:01"]],
        ["F8 MMM dd, yyyy", ["Mar 01, 2026", "Mar 02, 2026", "Mar 05, 2026"]],
        ["F9 dd.mm.yyyy", ["01.03.2026", "02.03.2026", "05.03.2026"]],
        ["F10 single-digit d/m/yyyy", ["1/3/2026", "2/3/2026", "5/3/2026"]],
        ["F11 dd-MMM-yy upper-case", ["01-MAR-26", "02-MAR-26", "05-MAR-26"]],
        ["F12 full month name", ["1 March 2026", "2 March 2026", "5 March 2026"]],
        ["F13 yyyy/mm/dd", ["2026/03/01", "2026/03/02", "2026/03/05"]],
    ];

    for (const [name, dates] of cases) {
        it(name, () => {
            const r = excel({ S: [...META, ...splitRows(STD, [...STD_ORDER], dates)] });
            expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
        });
    }

    it("F14 unambiguous US mm/dd/yyyy (day > 12)", () => {
        const rows: Cell[][] = [
            STD,
            ["03/13/2026", "SYNTH SHOP", 150.5, "", 849.5],
            ["03/14/2026", "SYNTH SALARY", "", 2000, 2849.5],
            ["03/25/2026", "SYNTH CAFE", 75, "", 2774.5],
        ];
        const r = excel({ S: rows });
        expect(r.tx.map(t => t[0])).toEqual(["2026-03-13", "2026-03-14", "2026-03-25"]);
    });
});

describe("matrix G - debit/credit structures", () => {
    it("G1 split columns, empty other side", () => {
        expect(excel({ S: splitRows(STD, [...STD_ORDER]) }).tx).toEqual(EXPECTED);
    });

    it("G2 split columns, zero other side", () => {
        expect(excel({ S: splitRows(STD, [...STD_ORDER], undefined, 0) }).tx).toEqual(EXPECTED);
    });

    it("G3 split columns, '-' other side", () => {
        expect(excel({ S: splitRows(STD, [...STD_ORDER], undefined, "-") }).tx).toEqual(EXPECTED);
    });

    it("G4 split columns, '0.00' text other side", () => {
        expect(excel({ S: splitRows(STD, [...STD_ORDER], undefined, "0.00") }).tx).toEqual(EXPECTED);
    });

    it("G5 single signed amount (negative = debit)", () => {
        const r = excel({ S: [["Date", "Description", "Amount", "Balance"], ["01/03/2026", "A", -150.5, 849.5], ["02/03/2026", "B", 2000, 2849.5], ["05/03/2026", "C", "-75.00", 2774.5]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G6 amount + Dr/Cr column", () => {
        const r = excel({ S: [["Date", "Particulars", "Amount", "Dr/Cr", "Balance"], ["01/03/2026", "A", 150.5, "DR", 849.5], ["02/03/2026", "B", 2000, "CR", 2849.5], ["05/03/2026", "C", 75, "Dr", 2774.5]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G7 amount + Debit/Credit words in a Type column", () => {
        const r = excel({ S: [["Date", "Description", "Type", "Amount"], ["01/03/2026", "A", "Debit", 150.5], ["02/03/2026", "B", "Credit", 2000], ["05/03/2026", "C", "DEBIT", 75]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G8 Dr/Cr suffix inside the amount cell", () => {
        const r = excel({ S: [["Date", "Description", "Amount", "Balance"], ["01/03/2026", "A", "150.50 Dr", "849.50 Cr"], ["02/03/2026", "B", "2,000.00 Cr", "2,849.50 Cr"], ["05/03/2026", "C", "75.00 DR", "2,774.50 CR"]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G9 parenthesized negatives", () => {
        const r = excel({ S: [["Date", "Description", "Amount"], ["01/03/2026", "A", "(150.50)"], ["02/03/2026", "B", "2,000.00"], ["05/03/2026", "C", "(75.00)"]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G10 currency symbols and Indian digit grouping", () => {
        const r = excel({ S: [["Date", "Narration", "Withdrawal", "Deposit", "Balance"], ["01/03/2026", "A", "₹150.50", "", "₹1,00,849.50"], ["02/03/2026", "B", "", "Rs. 2,000.00", "₹1,02,849.50"], ["05/03/2026", "C", "INR 75", "", "₹1,02,774.50"]] });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G11 debit column holds negative numbers", () => {
        const r = excel({ S: splitRows(STD, [...STD_ORDER]).map((row, i) => (i > 0 && typeof row[2] === "number" ? [row[0], row[1], -row[2], row[3], row[4]] : row)) });
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G12 credit-card export with Dr/Cr-marked amounts", () => {
        const r = summarize(processExcel(xlsx({ S: [["Transaction Date", "Merchant", "Amount"], ["01/03/2026", "A", "150.50 Dr"], ["02/03/2026", "B", "2,000.00 Cr"], ["05/03/2026", "C", "75.00 Dr"]] }), undefined, "CREDIT_CARD_EXCEL"));
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("G13 (unsupported by design) unmarked positive card spends read as credits", () => {
        // The shared money layer never lets the import type flip signs: a
        // single unmarked Amount column is negative = spend, positive =
        // credit (see creditCardExcel.test.ts). Pinned so a change is
        // deliberate.
        const r = summarize(processExcel(xlsx({ S: [["Transaction Date", "Merchant", "Amount"], ["01/03/2026", "A", "150.50"]] }), undefined, "CREDIT_CARD_EXCEL"));
        expect(r.tx).toEqual([["2026-03-01", 150.5, "income"]]);
    });
});

describe("matrix H - worksheets", () => {
    const body = splitRows(STD, [...STD_ORDER]);

    it("H1 cover/summary sheet first, transactions on the second", () => {
        const r = excel({ Summary: [["Opening Balance", 1000], ["Closing Balance", 2774.5], ["Total Debits", 225.5]], Transactions: body });
        expect([r.sheet, r.tx, r.confirm]).toEqual(["Transactions", EXPECTED, false]);
    });

    it("H2 empty first sheet", () => {
        const r = excel({ Blank: [], Sheet2: body });
        expect([r.sheet, r.tx]).toEqual(["Sheet2", EXPECTED]);
    });

    it("H3 instructions/legend sheet after the data sheet", () => {
        const r = excel({ Data: body, Legend: [["Code", "Meaning"], ["UPI", "Unified Payments"], ["NEFT", "Funds transfer"]] });
        expect([r.sheet, r.tx, r.confirm]).toEqual(["Data", EXPECTED, false]);
    });

    it("H4 one table per month on separate sheets asks which to import", () => {
        const r = excel({ Mar: body, Apr: splitRows(STD, [...STD_ORDER], ["01/04/2026", "02/04/2026", "05/04/2026"]) });
        expect(r.confirm).toBe(true);
    });

    it("H5 an explicitly requested sheet is honoured", () => {
        const r = excel({ Mar: body, Apr: splitRows(STD, [...STD_ORDER], ["01/04/2026", "02/04/2026", "05/04/2026"]) }, { sheet: "Apr" });
        expect([r.sheet, r.tx.map(t => t[0])]).toEqual(["Apr", ["2026-04-01", "2026-04-02", "2026-04-05"]]);
    });

    it("H6 legacy .xls (BIFF8) workbook with metadata", () => {
        const r = summarize(processExcel(xls({ S: [...META, ...body] }), undefined, "BANK_EXCEL"));
        expect([r.header, r.tx, r.errors]).toEqual([META.length + 1, EXPECTED, 0]);
    });
});

describe("matrix I - multiple tables", () => {
    const body = splitRows(STD, [...STD_ORDER]);

    it("I1 small pending/hold table above the main table: main chosen, no forced confirmation", () => {
        const main = splitRows(STD, [...STD_ORDER]);
        const extra: Cell[][] = Array.from({ length: 7 }, (_, i) => [`${10 + i}/03/2026`, `SYNTH ${i}`, 10 + i, "", 900]);
        const rows: Cell[][] = [
            ["Pending Authorisations"],
            ["Date", "Description", "Amount"],
            ["30/03/2026", "HOLD", 5],
            [],
            ["Account Transactions"],
            ...main,
            ...extra,
        ];
        const r = excel({ S: rows });
        expect([r.header, r.tx.length, r.confirm]).toEqual([6, 10, false]);
    });

    it("I2 two equal tables stacked on one sheet with DIFFERENT headers: confirmation required", () => {
        const other = splitRows(["Txn Date", "Description", "Debit", "Credit", "Balance"], [...STD_ORDER], ["01/04/2026", "02/04/2026", "05/04/2026"]);
        const r = excel({ S: [["Savings"], ...body, [], ["Current"], ...other] });
        expect([r.confirm, r.tx.length]).toEqual([true, 3]);
    });

    it("I2b (limitation) stacked tables with an IDENTICAL header read as one table continued after a page break", () => {
        // Indistinguishable from a page break (heading + repeated header)
        // without statement-specific knowledge. Pinned so a change is
        // deliberate.
        const r = excel({ S: [["Savings"], ...body, [], ["Current"], ...splitRows(STD, [...STD_ORDER], ["01/04/2026", "02/04/2026", "05/04/2026"])] });
        expect([r.confirm, r.tx.length]).toEqual([false, 6]);
    });

    it("I3 choosing the second table by header row", () => {
        const r = excel({ S: [["Savings"], ...body, [], ["Current"], ...splitRows(STD, [...STD_ORDER], ["01/04/2026", "02/04/2026", "05/04/2026"])] }, { sheet: "S", header: 8 });
        expect([r.header, r.tx.map(t => t[0]), r.confirm]).toEqual([8, ["2026-04-01", "2026-04-02", "2026-04-05"], false]);
    });

    it("I4 two tables side by side on one sheet", () => {
        const left = body;
        const right = splitRows(["Date", "Description", "Amount"], ["date", "desc", "dr"]);
        const rows = left.map((row, i) => [...row, null, ...(right[i] ?? [])]);
        const r = excel({ S: rows });
        // The wider, better-recognized left table is imported - only its
        // own columns' data decides the rows.
        expect(r.tx).toEqual(EXPECTED);
    });
});

describe("matrix J - CSV", () => {
    const lines = [
        "Date,Narration,Withdrawal,Deposit,Balance",
        "01/03/2026,SYNTH SHOP,150.50,,849.50",
        "02/03/2026,SYNTH SALARY,,2000.00,2849.50",
        "05/03/2026,SYNTH CAFE,75.00,,2774.50",
    ];

    const csv = (text: string) => summarize(processCsv(text, "BANK_CSV"));

    it("J1 plain comma CSV", () => {
        expect(csv(lines.join("\n")).tx).toEqual(EXPECTED);
    });

    it("J2 CRLF + BOM", () => {
        expect(csv("﻿" + lines.join("\r\n")).tx).toEqual(EXPECTED);
    });

    it("J3 metadata preamble and footer lines", () => {
        const r = csv(["Account Name,SYNTHETIC", "Account Number,XXXX0000", "Period,01/03/2026 to 31/03/2026", "", ...lines, "", "Total,,225.50,2000.00,", "End of statement"].join("\n"));
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("J4 quoted fields containing commas and thousands separators", () => {
        const r = csv([lines[0], '01/03/2026,"SHOP, SYNTH",150.50,,849.50', '02/03/2026,"SALARY, MAR",,"2,000.00","2,849.50"', '05/03/2026,"CAFE",75.00,,"2,774.50"'].join("\n"));
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });

    it("J5 semicolon-delimited", () => {
        expect(csv(lines.map(l => l.replace(/,/g, ";")).join("\n")).tx).toEqual(EXPECTED);
    });

    it("J6 tab-delimited", () => {
        expect(csv(lines.map(l => l.replace(/,/g, "\t")).join("\n")).tx).toEqual(EXPECTED);
    });

    it("J7 pipe-delimited", () => {
        expect(csv(lines.map(l => l.replace(/,/g, "|")).join("\n")).tx).toEqual(EXPECTED);
    });

    it("J8 repeated header lines mid-file", () => {
        const r = csv([...lines.slice(0, 3), lines[0], lines[3]].join("\n"));
        expect([r.tx, r.errors]).toEqual([EXPECTED, 0]);
    });
});

describe("regressions found by the matrix", () => {
    const H = ["Date", "Narration", "Withdrawal", "Deposit", "Balance"];

    it("R1 impossible dates are validation errors, never passed on as dates", () => {
        const r = excel({ S: [H, ["31/02/2026", "A", 150.5, "", 1], ["2026-13-01", "B", "", 2000, 2], ["05/03/2026", "C", 75, "", 3]] });
        expect(r.tx.map(t => t[0])).toEqual([null, null, "2026-03-05"]);
        expect(r.errors).toBeGreaterThanOrEqual(2);
    });

    it("R2 dotted dates are day-first, like slashed ones", () => {
        const r = summarize(processCsv([H.join(","), "01.03.2026,A,150.50,,1", "12.03.2026,B,,2000,2"].join("\n")));
        expect(r.tx.map(t => t[0])).toEqual(["2026-03-01", "2026-03-12"]);
    });

    it("R3 a column reads month-first only when its own values prove it", () => {
        // Day-first stays the default even when every value is ambiguous...
        const ambiguous = excel({ S: [H, ["03/05/2026", "A", 1, "", 1], ["04/05/2026", "B", 1, "", 1]] });
        expect(ambiguous.tx.map(t => t[0])).toEqual(["2026-05-03", "2026-05-04"]);

        // ...one value with a day above 12 in the first part keeps it...
        const dayFirst = excel({ S: [H, ["03/05/2026", "A", 1, "", 1], ["13/05/2026", "B", 1, "", 1]] });
        expect(dayFirst.tx.map(t => t[0])).toEqual(["2026-05-03", "2026-05-13"]);

        // ...and one with a day above 12 in the second part flips the
        // whole column, ambiguous rows included.
        const monthFirst = excel({ S: [H, ["03/05/2026", "A", 1, "", 1], ["05/13/2026 10:00 AM", "B", 1, "", 1]] });
        expect(monthFirst.tx.map(t => t[0])).toEqual(["2026-03-05", "2026-05-13"]);
    });

    it("R4 debit/credit qualifier and Money/Paid in/out headers map to the right side only", () => {
        for (const [dr, cr] of [["Withdrawal (Dr)", "Deposit (Cr)"], ["Debit Amount(Dr.)", "Credit Amount(Cr.)"], ["Money out", "Money in"], ["Paid Out", "Paid In"]]) {
            const r = excel({ S: [["Date", "Description", dr, cr, "Balance"], ["01/03/2026", "A", 10, "", 1], ["02/03/2026", "B", "", 20, 2]] });
            expect([r.mapping.debit, r.mapping.credit, r.tx]).toEqual([dr, cr, [["2026-03-01", 10, "expense"], ["2026-03-02", 20, "income"]]]);
        }

        // A longer header that merely contains "paid in" is not a credit column.
        const r = excel({ S: [["Date", "Description", "Amount paid in INR"], ["01/03/2026", "A", "-10"]] });
        expect([r.mapping.credit, r.mapping.amount]).toEqual([undefined, "Amount paid in INR"]);
    });

    it("R5 balance lines are skipped but a dated row with no amount and no balance label is still an error", () => {
        const r = excel({ S: [H, ["01/03/2026", "Balance B/F", "", "", 1000], ["02/03/2026", "SYNTH SHOP", 10, "", 990], ["03/03/2026", "MISSING AMOUNT", "", "", 990], ["31/03/2026", "Closing Balance", "", "", 990]] });
        expect(r.tx).toEqual([["2026-03-02", 10, "expense"], ["2026-03-03", null, null]]);
        expect(r.errors).toBeGreaterThan(0);
    });
});
