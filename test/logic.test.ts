import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activeInputFor, buildInputs } from '../src/logic.js'
import { SOLID_INPUT_ID } from '../src/settings.js'
import { parsePresets, parseState, type WledState } from '../src/wled.js'

const state = (ps: number, fx: number): WledState => ({ on: true, bri: 128, ps, mainseg: 0, seg: [{ id: 0, fx, col: [[1, 2, 3]] }] })

test('buildInputs: Solid first, config order, names from config then device', () => {
  const device = [{ id: 6, name: 'Prometheus' }, { id: 7, name: 'Rain' }, { id: 3, name: 'Sound Bars' }]
  const { inputs, missing } = buildInputs([7, { id: 6, name: 'Music' }, 3, 3, 99], device)
  assert.deepEqual(inputs, [
    { id: SOLID_INPUT_ID, name: 'Solid' },
    { id: 7, name: 'Rain' },
    { id: 6, name: 'Music' },
    { id: 3, name: 'Sound Bars' },
  ])
  assert.deepEqual(missing, [99])
})

test('buildInputs without device list keeps every configured preset', () => {
  const { inputs } = buildInputs([8], undefined)
  assert.deepEqual(inputs[1], { id: 8, name: 'Preset 8' })
})

test('activeInputFor', () => {
  const ids = [SOLID_INPUT_ID, 6, 7]
  assert.equal(activeInputFor(state(6, 222), ids), 6)
  assert.equal(activeInputFor(state(-1, 0), ids), SOLID_INPUT_ID)
  assert.equal(activeInputFor(state(2, 0), ids), SOLID_INPUT_ID) // preset not in list but Solid
  assert.equal(activeInputFor(state(-1, 43), ids), undefined)
})

test('parseState and parsePresets', () => {
  const s = parseState({ on: false, bri: 10, ps: 7, mainseg: 1, seg: [{ id: 0, fx: 5 }, { id: 1, fx: 0, col: [[9, 9, 9]] }], extra: 1 })
  assert.equal(s?.mainseg, 1)
  assert.equal(s?.seg[1].fx, 0)
  assert.equal(parseState({ foo: 1 }), undefined)
  assert.deepEqual(parsePresets({ 0: {}, 6: { n: 'Prometheus' }, 9: { n: 'First Boot' } }), [
    { id: 6, name: 'Prometheus' },
    { id: 9, name: 'First Boot' },
  ])
})
