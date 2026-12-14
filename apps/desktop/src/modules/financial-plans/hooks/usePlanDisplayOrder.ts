import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { PlanDisplayOrderService } from "../services/PlanDisplayOrderService";
import type { PlanOrderSection } from "../services/planDisplayOrder";

/**
 * The saved manual order of every section, plus an optimistic save:
 * the new order shows immediately, is persisted in one atomic write, and
 * is rolled back (with an error toast) if saving fails. One save at a
 * time - a drop is ignored while another save is still running.
 */
export function usePlanDisplayOrder() {
    const [orders, setOrders] = useState<ReadonlyMap<PlanOrderSection, string[]>>(new Map());
    const [loaded, setLoaded] = useState(false);
    const [savingSection, setSavingSection] = useState<PlanOrderSection | null>(null);
    const savingRef = useRef(false);

    const refresh = useCallback(async () => {
        try {
            setOrders(await new PlanDisplayOrderService().getAll());
        } catch (error) {
            // Without a saved order the default order is shown; nothing is lost.
            console.error("Failed to load the plan display order:", error);
        } finally {
            setLoaded(true);
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const saveSectionOrder = useCallback(
        async (section: PlanOrderSection, orderedIds: string[]): Promise<boolean> => {
            if (savingRef.current) return false;
            savingRef.current = true;
            setSavingSection(section);

            let previous: string[] | undefined;
            setOrders(current => {
                previous = current.get(section);
                const next = new Map(current);
                next.set(section, orderedIds);
                return next;
            });

            try {
                await new PlanDisplayOrderService().saveSectionOrder(section, orderedIds);
                return true;
            } catch (error) {
                console.error("Failed to save the plan order:", error);
                setOrders(current => {
                    const next = new Map(current);
                    if (previous === undefined) next.delete(section);
                    else next.set(section, previous);
                    return next;
                });
                toast.error(
                    error instanceof Error
                        ? `Plan order not saved: ${error.message}`
                        : "Plan order not saved."
                );
                return false;
            } finally {
                savingRef.current = false;
                setSavingSection(null);
            }
        },
        []
    );

    return { orders, loaded, savingSection, saveSectionOrder, refresh };
}
