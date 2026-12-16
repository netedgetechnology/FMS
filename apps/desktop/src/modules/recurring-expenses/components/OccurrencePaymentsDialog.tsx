import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, Link2, Search, Unlink } from "lucide-react";
import { toast } from "sonner";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { useDateFormatter } from "@/core/formatting";

import type { OccurrencePaymentLine } from "../services/occurrencePayment";
import {
    CANDIDATE_LIMIT,
    CANDIDATE_WINDOW_LABELS,
    candidateAccounts,
    candidateWindowRange,
    canLinkToCycle,
    DEFAULT_CANDIDATE_FILTERS,
    exclusionReasonText,
    filterCandidates,
    LINE_STATE_CLASSES,
    LINE_STATE_LABELS,
    linePaymentState,
    TRANSACTION_STATUS_CLASSES,
    TRANSACTION_STATUS_LABELS,
    unlinkedHistory,
    type CandidateFilters,
    type CandidateWindow,
} from "../services/paymentLinking";
import type { OccurrencePaymentDetail, RecurringExpenseService } from "../services/RecurringExpenseService";
import { CYCLE_STATUS_CLASSES, CYCLE_STATUS_LABELS } from "../services/recurringExpenseView";
import type { PaymentLinkCandidate, RecurringExpense } from "../types";

import {
    DIALOG_CONTENT_CLASS,
    FIELD_CLASS,
    HINT_CLASS,
    PRIMARY_BUTTON_CLASS,
    SECONDARY_BUTTON_CLASS,
    SECTION_TITLE_CLASS,
} from "./formStyles";

export interface PaymentsTarget {
    expense: RecurringExpense;
    occurrenceId: string;
}

export interface OccurrencePaymentsDialogProps {
    target: PaymentsTarget | null;
    service: RecurringExpenseService;
    today: string;
    formatAmount: (amount: number, currencyId: string) => string;
    currencyCode: (currencyId: string) => string | null;
    onOpenChange: (open: boolean) => void;
    /** Called after a link or unlink so the list re-reads its figures. */
    onChanged: () => Promise<void> | void;
}

const SMALL_SELECT_CLASS =
    "h-9 rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-700 outline-none focus:border-slate-500";

function Figure({ label, children, tone = "text-slate-900", testId }: { label: string; children: ReactNode; tone?: string; testId: string }) {
    return (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3" data-testid={testId}>
            <p className="text-xs text-slate-500">{label}</p>
            <p className={`mt-0.5 text-base font-semibold ${tone}`}>{children}</p>
        </div>
    );
}

function errorText(error: unknown, fallback: string): string {
    return error instanceof Error ? error.message : typeof error === "string" ? error : fallback;
}

export function OccurrencePaymentsDialog({
    target,
    service,
    today,
    formatAmount,
    currencyCode,
    onOpenChange,
    onChanged,
}: OccurrencePaymentsDialogProps) {
    const formatDate = useDateFormatter();
    const [detail, setDetail] = useState<OccurrencePaymentDetail | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [view, setView] = useState<"PAYMENTS" | "PICKER">("PAYMENTS");
    const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const [dateWindow, setDateWindow] = useState<CandidateWindow>("AROUND_DUE");
    const [candidates, setCandidates] = useState<PaymentLinkCandidate[] | null>(null);
    const [filters, setFilters] = useState<CandidateFilters>(DEFAULT_CANDIDATE_FILTERS);
    const [selectedId, setSelectedId] = useState<string | null>(null);

    const occurrenceId = target?.occurrenceId ?? null;
    const code = (currencyId: string | null) => (currencyId ? currencyCode(currencyId) ?? currencyId : "an unknown currency");

    const load = useCallback(async () => {
        if (!occurrenceId) {
            return;
        }

        try {
            const next = await service.getOccurrencePaymentDetail(occurrenceId, {
                currencyCode: target ? currencyCode(target.expense.currencyId) : null,
            });
            setDetail(next);
            setLoadError(next ? null : "This cycle no longer exists.");
        } catch (error) {
            setLoadError(errorText(error, "Failed to load the payments of this cycle."));
        }
    }, [occurrenceId, service, target, currencyCode]);

    useEffect(() => {
        setDetail(null);
        setLoadError(null);
        setView("PAYMENTS");
        setConfirmUnlinkId(null);
        void load();
        // Reload only when a different cycle is opened.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [occurrenceId]);

    const loadCandidates = useCallback(async () => {
        if (!detail) {
            return;
        }

        setCandidates(null);

        try {
            setCandidates(
                await service.findLinkCandidates(detail.occurrence, candidateWindowRange(dateWindow, detail.occurrence.dueDate, today))
            );
        } catch (error) {
            setCandidates([]);
            toast.error(errorText(error, "Failed to load transactions."));
        }
    }, [detail, service, dateWindow, today]);

    useEffect(() => {
        if (view === "PICKER") {
            void loadCandidates();
        }
        // Re-read when the picker opens or the date window changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [view, dateWindow]);

    const close = (open: boolean) => {
        onOpenChange(open);

        if (!open) {
            setView("PAYMENTS");
            setSelectedId(null);
            setFilters(DEFAULT_CANDIDATE_FILTERS);
            setDateWindow("AROUND_DUE");
        }
    };

    const openPicker = () => {
        setSelectedId(null);
        setFilters(DEFAULT_CANDIDATE_FILTERS);
        setView("PICKER");
    };

    const link = async () => {
        if (!detail || !selectedId) {
            return;
        }

        setBusy(true);

        try {
            await service.linkTransaction(detail.occurrence.id, selectedId);
            toast.success("Payment linked. The transaction itself was not changed.");
            setView("PAYMENTS");
            setSelectedId(null);
            await load();
            await onChanged();
        } catch (error) {
            // The Rust command is the authority: show why it refused, then
            // re-read the list (the transaction may have changed meanwhile).
            toast.error(errorText(error, "Failed to link the transaction."));
            setSelectedId(null);
            await loadCandidates();
        } finally {
            setBusy(false);
        }
    };

    const unlink = async (linkId: string) => {
        setBusy(true);

        try {
            await service.unlinkTransaction(linkId);
            toast.success("Payment unlinked. The transaction was not changed and the link is kept in history.");
            setConfirmUnlinkId(null);
            await load();
            await onChanged();
        } catch (error) {
            toast.error(errorText(error, "Failed to unlink the payment."));
            await load();
        } finally {
            setBusy(false);
        }
    };

    const visibleCandidates = useMemo(() => (candidates ? filterCandidates(candidates, filters) : []), [candidates, filters]);
    const accounts = useMemo(() => candidateAccounts(candidates ?? []), [candidates]);

    const expense = target?.expense ?? null;
    const occurrence = detail?.occurrence ?? null;
    const payment = detail?.payment ?? null;
    const currencyId = occurrence?.currencyId ?? expense?.currencyId ?? "";
    const money = (amount: number) => formatAmount(amount, currencyId);
    const linkable = occurrence !== null && canLinkToCycle(occurrence.resolution);
    const history = detail ? unlinkedHistory(detail.links) : [];

    const renderLine = (line: OccurrencePaymentLine) => {
        const facts = line.transaction;
        const state = linePaymentState(line);
        const refunds = (facts?.refunds ?? []).filter(refund => refund.deletedAt === null);

        return (
            <li
                key={line.linkId}
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                data-testid="re-linked-payment"
                data-transaction-id={line.transactionId}
                data-line-state={state}
            >
                <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-900">{facts?.payee || "(no description)"}</p>
                    <p className="text-xs text-slate-500">
                        {facts ? formatDate(facts.transactionDate.slice(0, 10)) : "—"}
                        {facts?.accountName && ` · ${facts.accountName}`}
                        {facts?.referenceNumber && ` · Ref ${facts.referenceNumber}`}
                    </p>
                    {refunds.length > 0 && (
                        <ul className="mt-1 space-y-0.5">
                            {refunds.map(refund => (
                                <li key={refund.id} className="text-xs text-slate-600" data-testid="re-linked-refund">
                                    Refund {formatAmount(Math.abs(refund.amount), currencyId)} on {formatDate(refund.transactionDate.slice(0, 10))} ·{" "}
                                    {refund.accountCurrencyId !== currencyId
                                        ? `other currency, not deducted`
                                        : refund.status === "CLEARED"
                                          ? "Cleared, deducted"
                                          : "Pending, not deducted yet"}
                                </li>
                            ))}
                        </ul>
                    )}
                    {!line.counted && line.excludedReason && (
                        <p className="mt-1 text-xs text-red-600" data-testid="re-not-counted-reason">
                            {exclusionReasonText(line.excludedReason, facts, currencyId, code)} Its link is kept - unlink it if it no longer belongs here.
                        </p>
                    )}
                </div>
                <div className="flex shrink-0 items-start gap-3">
                    <div className="text-right">
                        <p className="text-sm font-semibold text-slate-900">{money(line.amount)}</p>
                        {line.refundedAmount > 0 && <p className="text-xs text-slate-500">Net {money(line.netAmount)}</p>}
                    </div>
                    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${LINE_STATE_CLASSES[state]}`}>
                        {LINE_STATE_LABELS[state]}
                    </span>
                    {confirmUnlinkId === line.linkId ? (
                        <span className="flex items-center gap-1.5">
                            <button
                                type="button"
                                className="h-8 rounded-lg bg-red-600 px-3 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                                disabled={busy}
                                onClick={() => void unlink(line.linkId)}
                                data-testid="re-unlink-confirm"
                            >
                                Unlink
                            </button>
                            <button
                                type="button"
                                className="h-8 rounded-lg border border-slate-300 px-3 text-xs text-slate-700 hover:bg-slate-50"
                                onClick={() => setConfirmUnlinkId(null)}
                            >
                                Keep
                            </button>
                        </span>
                    ) : (
                        <button
                            type="button"
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 text-xs text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                            onClick={() => setConfirmUnlinkId(line.linkId)}
                            data-testid="re-unlink"
                        >
                            <Unlink size={13} />
                            Unlink
                        </button>
                    )}
                </div>
            </li>
        );
    };

    return (
        <Dialog open={target !== null} onOpenChange={close}>
            <DialogContent className={`${DIALOG_CONTENT_CLASS} w-[880px]`} data-testid="occurrence-payments-dialog">
                <DialogHeader className="shrink-0 px-7 pb-4 pt-5">
                    <DialogTitle className="pr-8 text-xl font-semibold tracking-tight text-slate-900">
                        {view === "PICKER" ? "Link a Transaction" : "Cycle Payments"}
                    </DialogTitle>
                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        {expense?.name}
                        {occurrence && ` · cycle ${occurrence.sequence}, due ${formatDate(occurrence.dueDate)}`}
                        {view === "PICKER"
                            ? ". Pick the Expense transaction that paid this cycle. Nothing is linked until you choose one."
                            : ". Paid amounts come from the linked transactions as they are now."}
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 overflow-y-auto border-t border-slate-100 px-7 py-5">
                    {loadError && <p className="text-sm text-red-600">{loadError}</p>}
                    {!loadError && !detail && <p className="text-sm text-slate-500">Loading payments…</p>}

                    {detail && occurrence && payment && view === "PAYMENTS" && (
                        <div className="space-y-6">
                            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="re-payment-figures" data-payment-status={payment.status}>
                                <Figure label="Expected" testId="fig-expected">{money(payment.expectedAmount)}</Figure>
                                <Figure label="Paid (cleared)" tone="text-emerald-700" testId="fig-paid">{money(payment.paidAmount)}</Figure>
                                <Figure label="Pending (not counted yet)" tone="text-amber-700" testId="fig-pending">{money(payment.pendingAmount)}</Figure>
                                {payment.overpaidAmount > 0 ? (
                                    <Figure label="Overpaid" tone="text-blue-700" testId="fig-overpaid">{money(payment.overpaidAmount)}</Figure>
                                ) : (
                                    <Figure label="Remaining" tone={payment.remainingAmount > 0 ? "text-red-700" : "text-slate-900"} testId="fig-remaining">
                                        {money(payment.remainingAmount)}
                                    </Figure>
                                )}
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-3">
                                <p className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
                                    Status
                                    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${CYCLE_STATUS_CLASSES[payment.status]}`} data-testid="re-payment-status">
                                        {CYCLE_STATUS_LABELS[payment.status]}
                                    </span>
                                    {payment.paidOn && <span className="text-xs text-slate-500">Paid in full on {formatDate(payment.paidOn)}</span>}
                                    {payment.refundedAmount > 0 && <span className="text-xs text-slate-500">· {money(payment.refundedAmount)} refunded and deducted</span>}
                                    {payment.pendingRefundAmount > 0 && <span className="text-xs text-slate-500">· {money(payment.pendingRefundAmount)} refund pending</span>}
                                </p>
                                {linkable ? (
                                    <button type="button" className={`${PRIMARY_BUTTON_CLASS} inline-flex items-center gap-2`} onClick={openPicker} data-testid="re-open-picker">
                                        <Link2 size={15} />
                                        Link a transaction
                                    </button>
                                ) : (
                                    <p className={HINT_CLASS}>
                                        {occurrence.resolution === "SUPERSEDED" ? "This cycle was replaced - payments can't be linked to it." : "This cycle is skipped - payments can't be linked to it."}
                                    </p>
                                )}
                            </div>

                            <section>
                                <h3 className={`${SECTION_TITLE_CLASS} mb-2`}>Linked transactions</h3>
                                {payment.lines.length === 0 ? (
                                    <p className="rounded-xl border border-dashed border-slate-200 px-4 py-6 text-center text-sm text-slate-500" data-testid="re-no-links">
                                        No transaction is linked to this cycle.
                                    </p>
                                ) : (
                                    <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">{payment.lines.map(renderLine)}</ul>
                                )}
                            </section>

                            {history.length > 0 && (
                                <section data-testid="re-link-history">
                                    <h3 className={`${SECTION_TITLE_CLASS} mb-2`}>Unlinked - kept as history</h3>
                                    <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-slate-50/50">
                                        {history.map(link => {
                                            const facts = detail.transactions.get(link.transactionId) ?? null;
                                            return (
                                                <li key={link.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm text-slate-600" data-testid="re-history-link" data-transaction-id={link.transactionId}>
                                                    <span>
                                                        {facts?.payee || "(transaction no longer exists)"}
                                                        {facts && ` · ${formatDate(facts.transactionDate.slice(0, 10))} · ${formatAmount(Math.abs(facts.amount), currencyId)}`}
                                                        {facts?.deletedAt && " · deleted"}
                                                    </span>
                                                    <span className="text-xs text-slate-500">
                                                        Linked {formatDate(link.linkedAt.slice(0, 10))} · unlinked {formatDate((link.unlinkedAt ?? "").slice(0, 10))}
                                                    </span>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </section>
                            )}
                        </div>
                    )}

                    {detail && occurrence && view === "PICKER" && (
                        <div className="space-y-4" data-testid="re-transaction-picker">
                            <div className="flex flex-wrap items-center gap-2">
                                <div className="relative min-w-[220px] flex-1">
                                    <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                    <input
                                        className={`${FIELD_CLASS} h-9 pl-9`}
                                        placeholder="Search description, notes, reference or amount"
                                        value={filters.search}
                                        onChange={event => setFilters({ ...filters, search: event.target.value })}
                                        data-testid="picker-search"
                                        aria-label="Search transactions"
                                    />
                                </div>
                                <select className={SMALL_SELECT_CLASS} value={dateWindow} onChange={event => setDateWindow(event.target.value as CandidateWindow)} data-testid="picker-window" aria-label="Dates">
                                    {(Object.keys(CANDIDATE_WINDOW_LABELS) as CandidateWindow[]).map(key => (
                                        <option key={key} value={key}>{CANDIDATE_WINDOW_LABELS[key]}</option>
                                    ))}
                                </select>
                                <select
                                    className={SMALL_SELECT_CLASS}
                                    value={filters.status}
                                    onChange={event => setFilters({ ...filters, status: event.target.value as CandidateFilters["status"] })}
                                    data-testid="picker-status"
                                    aria-label="Status"
                                >
                                    <option value="ALL">Cleared and pending</option>
                                    <option value="CLEARED">Cleared only</option>
                                    <option value="PENDING">Pending only</option>
                                </select>
                                <select
                                    className={SMALL_SELECT_CLASS}
                                    value={filters.accountId}
                                    onChange={event => setFilters({ ...filters, accountId: event.target.value })}
                                    data-testid="picker-account"
                                    aria-label="Account"
                                >
                                    <option value="">All accounts</option>
                                    {accounts.map(account => (
                                        <option key={account.id} value={account.id}>{account.name}</option>
                                    ))}
                                </select>
                            </div>

                            <p className={HINT_CLASS}>
                                Showing Expense transactions in {code(occurrence.currencyId)} that don't already pay a recurring cycle and aren't recorded against a
                                loan, EMI, overdraft or disbursement. Remaining on this cycle: {money(payment?.remainingAmount ?? 0)}. A Pending transaction counts as
                                paid only once it is Cleared.
                            </p>

                            <div className="overflow-hidden rounded-xl border border-slate-200">
                                {candidates === null ? (
                                    <p className="px-4 py-6 text-center text-sm text-slate-500">Loading transactions…</p>
                                ) : visibleCandidates.length === 0 ? (
                                    <p className="px-4 py-6 text-center text-sm text-slate-500" data-testid="picker-empty">
                                        No eligible transactions{candidates.length > 0 ? " match these filters" : " in this date range"}.
                                    </p>
                                ) : (
                                    <table className="w-full text-left" role="grid">
                                        <thead>
                                            <tr className="border-b border-slate-100 bg-slate-50/70">
                                                {["", "Date", "Description", "Account", "Amount", "Status"].map(heading => (
                                                    <th key={heading} className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">{heading}</th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {visibleCandidates.map(candidate => {
                                                const selected = candidate.id === selectedId;
                                                return (
                                                    <tr
                                                        key={candidate.id}
                                                        className={`cursor-pointer border-b border-slate-100 last:border-0 ${selected ? "bg-blue-50" : "hover:bg-slate-50"}`}
                                                        onClick={() => setSelectedId(candidate.id)}
                                                        data-testid="picker-row"
                                                        data-transaction-id={candidate.id}
                                                    >
                                                        <td className="w-8 px-3 py-2.5">
                                                            <input
                                                                type="radio"
                                                                name="picker-transaction"
                                                                checked={selected}
                                                                onChange={() => setSelectedId(candidate.id)}
                                                                aria-label={`Select ${candidate.payee ?? "transaction"}`}
                                                            />
                                                        </td>
                                                        <td className="whitespace-nowrap px-3 py-2.5 text-sm text-slate-700">{formatDate(candidate.transactionDate.slice(0, 10))}</td>
                                                        <td className="px-3 py-2.5 text-sm">
                                                            <span className="block max-w-[260px] truncate text-slate-900">{candidate.payee || "(no description)"}</span>
                                                            {(candidate.categoryName || candidate.notes) && (
                                                                <span className="block max-w-[260px] truncate text-xs text-slate-500">
                                                                    {[candidate.categoryName, candidate.notes].filter(Boolean).join(" · ")}
                                                                </span>
                                                            )}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-sm text-slate-600">{candidate.accountName}</td>
                                                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-sm font-medium text-slate-900">{money(candidate.amount)}</td>
                                                        <td className="px-3 py-2.5">
                                                            <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${TRANSACTION_STATUS_CLASSES[candidate.status] ?? "bg-slate-100 text-slate-600"}`}>
                                                                {TRANSACTION_STATUS_LABELS[candidate.status] ?? candidate.status}
                                                            </span>
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                )}
                            </div>
                            {candidates !== null && (
                                <p className={HINT_CLASS} data-testid="picker-count">
                                    {visibleCandidates.length} of {candidates.length} eligible transactions shown
                                    {candidates.length >= CANDIDATE_LIMIT ? ` (the first ${CANDIDATE_LIMIT} - narrow the dates to see others)` : ""}.
                                </p>
                            )}
                        </div>
                    )}
                </div>

                <div className="flex justify-end gap-2 border-t border-slate-100 px-7 py-4">
                    {view === "PICKER" ? (
                        <>
                            <button type="button" className={`${SECONDARY_BUTTON_CLASS} inline-flex items-center gap-2`} onClick={() => setView("PAYMENTS")} disabled={busy}>
                                <ArrowLeft size={15} />
                                Back
                            </button>
                            <button type="button" className={PRIMARY_BUTTON_CLASS} disabled={busy || !selectedId} onClick={() => void link()} data-testid="picker-link">
                                Link selected transaction
                            </button>
                        </>
                    ) : (
                        <button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => close(false)}>
                            Close
                        </button>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
