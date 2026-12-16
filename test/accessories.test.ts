import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as hap from '@homebridge/hap-nodejs'
import type { API, Logging, PlatformAccessory } from 'homebridge'
import { LightAccessory, POWER_ON_DELAY_MS } from '../src/lightAccessory.js'
import { ModesAccessory } from '../src/modesAccessory.js'
import { SOLID_INPUT_ID } from '../src/settings.js'
import type { Patch, WledClient, WledState } from '../src/wled.js'

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as Logging
const api = { hap } as unknown as API
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const state = (over: Partial<WledState> = {}): WledState =>
  ({ on: true, bri: 128, ps: 6, mainseg: 0, seg: [{ id: 0, fx: 222, col: [[1, 2, 3]] }], ...over })

/** Stands in for WledClient: records what would be sent. */
function fakeClient(initial: WledState) {
  const sent: Patch[] = []
  const client = { host: 'wled', state: initial, online: true as boolean | undefined, send: (p: Patch) => sent.push(p) }
  return { client: client as unknown as WledClient & { online?: boolean }, sent }
}
const accessory = (name: string) => new hap.Accessory(name, hap.uuid.generate(name)) as unknown as PlatformAccessory

function setup(initial: WledState) {
  const { client, sent } = fakeClient(initial)
  const light = new LightAccessory(api, log, accessory('L'), client, 'L', false)
  const modes = new ModesAccessory(api, log, accessory('M'), client, 'M', {
    onSolid: () => light.normalLight('Solid input'),
    onPowerOn: () => light.powerOn('tv'),
    onPowerOff: () => light.powerOff(),
    onPreset: () => light.presetChosen(),
  })
  modes.setInputs([{ id: SOLID_INPUT_ID, name: 'Solid' }, { id: 6, name: 'Prometheus' }, { id: 8, name: 'Police Strobe' }])
  const C = hap.Characteristic
  const shown = () => modes.service.getCharacteristic(C.ActiveIdentifier).value
  const write = (svc: hap.Service, ch: typeof C.On, v: hap.CharacteristicValue) =>
    svc.getCharacteristic(ch).handleSetRequest(v, undefined as never)
  return { client, sent, light, modes, shown, write, C }
}

test('Modes keeps the preset input after a brightness change (WLED then reports ps -1)', () => {
  const t = setup(state())
  t.modes.updateFromState(state())
  assert.equal(t.shown(), 6)
  t.modes.updateFromState(state({ ps: -1, bri: 60 }))
  assert.equal(t.shown(), 6)
  t.modes.updateFromState(state({ ps: -1, seg: [{ id: 0, fx: 43 }] })) // another effect, from the WLED page
  assert.equal(t.shown(), SOLID_INPUT_ID)
})

test('Modes does not jump back while WLED is still loading the picked preset', async () => {
  const t = setup(state())
  t.modes.updateFromState(state())
  await t.write(t.modes.service, t.C.ActiveIdentifier, 8)
  assert.deepEqual(t.sent.at(-1), { on: true, ps: 8 })
  t.modes.updateFromState(state({ bri: 129 })) // still preset 6: the state before the switch
  assert.equal(t.shown(), 8)
  t.modes.updateFromState(state({ ps: 8, seg: [{ id: 0, fx: 223 }] }))
  assert.equal(t.shown(), 8)
})

test('the lamp stays in effect mode while the picked preset loads', () => {
  const solid = state({ ps: -1, seg: [{ id: 0, fx: 0, col: [[255, 200, 150]] }] })
  const t = setup(solid)
  t.light.updateFromState(solid)
  t.light.presetChosen()
  t.light.updateFromState(solid) // reply/state from before the preset
  assert.equal(t.light.currentMode, 'effect')
})

test('Modes off right after Modes on: the screen stays off', async () => {
  const t = setup(state({ on: false }))
  await t.write(t.modes.service, t.C.Active, 1)
  await t.write(t.modes.service, t.C.Active, 0)
  await sleep(POWER_ON_DELAY_MS + 100)
  assert.deepEqual(t.sent, [{ on: false }])
})

test('writes answer at once and fail only when the device is known to be unreachable', async () => {
  const t = setup(state())
  await t.write(t.light.service, t.C.Brightness, 40)
  assert.deepEqual(t.sent.at(-1), { bri: 102 })
  t.client.online = false
  await assert.rejects(t.write(t.light.service, t.C.Brightness, 50))
  await assert.rejects(t.write(t.modes.service, t.C.ActiveIdentifier, 6))
})
