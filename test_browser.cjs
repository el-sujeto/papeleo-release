// Offline tests. No browser, Docker daemon, downloads or real documents required.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const {spawnSync} = require('node:child_process')
const {classify, diagnostics, instrument, run, checkBoundary, checkSandbox, executableFor} = require('./browser.cjs')
const sentinel = 'SYNTH_ONLY_8137 ::warning::do-not-print /private/fixture'

test('only fixed error categories reach the log', t => {
  const output = []
  t.mock.method(console,'error',line=>output.push(line))
  t.mock.method(console,'log',line=>output.push(line))
  const log = diagnostics('chromium')
  log.stage('launch')
  log.fail(new Error('Failed to move to new namespace: Operation not permitted '+sentinel))
  assert.deepEqual(output,[
    'browser engine=chromium stage=launch',
    'browser engine=chromium stage=launch failure=namespace-denied'
  ])
  assert.throws(()=>diagnostics(sentinel))
  for (const [message,category] of [
    ['No usable sandbox!','sandbox-warning'],
    ['Chromium sandboxing failed!','sandbox-warning'],
    ['No usable sandbox! ... user namespaces with AppArmor','sandbox-warning'],
    ['Chromium sandboxing failed!\nFailed to move to new namespace: errno = Operation not permitted','namespace-denied'],
    ['No usable sandbox!\napparmor="DENIED" operation="userns_create"','apparmor-userns-denied'],
    ['No usable sandbox!\napparmor="DENIED" operation="open"','sandbox-warning'],
    ['pthread_create','thread-creation'],['EROFS','read-only-filesystem'],
    ['EACCES','permission'],['SIGBUS','unexpected-error'],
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

test('hash the Stable channel binary and the pinned WebKit executable',()=>{
  const pw = {chromium:{executablePath:()=>'/bundled/chromium'},webkit:{executablePath:()=>'/bundled/webkit'}}
  assert.equal(executableFor('chromium',pw),'/opt/google/chrome/chrome')
  assert.equal(executableFor('webkit',pw),'/bundled/webkit')
})

test('sandboxed Chrome Stable never retries a refused launch',async()=>{
  const calls = []
  const chromium = {async launch(options){calls.push(options); throw new Error('No usable sandbox!')}}
  const stages = []
  await assert.rejects(run('chromium',{stage:x=>stages.push(x)},{chromium}),/No usable sandbox/)
  assert.deepEqual(stages,['launch'])
  assert.deepEqual(calls,[{chromiumSandbox:true,channel:'chrome'}])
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

test('closure stays separate from timeout, nested errors and signal evidence', t=>{
  const output = []
  t.mock.method(console,'error',line=>output.push(line))
  t.mock.method(console,'log',()=>{})
  const closed = 'Target page, context or browser has been closed'
  const log = diagnostics('chromium')
  log.stage('launch')
  log.fail(new Error(closed,{cause:{stderr:'FATAL:zygote failed '+sentinel,signal:'SIGTRAP'}}))
  assert.deepEqual(output,[
    'browser engine=chromium stage=launch observation=browser-closed',
    'browser engine=chromium stage=launch observation=SIGTRAP',
    'browser engine=chromium stage=launch failure=zygote'
  ])
  for (const [cause,label] of [
    [{code:'EPERM'},'permission'],[{name:'TimeoutError'},'timeout'],
    [{message:'chrome_crashpad_handler: --database is required'},'crash-handler'],
    [{logs:['Failed to create profile directory']},'writable-directory'],
    [{signal:'SIGKILL'},'unexpected-error'],
    [{message:'Failed to move to new namespace'},'sandbox-warning']
  ]) assert.equal(classify(new Error(closed,{cause})),label)
  const cyclic = new Error(closed)
  cyclic.cause = cyclic
  assert.equal(classify(cyclic),'unexpected-error')
})

test('native service must be unprivileged, in the intended isolated namespace',()=>{
  const valid = {uid:62000,groups:[62000],net:'net:[25]',expected:'net:[25]',
    links:[{ifname:'lo'}],routes:[{dev:'lo',dst:'127.0.0.0/8'},{dev:'lo',dst:'::1'}],
    status:'NoNewPrivs: 1\nCapEff: 0000\nCapPrm: 0000\nCapBnd: 0000\nCapAmb: 0000'}
  checkBoundary(valid)
  for(const drift of [{uid:0},{groups:[62000,1000]},{net:'net:[26]'},
    {status:valid.status.replace('Bnd: 0000','Bnd: 1000')},
    {status:valid.status.replace('Privs: 1','Privs: 0')},
    {links:[{ifname:'lo'},{ifname:'eth0'}]},
    {routes:[{dev:'eth0',dst:'2001:db8::/32'}]},{routes:[{dev:'lo',dst:'default'}]},
    {routes:[{dev:'lo',dst:'192.0.2.0/24'}]}])
    assert.throws(()=>checkBoundary({...valid,...drift}))
})

test('allow multicast prefixes only as multicast routes on the sole loopback device',()=>{
  const base = {uid:62000,groups:[62000],net:'net:[25]',expected:'net:[25]',
    links:[{ifname:'lo'}],status:'NoNewPrivs: 1\nCapEff: 0\nCapPrm: 0\nCapBnd: 0\nCapAmb: 0'}
  const local = ['127.0.0.0/8','127.0.0.1','127.255.255.255','::1','::1/128']
    .map(dst=>({dev:'lo',dst}))
  for (const dst of ['224.0.0.0/4','ff00::/8']) {
    const route = {type:'multicast',dev:'lo',dst}
    checkBoundary({...base,routes:[...local,route]})
    for (const bad of [{dev:'eth0'},{type:'unicast'},{dst:'default'},{dst:'2001:db8::/32'}])
      assert.throws(()=>checkBoundary({...base,routes:[...local,{...route,...bad}]}))
  }
})

test('renderer evidence requires both namespace layers and seccomp',async()=>{
  const status = {'Layer 1 Sandbox':'Namespace','PID namespaces':'Yes',
    'Network namespaces':'Yes','Seccomp-BPF sandbox':'Yes'}
  function browser(values) {
    return {newPage:async()=>({
      goto:async url=>assert.equal(url,'chrome://sandbox/'),
      locator:()=>({first:()=>({waitFor:async()=>{}}),
        evaluateAll:async fn=>fn(Object.entries(values).map(pair=>({
          cells:pair.map(textContent=>({textContent}))}))) }),
      close:async()=>{}
    })}
  }
  await checkSandbox(browser(status))
  for(const key of Object.keys(status))
    await assert.rejects(checkSandbox(browser({...status,[key]:'No'})))
  await assert.rejects(checkSandbox(browser({})))
})

test('CLI refuses a missing namespace before Playwright can load',()=>{
  const child = spawnSync(process.execPath,['browser.cjs','chromium'],
    {cwd:__dirname,encoding:'utf8',env:{PATH:'/nonexistent'}})
  assert.ifError(child.error)
  assert.equal(child.status,1)
  assert.match(child.stderr,/^browser engine=chromium stage=native-boundary failure=[a-z-]+\n$/)
  assert.ok(!child.stdout.includes('passed'))
})

test('native execution preserves both engines, isolation and existing gates',()=>{
  const script = fs.readFileSync(__dirname+'/native-browser.sh','utf8')
  const pkg = fs.readFileSync(__dirname+'/package.sh','utf8')
  assert.match(script,/for engine in chromium webkit; do/)
  assert.match(script,/NetworkNamespacePath=\/proc\/\$pid\/ns\/net/)
  assert.match(script,/docker create --network none "\$PW" true/)
  assert.match(script,/install-deps chromium webkit/)
  assert.ok(script.includes('browser runner-image=$ImageVersion'))
  assert.ok(script.includes('dpkg-query') && script.includes('google-chrome-stable'))
  assert.ok(script.includes('browser chrome-stable-package=$chrome_package'))
  for(const value of ['DynamicUser=yes','NoNewPrivileges=yes','CapabilityBoundingSet=',
    'TemporaryFileSystem=\/run:ro','ProtectHome=tmpfs','BindReadOnlyPaths=','env -i'])
    assert.ok(script.includes(value))
  assert.match(pkg,/--name isolated-web --network none[^]*check-release[^]*native-browser.sh[^]*rollback.sh[^]*verify.py/)
  assert.doesNotMatch(script+pkg,/--privileged|seccomp=unconfined|--ipc=host|--cap-add|--no-sandbox/)
})
