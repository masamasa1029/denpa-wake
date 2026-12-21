/** Web画面から変えられる設定。状態ファイルとは別に保存する。 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { settingsFilePath } from "./config.ts";

/** 保存する設定。 */
export interface WakeSettings {
  /** 自動電源オフの判定で視聴接続を無視するか。 */
  ignoreViewersForPoweroff: boolean;
}

/** 設定を読む。無ければ既定値 (視聴接続を無視しない)。 */
export function readSettings(): WakeSettings {
  try {
    if (!existsSync(settingsFilePath)) return { ignoreViewersForPoweroff: false };
    const parsed = JSON.parse(readFileSync(settingsFilePath, "utf8")) as Partial<WakeSettings>;
    return { ignoreViewersForPoweroff: parsed.ignoreViewersForPoweroff === true };
  } catch {
    return { ignoreViewersForPoweroff: false };
  }
}

/** 設定を保存する。 */
export function writeSettings(settings: WakeSettings): void {
  writeFileSync(settingsFilePath, JSON.stringify(settings, null, 2));
}
