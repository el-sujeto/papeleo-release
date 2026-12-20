// Offline tests. No browser, Docker daemon, downloads or real documents required.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const {spawnSync} = require('node:child_process')
const {classify, diagnostics, instrument, run} = require('./browser.cjs')
const sentinel = 'SYNTH_ONLY_8137 ::warning::do-not-print /private/fixture'

test('only fixed error categories reach the log', t => {
  const output = []
  t.mock.method(console,'error',line=>output.push(line))
  t.mock.method(console,'log',line=>output.push(line))
  const log = diagnostics('chromium')
  log.stage('launch')
  log.fail(new Error('Failed to move to new namespace: '+sentinel))
  assert.deepEqual(output,[
    'browser engine=chromium stage=launch',
    'browser engine=chromium stage=launch failure=sandbox-or-namespace'
  ])
  assert.throws(()=>diagnostics(sentinel))
  for (const [message,category] of [
    ['No usable sandbox!','sandbox-or-namespace'],
    ['Chromium sandboxing failed!','sandbox-or-namespace'],
    ['pthread_create','thread-creation'],['EROFS','read-only-filesystem'],
    ['EACCES','permission'],['SIGBUS','memory-or-space'],
    ['Executable doesn\'t exist','browser-installation'],
    ['Timeout 15000ms exceeded','timeout'],['ZIP names','split-zip-names'],
    ['page identity','split-identity'],['','unexpected-error']
  ]) assert.equal(classify(new Error(message+' '+sentinel)),category)
  assert.equal(classify(new assert.AssertionError({actual:sentinel,expected:1})),'assertion')
})

test('instrumentation observes blocked requests before native delivery',async()=>{
  const context = vm.createContext({
    URL, location:new URL('http://127.0.0.1:8080/'), Request:class {},
    XMLHttpRequest:class {open(){}}, Navigator:class {sendBeacon(){return false}},
    fetch:async()=>{throw new Error('blocked')},document:{addEventListener(){}}
  })
  vm.runInContext('globalThis.window=globalThis; ('+instrument.toString()+')()',context)
  await vm.runInContext(`Promise.allSettled([
    fetch('/reader.js'), fetch('https://probe.invalid/'), fetch('/?x=1'),
    fetch('/',{method:'POST',body:'synthetic'})
  ])`,context)
  vm.runInContext("new Navigator().sendBeacon('/'); new XMLHttpRequest().open('POST','/')",context)
  assert.deepEqual([...context.attempts],['fetch','fetch','fetch','beacon','xhr'])
})

test('sandboxed Chromium never retries a refused launch',async()=>{
  const calls = []
  const chromium = {async launch(options){calls.push(options); throw new Error('No usable sandbox!')}}
  const stages = []
  await assert.rejects(run('chromium',{stage:x=>stages.push(x)},{chromium}),/No usable sandbox/)
  assert.deepEqual(stages,['launch'])
  assert.deepEqual(calls,[{chromiumSandbox:true,channel:'chromium'}])
})

test('control failure survives a second error during close',async()=>{
  const events = []
  const page = {
    async goto(){}, async evaluate(){},
    async waitForFunction(){throw new Error('Timeout 30000ms exceeded')}
  }
  const browser = {
    async newContext(){return {
      async addInitScript(){}, async newPage(){return page}, async route(){}, on(){}
    }},
    async close(){throw new Error(sentinel)}
  }
  const log = {stage:x=>events.push(x),issue:x=>events.push(x)}
  const webkit = {async launch(){return browser}}
  await assert.rejects(run('webkit',log,{webkit}),/Timeout/)
  assert.deepEqual(events.slice(-2),['control-csp','cleanup-failed'])
  assert.ok(!events.includes('passed'))
})

test('CLI reports sanitized failure and exits nonzero',()=>{
  const child = spawnSync(process.execPath,['-e',`
    const Module = require('node:module')
    const original = Module._load
    Module._load = function(id,...args) {
      if(id==='playwright-core') return {chromium:{launch:async()=>{throw new Error('EPERM ${sentinel}')}}}
      return original.call(this,id,...args)
    }
    process.argv = [process.execPath,require.resolve('./browser.cjs'),'chromium']
    Module.runMain()
  `],{cwd:__dirname,encoding:'utf8',env:{}})
  assert.equal(child.status,1)
  assert.equal(child.stderr.trim(),'browser engine=chromium stage=launch failure=permission')
  assert.ok(!child.stdout.includes('passed'))
})

test('browser isolation and profile scope remain explicit',()=>{
  const script = fs.readFileSync(__dirname+'/package.sh','utf8')
  assert.match(script,/for engine in chromium webkit; do/)
  assert.match(script,/if \[\[ "\$engine" == chromium \]\]; then\s+profile=\(--security-opt "seccomp=/)
  assert.match(script,/cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849  playwright-seccomp.json/)
  assert.match(script,/--network container:isolated-web --read-only --user pwuser/)
  assert.match(script,/--cap-drop ALL --security-opt no-new-privileges "\$\{profile\[@\]\}"/)
  assert.doesNotMatch(script,/--privileged|seccomp=unconfined|--ipc=host|--cap-add/)
})
