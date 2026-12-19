import { MAX_PRESET_INPUTS, SOLID_INPUT_ID } from './settings.js'
import { mainSegment, type WledPreset, type WledState } from './wled.js'

export type PresetConfig = number | { id: number, name?: string }

export interface ModeInput {
  id: number
  name: string
  /** Effect of the preset's main segment, as WLED stores it (presets.json). */
  fx?: number
}

const MUSIC_PREFIX = 'Music: '
const byName = new Intl.Collator('en', { sensitivity: 'base', numeric: true })

const musicName = (name: string): string => MUSIC_PREFIX + name.replace(/^music:\s*/i, '')

/**
 * Inputs of the Modes TV: "Solid" first, then the configured presets in alphabetical order.
 * Names come from the config, else from WLED, else "Preset <id>"; sound-reactive ones start with "Music: ".
 * When the device's preset list is known, presets missing on the device are dropped (returned in `missing`).
 */
export function buildInputs(
  configured: PresetConfig[] | undefined,
  devicePresets: WledPreset[] | undefined,
  solidName = 'Solid',
): { inputs: ModeInput[], missing: number[] } {
  const presets: ModeInput[] = []
  const missing: number[] = []
  const seen = new Set<number>()
  for (const entry of configured ?? []) {
    const id = typeof entry === 'number' ? entry : entry?.id
    if (!Number.isInteger(id) || id < 1 || id > 250 || seen.has(id)) continue
    const onDevice = devicePresets?.find(p => p.id === id)
    if (devicePresets && !onDevice) {
      missing.push(id)
      continue
    }
    seen.add(id)
    const cfgName = typeof entry === 'object' ? entry.name?.trim() : undefined
    const name = cfgName || onDevice?.name || `Preset ${id}`
    const input: ModeInput = { id, name: onDevice?.music ? musicName(name) : name }
    if (onDevice?.fx !== undefined) input.fx = onDevice.fx
    presets.push(input)
    if (presets.length >= MAX_PRESET_INPUTS) break
  }
  presets.sort((a, b) => byName.compare(a.name, b.name) || a.id - b.id)
  return { inputs: [{ id: SOLID_INPUT_ID, name: solidName }, ...presets], missing }
}

/** The input last confirmed by the device and the effect it runs: WLED forgets the preset ID on any change. */
export interface StickyInput {
  id: number
  fx: number
}

/**
 * Which input the TV should show for a WLED state, the way govee-direct finds the input from the
 * effect a lamp reports:
 * - the running preset, if it is one of the inputs;
 * - Solid while the main segment runs effect 0;
 * - the last confirmed preset input while its effect still runs (WLED reports ps -1 after any state
 *   change, json.cpp/led.cpp: currentPreset is cleared);
 * - else the one input whose preset runs this effect (after a restart nothing is confirmed yet);
 * - else undefined (some other effect).
 */
export function activeInputFor(state: WledState, inputs: ModeInput[], sticky?: StickyInput): number | undefined {
  if (state.ps > 0 && inputs.some(i => i.id === state.ps)) return state.ps
  const fx = mainSegment(state)?.fx
  if (fx === 0) return SOLID_INPUT_ID
  if (sticky && fx === sticky.fx && inputs.some(i => i.id === sticky.id)) return sticky.id
  const byFx = inputs.filter(i => i.id !== SOLID_INPUT_ID && i.fx !== undefined && i.fx === fx)
  return byFx.length === 1 ? byFx[0].id : undefined
}

/** True when the main segment is running the Solid effect. */
export const isSolid = (state: WledState): boolean => mainSegment(state)?.fx === 0
