export const PLATFORM_NAME = 'WledPrometheus'
export const PLUGIN_NAME = 'homebridge-wled-prometheus'

/** Input identifier of the "Solid" mode (WLED effect 0). WLED preset IDs are 1..250, so this never collides. */
export const SOLID_INPUT_ID = 1000

/** HAP-NodeJS allows at most 100 services per accessory; keep room for the TV, info and Solid services. */
export const MAX_PRESET_INPUTS = 90

/** HomeKit ColorTemperature range in mired (2000 K .. ~7140 K). */
export const MIRED_MIN = 140
export const MIRED_MAX = 500

/** After a preset is picked, states without it are taken as the old state for this long (WLED loads presets asynchronously). */
export const PRESET_CONFIRM_MS = 3000
