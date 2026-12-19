import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activeInputFor, buildInputs } from '../src/logic.js'
import { SOLID_INPUT_ID } from '../src/settings.js'
import { parsePresets, parseState, type WledState } from '../src/wled.js'

const state = (ps: number, fx: number): WledState => ({ on: true, bri: 128, ps, mainseg: 0, seg: [{ id: 0, fx, col: [[1, 2, 3]] }] })

test('buildInputs: names from config then device, duplicates skipped, missing presets reported', () => {
  const device = [{ id: 6, name: 'Prometheus' }, { id: 7, name: 'Rain' }, { id: 3, name: 'Sound Bars' }]
  const { inputs, missing } = buildInputs([7, { id: 6, name: 'Glow' }, 3, 3, 99], device)
  assert.deepEqual(inputs, [
    { id: SOLID_INPUT_ID, name: 'Solid' },
    { id: 6, name: 'Glow' },
    { id: 7, name: 'Rain' },
    { id: 3, name: 'Sound Bars' },
  ])
  assert.deepEqual(missing, [99])
})

test('buildInputs: Solid first, the rest alphabetical whatever the config order, sound-reactive ones named "Music: ..."', () => {
  const device = [
    { id: 3, name: 'Sound Bars', music: true },
    { id: 6, name: 'Prometheus', music: true },
    { id: 8, name: 'Police Strobe' },
    { id: 10, name: 'jar Rain' },
    { id: 11, name: 'Jar Storm' },
    { id: 12, name: 'Snowdrift' },
    { id: 13, name: 'VU Meter', music: true },
  ]
  const { inputs } = buildInputs([12, 13, 3, 11, 6, 8, 10], device)
  assert.deepEqual(inputs.map(i => i.name), [
    'Solid', 'jar Rain', 'Jar Storm', 'Music: Prometheus', 'Music: Sound Bars', 'Music: VU Meter', 'Police Strobe', 'Snowdrift',
  ])
})

test('buildInputs: Solid stays first under another name', () => {
  const { inputs } = buildInputs([8], [{ id: 8, name: 'Aurora' }], 'White')
  assert.deepEqual(inputs.map(i => i.name), ['White', 'Aurora'])
})

test('buildInputs: a name that already starts with "Music:" is not prefixed twice', () => {
  const { inputs } = buildInputs([{ id: 3, name: 'music: Bars' }], [{ id: 3, name: 'Sound Bars', music: true }])
  assert.equal(inputs[1].name, 'Music: Bars')
})

test('buildInputs without device list keeps every configured preset', () => {
  const { inputs } = buildInputs([8], undefined)
  assert.deepEqual(inputs[1], { id: 8, name: 'Preset 8' })
})

test('activeInputFor', () => {
  const inputs = [{ id: SOLID_INPUT_ID, name: 'Solid' }, { id: 6, name: 'Prometheus', fx: 222 }, { id: 7, name: 'Rain', fx: 43 }]
  assert.equal(activeInputFor(state(6, 222), inputs), 6)
  assert.equal(activeInputFor(state(-1, 0), inputs), SOLID_INPUT_ID)
  assert.equal(activeInputFor(state(2, 0), inputs), SOLID_INPUT_ID) // preset not in list but Solid
  assert.equal(activeInputFor(state(-1, 53), inputs), undefined) // an effect no input runs
  // WLED forgot the preset ID (any change clears it): the input whose preset runs this effect
  assert.equal(activeInputFor(state(-1, 222), inputs), 6)
  // Two inputs with the same effect: only the last confirmed one can tell them apart
  const twins = [...inputs, { id: 8, name: 'Rain 2', fx: 43 }]
  assert.equal(activeInputFor(state(-1, 43), twins), undefined)
  assert.equal(activeInputFor(state(-1, 43), twins, { id: 8, fx: 43 }), 8)
})

test('parseState and parsePresets', () => {
  const s = parseState({ on: false, bri: 10, ps: 7, mainseg: 1, seg: [{ id: 0, fx: 5 }, { id: 1, fx: 0, col: [[9, 9, 9]] }], extra: 1 })
  assert.equal(s?.mainseg, 1)
  assert.equal(s?.seg[1].fx, 0)
  assert.equal(parseState({ foo: 1 }), undefined)
  assert.deepEqual(parsePresets({
    0: {},
    6: { n: 'Prometheus', mainseg: 0, seg: [{ id: 0, fx: 222 }, { stop: 0 }] },
    9: { n: 'First Boot', playlist: { ps: [1] } },
  }), [
    { id: 6, name: 'Prometheus', fx: 222 },
    { id: 9, name: 'First Boot' },
  ])
})
