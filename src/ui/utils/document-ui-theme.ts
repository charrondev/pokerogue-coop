import { settings } from "#app/global-settings-manager";
import { UiTheme } from "#enums/ui-theme";
import { UiWindowStyle } from "#enums/ui-window-style";
import { enumValueToKey } from "#utils/enums";

/**
 * Publish the UI theme and window style on `<html>` (`data-ui-theme`, `data-window-type`), where `index.css` takes the
 * colors of the page elements outside the game (such as the co-op chat) from. Call at startup and when either setting
 * changes.
 */
export function applyDocumentUiTheme(): void {
  if (typeof document === "undefined") {
    return;
  }
  document.documentElement.dataset.uiTheme = UiTheme[settings.display.uiTheme];
  document.documentElement.dataset.windowType = enumValueToKey(UiWindowStyle, settings.display.uiWindowStyle);
}
