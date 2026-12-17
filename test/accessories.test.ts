import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import * as hap from '@homebridge/hap-nodejs'
import type { API, Logging, PlatformAccessory } from 'homebridge'
import { HUB_BURST_END_MS, hubBurstChoice, POWER_ON_DELAY_MS, WledDevice } from '../src/device.js'
import { LightAccessory } from '../src/lightAccessory.js'
import { ModesAccessory } from '../src/modesAccessory.js'
import { SOLID_INPUT_ID } from '../src/settings.js'
import { predictState, type Patch, type WledClient, type WledState } from '../src/wled.js'

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as Logging
const api = { hap } as unknown as API
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const state = (over: Partial<WledState> = {}): WledState =>
  ({ on: true, bri: 128, ps: 6, mainseg: 0, seg: [{ id: 0, fx: 222, col: [[1, 2, 3]] }], ...over })
const solid = (col: number[], over: Partial<WledState> = {}): WledState =>
  state({ ps: -1, seg: [{ id: 0, fx: 0, col: [col] }], ...over })

/** Stands in for WledClient: records what is sent and, like it, emits the predicted state at once. */
class FakeClient extends EventEmitter {
  host = 'wled'
  online: boolean | undefined = true
  sent: Patch[] = []
  refreshes = 0
  constructor(public state: WledState) { super() }
  send(p: Patch): void {
    this.sent.push(p)
    this.state = predictState(this.state, p)
    this.emit('state', this.state)
  }
  /** A state from WLED (WebSocket or poll). */
  report(s: WledState): void {
    this.state = s
    this.emit('state', s)
  }
  async refresh(): Promise<boolean> {
    this.refreshes++
    return true
  }
}

const accessory = (name: string) => new hap.Accessory(name, hap.uuid.generate(name)) as unknown as PlatformAccessory

function setup(initial: WledState) {
  const client = new FakeClient(initial)
  const device = new WledDevice(client as unknown as WledClient, log, 'L', 50, { brightness: 100, mireds: 250, hue: 0, sat: 0 })
  device.setInputs([{ id: SOLID_INPUT_ID, name: 'Solid' }, { id: 6, name: 'Prometheus', fx: 222 }, { id: 8, name: 'Police Strobe', fx: 223 }])
  const light = new LightAccessory(api, accessory('L'), device, 'wled', false)
  const modes = new ModesAccessory(api, accessory('M'), device, 'wled', 'M')
  client.report(initial)
  const C = hap.Characteristic
  const shown = () => modes.service.getCharacteristic(C.ActiveIdentifier).value
  const write = (svc: hap.Service, ch: typeof C.On, v: hap.CharacteristicValue) =>
    svc.getCharacteristic(ch).handleSetRequest(v, undefined as never)
  const read = (svc: hap.Service, ch: typeof C.On) => svc.getCharacteristic(ch).handleGetRequest()
  return { client, sent: client.sent, device, light, modes, shown, write, read, C }
}

test('Modes keeps the preset input after a brightness change (WLED then reports ps -1)', () => {
  const t = setup(state())
  assert.equal(t.shown(), 6)
  t.client.report(state({ ps: -1, bri: 60 }))
  assert.equal(t.shown(), 6)
  t.client.report(state({ ps: -1, seg: [{ id: 0, fx: 43 }] })) // another effect, from the WLED page
  assert.equal(t.shown(), SOLID_INPUT_ID)
  assert.equal(t.device.state.mode, 'effect')
})

test('Modes does not jump back while WLED is still loading the picked preset', async () => {
  const t = setup(state())
  await t.write(t.modes.service, t.C.ActiveIdentifier, 8)
  assert.deepEqual(t.sent.at(-1), { on: true, ps: 8 })
  t.client.report(state({ bri: 129 })) // still preset 6: the state before the switch
  assert.equal(t.shown(), 8)
  t.client.report(state({ ps: 8, seg: [{ id: 0, fx: 223 }] }))
  assert.equal(t.shown(), 8)
})

test('the lamp stays in effect mode while the picked preset loads', async () => {
  const t = setup(solid([255, 200, 150]))
  await t.write(t.modes.service, t.C.ActiveIdentifier, 8)
  t.client.report(solid([255, 200, 150])) // state from before the preset
  assert.equal(t.device.state.mode, 'effect')
})

test('Modes off right after Modes on: the screen stays off', async () => {
  const t = setup(state({ on: false }))
  await t.write(t.modes.service, t.C.Active, 1)
  await t.write(t.modes.service, t.C.Active, 0)
  await sleep(POWER_ON_DELAY_MS + 100)
  assert.deepEqual(t.sent, [{ on: false }])
})

test('power-on comes on in normal light at powerOnBrightness', async () => {
  const t = setup(state({ on: false }))
  await t.write(t.light.service, t.C.On, true)
  await sleep(POWER_ON_DELAY_MS + 50)
  const p = t.sent.at(-1)!
  assert.equal(p.on, true)
  assert.equal(p.bri, 128) // 50 %
  assert.equal((p.seg as { fx: number }[])[0].fx, 0)
  assert.equal(t.device.state.mode, 'normal')
  assert.equal(t.light.service.getCharacteristic(t.C.Brightness).value, 50)
})

test('after a restart the running effect finds its preset input, though WLED forgot the preset ID', () => {
  const t = setup(state({ ps: -1 })) // fx 222 = preset 6
  assert.equal(t.shown(), 6)
  assert.equal(t.device.state.mode, 'effect')
})

test('a screen switched off outside HomeKit shows Solid on the Modes TV', () => {
  const t = setup(state())
  assert.equal(t.shown(), 6)
  t.client.report(state({ on: false }))
  assert.equal(t.modes.service.getCharacteristic(t.C.Active).value, 0)
  assert.equal(t.light.service.getCharacteristic(t.C.On).value, false)
  assert.equal(t.shown(), SOLID_INPUT_ID)
  assert.equal(t.device.state.mode, 'normal')
  // Back on by its own button: WLED keeps the preset ID, so the input shows again
  t.client.report(state())
  assert.equal(t.shown(), 6)
  assert.equal(t.device.state.mode, 'effect')
})

test('a Solid colour set outside HomeKit is shown and Adaptive Lighting leaves it alone', () => {
  const t = setup(solid([255, 0, 0]))
  assert.equal(t.device.state.mode, 'rgb')
  assert.equal(t.light.service.getCharacteristic(t.C.Hue).value, 0)
  assert.equal(t.light.service.getCharacteristic(t.C.Saturation).value, 100)
  t.device.setColorTemperature(300, true)
  assert.equal(t.sent.length, 0)
})

test('Adaptive Lighting steps go out only while on in normal light, each value once', async () => {
  const t = setup(state({ on: false }))
  t.device.setColorTemperature(300, true)
  assert.equal(t.sent.length, 0, 'off: nothing sent')
  await t.write(t.light.service, t.C.On, true)
  await sleep(POWER_ON_DELAY_MS + 50)
  const n = t.sent.length
  t.device.setColorTemperature(310, true)
  assert.equal(t.sent.length, n + 1)
  t.device.setColorTemperature(310, true)
  assert.equal(t.sent.length, n + 1, 'same value: not sent again')
  t.client.report(state({ ps: -1, seg: [{ id: 0, fx: 43 }] })) // effect started on the WLED page
  t.device.setColorTemperature(320, true)
  assert.equal(t.sent.length, n + 1, 'effect running: step not sent')
})

test('a state that arrives while a colour choice is debounced does not undo it', async () => {
  const t = setup(solid([255, 180, 107]))
  await t.write(t.light.service, t.C.Hue, 240)
  await t.write(t.light.service, t.C.Saturation, 100)
  t.client.report(solid([255, 180, 107])) // the WebSocket's old state
  assert.equal(t.device.state.mode, 'rgb')
  assert.equal(t.device.state.hue, 240)
  await sleep(200)
  assert.deepEqual((t.sent.at(-1)!.seg as { col: number[][] }[])[0].col, [[0, 0, 255]])
})

test('a colour chosen while off is not sent; the screen comes on in it', async () => {
  const t = setup(state({ on: false }))
  await t.write(t.light.service, t.C.Hue, 120)
  await t.write(t.light.service, t.C.Saturation, 100)
  await sleep(200)
  assert.equal(t.sent.length, 0)
  await t.write(t.light.service, t.C.On, true)
  await sleep(POWER_ON_DELAY_MS + 50)
  assert.deepEqual((t.sent.at(-1)!.seg as { col: number[][] }[])[0].col, [[0, 255, 0]])
  assert.equal(t.device.state.mode, 'rgb')
})

test('an unreachable screen answers No Response to reads and writes, and a refused write reads again', async () => {
  const t = setup(state())
  await t.write(t.light.service, t.C.Brightness, 40)
  assert.deepEqual(t.sent.at(-1), { bri: 102 })
  t.client.online = false
  await assert.rejects(t.write(t.light.service, t.C.Brightness, 50))
  await assert.rejects(t.write(t.modes.service, t.C.ActiveIdentifier, 6))
  assert.equal(t.client.refreshes, 2)
  await assert.rejects(t.read(t.light.service, t.C.On))
  await assert.rejects(t.read(t.modes.service, t.C.Active))
  t.client.online = true
  assert.equal(await t.read(t.light.service, t.C.On), true)
})

test('hubBurstChoice: the furthest value in the direction travelled, else the last', () => {
  assert.equal(hubBurstChoice(0, [2, 52, 52, 42]), 52)
  assert.equal(hubBurstChoice(42, [90, 81, 44, 90]), 90)
  assert.equal(hubBurstChoice(50, [30, 70, 60]), 60)
})

test('a hub burst sends only the value it keeps and tells HomeKit at its end', async () => {
  const t = setup(state({ bri: 107 })) // 42 %
  let settled: number | undefined
  t.device.on('brightnessSettled', (v) => { settled = v })
  for (const v of [90, 81, 44, 90]) t.device.setBrightness(v)
  assert.deepEqual(t.sent.map(p => p.bri), [230]) // 90 %, sent once
  await sleep(HUB_BURST_END_MS + 50)
  assert.equal(settled, 90)
  assert.equal(t.device.state.brightness, 90)
})
