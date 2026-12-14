// ---------------------------------------------------------------------
// Display-only decisions for the Loans page KPI summary cards. Nothing
// here calculates a figure: every amount and count comes unchanged from
// the page's existing summary (loans list) and LoanDashboardService.
// Pure functions so they are unit tested (vitest runs in node, no
// component rendering - see loansPageSections.test.ts).
// ---------------------------------------------------------------------

const MONTHS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

/**
 * A compact, unambiguous due date for a KPI card caption: "05 Jan 2027".
 * A plain `YYYY-MM-DD` (optionally with a time part) is read by its
 * calendar components, never through `new Date(iso)`, which would parse
 * a date-only string as UTC midnight and can shift the shown day.
 * Anything unparseable is returned as given rather than hidden.
 */
export function formatKpiDueDate(value: string): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (!match) return value;

    const year = match[1];
    const month = Number(match[2]);
    const day = match[3];
    if (month < 1 || month > 12) return value;

    return `${day} ${MONTHS[month - 1]} ${year}`;
}

/**
 * Whether the Overdue EMI card takes its warning style: only when there
 * is something overdue. No summary yet, or zero count and zero amount,
 * stays neutral.
 */
export function hasOverdueEmis(
    summary: { overdueCount: number; overdueAmount: number } | null | undefined
): boolean {
    if (!summary) return false;
    return summary.overdueCount > 0 || summary.overdueAmount > 0;
}

/** Caption under the Overdue EMI amount: the overdue instalment count. */
export function overdueCaption(overdueCount: number): string {
    if (overdueCount <= 0) return "No overdue EMIs";
    return overdueCount === 1
        ? "1 instalment overdue"
        : `${overdueCount} instalments overdue`;
}
