import type { KeyboardEvent, MouseEvent } from "react";

const DOUBLE_CLICK_MS = 500;
/** of any button using this: after the first click another one may be under the cursor */
let lastClick = -Infinity;

/**
 * Props for a button that takes its entry off a list (or leaves the page): the next entry moves under the cursor, and the
 * second click of a double click, or a held Enter key, would hit that one too. Not for submit buttons: the first click still submits.
 */
export const singleClick = (action: () => void) => ({
  onClick: (e: MouseEvent) => {
    // detail: the system's own count, for people with a slower double click
    const repeated = e.detail > 1 || e.timeStamp - lastClick < DOUBLE_CLICK_MS;
    lastClick = e.timeStamp;
    if (repeated) e.preventDefault(); // keeps a dialog open
    else action();
  },
  onKeyDown: (e: KeyboardEvent) => {
    if (e.repeat && e.key === "Enter") e.preventDefault(); // not Tab or the arrows
  },
});
