import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type KeyboardEvent,
    type PointerEvent,
} from "react";

import { movePlanId } from "../services/planDisplayOrder";

// ---------------------------------------------------------------------
// Row drag-and-drop for the Financial Plans tables.
//
// Pointer-event based (not HTML5 drag-and-drop), so it works in the
// Tauri WebView regardless of its native file-drop handling. A drag can
// only start on a row's grip handle and only moves rows WITHIN the table
// it started in - one table is one order section, so a plan can never be
// dropped into another section or Business Entity.
// ---------------------------------------------------------------------

export interface RowBounds {
    top: number;
    bottom: number;
}

/**
 * Insertion slot (0..rows.length) for a pointer at `clientY`: before the
 * first row whose vertical midpoint is below the pointer.
 */
export function insertionIndexFromPointer(clientY: number, rows: readonly RowBounds[]): number {
    for (let index = 0; index < rows.length; index += 1) {
        const middle = (rows[index].top + rows[index].bottom) / 2;
        if (clientY < middle) return index;
    }
    return rows.length;
}

/**
 * The row's new index for a drop in insertion slot `insertion`, or null
 * when the drop leaves it where it is (directly above or below itself).
 */
export function targetIndexForInsertion(fromIndex: number, insertion: number): number | null {
    if (insertion === fromIndex || insertion === fromIndex + 1) return null;
    return insertion > fromIndex ? insertion - 1 : insertion;
}

/** Arrow-key move: the new index, or null at the section's edge. */
export function keyboardTargetIndex(key: string, fromIndex: number, count: number): number | null {
    let target: number | null = null;
    if (key === "ArrowUp") target = fromIndex - 1;
    else if (key === "ArrowDown") target = fromIndex + 1;
    else if (key === "Home") target = 0;
    else if (key === "End") target = count - 1;
    if (target === null || target < 0 || target >= count || target === fromIndex) return null;
    return target;
}

export interface PlanRowReorderOptions {
    ids: readonly string[];
    enabled: boolean;
    onReorder: (orderedIds: string[], movedId: string, toIndex: number) => void;
}

export function usePlanRowReorder({ ids, enabled, onReorder }: PlanRowReorderOptions) {
    const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
    const [dragId, setDragId] = useState<string | null>(null);
    const [insertion, setInsertion] = useState<number | null>(null);
    const dragRef = useRef<{ id: string; from: number } | null>(null);
    const focusAfterMove = useRef<string | null>(null);

    const rowBounds = (): RowBounds[] =>
        [...(tbodyRef.current?.querySelectorAll<HTMLTableRowElement>(":scope > tr[data-plan-row]") ?? [])].map(
            row => {
                const rect = row.getBoundingClientRect();
                return { top: rect.top, bottom: rect.bottom };
            }
        );

    const cancel = useCallback(() => {
        dragRef.current = null;
        setDragId(null);
        setInsertion(null);
        document.body.style.userSelect = "";
    }, []);

    useEffect(() => {
        if (!dragId) return;
        const onKey = (event: globalThis.KeyboardEvent) => {
            if (event.key === "Escape") cancel();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [dragId, cancel]);

    // Keep keyboard focus on the moved row's handle after a reorder.
    useEffect(() => {
        const id = focusAfterMove.current;
        if (!id) return;
        focusAfterMove.current = null;
        tbodyRef.current?.querySelector<HTMLButtonElement>(`[data-reorder-handle="${CSS.escape(id)}"]`)?.focus();
    });

    const handlePointerDown = (event: PointerEvent<HTMLButtonElement>, id: string) => {
        if (!enabled || event.button !== 0) return;
        const from = ids.indexOf(id);
        if (from < 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        dragRef.current = { id, from };
        setDragId(id);
        setInsertion(from);
        document.body.style.userSelect = "none";
    };

    const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
        if (!dragRef.current) return;
        event.preventDefault();
        setInsertion(insertionIndexFromPointer(event.clientY, rowBounds()));
    };

    const handlePointerUp = (event: PointerEvent<HTMLButtonElement>) => {
        const drag = dragRef.current;
        if (!drag) return;
        event.preventDefault();
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        const slot = insertionIndexFromPointer(event.clientY, rowBounds());
        cancel();
        const to = targetIndexForInsertion(drag.from, slot);
        if (to === null) return;
        onReorder(movePlanId(ids, drag.from, to), drag.id, to);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
        if (!enabled) return;
        const from = ids.indexOf(id);
        const to = keyboardTargetIndex(event.key, from, ids.length);
        if (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Home" || event.key === "End") {
            event.preventDefault();
        }
        if (to === null) return;
        focusAfterMove.current = id;
        onReorder(movePlanId(ids, from, to), id, to);
    };

    return {
        tbodyRef,
        dragId,
        insertion,
        handlePointerDown,
        handlePointerMove,
        handlePointerUp,
        handlePointerCancel: cancel,
        handleKeyDown,
    };
}
