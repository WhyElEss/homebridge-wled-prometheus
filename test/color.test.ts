import assert from 'node:assert/strict'
import { test } from 'node:test'
import { briToHk, hkToBri, hsToRgb, kelvinToRgb, rgbDistance, rgbToHs } from '../src/color.js'

test('hsToRgb primaries and white', () => {
  assert.deepEqual(hsToRgb(0, 100), [255, 0, 0])
  assert.deepEqual(hsToRgb(120, 100), [0, 255, 0])
  assert.deepEqual(hsToRgb(240, 100), [0, 0, 255])
  assert.deepEqual(hsToRgb(77, 0), [255, 255, 255])
})

test('rgbToHs round-trips hsToRgb', () => {
  for (const [h, s] of [[0, 100], [30, 50], [200, 75], [300, 20]]) {
    const back = rgbToHs(hsToRgb(h, s))
    assert.ok(Math.abs(back.hue - h) <= 1, `hue ${h} -> ${back.hue}`)
    assert.ok(Math.abs(back.sat - s) <= 1, `sat ${s} -> ${back.sat}`)
  }
})

test('kelvinToRgb: warm is red-heavy, 6600 K is near white, cold is blue-heavy', () => {
  const warm = kelvinToRgb(2000)
  assert.equal(warm[0], 255)
  assert.ok(warm[2] < 30)
  const neutral = kelvinToRgb(6600)
  assert.ok(rgbDistance(neutral, [255, 255, 255]) < 10)
  const cold = kelvinToRgb(7000)
  assert.equal(cold[2], 255)
  assert.ok(cold[0] < 255)
})

test('brightness mapping', () => {
  assert.equal(hkToBri(100), 255)
  assert.equal(hkToBri(0), 1)
  assert.equal(briToHk(255), 100)
  assert.equal(briToHk(hkToBri(40)), 40)
})
