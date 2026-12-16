import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { LatestRequestGuard } from "@/core/async/LatestRequestGuard";
import {
    InitialLoadTracker,
    reportBackgroundRefreshFailure,
} from "@/core/async/InitialLoadTracker";

import { RecurringExpenseService } from "../services/RecurringExpenseService";
import { localIsoDate } from "../services/recurrence";
import {
    summarizeCycles,
    type RecurringExpenseListRow,
} from "../services/recurringExpenseView";

/**
 * Recurring expenses with their cycles and live payment state.
 *
 * `available` is false when this database has no recurring-expense tables
 * (migration 059 not applied): then nothing else is read and nothing is
 * ever written. Otherwise the first load creates any cycles that have
 * come due since the app last ran (idempotent - see generateAll).
 */
export function useRecurringExpenses(currencyCode: (currencyId: string) => string | null) {
    const service = useMemo(() => new RecurringExpenseService(), []);

    const [available, setAvailable] = useState<boolean | null>(null);
    const [rows, setRows] = useState<RecurringExpenseListRow[]>([]);
    const [today, setToday] = useState(() => localIsoDate(new Date()));
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const requestGuard = useRef(new LatestRequestGuard());
    const loadTracker = useRef(new InitialLoadTracker());
    const generated = useRef(false);

    // Only for minor-unit precision; read at load time, never a reload trigger.
    const currencyCodeRef = useRef(currencyCode);
    currencyCodeRef.current = currencyCode;

    const load = useCallback(async () => {
        const requestId = requestGuard.current.start();

        try {
            if (loadTracker.current.showsLoading()) {
                setLoading(true);
            }
            setError(null);

            const isAvailable = await service.isAvailable();

            if (requestGuard.current.isStale(requestId)) {
                return;
            }

            if (!isAvailable) {
                setAvailable(false);
                setRows([]);
                loadTracker.current.markLoaded();
                return;
            }

            if (!generated.current) {
                generated.current = true;

                try {
                    await service.generateAll();
                } catch (generationError) {
                    // The list still shows what is recorded.
                    console.error("RECURRING EXPENSE GENERATION ERROR:", generationError);
                }
            }

            const overview = await service.getOverview({
                currencyCode: id => currencyCodeRef.current(id),
            });

            if (requestGuard.current.isStale(requestId)) {
                return;
            }

            const now = localIsoDate(new Date());

            setToday(now);
            setAvailable(true);
            setRows(
                overview.map(({ expense, cycles }) => ({
                    expense,
                    cycles,
                    summary: summarizeCycles(cycles, now, id => currencyCodeRef.current(id)),
                }))
            );
            loadTracker.current.markLoaded();
        } catch (err) {
            if (requestGuard.current.isStale(requestId)) {
                return;
            }

            console.error("RECURRING EXPENSES LOAD ERROR:", err);

            if (loadTracker.current.hasLoaded) {
                reportBackgroundRefreshFailure("recurring expenses", err);
            } else {
                setError(err instanceof Error ? err.message : String(err));
            }
        } finally {
            if (!requestGuard.current.isStale(requestId)) {
                setLoading(false);
            }
        }
    }, [service]);

    useEffect(() => {
        void load();
    }, [load]);

    return { service, available, rows, today, loading, error, refresh: load };
}
