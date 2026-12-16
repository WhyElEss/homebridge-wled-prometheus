import { MAX_PRESET_INPUTS, SOLID_INPUT_ID } from './settings.js'
import { mainSegment, type WledPreset, type WledState } from './wled.js'

export type PresetConfig = number | { id: number, name?: string }

export interface ModeInput {
  id: number
  name: string
}

/**
 * Inputs of the Modes TV: "Solid" first, then the configured presets in config order.
 * Names come from the config, else from WLED, else "Preset <id>".
 * When the device's preset list is known, presets missing on the device are dropped (returned in `missing`).
 */
export function buildInputs(
  configured: PresetConfig[] | undefined,
  devicePresets: WledPreset[] | undefined,
  solidName = 'Solid',
): { inputs: ModeInput[], missing: number[] } {
  const inputs: ModeInput[] = [{ id: SOLID_INPUT_ID, name: solidName }]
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
    inputs.push({ id, name: cfgName || onDevice?.name || `Preset ${id}` })
    if (inputs.length > MAX_PRESET_INPUTS) break
  }
  return { inputs, missing }
}

/**
 * Which input the TV should show for a WLED state:
 * the running preset if it is one of the inputs, else Solid when the main segment runs effect 0,
 * else undefined (some other effect: leave the selection as it is).
 */
export function activeInputFor(state: WledState, inputIds: number[]): number | undefined {
  if (state.ps > 0 && inputIds.includes(state.ps)) return state.ps
  if (mainSegment(state)?.fx === 0) return SOLID_INPUT_ID
  return undefined
}

/** True when the main segment is running the Solid effect. */
export const isSolid = (state: WledState): boolean => mainSegment(state)?.fx === 0
