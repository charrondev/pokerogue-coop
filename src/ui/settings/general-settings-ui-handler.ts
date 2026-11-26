import { BaseSettingsUiHandler } from "#ui/base-settings-ui-handler";
import { generalSettingsUiItems } from "#ui/settings-ui-items";

export class GeneralSettingsUiHandler extends BaseSettingsUiHandler {
  constructor() {
    super("general", generalSettingsUiItems);
  }
}
