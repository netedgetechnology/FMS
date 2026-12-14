import { useEffect, useState } from "react";

import {
    resolveDashboardPeriod,
    type DashboardDateRange,
    type DashboardPeriod,
} from "../../services";

// ---------------------------------------------------------------------
// Period for the Cash Flow Overview / Expense Breakdown cards.
//
// By default a card FOLLOWS the main Dashboard range: it shows the
// period-dependent data getSummary() computed for that range - the same
// start/end as Income, Expenses and Savings Rate. Its own period filter
// stays available as an explicit override; changing the main range
// resets every card back to following it, so after a range change all
// period-dependent figures describe the same dates.
// ---------------------------------------------------------------------

export const FOLLOW_DASHBOARD_RANGE = "dashboard" as const;

export type CardPeriod =
    | DashboardPeriod
    | typeof FOLLOW_DASHBOARD_RANGE;

export interface CardPeriodFetch<T> {
    period: DashboardPeriod;
    data: T[];
}

export interface CardPeriodView<T> {
    data: T[];
    loading: boolean;
}

/**
 * What a card shows: the dashboard range's data while following it (and
 * its loading state), or the override period's own fetch - never data
 * fetched for a different period (shown as loading instead).
 */
export function cardPeriodView<T>(
    period: CardPeriod,
    dashboard: CardPeriodView<T>,
    fetched: CardPeriodFetch<T> | null
): CardPeriodView<T> {
    if (period === FOLLOW_DASHBOARD_RANGE) {
        return dashboard;
    }

    if (fetched && fetched.period === period) {
        return { data: fetched.data, loading: false };
    }

    return { data: [], loading: true };
}

/**
 * A stable key for the main range selection: when it changes, cards
 * drop any override and follow the new range.
 */
export function dashboardRangeKey(range: DashboardDateRange): string {
    return `${range.start}|${range.end}`;
}

export function useCardPeriod<T>({
    dashboardData,
    dashboardLoading,
    rangeKey,
    fetchPeriod,
}: {
    dashboardData: T[];
    dashboardLoading: boolean;
    rangeKey: string;
    fetchPeriod: (range: DashboardDateRange) => Promise<T[]>;
}) {
    const [period, setPeriod] = useState<CardPeriod>(
        FOLLOW_DASHBOARD_RANGE
    );
    const [fetched, setFetched] =
        useState<CardPeriodFetch<T> | null>(null);
    const [followedRangeKey, setFollowedRangeKey] =
        useState(rangeKey);

    // Main range changed: follow it again (state reset during render,
    // so no frame shows the old override against the new range).
    if (rangeKey !== followedRangeKey) {
        setFollowedRangeKey(rangeKey);
        setPeriod(FOLLOW_DASHBOARD_RANGE);
        setFetched(null);
    }

    useEffect(() => {
        if (period === FOLLOW_DASHBOARD_RANGE) {
            return;
        }

        // `active` drops a slower response for a period the user has
        // already moved away from.
        let active = true;

        fetchPeriod(resolveDashboardPeriod(period))
            .then(data => {
                if (active) {
                    setFetched({ period, data });
                }
            })
            .catch(() => {
                if (active) {
                    setFetched({ period, data: [] });
                }
            });

        return () => {
            active = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [period]);

    const changePeriod = (next: CardPeriod) => {
        if (next === period) {
            return;
        }

        setFetched(null);
        setPeriod(next);
    };

    return {
        period,
        setPeriod: changePeriod,
        ...cardPeriodView(
            period,
            { data: dashboardData, loading: dashboardLoading },
            fetched
        ),
    };
}
