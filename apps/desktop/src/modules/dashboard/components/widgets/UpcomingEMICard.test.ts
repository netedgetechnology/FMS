import {
    createElement,
    isValidElement,
    type ReactElement,
    type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { describe, expect, it } from "vitest";

import {
    EMI_PREVIEW_COUNT,
    UpcomingEMICardView,
    UpcomingEMIScheduleDialog,
    UpcomingEMIScheduleList,
    emiStatusLabel,
    splitEmiPreview,
    type EMI,
} from "./UpcomingEMICard";

// ---------------------------------------------------------------------
// Dashboard -> Upcoming EMIs -> "View Remaining N EMIs". The button used
// to have no click handler at all; it now opens a read-only Upcoming EMI
// schedule dialog listing every entry the card holds.
// ---------------------------------------------------------------------

function emi(id: string, overrides: Partial<EMI> = {}): EMI {
    return {
        id,
        type: "home",
        title: `Loan ${id}`,
        lender: `Lender ${id}`,
        amount: 1000,
        dueDate: `2026-12-0${id}`,
        dueIn: Number(id),
        isOverdue: false,
        daysOverdue: 0,
        status: "UPCOMING",
        progress: 40,
        ...overrides,
    };
}

const FIVE: EMI[] = [
    emi("1", { isOverdue: true, daysOverdue: 3, dueIn: 0 }),
    emi("2"),
    emi("3", { status: "PARTIAL", amount: 400 }),
    emi("4"),
    emi("5"),
];

function renderCard(data: EMI[], scheduleOpen = false) {
    return renderToStaticMarkup(
        createElement(
            MemoryRouter,
            null,
            createElement(UpcomingEMICardView, {
                data,
                scheduleOpen,
                onScheduleOpenChange: () => {},
            })
        )
    );
}

/** Depth-first search of a plain element tree (components not expanded). */
function findElement(
    node: ReactNode,
    match: (element: ReactElement<Record<string, unknown>>) => boolean
): ReactElement<Record<string, unknown>> | null {
    if (Array.isArray(node)) {
        for (const child of node) {
            const found = findElement(child, match);
            if (found) return found;
        }
        return null;
    }

    if (!isValidElement<Record<string, unknown>>(node)) {
        return null;
    }

    if (match(node)) {
        return node;
    }

    return findElement(node.props.children as ReactNode, match);
}

function viewTree(
    data: EMI[],
    onScheduleOpenChange: (open: boolean) => void,
    scheduleOpen = false
) {
    // UpcomingEMICardView has no hooks, so it can be called directly to
    // reach the real button element and its real onClick.
    return UpcomingEMICardView({
        data,
        scheduleOpen,
        onScheduleOpenChange,
    });
}

const isViewRemaining = (element: ReactElement<Record<string, unknown>>) =>
    element.props["data-testid"] === "view-remaining-emis";

describe("splitEmiPreview", () => {
    it("previews two entries and counts the rest, in the given order", () => {
        const { visible, remainingCount } = splitEmiPreview(FIVE);

        expect(EMI_PREVIEW_COUNT).toBe(2);
        expect(visible.map(e => e.id)).toEqual(["1", "2"]);
        expect(remainingCount).toBe(3);
    });

    it("has nothing remaining when the preview holds every entry", () => {
        expect(splitEmiPreview(FIVE.slice(0, 2)).remainingCount).toBe(0);
        expect(splitEmiPreview(FIVE.slice(0, 1)).remainingCount).toBe(0);
        expect(splitEmiPreview([]).remainingCount).toBe(0);
    });
});

describe("Upcoming EMIs card - View Remaining control", () => {
    it("appears when more entries exist than the preview shows", () => {
        const html = renderCard(FIVE);

        expect(html).toContain("View Remaining 3 EMIs");
        expect(html).toContain('data-testid="view-remaining-emis"');
        // The two-entry preview is unchanged.
        expect(html).toContain("Loan 1");
        expect(html).toContain("Loan 2");
        expect(html).not.toContain("Loan 3");
        expect(html).toContain("5 EMIs due this month");
    });

    it("uses the singular for one remaining entry", () => {
        expect(renderCard(FIVE.slice(0, 3))).toContain("View Remaining 1 EMI<");
    });

    it("is not rendered when there are no additional entries", () => {
        for (const data of [FIVE.slice(0, 2), FIVE.slice(0, 1), []]) {
            const html = renderCard(data);

            expect(html).not.toContain("View Remaining");
            expect(html).not.toContain("view-remaining-emis");
            expect(
                findElement(viewTree(data, () => {}), isViewRemaining)
            ).toBeNull();
        }
    });

    it("clicking it opens the schedule dialog", () => {
        const calls: boolean[] = [];
        const tree = viewTree(FIVE, open => calls.push(open));

        const button = findElement(tree, isViewRemaining);
        expect(button).not.toBeNull();

        (button!.props.onClick as () => void)();
        expect(calls).toEqual([true]);

        // The dialog it controls is wired to the same state.
        const dialog = findElement(
            tree,
            element => element.type === UpcomingEMIScheduleDialog
        );
        expect(dialog).not.toBeNull();
        expect(dialog!.props.open).toBe(false);
        expect(dialog!.props.data).toBe(FIVE);

        const openTree = viewTree(FIVE, () => {}, true);
        expect(
            findElement(
                openTree,
                element => element.type === UpcomingEMIScheduleDialog
            )!.props.open
        ).toBe(true);
    });

    it("is a keyboard-operable native button with dialog semantics", () => {
        const button = findElement(viewTree(FIVE, () => {}), isViewRemaining)!;

        // A native <button type="button"> is focusable and activates on
        // Enter/Space with no extra key handling.
        expect(button.type).toBe("button");
        expect(button.props.type).toBe("button");
        expect(button.props.disabled).toBeUndefined();
        expect(button.props.tabIndex).toBeUndefined();
        expect(button.props["aria-haspopup"]).toBe("dialog");
        expect(button.props["aria-expanded"]).toBe(false);
        expect(String(button.props.className)).toContain("focus-visible:ring-2");

        const html = renderCard(FIVE);
        expect(html).toMatch(/<button type="button" aria-haspopup="dialog" aria-expanded="false"/);

        const openButton = findElement(
            viewTree(FIVE, () => {}, true),
            isViewRemaining
        )!;
        expect(openButton.props["aria-expanded"]).toBe(true);
    });
});

describe("Upcoming EMI schedule list", () => {
    it("lists every entry, including the ones the card does not preview", () => {
        const html = renderToStaticMarkup(
            createElement(UpcomingEMIScheduleList, { data: FIVE })
        );

        for (const entry of FIVE) {
            expect(html).toContain(entry.title);
            expect(html).toContain(entry.lender);
            expect(html).toContain(`${Number(entry.dueDate.slice(8))} Dec 2026`);
        }

        expect(html.match(/<li>/g)).toHaveLength(5);
        expect(html).toContain('aria-label="Upcoming EMI instalments"');
    });

    it("keeps amount, due, status and overdue information", () => {
        const html = renderToStaticMarkup(
            createElement(UpcomingEMIScheduleList, { data: FIVE })
        );

        expect(html).toContain("₹1,000");
        expect(html).toContain("₹400");
        expect(html).toContain("Overdue by 3 days");
        expect(html).toContain("Payment overdue");
        expect(html).toContain("Status: Overdue");
        expect(html).toContain("Status: Partially paid");
        expect(html).toContain("Status: Upcoming");
        expect(html).toContain("Due in 2 days");
    });

    it("labels status with overdue taking precedence", () => {
        expect(emiStatusLabel(emi("1", { isOverdue: true, status: "PARTIAL" }))).toBe("Overdue");
        expect(emiStatusLabel(emi("1", { status: "PARTIAL" }))).toBe("Partially paid");
        expect(emiStatusLabel(emi("1"))).toBe("Upcoming");
        expect(emiStatusLabel(emi("1", { status: undefined }))).toBe("Upcoming");
    });

    it("the card preview itself does not show the status line", () => {
        expect(renderCard(FIVE)).not.toContain("emi-status");
    });
});
