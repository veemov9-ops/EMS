/* =========================================================
   Empties Management System – front end
   Pages: Overview, Pack & dispatch, Gate, Challans, Washing,
          MIS report, Setup, Users
   Story: Received → Washing → Pack & dispatch → Gate → MIS / Overview
   Data: stored on the server (server/server.py, SQLite). See README.md.
   ========================================================= */

/* ---------- 1. Master data (starting data) ---------- */
const COLOURS={Green:'#2e8b3a',White:'#ffffff',Orange:'#f59a1b',Blue:'#2f6fd1',Grey:'#9aa0a6',Yellow:'#f2cf1d',Black:'#1c1d1f',Purple:'#b21fc4'};

function startingData(){
  return {
    types:[],      // empties: {id, name, cat:'Bin'|'Pallet'|'Tray'|'Other'} + for trays: colour, trayNo
    suppliers:[],  // {id, name}
    req:{},        // req[supplierId][emptyId] = daily requirement
    users:[],
    challans:[], receipts:[], washing:[], nextChallan:1001, nextReceipt:1, nextBatch:1
  };
}

/* ---------- 2. Talking to the server ---------- */
// All data lives on the server (SQLite). S is this browser's copy, reloaded on every page change.
let S=startingData();
let ME=null; // logged-in user
async function api(method,path,body){
  let r;
  try{r=await fetch(path,{method,credentials:'same-origin',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined})}
  catch(e){throw new Error('Cannot reach the server. Check the network.')}
  let data={};try{data=await r.json()}catch(e){}
  if(r.status===401&&path!=='/api/login'&&ME)showLogin('Your session ended. Please sign in again.');
  if(!r.ok)throw new Error(data.error||('Server error '+r.status));
  return data;
}
async function refresh(){S=await api('GET','/api/state');if(S.today)TODAY=S.today}
// Send a change to the server, reload data, then run after(). Errors are shown as a toast.
async function act(method,path,body,after){
  try{const res=await api(method,path,body);await refresh();if(after)after(res);return res}
  catch(e){toast(e.message);return null}
}

/* ---------- 3. Small helpers ---------- */
const $=s=>document.querySelector(s);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const pad=n=>String(n).padStart(2,'0');
const iso=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());
let TODAY=iso(new Date()); // replaced by the server's date after sign-in
const daysAgo=n=>{const d=new Date();d.setDate(d.getDate()-n);return iso(d)};
const fmt=s=>new Date(s+'T00:00').toLocaleDateString('en-GB',{day:'2-digit',month:'short'});
const nf=n=>Number(n||0).toLocaleString('en-IN');
const total=o=>Object.values(o||{}).reduce((a,b)=>a+(+b||0),0);
const supName=id=>(S.suppliers.find(s=>s.id===id)||{name:id}).name;
const typ=id=>S.types.find(t=>t.id===id)||{id,name:id};
const swatch=c=>c?`<span class="sw" style="background:${COLOURS[c]||'#ddd'}"></span>`:'';
const label=id=>{const t=typ(id);return (isTray(t)?swatch(t.colour):'')+esc(t.name)};
const isOut=c=>c.status==='out';
const CATS=[['Bin','Bins'],['Pallet','Pallets'],['Tray','Trays'],['Other','Others']];
const catOf=t=>t.cat||'Other';
const isTray=t=>catOf(t)==='Tray';
const noSup='<div class="empty">No suppliers yet. Add them in Empties &amp; suppliers.</div>';
const can=action=>ME.role==='Admin'||(ME.role==='Store'&&action==='work');
function toast(m){const t=$('#toast');t.textContent=m;t.classList.add('show');clearTimeout(t._t);t._t=setTimeout(()=>t.classList.remove('show'),2200)}

function dailyReq(supId){return total(S.req[supId])}
function sentOn(supId,date){return S.challans.filter(c=>isOut(c)&&c.sup===supId&&c.date===date).reduce((a,c)=>a+total(c.items),0)}
function backlog(supId){ // required minus sent, from the first dispatch day until today
  const out=S.challans.filter(c=>isOut(c)&&c.sup===supId).map(c=>c.date).sort();if(!out.length)return 0;
  let b=0;const d=new Date(out[0]+'T00:00');
  while(iso(d)<=TODAY){b+=dailyReq(supId)-sentOn(supId,iso(d));d.setDate(d.getDate()+1)}
  return Math.max(0,b);
}

/* ---------- 4. Scanning ---------- */
// A handheld scanner "types" the code and presses Enter, so a text box is all we need.
// Accepted codes: tray number, empty name, internal id, or a challan number (DC-1001).
function findCode(raw){
  const r=String(raw||'').trim().toUpperCase();if(!r)return null;
  if(/^DC-?\d+$/.test(r))return {challan:'DC-'+r.replace(/\D/g,'')};
  const one=S.types.find(t=>t.id.toUpperCase()===r||t.name.toUpperCase()===r);if(one)return {type:one};
  const byNo=S.types.filter(t=>t.trayNo&&t.trayNo.toUpperCase()===r);
  if(byNo.length===1)return {type:byNo[0]};
  if(byNo.length>1)return {choose:byNo};
  return null;
}
let audio;
function beep(ok){try{audio=audio||new AudioContext();const o=audio.createOscillator(),g=audio.createGain();o.frequency.value=ok?1500:280;g.gain.value=.04;o.connect(g);g.connect(audio.destination);o.start();o.stop(audio.currentTime+(ok?.07:.2))}catch(e){}}

function scanBox(id,placeholder,withCamera){
  return `<div class="scan" id="${id}Box"><input id="${id}" placeholder="${placeholder}" autocomplete="off">${withCamera?`<button class="btn sm" id="${id}Cam" type="button">Use camera</button>`:''}</div>
  <div class="scan-msg" id="${id}Msg">Scan a label, or type the code and press Enter.</div>`;
}
// handler(code) returns {ok:true/false, msg:'...'}
function connectScan(id,handler){
  const input=$('#'+id),box=$('#'+id+'Box'),msg=$('#'+id+'Msg');
  const run=code=>{
    const res=handler(code)||{};
    beep(res.ok);box.classList.remove('ok','bad');void box.offsetWidth;box.classList.add(res.ok?'ok':'bad');
    setTimeout(()=>box.classList.remove('ok','bad'),700);
    if(res.msg)msg.innerHTML=res.msg;
    return res.ok;
  };
  input.addEventListener('keydown',e=>{if(e.key==='Enter'){const v=input.value;input.value='';if(v.trim())run(v)}});
  const cam=$('#'+id+'Cam');if(cam)cam.onclick=()=>openCamera(run);
  setTimeout(()=>input.focus(),30);
}

// Camera scanning (laptop / phone camera), uses the jsQR library
let camera=null;
function stopCamera(){if(camera){camera.stop=true;camera.stream.getTracks().forEach(t=>t.stop());camera=null}}
async function openCamera(run){
  modal('Scan with camera',`<div class="cam"><video id="camV" playsinline muted></video><canvas id="camC" class="hidden"></canvas><p id="camMsg">Starting camera…</p></div>`,`<button class="btn primary" onclick="closeModal()">Done</button>`);
  try{
    const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}});
    camera={stream,stop:false,last:'',lastSeen:0};
    const v=$('#camV'),c=$('#camC'),ctx=c.getContext('2d',{willReadFrequently:true});
    v.srcObject=stream;await v.play();
    $('#camMsg').textContent='Hold a label in front of the camera.';
    const loop=()=>{
      if(!camera||camera.stop)return;
      if(v.videoWidth){
        c.width=v.videoWidth;c.height=v.videoHeight;ctx.drawImage(v,0,0);
        const qr=jsQR(ctx.getImageData(0,0,c.width,c.height).data,c.width,c.height);
        if(qr&&qr.data){
          const now=Date.now(),same=qr.data===camera.last&&now-camera.lastSeen<1000; // count again only after label leaves the view
          camera.lastSeen=now;
          if(!same){camera.last=qr.data;const ok=run(qr.data);$('#camMsg').textContent=(ok?'✓ ':'✕ ')+qr.data}
        }
      }
      requestAnimationFrame(loop);
    };
    loop();
  }catch(e){$('#camMsg').textContent='Camera not available. Open the file in Chrome or Edge and allow camera access.'}
}

/* ---------- 5. Login ---------- */
async function login(){
  $('#lerr').textContent='';$('#lgo').disabled=true;
  try{const r=await api('POST','/api/login',{id:$('#lu').value.trim().toLowerCase(),pw:$('#lp').value});await startApp(r.user)}
  catch(e){$('#lerr').textContent=e.message}
  finally{$('#lgo').disabled=false}
}
async function startApp(u){
  ME=u;await refresh();
  $('#login').classList.add('hidden');$('#app').classList.remove('hidden');
  $('#meAv').textContent=u.name.slice(0,2).toUpperCase();$('#meName').textContent=u.name;$('#meRole').textContent=u.role;
  buildNav();go('overview');
}
function showLogin(msg){ME=null;closeModal();$('#app').classList.add('hidden');$('#login').classList.remove('hidden');$('#lp').value='';$('#lerr').textContent=msg||''}
// Page reloaded while still signed in? Skip the login screen.
api('GET','/api/me').then(r=>startApp(r.user)).catch(()=>{});
$('#lgo').onclick=login;
['#lu','#lp'].forEach(id=>$(id).addEventListener('keydown',e=>{if(e.key==='Enter')login()}));
$('#logout').onclick=async()=>{try{await api('POST','/api/logout')}catch(e){}showLogin()};
$('#mePw').onclick=()=>{
  modal('Change password',`<div class="field"><label>Current password</label><input class="input" id="cpO" type="password" autocomplete="current-password"></div>
    <div class="field"><label>New password (6 or more characters)</label><input class="input" id="cpN" type="password" autocomplete="new-password"></div>
    <div class="field"><label>New password again</label><input class="input" id="cpN2" type="password" autocomplete="new-password"></div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="cpS">Change</button>`);
  $('#cpS').onclick=()=>{if($('#cpN').value!==$('#cpN2').value)return toast('The new passwords do not match.');
    act('POST','/api/me/password',{old:$('#cpO').value,new:$('#cpN').value},()=>{closeModal();toast('Password changed')})};
};

/* ---------- 6. Menu ---------- */
const ICON={
  home:'<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  truck:'<path d="M3 6h11v10H3zM14 9h4l3 3v4h-7"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>',
  gate:'<path d="M4 21V4h16v17M4 10h16M9 21v-6h6v6"/>',
  list:'<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  drop:'<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
  grid:'<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>',
  inbox:'<path d="M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6z"/>',
  box:'<path d="M3 7l9-4 9 4v10l-9 4-9-4z"/><path d="M3 7l9 4 9-4M12 11v10"/>',
  users:'<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/>'
};
const MENU=[
  {k:'overview',t:'Overview',i:'home'},
  {k:'received',t:'Received',i:'inbox',need:'work'},
  {k:'pack',t:'Pack & dispatch',i:'truck',need:'work'},
  {k:'gate',t:'Gate',i:'gate'},
  {k:'challans',t:'Challans',i:'list'},
  {k:'washing',t:'Washing',i:'drop'},
  {k:'mis',t:'MIS report',i:'grid'},
  {sep:'Setup'},
  {k:'setup',t:'Empties & suppliers',i:'box',need:'admin'},
  {k:'users',t:'Users',i:'users',need:'admin'}
];
function buildNav(){
  $('#nav').innerHTML=MENU.filter(m=>!m.need||can(m.need)).map(m=>m.sep?`<div class="sep">${m.sep}</div>`:`<a data-k="${m.k}"><svg viewBox="0 0 24 24">${ICON[m.i]}</svg>${m.t}</a>`).join('');
  document.querySelectorAll('#nav a').forEach(a=>a.onclick=()=>go(a.dataset.k));
}
let curPage='overview';
async function go(page){
  curPage=page;
  document.querySelectorAll('#nav a').forEach(a=>a.classList.toggle('on',a.dataset.k===page));
  try{await refresh()}catch(e){toast(e.message)}
  if(!ME||curPage!==page)return;
  PAGES[page]();window.scrollTo(0,0);
}
// Overview / Gate / Challans / Washing reload every 30 s, unless someone is in the middle of typing.
setInterval(()=>{
  if(!ME||!['overview','gate','challans','washing'].includes(curPage)||$('#modalRoot').innerHTML)return;
  const a=document.activeElement;if(a&&a.matches('input,select,textarea')&&a.value)return;
  if($('#gPanel')&&$('#gPanel').innerHTML)return;
  go(curPage);
},30000);

/* ---------- 7. Pages ---------- */
const PAGES={};

/* Overview */
PAGES.overview=()=>{
  const outToday=S.challans.filter(c=>isOut(c)&&c.date===TODAY);
  const atGate=S.challans.filter(c=>!isOut(c));
  const atWash=S.washing.filter(w=>!w.back);
  const rows=S.suppliers.map(s=>{const r=dailyReq(s.id),d=sentOn(s.id,TODAY),b=backlog(s.id);
    return `<tr><td>${esc(s.name)}</td><td class="num">${nf(r)}</td><td class="num">${nf(d)}</td><td class="num">${nf(b)}</td></tr>`}).join('');
  const recent=[...S.challans].reverse().slice(0,6).map(c=>`<tr class="click" data-no="${c.no}"><td class="mono">${c.no}</td><td>${esc(supName(c.sup))}</td><td>${statusPill(c)}</td></tr>`).join('');
  $('#view').innerHTML=`
  <div class="head"><div><h2>Overview</h2><p>${new Date().toLocaleDateString('en-GB',{weekday:'long',day:'numeric',month:'long'})}</p></div>
    ${can('work')?'<div class="actions"><button class="btn" onclick="go(\'received\')">+ Received</button><button class="btn primary" onclick="go(\'pack\')">+ Pack &amp; dispatch</button></div>':''}</div>
  <div class="grid g4 mb">
    <div class="card kpi"><small>Sent today</small><b>${nf(outToday.reduce((a,c)=>a+total(c.items),0))}</b><small>${outToday.length} truck${outToday.length===1?'':'s'}</small></div>
    <div class="card kpi"><small>Received today</small><b>${nf(S.receipts.filter(r=>r.date===TODAY).reduce((a,r)=>a+total(r.items),0))}</b></div>
    <div class="card kpi"><small>Waiting at gate</small><b>${atGate.length}</b></div>
    <div class="card kpi"><small>At washing</small><b>${nf(atWash.reduce((a,w)=>a+w.qty,0))}</b></div>
  </div>
  <div class="grid g2">
    <div class="card"><div class="ch"><h3>Today by supplier</h3></div>
      <table><thead><tr><th>Supplier</th><th class="num">Required</th><th class="num">Sent</th><th class="num">Backlog</th></tr></thead><tbody>${rows||'<tr><td colspan="4" class="empty">No suppliers yet.</td></tr>'}</tbody></table></div>
    <div class="card"><div class="ch"><h3>Recent challans</h3></div>
      <table><tbody>${recent||'<tr><td class="empty">No challans yet.</td></tr>'}</tbody></table></div>
  </div>`;
  document.querySelectorAll('tr[data-no]').forEach(r=>r.onclick=()=>showChallan(r.dataset.no));
};
const statusPill=c=>isOut(c)?'<span class="pill ok">Sent</span>':'<span class="pill warn">At gate</span>';

/* Scan-and-count screen, shared by "Received" and "Pack & dispatch".
   Pick supplier + date, scan (or type) quantities per empty, then press the finish button. */
// How a record was entered: 'Scan', 'Manual' or 'Scan + manual'. Older records have none.
const entryOf=src=>src.scan&&src.manual?'Scan + manual':src.manual?'Manual':'Scan';
const entryPill=e=>e==='Manual'?'<span class="pill warn">Typed</span>':e==='Scan + manual'?'<span class="pill n">Scan + typed</span>':'';
// Manual entry row: type / pick an empty by name or code, enter a quantity, press Add (for when no scanner is available)
function manualBox(id){
  return `<div class="manual">
    <div class="field"><label>No scanner? Type the empty (name or code)</label><input class="input" id="${id}ManT" list="${id}ManL" placeholder="Start typing…" autocomplete="off">
      <datalist id="${id}ManL">${S.types.map(t=>`<option value="${esc(t.name)}">${esc(catOf(t))}${t.trayNo?' · '+esc(t.trayNo):''}</option>`).join('')}</datalist></div>
    <div class="field qtyf"><label>Quantity</label><input class="input" id="${id}ManQ" inputmode="numeric" value="1"></div>
    <button class="btn" id="${id}ManAdd" type="button">+ Add</button>
  </div>`;
}

function counterPage({title,sub,id,extra='',finishLabel,onFinish,keepSup}){
  const qty={},src={}; // src remembers whether anything was scanned and/or typed
  if(!S.suppliers.length){$('#view').innerHTML=`<div class="head"><div><h2>${title}</h2></div></div><div class="card">${noSup}</div>`;return}
  $('#view').innerHTML=`
  <div class="head"><div><h2>${title}</h2><p>${sub}</p></div></div>
  <div class="card mb"><div class="cb">
    <div class="grid g3" style="gap:14px">
      <div class="field"><label>Supplier</label><select class="input" id="${id}Sup">${S.suppliers.map(s=>`<option value="${s.id}" ${s.id===keepSup?'selected':''}>${esc(s.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Date</label><input class="input" type="date" id="${id}Date" value="${TODAY}"></div>
      ${extra}
    </div>
    ${scanBox(id+'Scan','Scan empty…',true)}
    ${manualBox(id)}
    <div id="${id}List"></div>
    <div class="total-bar"><div>Total <b id="${id}Tot" style="font-size:18px;margin-left:8px">0</b></div>
      <div class="actions"><button class="btn" id="${id}Clear">Clear</button><button class="btn primary" id="${id}Done">${finishLabel}</button></div></div>
  </div></div>
  <div id="${id}Below"></div>`;
  const el=k=>$('#'+id+k);
  const draw=()=>{
    const sid=el('Sup').value;
    const list=S.types.filter(t=>(S.req[sid]||{})[t.id]!==undefined||qty[t.id]);
    const card=t=>`<div class="qty ${qty[t.id]?'has':''}" data-id="${t.id}"><b style="font-weight:500">${label(t.id)}</b>
      <div class="step"><button data-t="${t.id}" data-d="-1">−</button><input data-t="${t.id}" value="${qty[t.id]||0}" inputmode="numeric"><button data-t="${t.id}" data-d="1">+</button></div></div>`;
    el('List').innerHTML=list.length?CATS.map(([c,t])=>{const g=list.filter(x=>catOf(x)===c);
      return g.length?`<div class="grp-title">${t}</div><div class="qty-list">${g.map(card).join('')}</div>`:''}).join(''):'<div class="empty">No empties set up for this supplier. Scan one, or set it in Daily requirement.</div>';
    el('List').querySelectorAll('button').forEach(b=>b.onclick=()=>{qty[b.dataset.t]=Math.max(0,(qty[b.dataset.t]||0)+ +b.dataset.d);src.manual=true;draw()});
    el('List').querySelectorAll('input').forEach(i=>{i.onchange=()=>{qty[i.dataset.t]=Math.max(0,parseInt(i.value)||0);src.manual=true;draw()};i.onfocus=()=>i.select()});
    el('Tot').textContent=nf(total(qty));
  };
  const add=(tid,n=1,how='scan')=>{
    qty[tid]=(qty[tid]||0)+n;src[how]=true;draw();
    const c=document.querySelector(`.qty[data-id="${tid}"]`);if(c){c.classList.add('flash');setTimeout(()=>c.classList.remove('flash'),600)}
    return {ok:true,msg:`✓ +${n} ${label(tid)} (now ${qty[tid]})${how==='manual'?' · typed':''}`};
  };
  // manual entry: name/code + quantity → Add
  const manAdd=()=>{
    const v=el('ManT').value.trim(),n=parseInt(el('ManQ').value)||0;
    if(!v){toast('Type or pick an empty.');el('ManT').focus();return}
    if(n<1){toast('Enter a quantity of 1 or more.');el('ManQ').focus();return}
    const f=findCode(v);
    if(!f||f.challan){beep(false);el('ScanMsg').innerHTML=`<span style="color:var(--bad)">✕ No empty called “${esc(v)}”. Pick one from the list.</span>`;el('ManT').focus();return}
    if(f.choose){el('ScanMsg').innerHTML=`Which colour? `+f.choose.map(t=>`<button class="btn sm" data-pick="${t.id}" data-n="${n}" data-how="manual">${swatch(t.colour)}${t.colour}</button>`).join('');return}
    beep(true);el('ScanMsg').innerHTML=add(f.type.id,n,'manual').msg;
    el('ManT').value='';el('ManQ').value=1;el('ManT').focus();
  };
  el('ManAdd').onclick=manAdd;
  el('ManT').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();el('ManQ').focus();el('ManQ').select()}});
  el('ManQ').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();manAdd()}});
  el('ManQ').onfocus=()=>el('ManQ').select();
  connectScan(id+'Scan',code=>{
    const f=findCode(code);
    if(!f||f.challan)return {msg:`<span style="color:var(--bad)">✕ Unknown code: ${esc(code)}</span>`};
    if(f.choose)return {msg:`Which colour? `+f.choose.map(t=>`<button class="btn sm" data-pick="${t.id}">${swatch(t.colour)}${t.colour}</button>`).join('')};
    return add(f.type.id);
  });
  // one tray number used by two colours → user picks the colour
  el('ScanMsg').addEventListener('click',e=>{const b=e.target.closest('[data-pick]');if(!b)return;
    const how=b.dataset.how||'scan';el('ScanMsg').innerHTML=add(b.dataset.pick,+b.dataset.n||1,how).msg;
    if(how==='manual'){el('ManT').value='';el('ManQ').value=1;el('ManT').focus()}else el('Scan').focus()});
  const reset=()=>{Object.keys(qty).forEach(k=>delete qty[k]);delete src.scan;delete src.manual;draw();el('Scan').focus()};
  el('Sup').onchange=reset;el('Clear').onclick=reset;
  el('Done').onclick=()=>{
    if(!total(qty))return toast('Scan or add at least one empty.');
    const items={};Object.entries(qty).forEach(([k,v])=>{if(v)items[k]=v});
    const b=el('Done');b.disabled=true;Promise.resolve(onFinish({sup:el('Sup').value,date:el('Date').value,items,entry:entryOf(src)})).finally(()=>{b.disabled=false});
  };
  draw();
}

/* Received: empties coming back from suppliers */
PAGES.received=(keepSup)=>{
  counterPage({title:'Received',sub:'Scan empties as they come in from the supplier, or type them in if there is no scanner.',id:'r',keepSup,
    extra:`<div class="field"><label>Truck / supplier challan no. (optional)</label><input class="input" id="rRef"></div>`,
    finishLabel:'Save receipt',
    onFinish:({sup,date,items,entry})=>{
      return act('POST','/api/receipts',{sup,date,items,entry,ref:$('#rRef').value.trim()},res=>{toast(res.no+' saved – '+nf(total(items))+' empties received');PAGES.received(sup)});
    }});
  if(!S.suppliers.length)return;
  const list=[...S.receipts].reverse().slice(0,15);
  $('#rBelow').innerHTML=`<div class="card"><div class="ch"><h3>Recent receipts</h3></div><div class="scroll"><table><thead><tr><th>Receipt</th><th>Date</th><th>Supplier</th><th>Reference</th><th>Entry</th><th class="num">Qty</th></tr></thead><tbody>
    ${list.map(r=>`<tr class="click" data-rc="${r.no}"><td class="mono">${r.no}</td><td>${fmt(r.date)}</td><td>${esc(supName(r.sup))}</td><td>${esc(r.ref||'—')}</td><td>${entryPill(r.entry)||'Scan'}</td><td class="num">${nf(total(r.items))}</td></tr>`).join('')||'<tr><td colspan="6" class="empty">Nothing received yet.</td></tr>'}
  </tbody></table></div></div>`;
  document.querySelectorAll('[data-rc]').forEach(t=>t.onclick=()=>showReceipt(t.dataset.rc));
};
function showReceipt(no){
  const r=S.receipts.find(x=>x.no===no);if(!r)return;
  modal(`Receipt ${r.no} &nbsp;${entryPill(r.entry)}`,`<div class="challan"><div class="meta">
      <div><span>From</span><br><b style="font-weight:500">${esc(supName(r.sup))}</b></div>
      <div><span>Date / reference</span><br>${fmt(r.date)} ${r.date.slice(0,4)} / ${esc(r.ref||'—')}</div></div>
    <table><thead><tr><th>Empty</th><th class="num">Qty</th></tr></thead><tbody>
      ${Object.entries(r.items).map(([k,v])=>`<tr><td>${label(k)}</td><td class="num">${nf(v)}</td></tr>`).join('')}
      <tr><td><b>Total</b></td><td class="num"><b>${nf(total(r.items))}</b></td></tr></tbody></table></div>`,
    `<button class="btn primary" onclick="closeModal()">Done</button>`);
}

/* Pack & dispatch: scan empties into one container, finish → challan. Same supplier stays for the next container. */
PAGES.pack=(keepSup)=>{
  counterPage({title:'Pack &amp; dispatch',sub:'One container at a time. Scan each empty as it goes in (or type it in), then press Finish packing.',id:'p',keepSup,
    finishLabel:'Finish packing',
    onFinish:({sup,date,items,entry})=>{
      return act('POST','/api/challans',{sup,date,items,entry},res=>{PAGES.pack(sup);showChallan(res.no)});
    }});
};

/* Challan popup */
function challanHTML(c){
  return `<div class="challan">
    <div class="top"><div><h4>Delivery Challan – Returnable Empties</h4><small style="color:var(--muted)">Jaipur Plant</small></div>
      <div style="text-align:right"><div class="mono" style="font-size:15px;font-weight:500">${c.no}</div><small style="color:var(--muted)">${fmt(c.date)} ${c.date.slice(0,4)}</small></div></div>
    <div class="meta">
      <div><span>To</span><br><b style="font-weight:500">${esc(supName(c.sup))}</b></div>
      <div><span>Vehicle / LR</span><br>${esc(c.vehicle||'—')} / ${esc(c.lr||'—')}</div>
    </div>
    <table><thead><tr><th>Empty</th><th class="num">Qty</th></tr></thead><tbody>
      ${Object.entries(c.items).map(([k,v])=>`<tr><td>${label(k)}</td><td class="num">${nf(v)}</td></tr>`).join('')}
      <tr><td><b>Total</b></td><td class="num"><b>${nf(total(c.items))}</b></td></tr></tbody></table>
    <div class="sign"><div>Store</div><div>Gate</div></div>
  </div>`;
}
function showChallan(no){
  const c=S.challans.find(x=>x.no===no);if(!c)return;
  modal(`Challan ${c.no} &nbsp;${statusPill(c)} ${entryPill(c.entry)}`,challanHTML(c),`<button class="btn" id="cPrint">Print</button><button class="btn primary" onclick="closeModal()">Done</button>`);
  $('#cPrint').onclick=()=>{$('#printArea').innerHTML=challanHTML(c);try{window.print()}catch(e){}};
}

/* Gate: scan / pick the challan, enter vehicle + LR, confirm */
PAGES.gate=()=>{
  const waiting=S.challans.filter(c=>!isOut(c));
  const outToday=S.challans.filter(c=>isOut(c)&&c.date===TODAY);
  $('#view').innerHTML=`
  <div class="head"><div><h2>Gate</h2><p>Scan the challan number when the truck leaves, or pick it from the list if there is no scanner.</p></div></div>
  <div class="card mb"><div class="cb">${scanBox('gScan','Scan challan number (DC-…)',true)}
    <div class="manual"><div class="field"><label>No scanner? Pick the challan</label><select class="input" id="gPick"><option value="">Select a challan waiting at gate…</option>${waiting.map(c=>`<option value="${c.no}">${c.no} – ${esc(supName(c.sup))} – ${nf(total(c.items))} empties</option>`).join('')}</select></div>
      <button class="btn" id="gPickGo" type="button">Open</button></div>
    <div id="gPanel"></div></div></div>
  <div class="grid g2">
    <div class="card"><div class="ch"><h3>Waiting at gate</h3></div><table><tbody>
      ${waiting.map(c=>`<tr class="click" data-g="${c.no}"><td class="mono">${c.no}</td><td>${esc(supName(c.sup))}</td><td class="num">${nf(total(c.items))}</td></tr>`).join('')||'<tr><td class="empty">Nothing waiting.</td></tr>'}</tbody></table></div>
    <div class="card"><div class="ch"><h3>Sent today</h3></div><table><tbody>
      ${outToday.map(c=>`<tr class="click" data-no="${c.no}"><td class="mono">${c.no}</td><td>${esc(supName(c.sup))}</td><td>${esc(c.vehicle)}</td><td>${esc(c.time||'')}</td><td>${c.gateEntry==='Manual'?'<span class="pill warn">Typed</span>':''}</td></tr>`).join('')||'<tr><td class="empty">No trucks sent yet.</td></tr>'}</tbody></table></div>
  </div>`;
  const open=(no,how='Scan')=>{
    const c=S.challans.find(x=>x.no===no),P=$('#gPanel');
    if(!c){P.innerHTML='';return {msg:`<span style="color:var(--bad)">✕ No challan ${esc(no)}</span>`}}
    if(isOut(c)){P.innerHTML='';return {msg:`${c.no} already left on ${fmt(c.date)}.`}}
    P.innerHTML=`<h3 style="font-size:16px;font-weight:600;margin-bottom:10px"><span class="mono">${c.no}</span> → ${esc(supName(c.sup))} · ${nf(total(c.items))} empties</h3>
      <div class="grid g3" style="gap:14px;align-items:end">
        <div class="field"><label>Vehicle no.</label><input class="input" id="gVeh"></div>
        <div class="field"><label>LR no.</label><input class="input" id="gLr"></div>
        <div class="field">${can('work')?'<button class="btn primary" id="gOk" style="height:40px">Confirm truck left</button>':'<span class="pill n">View only</span>'}</div>
      </div>`;
    const ok=$('#gOk');
    if(ok)ok.onclick=()=>{
      const veh=$('#gVeh').value.trim().toUpperCase();if(!veh)return toast('Enter the vehicle number.');
      ok.disabled=true;act('POST','/api/challans/'+encodeURIComponent(c.no)+'/gate',{vehicle:veh,lr:$('#gLr').value.trim(),entry:how},()=>{toast(c.no+' sent – MIS updated');PAGES.gate()}).finally(()=>{ok.disabled=false});
    };
    setTimeout(()=>$('#gVeh')&&$('#gVeh').focus(),50);
    return {ok:true,msg:`✓ Found ${c.no}`};
  };
  connectScan('gScan',code=>{const f=findCode(code);return f&&f.challan?open(f.challan):{msg:`<span style="color:var(--bad)">✕ Not a challan number: ${esc(code)}</span>`}});
  document.querySelectorAll('[data-g]').forEach(r=>r.onclick=()=>{$('#gScanMsg').innerHTML=open(r.dataset.g,'Manual').msg});
  // manual: pick the challan from the dropdown
  const pickGo=()=>{const no=$('#gPick').value;if(!no)return toast('Pick a challan first.');$('#gScanMsg').innerHTML=open(no,'Manual').msg};
  $('#gPickGo').onclick=pickGo;$('#gPick').onchange=pickGo;
  document.querySelectorAll('#view tr[data-no]').forEach(r=>r.onclick=()=>showChallan(r.dataset.no));
};

/* Challans: list of all challans */
PAGES.challans=()=>{
  $('#view').innerHTML=`
  <div class="head"><div><h2>Challans</h2></div></div>
  <div class="filters"><input class="input" id="fQ" placeholder="Search challan / vehicle / LR"><select class="input" id="fS"><option value="">All suppliers</option>${S.suppliers.map(s=>`<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select><input class="input" type="date" id="fD"></div>
  <div class="card scroll"><table><thead><tr><th>Challan</th><th>Date</th><th>Supplier</th><th>Vehicle</th><th>LR no.</th><th>Status</th><th>Entry</th><th class="num">Qty</th></tr></thead><tbody id="cBody"></tbody></table></div>`;
  const draw=()=>{
    const q=$('#fQ').value.toLowerCase(),s=$('#fS').value,d=$('#fD').value;
    const list=[...S.challans].reverse().filter(c=>(!s||c.sup===s)&&(!d||c.date===d)&&(!q||(c.no+(c.vehicle||'')+(c.lr||'')).toLowerCase().includes(q)));
    $('#cBody').innerHTML=list.map(c=>`<tr class="click" data-no="${c.no}"><td class="mono">${c.no}</td><td>${fmt(c.date)}</td><td>${esc(supName(c.sup))}</td><td>${esc(c.vehicle||'—')}</td><td>${esc(c.lr||'—')}</td><td>${statusPill(c)}</td><td>${entryPill(c.entry)||'Scan'}${c.gateEntry==='Manual'?' <span class="pill warn">Gate typed</span>':''}</td><td class="num">${nf(total(c.items))}</td></tr>`).join('')||'<tr><td colspan="8" class="empty">No challans.</td></tr>';
    document.querySelectorAll('#cBody tr[data-no]').forEach(r=>r.onclick=()=>showChallan(r.dataset.no));
  };
  ['fQ','fS','fD'].forEach(id=>$('#'+id).oninput=draw);draw();
};

/* Washing: send batches out, mark them returned */
PAGES.washing=()=>{
  const out=S.washing.filter(w=>!w.back),back=S.washing.filter(w=>w.back);
  const days=d=>Math.round((new Date(TODAY)-new Date(d))/864e5);
  $('#view').innerHTML=`
  <div class="head"><div><h2>Washing</h2></div>${can('work')?'<button class="btn primary" id="wNew">+ Send for washing</button>':''}</div>
  <div class="grid g2 mb">
    <div class="card kpi"><small>At washing now</small><b>${nf(out.reduce((a,w)=>a+w.qty,0))}</b></div>
    <div class="card kpi"><small>Out more than 1 day</small><b>${out.filter(w=>days(w.out)>1).length}</b></div>
  </div>
  <div class="card mb"><div class="ch"><h3>At washing</h3></div><div class="scroll"><table><thead><tr><th>Batch</th><th>Empty</th><th class="num">Qty</th><th>Sent</th><th></th></tr></thead><tbody>
    ${out.map(w=>`<tr><td class="mono">${w.id}</td><td>${label(w.type)}</td><td class="num">${nf(w.qty)}</td><td>${fmt(w.out)} ${days(w.out)>1?'<span class="pill warn">'+days(w.out)+' days</span>':''}</td><td class="num">${can('work')?`<button class="btn sm" data-ret="${w.id}">Returned</button>`:''}</td></tr>`).join('')||'<tr><td colspan="5" class="empty">Nothing at washing.</td></tr>'}
  </tbody></table></div></div>
  <div class="card"><div class="ch"><h3>Returned</h3></div><div class="scroll"><table><thead><tr><th>Batch</th><th>Empty</th><th class="num">Qty</th><th>Sent</th><th>Returned</th></tr></thead><tbody>
    ${[...back].reverse().map(w=>`<tr><td class="mono">${w.id}</td><td>${label(w.type)}</td><td class="num">${nf(w.qty)}</td><td>${fmt(w.out)}</td><td>${fmt(w.back)}</td></tr>`).join('')||'<tr><td colspan="5" class="empty">Nothing returned yet.</td></tr>'}
  </tbody></table></div></div>`;
  document.querySelectorAll('[data-ret]').forEach(b=>b.onclick=()=>{b.disabled=true;act('POST','/api/washing/'+encodeURIComponent(b.dataset.ret)+'/return',null,()=>PAGES.washing()).finally(()=>{b.disabled=false})});
  const btn=$('#wNew');if(!btn)return;
  btn.onclick=()=>{
    modal('Send for washing',`${scanBox('wScan','Scan empties…',false)}
      <div class="field"><label>Empty</label><select class="input" id="wT">${S.types.map(t=>`<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Quantity</label><input class="input" id="wQ" inputmode="numeric" value="0"></div>`,
      `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="wSave">Send</button>`);
    connectScan('wScan',code=>{const f=findCode(code);if(!f||!f.type)return {msg:`<span style="color:var(--bad)">✕ Unknown code: ${esc(code)}</span>`};
      if($('#wT').value!==f.type.id){$('#wT').value=f.type.id;$('#wQ').value=0}
      $('#wQ').value=(parseInt($('#wQ').value)||0)+1;return {ok:true,msg:`✓ ${label(f.type.id)} – ${$('#wQ').value}`}});
    $('#wSave').onclick=()=>{const q=parseInt($('#wQ').value)||0;if(!q)return toast('Enter a quantity.');
      act('POST','/api/washing',{type:$('#wT').value,qty:q},()=>{closeModal();PAGES.washing()})};
  };
};

/* MIS report: same layout as the Excel MIS sheet, built from sent challans */
PAGES.mis=()=>{
  $('#view').innerHTML=`
  <div class="head"><div><h2>MIS report</h2></div>
    <div class="actions"><input class="input" type="date" id="mFrom" value="${daysAgo(9)}" style="width:auto"><input class="input" type="date" id="mTo" value="${TODAY}" style="width:auto"><button class="btn" id="mCopy">Copy for Excel</button></div></div>
  <div class="card mis-wrap"><table class="mis" id="misT"></table></div>`;
  if(!S.suppliers.length){$('.mis-wrap').outerHTML='<div class="card">'+noSup+'</div>';return}
  const draw=()=>{
    const dates=[];const d=new Date($('#mFrom').value+'T00:00');while(iso(d)<=$('#mTo').value){dates.push(iso(d));d.setDate(d.getDate()+1)}
    const sent=S.challans.filter(isOut);
    const groups=S.suppliers.map(s=>({s,types:S.types.filter(t=>(S.req[s.id]||{})[t.id]!==undefined||sent.some(c=>c.sup===s.id&&c.items[t.id]))}));
    const qtyOn=(s,t,date)=>sent.filter(c=>c.sup===s.id&&c.date===date).reduce((a,c)=>a+(c.items[t.id]||0),0);
    const lrOn=(s,date)=>sent.filter(c=>c.sup===s.id&&c.date===date).map(c=>c.lr).filter(Boolean).join(', ');
    const reqF=(s,t)=>((S.req[s.id]||{})[t.id]||0)*dates.length;
    const sentF=(s,t)=>dates.reduce((a,dt)=>a+qtyOn(s,t,dt),0);
    const backF=(s,t)=>Math.max(0,reqF(s,t)-sentF(s,t));
    const excel=[['Date',...groups.flatMap(g=>['LR No. ('+g.s.name+')',...g.types.map(t=>t.name)])]];
    let h='<thead><tr><th rowspan="2">Date</th>'+groups.map(g=>`<th class="grp" colspan="${g.types.length+1}">${esc(g.s.name)}</th>`).join('')+'</tr><tr>'
      +groups.map(g=>'<th>LR No.</th>'+g.types.map(t=>`<th class="num">${isTray(t)?swatch(t.colour)+esc(t.trayNo):esc(t.name)}</th>`).join('')).join('')+'</tr></thead><tbody>';
    [['Required',reqF],['Dispatch',sentF],['Backlog',backF]].forEach(([name,fn])=>{
      h+=`<tr class="tot"><td>${name}</td>`+groups.map(g=>'<td></td>'+g.types.map(t=>{const v=fn(g.s,t);return `<td class="num ${v?'':'z'}">${nf(v)}</td>`}).join('')).join('')+'</tr>';
      excel.push([name,...groups.flatMap(g=>['',...g.types.map(t=>fn(g.s,t))])]);
    });
    dates.forEach(dt=>{
      h+=`<tr><td>${fmt(dt)}</td>`+groups.map(g=>`<td class="mono">${esc(lrOn(g.s,dt))}</td>`+g.types.map(t=>{const v=qtyOn(g.s,t,dt);return `<td class="num ${v?'':'z'}">${v?nf(v):'–'}</td>`}).join('')).join('')+'</tr>';
      excel.push([dt,...groups.flatMap(g=>[lrOn(g.s,dt),...g.types.map(t=>qtyOn(g.s,t,dt))])]);
    });
    $('#misT').innerHTML=h+'</tbody>';
    $('#mCopy').onclick=async()=>{try{await navigator.clipboard.writeText(excel.map(r=>r.join('\t')).join('\n'));toast('Copied – paste into Excel')}catch(e){toast('Copy blocked by the browser')}};
  };
  $('#mFrom').onchange=draw;$('#mTo').onchange=draw;draw();
};

// small reusable form popup: fields = [[key, label, 'num' | 'colour' | [options]]]
function form(title,fields,onSave){
  const input=([k,l,t])=>`<div class="field"><label>${l}</label>${t==='colour'?`<select class="input" data-k="${k}"><option value=""></option>${Object.keys(COLOURS).map(c=>`<option>${c}</option>`).join('')}</select>`:Array.isArray(t)?`<select class="input" data-k="${k}">${t.map(o=>`<option>${o}</option>`).join('')}</select>`:`<input class="input" data-k="${k}" ${t==='num'?'inputmode="numeric"':''}>`}</div>`;
  modal(title,fields.map(input).join(''),`<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="fSave">Save</button>`);
  $('#fSave').onclick=async()=>{
    const v={};document.querySelectorAll('.modal [data-k]').forEach(el=>{const f=fields.find(x=>x[0]===el.dataset.k);v[el.dataset.k]=f[2]==='num'?(parseInt(el.value)||0):el.value.trim()});
    if(!v[fields[0][0]])return toast('Fill in '+fields[0][1]+'.');
    const btn=$('#fSave');btn.disabled=true;const res=await onSave(v);btn.disabled=false;if(res===false)return;closeModal();go(curPage);
  };
}

/* Setup: empties, suppliers, daily requirement */
let setupTab='types';
PAGES.setup=()=>{
  $('#view').innerHTML=`
  <div class="head"><div><h2>Empties &amp; suppliers</h2></div><button class="btn primary" id="sAdd">+ Add</button></div>
  <div class="tabs"><a data-t="types">Empties</a><a data-t="sups">Suppliers</a><a data-t="req">Daily requirement</a></div><div id="sBody"></div>`;
  document.querySelectorAll('.tabs a').forEach(a=>{a.classList.toggle('on',a.dataset.t===setupTab);a.onclick=()=>{setupTab=a.dataset.t;PAGES.setup()}});
  const B=$('#sBody'),add=$('#sAdd');
  if(setupTab==='types'){
    B.innerHTML=`<div class="card"><table><thead><tr><th>Name</th><th>Type</th><th>Code</th></tr></thead><tbody>${CATS.flatMap(([c])=>S.types.filter(t=>catOf(t)===c)).map(t=>`<tr><td>${label(t.id)}</td><td>${catOf(t)}</td><td class="mono">${t.trayNo||t.id}</td></tr>`).join('')}</tbody></table></div>`;
    add.textContent='+ Add empty';
    add.onclick=()=>{
      form('Add empty',[['name','Name'],['cat','Type',['Bin','Pallet','Tray','Other']],['code','Code / tray no. (as on the label)'],['colour','Tray colour','colour']],async v=>{
        const code=v.code.toUpperCase();if(!code){toast('Enter the code.');return false}
        if(v.cat==='Tray'&&!v.colour){toast('Pick the tray colour.');return false}
        if(v.cat!=='Tray'&&(!v.name||v.name==='-')){toast('Enter the name.');return false}
        const r=await act('POST','/api/types',{cat:v.cat,code,name:v.name,colour:v.colour});
        return r?true:false;
      });
      // show tray fields only when Type = Tray (trays are named by colour + tray no.)
      const f=k=>document.querySelector(`.modal [data-k=${k}]`);
      const toggle=()=>{const tray=f('cat').value==='Tray';['colour'].forEach(k=>f(k).closest('.field').classList.toggle('hidden',!tray));f('name').closest('.field').classList.toggle('hidden',tray);if(tray)f('name').value='-'};
      f('cat').onchange=toggle;toggle();
    };
  }
  if(setupTab==='sups'){
    B.innerHTML=`<div class="card"><table><thead><tr><th>Supplier</th><th class="num">Daily requirement</th></tr></thead><tbody>${S.suppliers.map(s=>`<tr><td>${esc(s.name)}</td><td class="num">${nf(dailyReq(s.id))}</td></tr>`).join('')}</tbody></table></div>`;
    add.textContent='+ Add supplier';
    add.onclick=()=>{modal('Add supplier',`<div class="field"><label>Supplier name</label><input class="input" id="nN"></div>`,`<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="nS">Add</button>`);
      $('#nS').onclick=()=>{const n=$('#nN').value.trim();if(!n)return toast('Enter a name.');act('POST','/api/suppliers',{name:n},()=>{closeModal();PAGES.setup()})}};
  }
  if(setupTab==='req'){
    add.classList.add('hidden');
    B.innerHTML=`<div class="card scroll"><table><thead><tr><th>Supplier</th>${S.types.map(t=>`<th class="num">${isTray(t)?swatch(t.colour)+esc(t.trayNo):esc(t.name)}</th>`).join('')}</tr></thead><tbody>
      ${S.suppliers.map(s=>`<tr><td>${esc(s.name)}</td>${S.types.map(t=>`<td class="num"><input class="cell-input" data-s="${s.id}" data-t="${t.id}" value="${(S.req[s.id]||{})[t.id]??''}"></td>`).join('')}</tr>`).join('')}
    </tbody></table></div><p style="color:var(--faint);font-size:12.5px;margin-top:10px">Blank = supplier doesn't use this empty.</p>`;
    B.querySelectorAll('.cell-input').forEach(i=>i.onchange=()=>{const v=i.value.trim();act('PUT','/api/req',{sup:i.dataset.s,type:i.dataset.t,qty:v===''?null:Math.max(0,parseInt(v)||0)},()=>toast('Saved'))});
  }
};

/* Users: who can log in and what they can do */
PAGES.users=()=>{
  $('#view').innerHTML=`
  <div class="head"><div><h2>Users</h2><p>Admin: everything · Store: pack, gate, washing · Viewer: view only</p></div><button class="btn primary" id="uAdd">+ Add user</button></div>
  <div class="card"><table><thead><tr><th>Name</th><th>User ID</th><th>Role</th><th>Active</th><th></th></tr></thead><tbody>
    ${S.users.map(u=>`<tr><td>${esc(u.name)}</td><td class="mono">${esc(u.id)}</td>
      <td><select class="input" style="height:32px;width:auto" data-role="${esc(u.id)}" ${u.id===ME.id?'disabled':''}>${['Admin','Store','Viewer'].map(r=>`<option ${u.role===r?'selected':''}>${r}</option>`).join('')}</select></td>
      <td><button class="switch ${u.active?'on':''}" data-act="${esc(u.id)}" ${u.id===ME.id?'disabled':''}></button></td>
      <td class="num">${u.id===ME.id?'':`<button class="btn sm" data-pw="${esc(u.id)}">Reset password</button>`}</td></tr>`).join('')}
  </tbody></table></div>`;
  document.querySelectorAll('[data-role]').forEach(s=>s.onchange=()=>{act('PATCH','/api/users/'+encodeURIComponent(s.dataset.role),{role:s.value},()=>toast('Role changed')).then(r=>{if(!r)PAGES.users()})});
  document.querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>{const u=S.users.find(x=>x.id===b.dataset.act);act('PATCH','/api/users/'+encodeURIComponent(u.id),{active:!u.active},()=>PAGES.users())});
  document.querySelectorAll('[data-pw]').forEach(b=>b.onclick=()=>{const id=b.dataset.pw;
    modal('Reset password – '+esc(id),`<div class="field"><label>New password (6 or more characters)</label><input class="input" id="rpN" type="text" autocomplete="off"></div><p style="color:var(--muted);font-size:13px">Tell the user their new password. They can change it with the key button.</p>`,
      `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="rpS">Reset</button>`);
    $('#rpS').onclick=()=>act('PATCH','/api/users/'+encodeURIComponent(id),{pw:$('#rpN').value},()=>{closeModal();toast('Password reset for '+id)});
  });
  $('#uAdd').onclick=()=>{
    modal('Add user',`<div class="field"><label>Name</label><input class="input" id="nN"></div><div class="field"><label>User ID</label><input class="input" id="nI"></div><div class="field"><label>Password</label><input class="input" id="nP" type="password"></div><div class="field"><label>Role</label><select class="input" id="nR"><option>Viewer</option><option>Store</option><option>Admin</option></select></div>`,
      `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="nS">Add</button>`);
    $('#nS').onclick=()=>{const id=$('#nI').value.trim().toLowerCase();
      if(!id||!$('#nN').value.trim()||!$('#nP').value)return toast('Fill in all fields.');if($('#nP').value.length<6)return toast('Password must be at least 6 characters.');
      if(S.users.some(u=>u.id===id))return toast('That user ID is taken.');
      act('POST','/api/users',{id,pw:$('#nP').value,name:$('#nN').value.trim(),role:$('#nR').value},()=>{closeModal();PAGES.users()})};
  };
};

/* ---------- 8. Popup window ---------- */
function modal(title,body,footer){
  stopCamera();
  $('#modalRoot').innerHTML=`<div class="scrim" id="scrim"><div class="modal"><div class="mh"><h3>${title}</h3><button class="btn ghost sm" onclick="closeModal()">✕</button></div><div class="mbody">${body}</div><div class="mf">${footer}</div></div></div>`;
  $('#scrim').onclick=e=>{if(e.target.id==='scrim')closeModal()};
}
function closeModal(){stopCamera();$('#modalRoot').innerHTML=''}
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeModal()});
