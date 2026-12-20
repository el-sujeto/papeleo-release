const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const base = 'http://127.0.0.1:8080'
const marker = 'SYNTH_ONLY_8137'

// Log fixed categories only. Never print raw errors, URLs, request data or stacks.
function evidence(error) {
  // Bound cause traversal, including cycles. Raw diagnostics stay in memory.
  const text = []
  for (let e = error, depth = 0; e && depth < 6; e = e.cause, depth++) {
    for (const value of [e.name,e.code,e.message,e.signal,e.stderr,...(Array.isArray(e.logs) ? e.logs.slice(-16) : [])])
      if (typeof value === 'string') text.push(value.slice(0,65536))
  }
  return text.join('\n')
}

function observations(message) {
  const result = []
  if (/Target .* closed|browser has been closed|page crashed/i.test(message)) result.push('browser-closed')
  for (const signal of ['SIGTRAP','SIGSYS','SIGABRT','SIGKILL','SIGSEGV','SIGBUS','SIGILL','SIGTERM'])
    if (new RegExp('\\b'+signal+'\\b').test(message)) result.push(signal)
  return result
}

function classify(error) {
  const message = evidence(error)
  if (error?.code === 'ERR_ASSERTION') return 'assertion'
  if (error?.code === 'MODULE_NOT_FOUND') return 'module-unavailable'
  if (/apparmor="DENIED".*operation="userns_create"/i.test(message))
    return 'apparmor-userns-denied'
  if (/(?:failed to move to new namespace|userns_create|user namespace creation).*(?:operation not permitted|permission denied|EPERM|EACCES)/i.test(message))
    return 'namespace-denied'
  if (/no usable sandbox|sandboxing failed|failed to move to new namespace|user namespaces/i.test(message))
    return 'sandbox-warning'
  if (/pthread_create|thread constructor failed/i.test(message)) return 'thread-creation'
  if (/executable doesn.t exist|missing dependencies|shared libraries/i.test(message))
    return 'browser-installation'
  if (/EROFS|read-only file system/i.test(message)) return 'read-only-filesystem'
  if (/ENOSPC|out of memory/i.test(message)) return 'memory-or-space'
  if (/crashpad.*(required|failed|error)|fatal.*crashpad/i.test(message)) return 'crash-handler'
  if (/failed to create .*director|cannot create .*director|user data directory.*(failed|writable)/i.test(message))
    return 'writable-directory'
  if (/EACCES|EPERM|permission denied|operation not permitted/i.test(message)) return 'permission'
  if (/fatal.*zygote|zygote.*(fatal|failed)/i.test(message)) return 'zygote'
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED/i.test(message)) return 'connection-refused'
  if (/TimeoutError|timeout .*exceeded/i.test(message)) return 'timeout'
  if (/ZIP names/.test(message)) return 'split-zip-names'
  if (/source title|page identity/.test(message)) return 'split-identity'
  if (/Error: fixture(\n|$)/.test(message)) return 'split-fixture'
  if (/worker/i.test(message) && !/Target .* closed/i.test(message)) return 'worker'
  if (/download/i.test(message) && !/Target .* closed/i.test(message)) return 'download'
  if (error?.name === 'TypeError') return 'type-error'
  return 'unexpected-error'
}

function diagnostics(engine) {
  if (!['chromium','webkit'].includes(engine)) throw new Error('Unsupported engine')
  let current = 'bootstrap'
  const prefix = 'browser engine=' + engine
  return {
    stage(name) {
      // Only code-owned labels may be supplied here.
      current = name
      console.log(prefix + ' stage=' + current)
    },
    fail(error) {
      for (const label of observations(evidence(error)))
        console.error(prefix + ' stage=' + current + ' observation=' + label)
      console.error(prefix + ' stage=' + current + ' failure=' + classify(error))
    },
    issue(label) {
      console.error(prefix + ' stage=' + current + ' observation=' + label)
    },
  }
}

// Observe the call before native CSP enforcement or Playwright routing.
// Record categories only. No raw document values are logged.
function instrument() {
  window.attempts = []
  window.violations = 0
  document.addEventListener('securitypolicyviolation',()=>window.violations++)
  function record(kind, url, method, body) {
    const u = new URL(url,location.href)
    if(u.origin !== location.origin || u.search || u.hash || method !== 'GET' || body)
      window.attempts.push(kind)
  }
  const nativeFetch = window.fetch
  window.fetch = function(input, init) {
    record('fetch',input instanceof Request ? input.url : input,
      init?.method || input?.method || 'GET',init?.body || input?.body)
    return nativeFetch.apply(this, arguments)
  }
  const open = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function(method,url) {
    record('xhr',url,method)
    return open.apply(this,arguments)
  }
  const beacon = Navigator.prototype.sendBeacon
  Navigator.prototype.sendBeacon = function() {
    window.attempts.push('beacon')
    return beacon.apply(this,arguments)
  }
  for(const name of ['WebSocket','EventSource','RTCPeerConnection']) {
    if(window[name]) window[name] = new Proxy(window[name],{construct(target,args){
      window.attempts.push(name)
      return Reflect.construct(target,args)
    }})
  }
}

async function controls(b, stage) {
  stage('control-context')
  const c = await b.newContext({serviceWorkers:'block'})
  await c.addInitScript(instrument)
  let blocked = 0, delivered = 0, missing = 0
  const p = await c.newPage()
  await c.route('**/*', r=>{
    const req = r.request()
    const url = new URL(req.url())
    if(url.origin!==base || url.search || req.method()!=='GET') {
      blocked++
      return r.abort()
    }
    if(url.pathname==='/reader.worker.js') {
      missing++
      return r.abort()
    }
    return r.continue()
  })
  c.on('response',r=>{
    const u = new URL(r.url())
    if(u.origin!==base || u.search || r.request().method()!=='GET') delivered++
  })
  stage('control-navigation')
  await p.goto(base+'/')
  stage('control-attempts')
  await p.evaluate(async mark=>{
    await Promise.allSettled([
      fetch('https://probe.invalid/'+mark),
      fetch('/?probe='+mark),fetch('/',{method:'POST',body:mark})
    ])
    navigator.sendBeacon('/beacon',mark)
  },marker)
  stage('control-csp')
  await p.waitForFunction(()=>window.violations>0)
  stage('control-instrumentation')
  // Attempts are recorded synchronously even if the beacon is queued.
  assert.deepEqual(await p.evaluate(()=>window.attempts),['fetch','fetch','fetch','beacon'])
  stage('control-interception')
  assert.ok(blocked>=2)
  stage('control-worker-block')
  const failed = await p.evaluate(async()=>{
    try {
      const fixture = await sample(['Forest'])
      const doc = await reader(new Blob([await fixture.save()]))
      await doc.destroy()
      return false
    } catch { return true }
  })
  assert.ok(missing>0)
  stage('control-worker-rejection')
  assert.ok(failed)
  stage('control-no-delivery')
  await c.close()
  assert.equal(delivered,0)
}

function checkBoundary({uid, groups, status, net, expected, links, routes}) {
  assert.ok(uid > 0 && groups.length > 0 && groups.every(id=>id===uid))
  assert.match(status,/^NoNewPrivs:\s+1$/m)
  for (const cap of ['Eff','Prm','Bnd','Amb'])
    assert.match(status,new RegExp('^Cap'+cap+':\\s+0+$','m'))
  assert.match(expected,/^net:\[\d+\]$/)
  assert.equal(net,expected)
  assert.deepEqual(links.map(x=>x.ifname),['lo'])
  assert.ok(routes.every(r=>r.dev==='lo' && (
    /^(127\.|::1(?:\/128)?$)/.test(r.dst) ||
    (r.type==='multicast' && ['224.0.0.0/4','ff00::/8'].includes(r.dst))
  )))
}

async function preflight(expected,stage) {
  const {execFileSync} = require('node:child_process')
  const ip = (...args)=>JSON.parse(execFileSync('ip',['-j',...args],{stdio:['ignore','pipe','pipe']}))
  checkBoundary({
    uid:process.getuid(),groups:process.getgroups(),
    status:await fs.readFile('/proc/self/status','utf8'),
    net:await fs.readlink('/proc/self/ns/net'),expected,
    links:ip('link','show'),
    routes:['-4','-6'].flatMap(f=>ip(f,'route','show','table','all'))
  })
  stage('credential-boundary')
  assert.ok(!Object.keys(process.env).some(k=>/proxy|token|^GITHUB_|^RUNNER_/i.test(k)))
  for (const path of ['/home/runner','/run/docker.sock','/var/run/docker.sock','/run/dbus/system_bus_socket',
                       '/run/systemd/resolve/io.systemd.Resolve','/run/systemd/private'])
    await assert.rejects(fs.stat(path),{code:'ENOENT'})
  await assert.rejects(fs.access(__dirname,fs.constants.W_OK),error=>
    ['EROFS','EACCES'].includes(error.code))
  stage('loopback-health')
  const response = await fetch(base+'/healthz',{redirect:'error',signal:AbortSignal.timeout(5000)})
  assert.equal(response.status,200)
  assert.equal(await response.text(),'ok\n')
}

async function checkSandbox(browser) {
  const page = await browser.newPage()
  await page.goto('chrome://sandbox/',{waitUntil:'domcontentloaded',timeout:15000})
  const rows = page.locator('#sandbox-status tr')
  await rows.first().waitFor({state:'attached',timeout:10000})
  const status = await rows.evaluateAll(items=>Object.fromEntries(
    items.map(row=>Array.from(row.cells,cell=>cell.textContent.trim()))))
  assert.equal(status['Layer 1 Sandbox'],'Namespace')
  for (const key of ['PID namespaces','Network namespaces','Seccomp-BPF sandbox'])
    assert.equal(status[key],'Yes')
  await page.close()
}

function executableFor(engine, pw) {
  // Playwright's executablePath() always selects the default bundled browser.
  return engine === 'chromium' ? '/opt/google/chrome/chrome' : pw[engine].executablePath()
}

async function run(engine, log, pw) {
  const {stage, issue} = log
  stage('launch')
  const b = await pw[engine].launch(engine === 'chromium' ? {chromiumSandbox:true,channel:'chrome'} : {})
  let completed = false
  try {
    if (engine === 'chromium') {
      stage('renderer-sandbox')
      await checkSandbox(b)
      console.log('browser engine=chromium renderer=namespace seccomp=active')
    }
    await controls(b, stage)
    stage('functional-context')
    const c = await b.newContext({acceptDownloads:true, serviceWorkers:'block'})
    stage('asset-allowlist')
    const allow = new Set((await fs.readFile(__dirname+'/expected','utf8')).trim().split('\n').map(x=>'/'+x))
    allow.add('/')
    const seen = new Set(), failures = new Set(), pending = []
    function report(label) {
      if (!failures.has(label)) issue(label)
      failures.add(label)
    }
    function check(req) {
      const u = new URL(req.url())
      if (['blob:','data:'].includes(u.protocol)) return true
      return u.origin===base && !u.username && !u.password && !u.search && !u.hash &&
        allow.has(u.pathname) && req.method()==='GET' && req.postDataBuffer()===null
    }
    c.on('request', r=>{
      if (!check(r) || r.url().includes(marker)) report('request')
      seen.add(new URL(r.url()).pathname)
      pending.push(r.allHeaders().then(h=>{
        if (JSON.stringify(h).includes(marker) || h.cookie) report('header')
      }).catch(()=>report('headers-unavailable')))
    })
    await c.route('**/*',r=>check(r.request()) ? r.continue() : r.abort())
    c.on('response', r=>{if(r.status()>=400) report('http')})
    c.on('page', p=>{
      p.on('websocket',()=>report('socket'))
      p.on('pageerror',()=>report('script'))
      p.on('console',m=>{if(m.type()==='error'||m.text().includes(marker)) report('console')})
    })
    await c.addInitScript(instrument)
    const p = await c.newPage()
    p.setDefaultTimeout(15000)
    const workers = []
    p.on('worker',w=>workers.push(w.url()))
    stage('app-navigation')
    await p.goto(base+'/')
    const open = name=>p.locator('#grid').getByText(name,{exact:true}).click()
    const close = async ()=>{
      await p.click('#close')
      await p.waitForFunction(()=>!document.querySelector('dialog').open &&
        document.querySelector('#pick').onchange===null)
    }
    const download = async operation=>{
      stage(operation+'-process')
      await p.click('#go')
      const link = p.locator('#output a[download]')
      await link.waitFor({state:'visible'})
      stage(operation+'-download')
      const [d] = await Promise.all([p.waitForEvent('download'),link.click()])
      assert.equal(await d.failure(),null)
      return fs.readFile(await d.path())
    }
    stage('synthetic-input')
    const input = Buffer.from(await p.evaluate(async mark=>{
      const doc = await sample(['Coast','Forest','Desert'])
      doc.getPages().forEach((pg,i)=>pg.setWidth(403+i))
      doc.setTitle(mark)
      doc.getPage(0).drawText(mark,{x:20,y:80,size:10})
      return Array.from(await doc.save())
    },marker))
    const select = ()=>p.setInputFiles('#pick',{name:marker+'.pdf',mimeType:'application/pdf',buffer:input})
    stage('cancel')
    await open('Split PDF')
    await select()
    await close()
    stage('text-select')
    await open('Extract text')
    await select()
    const text = await download('text')
    stage('text-content')
    assert.ok(text.toString().includes(marker))
    await close()
    stage('rotate-reorder')
    const ordered = await p.evaluate(async bytes=>{
      const src = new File([new Uint8Array(bytes)],'synthetic.pdf')
      const rot = await produce('rotate',[src],[],'270')
      const out = await produce('order',[rot],[2,0])
      return Array.from(new Uint8Array(await out.arrayBuffer()))
    },Array.from(input))
    stage('split-select')
    await open('Split PDF')
    await p.setInputFiles('#pick',{name:marker+'.pdf',mimeType:'application/pdf',buffer:Buffer.from(ordered)})
    const zip = await download('split')
    stage('split-render')
    const result = await p.evaluate(async ({zip,src,original})=>{
      const files = fflate.unzipSync(new Uint8Array(zip))
      const names = ['page-0001.pdf','page-0002.pdf']
      if(JSON.stringify(Object.keys(files))!==JSON.stringify(names)) throw Error('ZIP names')
      async function pixels(bytes,n) {
        const d = await reader(new Blob([bytes]))
        try { return (await draw(await d.getPage(n),72)).toDataURL() }
        finally { await d.destroy() }
      }
      const expected = await Promise.all([1,2].map(n=>pixels(new Uint8Array(src),n)))
      if(expected[0]===expected[1]) throw Error('fixture')
      const originalDoc = await reader(new Blob([new Uint8Array(original)]))
      const orderedDoc = await reader(new Blob([new Uint8Array(src)]))
      try {
        for(const [i,n,title] of [[0,3,'Desert'],[1,1,'Coast']]) {
          const pg = await originalDoc.getPage(n)
          const txt = (await pg.getTextContent()).items.map(x=>x.str).join(' ')
          if(!txt.includes(title)) throw Error('source title')
          const orderedPage = await orderedDoc.getPage(i+1)
          const actual = (await orderedPage.getTextContent()).items.map(x=>x.str).join(' ')
          if(txt!==actual) throw Error('page identity')
        }
      } finally { await originalDoc.destroy(); await orderedDoc.destroy() }
      async function verify(parts, geometry=true) {
        for(let i=0;i<2;i++) {
          const d = await PDFLib.PDFDocument.load(parts[i])
          if(d.getPageCount()!==1) return false
          const pg = d.getPage(0)
          if((geometry && pg.getWidth()!==[405,403][i]) || pg.getRotation().angle!==270 ||
             await pixels(parts[i],1)!==expected[i]) return false
        }
        return true
      }
      const [a,b] = names.map(k=>files[k])
      return [await verify([a,b]),await verify([a,a]),await verify([b,b]),await verify([b,a]),
              await verify([a,a],false),await verify([b,a],false)]
    },{zip:Array.from(zip),src:ordered,original:Array.from(input)})
    stage('split-oracle')
    assert.equal(result[0],true)
    stage('split-negative-controls')
    assert.deepEqual(result.slice(1),[false,false,false,false,false])
    stage('worker-evidence')
    assert.ok(seen.has('/reader.worker.js'))
    stage('worker-event')
    assert.ok(workers.some(x=>x.endsWith('/reader.worker.js')))
    await close()
    stage('forms-select')
    await open('Fill PDF forms')
    await p.click('#example')
    await p.locator('#fields input').first().fill(marker)
    const filled = await download('forms')
    stage('forms-content')
    assert.equal(await p.evaluate(async bytes=>
      (await PDFLib.PDFDocument.load(new Uint8Array(bytes))).getForm().getTextField('Traveler').getText(),
      Array.from(filled)),marker)
    await close()
    stage('watermark-preview')
    await open('Watermark PDF')
    await select()
    await p.locator('#settings input[name=label]').fill(marker)
    await p.waitForSelector('#settings img[src^="data:image/png"]')
    await close()
    stage('merge-select')
    await open('Merge PDF')
    await p.click('#example')
    const merged = await download('merge')
    stage('merge-content')
    assert.equal(await p.evaluate(async bytes=>
      (await PDFLib.PDFDocument.load(new Uint8Array(bytes))).getPageCount(),
      Array.from(merged)),5)
    await close()
    stage('png-select')
    await open('PDF to PNG')
    await select()
    const png = await download('png')
    stage('png-content')
    assert.ok(await p.evaluate(bytes=>{
      const entries = Object.values(fflate.unzipSync(new Uint8Array(bytes)))
      return entries.length===3 && entries.every(x=>x.slice(0,8).join(',')==='137,80,78,71,13,10,26,10')
    },Array.from(png)))
    await close()
    for(const kind of ['malformed','locked','oversize']) {
      stage('reject-'+kind)
      await open('Organize PDF')
      await p.evaluate(async kind=>{
        let bytes = new Uint8Array([0])
        if(kind==='oversize') bytes = new Uint8Array(90*1024*1024+1)
        if(kind==='locked') {
          const doc = await sample(['Lake'])
          // Synthetic encryption marker exercises the refusal path without a password.
          doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({Filter:'Standard'}))
          bytes = await doc.save({useObjectStreams:false})
        }
        const dt = new DataTransfer()
        dt.items.add(new File([bytes],'fixture.pdf',{type:'application/pdf'}))
        const input = document.querySelector('#pick')
        input.files = dt.files
        input.dispatchEvent(new Event('change'))
      },kind)
      await p.waitForFunction(()=>document.querySelector('[role=status]').textContent.length>0)
      const msg = await p.textContent('[role=status]')
      assert.match(msg,kind==='locked' ? /Unlock/ : kind==='oversize' ? /90 MB/ : /Could not process/)
      assert.ok(await p.isDisabled('#go'))
      await close()
    }
    stage('privacy-before-reload')
    await p.waitForTimeout(1000)
    assert.deepEqual(await p.evaluate(()=>window.attempts),[])
    assert.deepEqual(await p.evaluate(async()=>[
      window.violations,localStorage.length,sessionStorage.length,
      (await indexedDB.databases()).length,(await caches.keys()).length
    ]),[0,0,0,0,0])
    assert.deepEqual(await c.cookies(),[])
    stage('privacy-after-reload')
    await p.reload()
    assert.deepEqual(await p.evaluate(async()=>[
      localStorage.length,sessionStorage.length,(await indexedDB.databases()).length,
      (await caches.keys()).length,document.body.innerText.includes('SYNTH_ONLY_8137')
    ]),[0,0,0,0,false])
    assert.deepEqual(await p.evaluate(()=>[window.attempts.length,window.violations]),[0,0])
    stage('request-audit')
    await c.close()
    await Promise.all(pending)
    assert.equal(failures.size,0)
    stage('executable-hash')
    const path = executableFor(engine, pw)
    const hash = require('node:crypto').createHash('sha256')
    for await(const chunk of require('node:fs').createReadStream(path)) hash.update(chunk)
    const version = b.version()
    assert.match(version,/^[0-9]+(?:[.][0-9]+){1,4}$/)
    console.log(engine === 'chromium' ? 'chrome '+path : engine,version,hash.digest('hex'))
    completed = true
  } finally {
    if (completed) stage('browser-close')
    try { await b.close() } catch (error) {
      if (completed) throw error
      issue('cleanup-failed')
    }
  }
  stage('passed')
}

async function main(engine,log) {
  log.stage('native-boundary')
  await preflight(process.argv[3],log.stage)
  log.stage('load-playwright')
  await run(engine,log,require('playwright-core'))
}

if (require.main === module) {
  const engine = process.argv[2]
  if (!['chromium','webkit'].includes(engine)) {
    console.error('browser stage=bootstrap failure=invalid-engine')
    process.exitCode = 1
  } else {
    const log = diagnostics(engine)
    const fatal = error => {
      log.fail(error)
      process.exit(1)
    }
    process.once('uncaughtException',fatal)
    process.once('unhandledRejection',fatal)
    main(engine,log).catch(error=>{
      log.fail(error)
      process.exitCode = 1
    })
  }
}
module.exports = {classify, diagnostics, instrument, run, checkBoundary, checkSandbox, executableFor}
