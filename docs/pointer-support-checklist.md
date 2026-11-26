# Pointer / touch support checklist

Every `UiHandler` in `src/ui/handlers` and `src/ui/settings`, plus other interactive on-canvas elements.
Pattern reference: `.cursor/rules/pointer-support-design.mdc`. Mapping from the removed virtual keypad: `.cursor/rules/pointer-keypad-parity.mdc`.

Status: **done** = pointer support routed through the keyboard path, **inherits** = gets it from a base class, **n/a** = not applicable (reason given).

"Verified" means covered by unit tests / typecheck only. Nothing here has been exercised with a real mouse or touch in every screen; see the final report for what was checked in a browser.

## Menus and main flow

| Handler | Status | Notes |
| --- | --- | --- |
| `title-ui-handler` | inherits | Vertical menu via `base-option-select` (hover selects, click activates) |
| `option-select-ui-handler` | inherits | Same; outside click cancels unless `blockCancelButton`; wheel scrolls long lists |
| `confirm-ui-handler` | inherits | Same |
| `base-option-select-ui-handler` | done | Row hit areas, outside-cancel, wheel scroll |
| `menu-ui-handler` | done | Rows + outside cancel |
| `party-ui-handler` | done | Select then activate, right-click opens menu, outside cancel |
| `starter-select-ui-handler` | done | Grid, filters, Start/Random, party icons, instruction hints (cycle keys) |
| `challenges-select-ui-handler` | done | Rows and option arrows, right-click zone |
| `save-slot-select-ui-handler` | done | Slots select/activate |
| `login-or-register-ui-handler`, `oauth-providers-ui-handler` | inherits / n/a | Option menus inherit; DOM forms n/a |

## Battle

| Handler | Status | Notes |
| --- | --- | --- |
| `command-ui-handler` | done | Four commands hover/click, right-click cancel |
| `fight-ui-handler` | done | Moves hover/click, outside click cancels |
| `ball-ui-handler` | done | Rows |
| `target-select-ui-handler` | done | Click a target, right-click cancels |
| `battle-message-ui-handler` | done (router) | Tap empty space advances when awaiting input |
| `evolution-scene-ui-handler` | done (router) | Same tap |
| `egg-hatch-scene-ui-handler` | done (router) | Same tap (`acceptsEmptySpaceTap`) |
| Battle info boxes (`battle-info`) | done | Press and hold = Stats / Tera cycle (enemy) |

## Rewards, encounters, co-op

| Handler | Status | Notes |
| --- | --- | --- |
| `modifier-select-ui-handler` | done | Rewards, Reroll, Transfer, Check Team, Lock |
| `mystery-encounter-ui-handler` | done | Options |
| `coop-trade-ui-handler` | done | |
| `coop-settings-ui-handler` | inherits | Via base settings |
| Co-op emote / ping / chat / report buttons | done (already pointer) | Kept as standalone buttons; not moved |

## Summary, eggs, history, dex

| Handler | Status | Notes |
| --- | --- | --- |
| `summary-ui-handler` | done | Tabs, party cycling by portrait halves, right-click |
| `run-info-ui-handler`, `run-history-ui-handler` | done | |
| `egg-gacha-ui-handler`, `egg-list-ui-handler`, `egg-summary-ui-handler` | done | Grids click-select, click-activate |
| `achvs-ui-handler`, `game-stats-ui-handler` | done | Tabs, wheel, right-click zone |
| `pokedex-ui-handler`, `pokedex-page-ui-handler` | done | Grid, filters, picture halves = LEFT/RIGHT |
| `pokedex-scan-ui-handler` | n/a | DOM text input |

## Settings

| Handler | Status |
| --- | --- |
| `base-settings-ui-handler` | done |
| `general-`, `display-`, `audio-settings-ui-handler` | inherits |
| `base-control-settings-ui-handler`, `keyboard-settings-`, `gamepad-settings-ui-handler` | done / inherits |
| `base-binding-ui-handler`, `keyboard-`, `gamepad-binding-ui-handler` | done / inherits |
| `move-touch-controls-handler` | removed with the virtual keypad |

## Modals and forms

| Handler | Status | Reason |
| --- | --- | --- |
| `alert-modal-ui-handler` | done | Buttons |
| `autocomplete-ui-handler` | done | Rows |
| `loading-modal-ui-handler`, `unavailable-modal-ui-handler` | n/a | No interaction |
| `login-form-`, `registration-form-`, `change-password-form-`, `rename-form-`, `rename-run-`, `coop-join-form-`, `coop-name-form-`, `admin-`, `test-dialogue-ui-handler` | n/a | DOM inputs and buttons, already clickable |
| `login-register-info-container-ui-handler` | n/a | Display only |
| `ui-handler`, `awaitable-`, `message-`, `modal-`, `form-modal-ui-handler` | n/a | Abstract bases (helpers live there) |

## Virtual keypad removal

Removed: `#touchControls` HTML/CSS, `src/touch-controls.ts`, the `enableTouchControls` and `moveTouchControls` settings, `move-touch-controls-handler`, the four-tap enable gesture, and keypad-only test helpers. Keyboard and gamepad input are unchanged.
