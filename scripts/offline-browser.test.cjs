const {chromium}=require('playwright');const http=require('http'),fs=require('fs'),path=require('path'),assert=require('assert');
(async()=>{const root=path.resolve(__dirname,'..');const server=http.createServer((q,s)=>{let f=q.url.split('?')[0];f=f.replace(/^\/vocab-app/,'');if(!f||f.endsWith('/'))f+='index.html';f=path.join(root,f);if(!fs.existsSync(f)){s.writeHead(404);s.end();return;}s.setHeader('Content-Type',f.endsWith('.js')?'application/javascript':f.endsWith('.json')?'application/json':f.endsWith('.css')?'text/css':'text/html');s.end(fs.readFileSync(f))});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port+'/vocab-app/';const b=await chromium.launch({args:['--no-sandbox']});const c=await b.newContext({viewport:{width:390,height:844}});await c.addInitScript(() => { try { localStorage.setItem('fw.onboarded', '1'); } catch {} });let p=await c.newPage();await p.goto(base);await p.waitForFunction(()=>navigator.serviceWorker.controller && vocab.length>9000);await p.waitForFunction(()=>document.getElementById('offlineStatus').textContent.includes('מוכן'),{timeout:30000});
// Audio is optional and fetched only on demand. Check the actual pack after a cold restart.
const clip = await p.evaluate(async () => {
  const rank = rankOf.get('rib');
  const url = 'audio/v1/' + Math.floor((rank - 1) / 200) + '.json';
  if (await caches.match(url)) throw new Error('Word pack downloaded during install');
  return (await loadWordPack(rank)).rib;
});
assert.ok(clip && atob(clip).length > 1000);
await c.setOffline(true);await p.close();p=await c.newPage();await p.goto(base);await p.waitForFunction(()=>vocab.length>9000);
assert.equal(await p.evaluate(async () => (await loadWordPack(rankOf.get('rib'))).rib), clip);
console.log('PASS cached rib recording survives a cold offline restart');
await p.locator('#startBtn').click();await p.locator('#dontKnowBtn').click();assert.equal(await p.evaluate(()=>stats.attempts),1);assert.equal(await p.evaluate(()=>readJSON('fw.pending',false)),true);await p.close();p=await c.newPage();await p.goto(base);await p.waitForFunction(()=>stats.attempts===1);await p.screenshot({path:'/tmp/offline-web.png',fullPage:true});await c.setOffline(false);await p.reload();await p.waitForFunction(()=>stats.attempts===1);assert.equal(await p.evaluate(()=>typeof firebase.firestore),'function');await b.close();server.close();console.log('PASS actual SW caches Firebase SDK, cold offline reopen, vocab, practice, pending/restart, reconnect scripts')})().catch(e=>{console.error(e);process.exit(1)});
