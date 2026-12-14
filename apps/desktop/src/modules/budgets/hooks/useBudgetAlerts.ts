import { useCallback, useEffect, useRef, useState } from "react";

import { useDisplaySettings } from "@/core/formatting";

import { BudgetAlertService } from "../services/BudgetAlertService";
import type { BudgetAlert } from "../services";

/**
 * Phase B3: the current budget alerts (see budgetAlerts.ts), loaded on
 * mount and again on every `refresh()`. Read-only. A failed refresh
 * keeps the alerts already shown and is only logged - an alert check
 * must never interrupt the page the user is on.
 */
export function useBudgetAlerts() {
    const { defaultCurrency } = useDisplaySettings();

    const [alerts, setAlerts] = useState<BudgetAlert[]>([]);
    const [loaded, setLoaded] = useState(false);
    const inFlight = useRef(false);

    const refresh = useCallback(async () => {
        // One check at a time - a navigation during a check needs no second.
        if (inFlight.current) {
            return;
        }

        inFlight.current = true;

        try {
            setAlerts(
                await new BudgetAlertService().getAlerts({
                    month: new Date(),
                    defaultCurrencyCode: defaultCurrency,
                })
            );
            setLoaded(true);
        } catch (error) {
            console.error("Failed to check budget alerts:", error);
        } finally {
            inFlight.current = false;
        }
    }, [defaultCurrency]);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    return { alerts, loaded, refresh };
}
