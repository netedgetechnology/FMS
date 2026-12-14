// ---------------------------------------------------------------------
// Currency-precision money arithmetic for the budget engine (Phase A1,
// D8).
//
// Budget and transaction amounts are stored as SQLite REAL (binary
// floating point), so summing them directly drifts: 0.1 + 0.2 is
// 0.30000000000000004, which made an exactly-spent ₹0.30 budget read
// "Over budget". The engine therefore converts every amount to whole
// minor units of the report currency (paise, cents, ...) once, does all
// sums and comparisons on those integers, and converts back only for
// the values it reports. No epsilon / tolerance comparison is used.
//
// The number of minor units comes from the currency itself - the ISO
// 4217 exponent Intl reports for the code (INR/USD 2, JPY 0, KWD 3) -
// so nothing is hard-coded per currency and no schema field is needed.
// ---------------------------------------------------------------------

/** Minor-unit exponent used when a currency code is unknown / invalid. */
export const DEFAULT_CURRENCY_FRACTION_DIGITS = 2;

/**
 * The number of decimal places (ISO 4217 minor-unit exponent) of a
 * currency code: 2 for INR / USD, 0 for JPY, 3 for KWD. Falls back to
 * DEFAULT_CURRENCY_FRACTION_DIGITS for a missing or unrecognised code.
 */
export function currencyFractionDigits(
    currencyCode: string | null | undefined
): number {
    if (!currencyCode) {
        return DEFAULT_CURRENCY_FRACTION_DIGITS;
    }

    try {
        const digits = new Intl.NumberFormat("en", {
            style: "currency",
            currency: currencyCode,
        }).resolvedOptions().maximumFractionDigits;

        return Number.isInteger(digits) && digits !== undefined
            ? digits
            : DEFAULT_CURRENCY_FRACTION_DIGITS;
    } catch {
        return DEFAULT_CURRENCY_FRACTION_DIGITS;
    }
}

function scaleFor(fractionDigits: number): number {
    return 10 ** fractionDigits;
}

/**
 * A stored amount as an integer number of minor units, rounded half
 * away from zero (1.005 -> 101 paise, -2.5 JPY -> -3).
 *
 * The scaled value is first normalised to 15 significant digits - the
 * precision a double holds exactly as decimal - so representation noise
 * such as 1.005 * 100 = 100.49999999999999 rounds as the decimal value
 * the user entered, not as its binary approximation. Non-finite input
 * counts as 0, matching the engine's existing numeric guard.
 */
export function toMinorUnits(
    value: unknown,
    fractionDigits: number
): number {
    const number = Number(value);

    if (!Number.isFinite(number)) {
        return 0;
    }

    const scaled = Number(
        (Math.abs(number) * scaleFor(fractionDigits)).toPrecision(15)
    );

    const rounded = Math.round(scaled);

    // Avoid -0 for a zero result.
    return number < 0 && rounded !== 0 ? -rounded : rounded;
}

/** An integer number of minor units back to a currency amount. */
export function fromMinorUnits(
    minorUnits: number,
    fractionDigits: number
): number {
    return minorUnits / scaleFor(fractionDigits);
}

/** Round a currency amount to the currency's precision. */
export function roundToCurrency(
    value: unknown,
    fractionDigits: number
): number {
    return fromMinorUnits(
        toMinorUnits(value, fractionDigits),
        fractionDigits
    );
}
