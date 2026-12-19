import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { Logging } from 'homebridge'
import { mergePatch, predictState, WledClient, type WledState } from '../src/wled.js'

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as Logging
const state = (over: Partial<WledState> = {}): WledState =>
  ({ on: true, bri: 128, ps: 6, mainseg: 0, seg: [{ id: 0, fx: 222, col: [[1, 2, 3]] }], ...over })
const raw = (s: WledState) => ({ ...s, seg: s.seg.map(x => ({ ...x })) })

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

/** A fake WLED: records every POST body and answers when `release()` is called. */
function fakeDevice(reply: (body: Record<string, unknown>) => unknown) {
  const posts: Record<string, unknown>[] = []
  const waiting: (() => void)[] = []
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    posts.push(body)
    await new Promise<void>(resolve => waiting.push(resolve))
    return new Response(JSON.stringify(reply(body)), { status: 200 })
  }) as typeof fetch
  const release = async (): Promise<void> => {
    waiting.shift()?.()
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r))
  }
  return { posts, release }
}

test('mergePatch: later keys win, segments merge by id, preset and segment change replace each other', () => {
  assert.deepEqual(mergePatch({ bri: 10 }, { bri: 20 }), { bri: 20 })
  assert.deepEqual(mergePatch({ seg: [{ id: 0, fx: 0, col: [[1, 1, 1]] }] }, { seg: [{ id: 0, col: [[2, 2, 2]] }] }),
    { seg: [{ id: 0, fx: 0, col: [[2, 2, 2]] }] })
  assert.deepEqual(mergePatch({ on: true, seg: [{ id: 0, fx: 0 }] }, { ps: 6 }), { on: true, ps: 6 })
  assert.deepEqual(mergePatch({ on: true, ps: 6 }, { seg: [{ id: 0, fx: 0 }] }), { on: true, seg: [{ id: 0, fx: 0 }] })
})

test('predictState applies on, bri and a Solid colour, and leaves presets alone', () => {
  const next = predictState(state(), { on: false, bri: 50, seg: [{ id: 0, fx: 0, col: [[9, 9, 9]] }] })
  assert.equal(next.on, false)
  assert.equal(next.bri, 50)
  assert.equal(next.ps, -1)
  assert.deepEqual(next.seg[0], { id: 0, fx: 0, col: [[9, 9, 9]] })
  assert.equal(state().seg[0].fx, 222) // input untouched
})

test('queue: one request in flight, commands sent meanwhile go out merged, in order', async () => {
  const dev = fakeDevice(body => raw(state({ bri: body.bri as number })))
  const client = new WledClient('wled', log, 'test')
  client.state = state()
  for (const bri of [10, 20, 30, 40]) client.send({ bri })
  assert.equal(dev.posts.length, 1)
  assert.equal(dev.posts[0].bri, 10)
  await dev.release()
  assert.equal(dev.posts.length, 2)
  assert.equal(dev.posts[1].bri, 40) // 20 and 30 were folded into 40
  await dev.release()
  assert.equal(client.busy, false)
  assert.equal(client.state?.bri, 40)
  client.stop()
})

test('queue: a reply to an older command does not overwrite a newer wish', async () => {
  const dev = fakeDevice(body => raw(state({ bri: body.bri as number })))
  const client = new WledClient('wled', log, 'test')
  client.state = state()
  const seen: number[] = []
  client.on('state', (s: WledState) => seen.push(s.bri))
  client.send({ bri: 10 })
  client.send({ bri: 99 })
  await dev.release() // reply bri 10 arrives while bri 99 is waiting: not applied
  assert.equal(client.state?.bri, 99)
  await dev.release()
  assert.deepEqual(seen, [10, 99]) // predicted values only, no bounce back to 10
  client.stop()
})

test('queue: the reply to a preset is not taken as the new state', async () => {
  const dev = fakeDevice(() => raw(state({ ps: 3, seg: [{ id: 0, fx: 0, col: [[1, 2, 3]] }] })))
  const client = new WledClient('wled', log, 'test')
  client.state = state({ ps: 3, seg: [{ id: 0, fx: 0, col: [[1, 2, 3]] }] })
  let emitted = 0
  client.on('state', () => emitted++)
  client.state = { ...client.state, on: false }
  client.send({ on: true, ps: 8 })
  assert.equal(emitted, 1) // on:true is predicted at once
  await dev.release()
  assert.equal(emitted, 1) // the reply (state before the preset) is not applied
  assert.equal(client.state?.ps, 3)
  assert.equal(client.state?.on, true)
  client.stop()
})

test('queue: a failed request marks the device offline', async () => {
  globalThis.fetch = (async () => { throw new Error('unreachable') }) as typeof fetch
  const client = new WledClient('wled', log, 'test')
  client.state = state()
  client.send({ bri: 1 })
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r))
  assert.equal(client.online, false)
  assert.equal(client.busy, false)
  client.stop()
})

test('getPresets marks presets whose effect reacts to sound (v/f flags in /json/fxdata)', async () => {
  const replies: Record<string, unknown> = {
    '/presets.json': {
      0: {},
      1: { n: 'Bars', seg: [{ id: 0, fx: 1 }] },
      2: { n: 'Needle', seg: [{ id: 0, fx: 2 }] },
      3: { n: 'Fever', seg: [{ id: 0, fx: 3 }] },
      4: { n: 'Plain', seg: [{ id: 0, fx: 0 }] },
      5: { n: 'List', playlist: {} },
    },
    '/json/fxdata': ['', 'Fade;!;!;2f;c1=255', 'Speed;;;2v;sx=1', 'vivid,fever;!;!;2;pal=5'],
  }
  globalThis.fetch = (async (url: string) => new Response(JSON.stringify(replies[new URL(url).pathname]))) as typeof fetch
  const presets = await new WledClient('wled', log, 'test').getPresets()
  assert.deepEqual(presets.filter(p => p.music).map(p => p.name), ['Bars', 'Needle'])
})

test('getPresets asks again when WLED cuts the /json/fxdata reply short', async () => {
  let asked = 0
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith('/presets.json')) return new Response('{"1":{"n":"Bars","seg":[{"id":0,"fx":1}]}}')
    return new Response(++asked <= 3 ? '["","Fade;!;!;2f"' : '["","Fade;!;!;2f"]')
  }) as typeof fetch
  const presets = await new WledClient('wled', log, 'test').getPresets()
  assert.deepEqual(presets, [{ id: 1, name: 'Bars', fx: 1, music: true }])
})

test('getPresets does not repeat the question to a screen that does not answer', async () => {
  let asked = 0
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith('/presets.json')) return new Response('{}')
    asked++
    throw new Error('unreachable')
  }) as typeof fetch
  await assert.rejects(new WledClient('wled', log, 'test').getPresets(), /unreachable/)
  assert.equal(asked, 1)
})
