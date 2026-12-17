import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import test from 'node:test'
import vm from 'node:vm'
import { apply } from '../index.js'

test('host only accepts owners and interrupts the call tied to the precise native job', async () => {
  const routes = new Map()
  const events = new Map()
  const disposers = []
  const scope = {
    get: () => ({
      register: route => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    }),
    effect: init => disposers.push(init()),
  }
  apply({ on: (name, fn) => events.set(name, fn), inject: (_, cb) => cb(scope) })

  const pending = (callId, sessionId) => {
    const incoming = new AbortController().signal
    const exec = { callId, agent: { id: sessionId }, signal: incoming }
    let done
    const result = events.get('tools/execute')(exec, () => new Promise(resolve => {
      done = resolve
      exec.signal.addEventListener('abort', () => resolve({ isError: true, content: [] }), { once: true })
    }))
    return { exec, incoming, result, done }
  }
  const a = pending('call-a', 'session-a')
  const b = pending('call-b', 'session-b')
  for (const [sessionId, callId, jobId] of [['session-a','call-a','job-a'], ['session-b','call-b','job-b'], ['session-a','detached','native-job']]) {
    events.get('session/event')({ id: sessionId }, { type: 'job/registered', data: { owner: sessionId, toolCall: { callId }, jobId } })
  }

  async function request(path, method = 'GET', body, kind = 'owner') {
    const route = routes.get(path.split('?')[0])
    assert.equal(route.auth, 'required')
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = path
    let status, output
    await route.handler(req, {
      writeHead: value => { status = value },
      end: value => { output = JSON.parse(value) },
    }, { principal: { kind } })
    return [status, output]
  }

  const listing = '/dsh-tool-interrupt/in-flight'
  const stop = '/dsh-tool-interrupt/interrupt'
  assert.equal((await request(listing, 'GET', undefined, 'guest'))[0], 403)
  assert.equal((await request(stop, 'POST', {}, 'guest'))[0], 403)
  assert.equal((await request(stop, 'POST', null))[0], 400)
  const [, active] = await request(listing + '?sessionId=session-a')
  assert.deepEqual(active.calls.map(({jobId}) => jobId), ['job-a'])
  assert.equal((await request(stop, 'POST', { sessionId: 'session-a', callId: 'call-a', jobId: 'native-job' }))[0], 404)
  assert.equal((await request(stop, 'POST', { sessionId: 'session-a', callId: 'call-a', jobId: 'job-a', reason: 'stop for review' }))[0], 200)
  assert.match((await a.result).content[0].text, /stop for review/)
  assert.equal(a.exec.signal, a.incoming)
  assert.equal(a.incoming.aborted, false)
  assert.equal(b.exec.signal.aborted, false)
  b.done({ content: [] })
  await b.result
  for (const dispose of disposers) dispose()
  assert.equal(routes.size, 0)
})

test('client intercepts only matched, idle native stop controls in rc.3 Background jobs', async () => {
  let plugin, click, poll, slot
  let lastSelector
  const effects = []
  const cleanups = []
  const ctx = vm.createContext({
    window: { __ModuleLoader__: { load: definition => { plugin = definition.factory(() => ({ createElement() {} })) } } },
    document: { head: { append() {} }, createElement: () => ({ remove() {} }), addEventListener: (_, cb) => { click = cb }, removeEventListener() {} },
    fetch: async () => ({ json: async () => ({ ok: true, calls: [{ callId: 'call', sessionId: 'session', jobId: 'known' }] }) }),
    setInterval: fn => { poll = fn }, clearInterval() {},
  })
  vm.runInContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), ctx)
  plugin.apply({ effect: fn => effects.push(fn), slots: {
    inject: (_, fn) => fn(),
    register: definition => { slot = definition.name },
  } })
  for (const init of effects) cleanups.push(init())
  assert.equal(slot, 'shell.overlay')
  poll()
  await new Promise(resolve => setImmediate(resolve))
  function press({ state = 'idle', section = true, jobId = 'known' } = {}) {
    let canceled = 0
    const button = { closest: selector => {
      if (selector.includes('background-jobs')) return section ? {} : null
      if (selector === '[data-activity-row]') return { getAttribute: () => jobId }
    } }
    click({
      target: { closest: selector => {
        lastSelector = selector
        return state === 'idle' ? button : null
      } },
      preventDefault: () => canceled++, stopPropagation() {}, stopImmediatePropagation() {},
    })
    return canceled
  }
  assert.equal(press(), 1)
  assert.equal(lastSelector, 'button[data-stop-state="idle"]')
  assert.equal(press({ section: false }), 0)
  assert.equal(press({ jobId: 'detached-native-job' }), 0)
  assert.equal(press({ state: 'armed' }), 0)
  for (const cleanup of cleanups) cleanup()
})
