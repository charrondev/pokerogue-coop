/*
 * SPDX-FileCopyrightText: 2026 pokerogue-coop contributors
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Button } from "#enums/buttons";
import { pressButton } from "#ui/pointer-input";

/**
 * The emote and ping buttons of a touch screen (DECISIONS D16): two small buttons (`#coopEmoteTouch` and `#coopPingTouch`
 * in `index.html`) that open the emote wheel and ping like `Button.COOP_EMOTE` and `Button.COOP_PING`. A touch screen has
 * no key for them. They are in the page all the time and `index.css` shows them only while a co-op run is linked, and
 * only on a touch screen.
 *
 * @module
 */

/** The class of `<body>` while a co-op run is linked; `index.css` shows the buttons for it */
export const TOUCH_EMOTE_CLASS = "coop-linked";

/** Show the emote button (a co-op run is linked) or take it away (it is over) */
export function setTouchEmoteVisible(visible: boolean): void {
  if (typeof document === "undefined") {
    return;
  }
  document.body?.classList.toggle(TOUCH_EMOTE_CLASS, visible);
}

/** Make the two buttons press their game button when tapped. Call once at startup. */
export function installTouchEmoteButtons(): void {
  if (typeof document === "undefined") {
    return;
  }
  for (const [id, button] of [
    ["coopEmoteTouch", Button.COOP_EMOTE],
    ["coopPingTouch", Button.COOP_PING],
  ] as const) {
    document.getElementById(id)?.addEventListener("pointerdown", event => {
      event.preventDefault();
      pressButton(button, event.pointerType !== "mouse");
    });
  }
}
