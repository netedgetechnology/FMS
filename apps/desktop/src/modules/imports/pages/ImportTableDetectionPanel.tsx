import { useState } from "react";
import { AlertTriangle, Table2 } from "lucide-react";

import type {
    SpreadsheetFileFormat,
    TableCandidateSummary,
    TableDetectionInfo,
} from "@financeos/import-engine";

// Which worksheet + header row a spreadsheet preview was built from (see
// parser/transactionTableDetector.ts in @financeos/import-engine), and -
// when the detection isn't certain or other tables were found - a way to
// confirm it or pick another table / header row explicitly.

export interface ExcelTableSelection {
    sheetName: string;
    headerRowNumber: number;
}

const FORMAT_LABELS: Record<SpreadsheetFileFormat, string> = {
    "ooxml-zip": "Excel workbook (.xlsx)",
    "biff-cfb": "Excel 97-2003 workbook (.xls)",
    "spreadsheetml-xml": "XML Spreadsheet 2003",
    "html-table": "HTML table",
    "delimited-text": "Delimited text",
};

const CONFIDENCE_LABELS: Record<
    TableDetectionInfo["confidence"],
    string
> = {
    high: "High confidence",
    medium: "Medium confidence",
    low: "Low confidence",
};

function describeTable(table: TableCandidateSummary): string {
    const columns = table.headers.slice(0, 5).join(", ");
    const more =
        table.headers.length > 5
            ? ` +${table.headers.length - 5} more`
            : "";

    return `${columns}${more}`;
}

export function ImportTableDetectionPanel({
    detection,
    sheetNames,
    confirmed,
    canReselect,
    busy,
    onConfirm,
    onSelect,
}: {
    detection: TableDetectionInfo;
    sheetNames: string[];
    confirmed: boolean;
    // False when the source file is no longer at hand (e.g. a preview
    // restored from a draft) - re-reading another table needs it.
    canReselect: boolean;
    busy: boolean;
    onConfirm: () => void;
    onSelect: (selection: ExcelTableSelection) => void;
}) {
    const [manualOpen, setManualOpen] = useState(false);
    const [manualSheet, setManualSheet] = useState(
        detection.sheetName
    );
    const [manualRow, setManualRow] = useState(
        String(detection.headerRowNumber)
    );

    const needsConfirmation =
        detection.requiresConfirmation && !confirmed;

    const manualRowNumber = Number(manualRow);
    const manualValid =
        Number.isInteger(manualRowNumber) &&
        manualRowNumber >= 1 &&
        manualSheet !== "";

    const rowRange =
        detection.firstBodyRowNumber !== null &&
        detection.lastBodyRowNumber !== null
            ? ` (rows ${detection.firstBodyRowNumber}-${detection.lastBodyRowNumber})`
            : "";

    return (
        <div
            data-testid="import-table-detection"
            className={`mt-6 rounded-2xl border px-4 py-3 text-sm ${
                needsConfirmation
                    ? "border-amber-200 bg-amber-50"
                    : "border-slate-100 bg-slate-50"
            }`}
        >
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-2">
                    <Table2
                        size={16}
                        className="mt-0.5 shrink-0 text-slate-500"
                    />

                    <div>
                        <div className="font-medium text-slate-800">
                            Transaction table: sheet &ldquo;
                            {detection.sheetName}&rdquo;, header row{" "}
                            {detection.headerRowNumber}
                        </div>

                        <div className="mt-0.5 text-xs text-slate-500">
                            {detection.transactionRowCount} transaction
                            rows detected
                            {rowRange}
                            {detection.bodyRowCount >
                            detection.transactionRowCount
                                ? ` · ${detection.bodyRowCount - detection.transactionRowCount} incomplete rows kept for review`
                                : ""}
                            {" · "}
                            {FORMAT_LABELS[detection.fileFormat]}
                            {" · "}
                            {detection.method === "user"
                                ? "Chosen by you"
                                : CONFIDENCE_LABELS[detection.confidence]}
                        </div>
                    </div>
                </div>

                {canReselect && (
                    <button
                        type="button"
                        onClick={() => setManualOpen(open => !open)}
                        disabled={busy}
                        className="text-xs font-medium text-slate-600 underline-offset-2 hover:underline disabled:opacity-50"
                    >
                        Choose header row…
                    </button>
                )}
            </div>

            {needsConfirmation && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/70 px-3 py-2">
                    <div className="flex items-start gap-2 text-amber-800">
                        <AlertTriangle
                            size={15}
                            className="mt-0.5 shrink-0"
                        />
                        <span>
                            {detection.reason ??
                                "Confirm this is the transaction table before importing."}
                        </span>
                    </div>

                    <button
                        type="button"
                        onClick={onConfirm}
                        disabled={busy}
                        className="inline-flex h-8 items-center rounded-lg bg-amber-600 px-3 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                    >
                        Use this table
                    </button>
                </div>
            )}

            {detection.alternatives.length > 0 && (
                <div className="mt-3">
                    <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                        Other tables found
                    </div>

                    <ul className="mt-1 divide-y divide-slate-100 rounded-xl border border-slate-100 bg-white">
                        {detection.alternatives.map(table => (
                            <li
                                key={`${table.sheetName}:${table.headerRowNumber}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                            >
                                <div className="min-w-0">
                                    <div className="text-slate-700">
                                        Sheet &ldquo;{table.sheetName}&rdquo;,
                                        header row {table.headerRowNumber}
                                        {" · "}
                                        {table.transactionRowCount}{" "}
                                        transaction rows
                                    </div>
                                    <div
                                        className="truncate text-xs text-slate-400"
                                        title={table.headers.join(", ")}
                                    >
                                        {describeTable(table)}
                                    </div>
                                </div>

                                {canReselect && (
                                    <button
                                        type="button"
                                        onClick={() =>
                                            onSelect({
                                                sheetName:
                                                    table.sheetName,
                                                headerRowNumber:
                                                    table.headerRowNumber,
                                            })
                                        }
                                        disabled={busy}
                                        className="inline-flex h-7 items-center rounded-lg border border-slate-200 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                                    >
                                        Use this table
                                    </button>
                                )}
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            {!canReselect &&
                (needsConfirmation ||
                    detection.alternatives.length > 0) && (
                    <p className="mt-2 text-xs text-slate-500">
                        Select the statement file again to read a
                        different table.
                    </p>
                )}

            {manualOpen && canReselect && (
                <form
                    className="mt-3 flex flex-wrap items-end gap-3"
                    onSubmit={event => {
                        event.preventDefault();

                        if (manualValid) {
                            onSelect({
                                sheetName: manualSheet,
                                headerRowNumber: manualRowNumber,
                            });
                        }
                    }}
                >
                    <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
                        Sheet
                        <select
                            value={manualSheet}
                            onChange={event =>
                                setManualSheet(event.target.value)
                            }
                            className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-800"
                        >
                            {sheetNames.map(name => (
                                <option key={name} value={name}>
                                    {name}
                                </option>
                            ))}
                        </select>
                    </label>

                    <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
                        Header row
                        <input
                            type="number"
                            min={1}
                            step={1}
                            value={manualRow}
                            onChange={event =>
                                setManualRow(event.target.value)
                            }
                            className="h-8 w-24 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-800"
                        />
                    </label>

                    <button
                        type="submit"
                        disabled={busy || !manualValid}
                        className="inline-flex h-8 items-center rounded-lg bg-slate-800 px-3 text-xs font-semibold text-white hover:bg-slate-900 disabled:opacity-50"
                    >
                        Read this table
                    </button>
                </form>
            )}
        </div>
    );
}
