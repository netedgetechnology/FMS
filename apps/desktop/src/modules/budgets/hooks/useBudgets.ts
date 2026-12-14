import {
    useCallback,
    useEffect,
    useRef,
    useState,
} from "react";

import {
    InitialLoadTracker,
    reportBackgroundRefreshFailure,
} from "@/core/async/InitialLoadTracker";

import {
    BudgetService,
} from "../services";

import type {
    CategoryParentLink,
} from "../services";
import type { RefundLinkRow } from "@/modules/transactions/repositories/TransactionRefundLinkRepository";
import type {
    Budget,
} from "../types";

export function useBudgets() {
    const service = new BudgetService();

    const [budgets, setBudgets] =
        useState<Budget[]>([]);

    // Phase A3 (D6): the category hierarchy (soft-deleted categories
    // included), loaded with the budgets so a budget that includes its
    // subcategories is always measured against the same snapshot.
    const [categoryParentLinks, setCategoryParentLinks] =
        useState<CategoryParentLink[]>([]);

    // Phase A4: every credit-card account id, soft-deleted cards
    // included, so a payment to a since-deleted card is still excluded.
    const [creditCardAccountIds, setCreditCardAccountIds] =
        useState<string[]>([]);

    // Phase A4 (D7): explicit refund -> original expense links.
    const [refundLinks, setRefundLinks] =
        useState<RefundLinkRow[]>([]);

    const [loading, setLoading] =
        useState(true);

    const [error, setError] =
        useState<string | null>(null);

    // Only the first load blanks the page - see InitialLoadTracker.
    const loadTracker = useRef(new InitialLoadTracker());

    const loadBudgets = useCallback(
        async () => {
            if (loadTracker.current.showsLoading()) {
                setLoading(true);
            }
            setError(null);

            try {
                const [data, links, cardIds, refunds] =
                    await Promise.all([
                        service.getAll(),
                        service.getCategoryParentLinks(),
                        service.getCreditCardAccountIds(),
                        service.getRefundLinks(),
                    ]);

                setBudgets(data);
                setCategoryParentLinks(links);
                setCreditCardAccountIds(cardIds);
                setRefundLinks(refunds);
                loadTracker.current.markLoaded();
            } catch (err) {
                // Rows already shown stay; only a failed first load shows the error.
                if (loadTracker.current.hasLoaded) {
                    reportBackgroundRefreshFailure("budgets", err);
                    return;
                }

                console.error(
                    "Failed to load budgets:",
                    err
                );

                setError(
                    err instanceof Error
                        ? err.message
                        : "Failed to load budgets."
                );
            } finally {
                setLoading(false);
            }
        },
        []
    );

    useEffect(() => {
        void loadBudgets();
    }, [loadBudgets]);

    return {
        budgets,
        categoryParentLinks,
        creditCardAccountIds,
        refundLinks,
        loading,
        error,
        refresh: loadBudgets,
    };
}
