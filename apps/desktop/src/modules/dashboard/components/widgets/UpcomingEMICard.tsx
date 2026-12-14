import { useState } from "react";
import {
    Car,
    ChevronRight,
    CreditCard,
    Home,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Card } from "@/components/ui/card";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";

import { CardViewAllLink } from "../common/CardViewAllLink";

export interface EMI {
    id: string;
    type: "home" | "car" | "card" | "other";
    title: string;
    lender: string;
    amount: number;
    /** The stored calendar date, YYYY-MM-DD (formatted only by formatEmiDueDate). */
    dueDate: string;
    dueIn: number;
    /** Derived at read time, never persisted - a PAID EMI never appears here overdue. */
    isOverdue?: boolean;
    /** Whole calendar days past due; 0/undefined when not overdue. */
    daysOverdue?: number;
    /** The schedule row's stored payment status (only unpaid rows reach the card). */
    status?: "UPCOMING" | "PARTIAL";
    /** Unpaid instalment from a month before the current one (always overdue). */
    fromEarlierMonth?: boolean;
    progress: number;
}

interface UpcomingEMICardProps {
    data: EMI[];
}

/** How many EMIs the card previews; the rest are behind "View Remaining". */
export const EMI_PREVIEW_COUNT = 2;

/**
 * The card's preview split - pure, so the "View Remaining" decision is
 * unit tested. Nothing is recalculated: entries keep the service's order.
 */
export function splitEmiPreview(data: readonly EMI[]): {
    visible: EMI[];
    remainingCount: number;
} {
    const visible = data.slice(0, EMI_PREVIEW_COUNT);

    return {
        visible,
        remainingCount: Math.max(data.length - visible.length, 0),
    };
}

const MONTH_ABBREVIATIONS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

/**
 * "15 Dec 2026" from the stored YYYY-MM-DD due date. Read straight from
 * the string's own digits - never through Date, so no timezone can move
 * the day, and never a numeric DD/MM-vs-MM/DD form that can be misread.
 * A value that is not a calendar date is shown as it is, never blanked.
 */
export function formatEmiDueDate(value: string): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);

    if (!match) {
        return value;
    }

    const [, year, month, day] = match;
    const monthName = MONTH_ABBREVIATIONS[Number(month) - 1];

    if (!monthName || Number(day) < 1 || Number(day) > 31) {
        return value;
    }

    return `${Number(day)} ${monthName} ${year}`;
}

function pluralDays(count: number): string {
    return `${count} ${count === 1 ? "day" : "days"}`;
}

/** "Due in 4 days" / "Due today" / "Overdue by 4 days" - never negative. */
export function formatEmiCountdown(emi: EMI): string {
    if (emi.isOverdue) {
        return `Overdue by ${pluralDays(Math.max(emi.daysOverdue ?? 0, 1))}`;
    }

    const dueIn = Math.max(emi.dueIn, 0);

    return dueIn === 0 ? "Due today" : `Due in ${pluralDays(dueIn)}`;
}

/**
 * The card's summary counts, from the service's own scope: instalments due
 * in the current calendar month, and unpaid ones left over from earlier
 * months - reported separately, never folded into one "this month" figure.
 */
export function summarizeEmis(data: readonly EMI[]): {
    dueThisMonthCount: number;
    dueThisMonthTotal: number;
    earlierOverdueCount: number;
    earlierOverdueTotal: number;
} {
    const thisMonth = data.filter(emi => !emi.fromEarlierMonth);
    const earlier = data.filter(emi => emi.fromEarlierMonth);
    const sum = (items: EMI[]) =>
        items.reduce((total, emi) => total + emi.amount, 0);

    return {
        dueThisMonthCount: thisMonth.length,
        dueThisMonthTotal: sum(thisMonth),
        earlierOverdueCount: earlier.length,
        earlierOverdueTotal: sum(earlier),
    };
}

function emiCountLabel(count: number): string {
    return `${count} ${count === 1 ? "EMI" : "EMIs"}`;
}

/** Payment status as shown in the schedule list. Overdue always wins. */
export function emiStatusLabel(emi: EMI): string {
    if (emi.isOverdue) {
        return "Overdue";
    }

    return emi.status === "PARTIAL" ? "Partially paid" : "Upcoming";
}

function getIcon(type: EMI["type"]) {
    switch (type) {
        case "home":
            return Home;

        case "car":
            return Car;

        default:
            return CreditCard;
    }
}

function getBadge(days: number) {
    if (days <= 5) {
        return {
            bg: "bg-red-50",
            text: "text-red-600",
        };
    }

    if (days <= 10) {
        return {
            bg: "bg-orange-50",
            text: "text-orange-600",
        };
    }

    return {
        bg: "bg-blue-50",
        text: "text-blue-600",
    };
}

function formatCurrency(value: number) {
    return `₹${value.toLocaleString("en-IN")}`;
}

function EMIRow({
    emi,
    showStatus = false,
}: {
    emi: EMI;
    /** The schedule dialog also shows the payment status; the card preview doesn't. */
    showStatus?: boolean;
}) {
    const Icon = getIcon(emi.type);
    // An overdue EMI is always the most urgent state, regardless of
    // how many days late - same red treatment getBadge already uses
    // for "due very soon", just with an honest label instead of the
    // old "Due in 0d" (which silently hid lateness - Loans Phase 5).
    const badge = emi.isOverdue
        ? { bg: "bg-red-50", text: "text-red-600" }
        : getBadge(emi.dueIn);

    return (
        <div className="border-b border-slate-100 py-3 last:border-b-0">
            <div className="flex items-start justify-between">
                <div className="flex items-start gap-3">
                    <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100">
                        <Icon
                            size={20}
                            className="text-slate-700"
                        />
                    </div>

                    <div>
                        <h3 className="text-body font-semibold text-slate-900">
                            {emi.title}
                        </h3>

                        <p className="mt-0.5 text-small text-slate-500">
                            {emi.lender}
                        </p>

                        <div className="text-body amount mt-1 font-semibold text-slate-900">
                            {formatCurrency(emi.amount)}
                        </div>

                        {showStatus && (
                            <p
                                className={`mt-1 text-small font-medium ${
                                    emi.isOverdue
                                        ? "text-red-600"
                                        : "text-slate-600"
                                }`}
                                data-testid="emi-status"
                            >
                                Status: {emiStatusLabel(emi)}
                            </p>
                        )}
                    </div>
                </div>

                <div className="flex flex-col items-end">
                    <span
                        className={`rounded-full px-3 py-1 text-small font-medium ${badge.bg} ${badge.text}`}
                    >
                        {formatEmiCountdown(emi)}
                    </span>

                    <span
                        className="mt-2 text-small text-slate-500"
                        data-testid="emi-due-date"
                    >
                        {formatEmiDueDate(emi.dueDate)}
                    </span>
                </div>
            </div>

            <div className="mt-2">
                <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                    <div
                        className="h-full rounded-full bg-blue-600"
                        style={{
                            width: `${Math.min(
                                Math.max(emi.progress, 0),
                                100
                            )}%`,
                        }}
                    />
                </div>

                <div className="mt-2 flex justify-end text-small text-slate-400">
                    {emi.isOverdue
                        ? "Payment overdue"
                        : `${Math.round(
                              Math.min(Math.max(emi.progress, 0), 100)
                          )}% of principal repaid after this EMI`}
                </div>
            </div>
        </div>
    );
}

/**
 * Every EMI the card holds - the previewed ones and the remaining ones -
 * in the service's due order. Read-only: the same schedule rows the card
 * shows, with no actions on them.
 */
export function UpcomingEMIScheduleList({
    data,
}: UpcomingEMICardProps) {
    return (
        <ul
            aria-label="Upcoming EMI instalments"
            data-testid="upcoming-emi-schedule-list"
        >
            {data.map((emi) => (
                <li key={emi.id}>
                    <EMIRow
                        emi={emi}
                        showStatus
                    />
                </li>
            ))}
        </ul>
    );
}

interface UpcomingEMIScheduleDialogProps {
    data: EMI[];
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

export function UpcomingEMIScheduleDialog({
    data,
    open,
    onOpenChange,
}: UpcomingEMIScheduleDialogProps) {
    const total = data.reduce(
        (sum, emi) => sum + emi.amount,
        0
    );
    const { earlierOverdueCount } = summarizeEmis(data);

    return (
        <Dialog
            open={open}
            onOpenChange={onOpenChange}
        >
            <DialogContent
                showCloseButton
                className="flex w-[560px] max-w-[calc(100vw-48px)] max-h-[calc(100vh-48px)] flex-col gap-0 overflow-hidden rounded-[28px] border border-slate-100 bg-white p-0 shadow-lg"
            >
                <DialogHeader className="px-7 pb-4 pt-6">
                    <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">
                        Upcoming EMI schedule
                    </DialogTitle>

                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        Unpaid instalments due this month
                        {earlierOverdueCount > 0 &&
                            `, plus ${earlierOverdueCount} overdue from earlier months`}
                        , from your active loans' EMI schedules:{" "}
                        {data.length}{" "}
                        {data.length === 1 ? "instalment" : "instalments"}
                        {" • "}
                        {formatCurrency(total)}. Paid instalments are not
                        shown.
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 overflow-y-auto border-t border-slate-100 px-7 py-2">
                    <UpcomingEMIScheduleList data={data} />
                </div>

                <div className="flex justify-end border-t border-slate-100 px-7 py-4">
                    <Link
                        to="/loans"
                        onClick={() => onOpenChange(false)}
                        className="text-sm font-medium text-blue-600 hover:text-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 rounded"
                    >
                        Open Loans for each loan's full schedule
                    </Link>
                </div>
            </DialogContent>
        </Dialog>
    );
}

interface UpcomingEMICardViewProps extends UpcomingEMICardProps {
    scheduleOpen: boolean;
    onScheduleOpenChange: (open: boolean) => void;
}

/**
 * The card itself, with the schedule dialog's open state passed in -
 * no hooks of its own, so the "View Remaining" wiring is unit tested.
 */
export function UpcomingEMICardView({
    data,
    scheduleOpen,
    onScheduleOpenChange,
}: UpcomingEMICardViewProps) {
    const summary = summarizeEmis(data);

    const {
        visible: visibleEMIs,
        remainingCount,
    } = splitEmiPreview(data);

    return (
        <Card className="h-full rounded-[20px] border border-slate-200/80 bg-white p-3 shadow-[0_4px_20px_rgba(15,23,42,0.05)]">
            <div className="mb-4 flex items-start justify-between">
                <div>
                    <h2 className="text-card-title text-slate-900">
                        Upcoming EMIs
                    </h2>

                    <p
                        className="mt-1 text-secondary text-slate-500"
                        data-testid="emi-month-summary"
                    >
                        {emiCountLabel(summary.dueThisMonthCount)} due
                        this month
                        {" • "}
                        {formatCurrency(summary.dueThisMonthTotal)}
                    </p>

                    {summary.earlierOverdueCount > 0 && (
                        <p
                            className="mt-0.5 text-small font-medium text-red-600"
                            data-testid="emi-earlier-overdue"
                        >
                            + {emiCountLabel(summary.earlierOverdueCount)}{" "}
                            overdue from earlier months
                            {" • "}
                            {formatCurrency(summary.earlierOverdueTotal)}
                        </p>
                    )}
                </div>

                <CardViewAllLink to="/loans" />
            </div>

            <div>
                {visibleEMIs.length === 0 ? (
                    <div className="py-8 text-center text-sm text-slate-500">
                        No unpaid EMIs due this month
                    </div>
                ) : (
                    visibleEMIs.map((emi) => (
                        <EMIRow
                            key={emi.id}
                            emi={emi}
                        />
                    ))
                )}
            </div>

            {remainingCount > 0 && (
                <div className="mt-2 border-t border-slate-100 pt-2">
                    <button
                        type="button"
                        aria-haspopup="dialog"
                        aria-expanded={scheduleOpen}
                        onClick={() => onScheduleOpenChange(true)}
                        data-testid="view-remaining-emis"
                        className="flex w-full items-center justify-center gap-2 rounded-xl bg-slate-50 py-2 text-body font-medium text-slate-700 transition hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                    >
                        <span>
                            View Remaining {remainingCount}{" "}
                            {remainingCount === 1 ? "EMI" : "EMIs"}
                        </span>

                        <ChevronRight
                            size={18}
                            aria-hidden="true"
                        />
                    </button>
                </div>
            )}

            {remainingCount > 0 && (
                <UpcomingEMIScheduleDialog
                    data={data}
                    open={scheduleOpen}
                    onOpenChange={onScheduleOpenChange}
                />
            )}
        </Card>
    );
}

export function UpcomingEMICard({
    data,
}: UpcomingEMICardProps) {
    const [scheduleOpen, setScheduleOpen] = useState(false);

    return (
        <UpcomingEMICardView
            data={data}
            scheduleOpen={scheduleOpen}
            onScheduleOpenChange={setScheduleOpen}
        />
    );
}
