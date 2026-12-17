import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge'
import { WledDevice } from './device.js'
import { LightAccessory } from './lightAccessory.js'
import { buildInputs, type PresetConfig } from './logic.js'
import { ModesAccessory } from './modesAccessory.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'
import { WledClient, type WledPreset } from './wled.js'

export interface DeviceConfig {
  name: string
  host: string
  presets?: PresetConfig[]
  adaptiveLighting?: boolean
  modesName?: string
  solidName?: string
  /** 'bridged' (default, like homebridge-govee-direct) or 'external' (own accessory in Home). */
  modesPublish?: 'bridged' | 'external'
  pollSeconds?: number
  /** Brightness (%) for a power-on without a brightness of its own. Default 50. */
  powerOnBrightness?: number
}

const PRESET_RETRY_MS = 60_000

export class PrometheusPlatform implements DynamicPlatformPlugin {
  private readonly cached = new Map<string, PlatformAccessory>()
  private readonly clients: WledClient[] = []
  private readonly timers: NodeJS.Timeout[] = []

  constructor(
    private readonly log: Logging,
    private readonly config: PlatformConfig,
    private readonly api: API,
  ) {
    api.on('didFinishLaunching', () => void this.setup())
    api.on('shutdown', () => {
      this.clients.forEach(c => c.stop())
      this.timers.forEach(t => clearTimeout(t))
    })
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory)
  }

  private async setup(): Promise<void> {
    const devices = (this.config.devices ?? []) as DeviceConfig[]
    const used = new Set<string>()
    for (const dev of devices) {
      if (!dev?.host || !dev?.name) {
        this.log.warn('Skipping a device without name or host')
        continue
      }
      try {
        await this.setupDevice(dev, used)
      } catch (err) {
        this.log.error('[%s] setup failed: %s', dev.name, (err as Error).message)
      }
    }
    const stale = [...this.cached.values()].filter(a => !used.has(a.UUID))
    if (stale.length) {
      this.log.info('Removing %d unused accessories: %s', stale.length, stale.map(a => a.displayName).join(', '))
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale)
    }
  }

  private getOrCreate(name: string, uuid: string, category: number, used: Set<string>): { acc: PlatformAccessory, isNew: boolean } {
    used.add(uuid)
    const existing = this.cached.get(uuid)
    if (existing) return { acc: existing, isNew: false }
    return { acc: new this.api.platformAccessory(name, uuid, category), isNew: true }
  }

  /** Values HomeKit holds for the lamp from the accessory cache (defaults for a new accessory). */
  private cachedLook(acc: PlatformAccessory): { brightness: number, mireds: number, hue: number, sat: number } {
    const { Service: S, Characteristic: C } = this.api.hap
    const bulb = acc.getService(S.Lightbulb)
    const num = (v: unknown, fallback: number): number => (typeof v === 'number' ? v : fallback)
    if (!bulb) return { brightness: 100, mireds: 250, hue: 0, sat: 0 }
    return {
      brightness: num(bulb.getCharacteristic(C.Brightness).value, 100),
      mireds: num(bulb.getCharacteristic(C.ColorTemperature).value, 250),
      hue: num(bulb.getCharacteristic(C.Hue).value, 0),
      sat: num(bulb.getCharacteristic(C.Saturation).value, 0),
    }
  }

  private async setupDevice(dev: DeviceConfig, used: Set<string>): Promise<void> {
    const { uuid, Categories } = this.api.hap
    const lightName = dev.name
    const modesName = dev.modesName || `${dev.name} Modes`
    const client = new WledClient(dev.host, this.log, dev.name, dev.pollSeconds ?? 10)
    this.clients.push(client)

    // Light (always bridged, so Adaptive Lighting state is cached with it)
    const l = this.getOrCreate(lightName, uuid.generate(`wled-prometheus:${dev.host}:light`), Categories.LIGHTBULB, used)
    const device = new WledDevice(client, this.log, dev.name, Math.min(100, Math.max(1, dev.powerOnBrightness ?? 50)),
      this.cachedLook(l.acc))
    new LightAccessory(this.api, l.acc, device, dev.host, dev.adaptiveLighting !== false)
    if (l.isNew) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [l.acc])

    // Modes TV
    const external = dev.modesPublish === 'external'
    const modesUuid = uuid.generate(`wled-prometheus:${dev.host}:modes${external ? ':external' : ''}`)
    const m = external
      ? { acc: new this.api.platformAccessory(modesName, modesUuid, Categories.TELEVISION), isNew: true }
      : this.getOrCreate(modesName, modesUuid, Categories.TELEVISION, used)

    let devicePresets: WledPreset[] | undefined
    let presetsReadAt = 0
    let shownInputs = ''
    /** Rebuilds the inputs; true when they changed. */
    const applyInputs = (): boolean => {
      const { inputs, missing } = buildInputs(dev.presets, devicePresets, dev.solidName || 'Solid')
      const key = JSON.stringify(inputs)
      if (key === shownInputs) return false
      shownInputs = key
      if (missing.length) this.log.warn('[%s] presets not found on the device: %s', dev.name, missing.join(', '))
      device.setInputs(inputs)
      return true
    }
    const readPresets = async (): Promise<boolean> => {
      try {
        devicePresets = await client.getPresets()
        presetsReadAt = Date.now()
        return true
      } catch (err) {
        this.log.debug('[%s] could not read presets: %s', dev.name, (err as Error).message)
        return false
      }
    }

    if (!await readPresets()) this.log.warn('[%s] could not read presets; retrying every minute', dev.name)
    applyInputs()
    // Built after the inputs are known, so cached input services are kept rather than rebuilt
    new ModesAccessory(this.api, m.acc, device, dev.host, modesName)

    if (external) {
      this.api.publishExternalAccessories(PLUGIN_NAME, [m.acc])
      this.log.info('[%s] published as an external accessory: add it in the Home app with the bridge PIN', modesName)
    } else if (m.isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [m.acc])
    } else {
      this.api.updatePlatformAccessories([m.acc])
    }

    /** Presets renamed, added or deleted in WLED show up in Home without a restart. */
    const refreshInputs = async (): Promise<boolean> => {
      if (!await readPresets()) return false
      if (applyInputs()) {
        if (!external) this.api.updatePlatformAccessories([m.acc])
        this.log.info('[%s] inputs updated from the device presets', dev.name)
      }
      return true
    }
    if (!devicePresets) {
      const retry = async (): Promise<void> => {
        if (!await refreshInputs()) this.timers.push(setTimeout(() => void retry(), PRESET_RETRY_MS))
      }
      this.timers.push(setTimeout(() => void retry(), PRESET_RETRY_MS))
    }
    // Each WebSocket (re)connect: the device may have rebooted or been edited meanwhile
    client.on('connected', () => {
      if (Date.now() - presetsReadAt > PRESET_RETRY_MS) void refreshInputs()
    })

    client.start()
    this.log.info('[%s] ready at %s (Adaptive Lighting %s)', dev.name, dev.host, dev.adaptiveLighting !== false ? 'on' : 'off')
  }
}
