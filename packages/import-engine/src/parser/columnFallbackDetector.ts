import type {
    ColumnMappingField,
    DetectedColumn,
} from "./columnDetector";

interface FallbackRule {
    field: ColumnMappingField;
    confidence: "medium" | "low";
    patterns: RegExp[];
}

const FALLBACK_RULES: FallbackRule[] = [
    {
        field: "date",
        confidence: "medium",
        patterns: [
            /\btxn\b.*\bdate\b/i,
            /\btran\b.*\bdate\b/i,
            /\btransaction\b.*\bdate\b/i,
            /\bposting\b.*\bdate\b/i,
            /\bvalue\b.*\bdate\b/i,
        ],
    },
    {
        field: "description",
        confidence: "medium",
        patterns: [
            /\btxn\b.*\bdesc/i,
            /\btran\b.*\bdesc/i,
            /\bnarrative\b/i,
            /\bparticular/i,
            /\bremarks?\b/i,
            /\bdetails?\b/i,
        ],
    },
    {
        field: "payee",
        confidence: "medium",
        patterns: [
            /\bpayee\b/i,
            /\bmerchant\b/i,
            /\bbeneficiar/i,
            /\brecipient\b/i,
        ],
    },
    {
        field: "debit",
        confidence: "medium",
        patterns: [
            /\bdebit\b.*\bamt/i,
            /\bwithdrawal\b.*\bamt/i,
            /\bwithdrawn\b/i,
            /\bdr\b.*\bamt/i,
            // "Withdrawal (Dr)", "Debit Amount(Dr.)" - the whole header,
            // so the qualifier only ever confirms the debit side.
            /^\s*(?:withdrawals?|debits?)(?:\s+(?:amount|amt\.?))?\s*\(\s*dr\.?\s*\)\s*$/i,
            // "Money out" / "Paid out" (whole header only).
            /^\s*(?:money|paid)\s+out\s*$/i,
        ],
    },
    {
        field: "credit",
        confidence: "medium",
        patterns: [
            /\bcredit\b.*\bamt/i,
            /\bdeposit\b.*\bamt/i,
            /\bdeposited\b/i,
            /\bcr\b.*\bamt/i,
            /^\s*(?:deposits?|credits?)(?:\s+(?:amount|amt\.?))?\s*\(\s*cr\.?\s*\)\s*$/i,
            /^\s*(?:money|paid)\s+in\s*$/i,
        ],
    },
    {
        field: "type",
        confidence: "medium",
        patterns: [
            /\btxn\b.*\btype\b/i,
            /\btran\b.*\btype\b/i,
            /\bdebit\b.*\bcredit\b/i,
            /\bdr\b.*\bcr\b/i,
        ],
    },
    {
        field: "referenceNumber",
        confidence: "medium",
        patterns: [
            /\bchq\b.*\bref\b/i,
            /\bcheque\b.*\bref\b/i,
            /\bcheck\b.*\bref\b/i,
            /\bref\b.*\bno\b/i,
            // "Cheque No", "Chq. No.", "Reference No", "Cheque
            // No/Reference No", "Ref. Number" - a cheque/reference
            // label directly followed by a number word.
            /\b(?:cheque|chq|check|ref|reference)\b\.?\s*(?:no|num|number)\b/i,
            /\bref\b.*\bnum/i,
            /\btransaction\b.*\bid\b/i,
            /\btxn\b.*\bid\b/i,
            /\butr\b/i,
        ],
    },
    {
        field: "balance",
        confidence: "medium",
        patterns: [
            /\bbal\b/i,
            /\bbalance\b/i,
        ],
    },
    {
        field: "branch",
        confidence: "medium",
        // Deliberately keyed on the word "branch" itself (never just
        // "code" or "location" alone), so e.g. "Branch Name/Location" and
        // "Branch Code" match while unrelated "*Code"/"*Location" columns
        // (IFSC Code, Cheque No, ...) never do.
        patterns: [/\bbranch\b/i],
    },
];

// Last-resort, deliberately broad patterns for a generic amount column
// (e.g. "Amt", "Txn Value"). Checked only when none of the more specific
// fields above matched, so a genuinely specific column - like
// "Withdrawal Amt." - is never mistaken for a generic amount just because
// it also happens to contain the word "amt".
const GENERIC_AMOUNT_PATTERNS: RegExp[] = [
    /\bamt\b/i,
    /\bamount\b/i,
    /\btxn\b.*\bvalue\b/i,
    /\btransaction\b.*\bvalue\b/i,
];

export function detectFallbackColumn(
    header: string
): DetectedColumn | null {
    const matches =
        FALLBACK_RULES.filter(rule =>
            rule.patterns.some(
                pattern =>
                    pattern.test(header)
            )
        );

    if (matches.length > 1) {
        return null;
    }

    const rule = matches[0];

    if (rule) {
        return {
            header,
            field: rule.field,
            confidence: rule.confidence,
        };
    }

    if (
        GENERIC_AMOUNT_PATTERNS.some(
            pattern => pattern.test(header)
        )
    ) {
        return {
            header,
            field: "amount",
            confidence: "medium",
        };
    }

    return null;
}
