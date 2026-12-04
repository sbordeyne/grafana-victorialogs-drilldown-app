export interface VictoriaLogsAppSettings {
  /** VictoriaLogs field shown as `detected_level`; auto-detected when empty */
  levelField?: string;
  /** VictoriaLogs stream field shown as `service_name`; auto-detected when empty */
  serviceField?: string;
}

let settings: VictoriaLogsAppSettings = {};

// Set from the app plugin meta when the app loads; kept here to avoid importing module.tsx (circular).
export function setVictoriaLogsAppSettings(value: VictoriaLogsAppSettings | undefined) {
  settings = {
    levelField: value?.levelField?.trim() || undefined,
    serviceField: value?.serviceField?.trim() || undefined,
  };
}

export function getVictoriaLogsAppSettings(): VictoriaLogsAppSettings {
  return settings;
}
