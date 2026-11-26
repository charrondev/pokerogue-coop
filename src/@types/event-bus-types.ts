import type { AnySettingKey, SettingsCategory } from "#types/settings";

export type InputsEvent = "keyboard/init" | "gamepad/init";

export type SettingsEvent = "settings/update/success" | "settings/update/failed" | "settings/saved";

export type AnyEvent = InputsEvent | SettingsEvent;

export interface SettingsUpdateEventArgs {
  category: SettingsCategory;
  key: AnySettingKey;
  value: string | number | boolean;
}

export type EventCallbackFn<D> = (data: D) => void;
