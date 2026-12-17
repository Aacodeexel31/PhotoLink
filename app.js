'use strict';
const $=id=>document.getElementById(id), ext=/\.(jpe?g|png|webp|gif|bmp|tiff?|heic|heif|avif)$/i, max=20*1024*1024;
let destinationPath='disk:/', destBrowsePath='disk:/', destOffset=0, destTotal=0, destItems=[], destReady=false, destBusy=false;
let files=[], batch='', startOp='', busy=false, stop=false, checking=false, exited=false, processing=false, prepStop=false, selected=null, view='prep', prepMode='pending', settingsDirty=false, rejectedVariants=0;
const natural=new Intl.Collator('ru',{numeric:true,sensitivity:'base'});
function note(id,text,cls=''){let e=$(id);e.textContent=text;e.className='status'+(cls?' '+cls:'');}
function token(){let s=$('token').value.trim();if(s.includes('access_token=')){try{let u=new URL(s);s=new URLSearchParams(u.hash.slice(1)).get('access_token')||new URLSearchParams(u.search).get('access_token')||s;}catch{let m=s.match(/(?:^|[#&?])access_token=([^&\s]+)/);if(m){try{s=decodeURIComponent(m[1]);}catch{}}}}return s.replace(/^OAuth\s+/i,'').trim();}
function validateToken(){let t=token();if(!/^[\x21-\x7e]{1,4096}$/.test(t)||/^https?:\/\//i.test(t))throw new Error('Вставьте сам OAuth-токен без пробелов или полный адрес с #access_token=. Не Client ID и не Client Secret.');return t;}
// Cloud auth: no client-side shared password and no Yandex token persistence.
const cfg=window.PHOTOLINK_CONFIG||{};
const base=String(cfg.supabaseUrl||'').replace(/\/+$/,'');
const publicKey=String(cfg.supabaseKey||'');
const configured=/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(base)&&(/^(sb_publishable_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]+)$/.test(publicKey));
let session=null, refreshInFlight=null, account=null, historyDB=null, restoring=false;
const sessionKey='photolink:auth:v1:'+base+':'+location.pathname.replace(/\/index\.html$/i,'/').replace(/\/?$/,'/');
// Reject accidental use of the legacy service_role key in the browser.
function keyIsPublic(){if(publicKey.startsWith('sb_publishable_'))return true;try{return JSON.parse(atob(publicKey.split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))).role==='anon';}catch{return false;}}
const ready=configured&&keyIsPublic();
// Save only short-lived Supabase access/refresh credentials in this tab, never the password or Yandex token.
function writeSession(){try{if(session&&!exited)sessionStorage.setItem(sessionKey,JSON.stringify(session));else sessionStorage.removeItem(sessionKey);}catch{/* Browser storage can be disabled. */}}
function clearSession(){session=null;account=null;writeSession();}
function loadSession(){
  try{
    const raw=sessionStorage.getItem(sessionKey);if(!raw)return null;
    const saved=JSON.parse(raw);
    if(!saved||typeof saved.access!=='string'||!saved.access||saved.access.length>16384||typeof saved.refresh!=='string'||!saved.refresh||saved.refresh.length>16384||!Number.isFinite(saved.expires)||saved.expires<=0){clearSession();return null;}
    return {access:saved.access,refresh:saved.refresh,expires:saved.expires};
  }catch{clearSession();return null;}
}
function rememberSession(data){if(typeof data.access_token!=='string'||!data.access_token||typeof data.refresh_token!=='string'||!data.refresh_token)throw Error('Сервер авторизации вернул неполную сессию.');session={access:data.access_token,refresh:data.refresh_token,expires:Date.now()+1000*(Number(data.expires_in)||3600)};writeSession();}
async function authCall(path,body,access){
 let headers={apikey:publicKey,'Content-Type':'application/json'};if(access)headers.Authorization='Bearer '+access;let r;
 try{r=await fetch(base+'/auth/v1/'+path,{method:'POST',headers,body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(20000)});}
 catch{throw Error('Нет связи с сервисом авторизации. Проверьте интернет и настройки Supabase.');}
 if(!r.ok){
   const refresh=path.includes('grant_type=refresh_token'),password=path.includes('grant_type=password');
   const invalidSession=refresh&&[400,401,403,422].includes(r.status);
   const e=Error(invalidSession?'Сессия истекла. Войдите заново.':password&&[400,401,403,422].includes(r.status)?'Не удалось войти. Проверьте почту и пароль.':'Сервис авторизации временно недоступен. Повторите попытку.');
   e.status=r.status;e.invalidSession=invalidSession;throw e;
 }
 if(r.status===204)return {};return r.json();
}
async function accessToken(force=false){
 if(!session||exited)throw Error('Сессия завершена. Войдите заново.');
 if(!force&&Date.now()<session.expires-60000)return session.access;
 if(!refreshInFlight)refreshInFlight=(async()=>{try{const data=await authCall('token?grant_type=refresh_token',{refresh_token:session.refresh});if(exited)throw Error('Сессия завершена.');rememberSession(data);return session.access;}catch(e){if(e.invalidSession)clearSession();throw e;}finally{refreshInFlight=null;}})();
 return refreshInFlight;
}
async function cloudReq(route,params={},body,auth=true){let jwt=await accessToken(),q=new URLSearchParams({...params,route}),headers={apikey:publicKey,Authorization:'Bearer '+jwt};if(auth)headers['X-Disk-Token']=validateToken();if(body)headers['Content-Type']='application/octet-stream';try{return await fetch(base+'/functions/v1/photolink?'+q,{method:'POST',headers,body,cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(['upload','upload-target','download'].includes(route)?155000:35000)});}catch{throw Error('Нет связи с облачным сервером PhotoLink. Проверьте интернет, настройки Supabase и разрешённый адрес сайта.');}}
async function responseJSON(r){let j;try{j=await r.json();}catch{throw Error('Облачный сервер вернул неожиданный ответ (HTTP '+r.status+').');}if(!r.ok||j.error)throw Error(j.error||((r.status===401)?'Сессия истекла. Войдите заново.':j.message||'Ошибка сервера (HTTP '+r.status+').'));return j;}
function showConnection(ok,extra=''){let msg=ok?'● Облачный сервер подключён':'● Нет связи с облачным сервером';note('connBadge',msg+(extra?' · '+extra:''),ok?'good':'bad');note('localStatus',msg,ok?'good':'bad');}
async function checkLocal(){try{let j=await responseJSON(await cloudReq('health',{},undefined,false));if(j.service!=='PhotoLink'||j.user.id!==account?.id)throw Error('Не удалось подтвердить сессию.');showConnection(true,['3.4','4.1'].includes(j.version)?'v'+j.version:'обновите серверную функцию');return true;}catch(e){showConnection(false,e.message);return false;}}
$('connCheck').onclick=async()=>{let b=$('connCheck');b.disabled=true;try{await checkLocal();}finally{b.disabled=false;}};
// Optional per-account local history. IndexedDB transactions avoid collisions across tabs.
function openHistory(){if(!historyDB)historyDB=new Promise((resolve,reject)=>{let r=indexedDB.open('photolink-cloud-v3',1);r.onupgradeneeded=()=>r.result.createObjectStore('fingerprints');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(Error('Не удалось открыть локальную историю браузера.'));});return historyDB;}
async function historyRequest(route,p){if(!account)throw Error('Войдите в PhotoLink.');let db=await openHistory(),prefix=account.id+':',src=prefix+'v:'+p.source+':';return new Promise((resolve,reject)=>{let t=db.transaction('fingerprints',route==='claim'?'readwrite':'readonly'),s=t.objectStore('fingerprints'),result; t.onerror=t.onabort=()=>reject(Error('Не удалось сохранить или прочитать локальную историю.'));t.oncomplete=()=>resolve(result);if(route==='history'){let range=IDBKeyRange.bound(src,src+'\uffff');let r=s.getAllKeys(range);r.onsuccess=()=>{result={variants:r.result.map(k=>String(k).slice(src.length))};};return;}let keys=[src+p.variant,prefix+'p:'+p.pixels,prefix+'f:'+p.file],gets=keys.map(k=>s.get(k)),n=0;for(let r of gets)r.onsuccess=()=>{if(++n===gets.length){let accepted=gets.every(x=>x.result===undefined);if(accepted)for(let k of keys)s.put(true,k);result={accepted};}};});}
async function req(route,params={},body,auth=true){return cloudReq(route,params,body,auth);}
async function jreq(route,params={},body,auth=true){if(route==='history'||route==='claim')return historyRequest(route,params);return responseJSON(await cloudReq(route,params,body,auth));}
function showLogin(message=''){
 $('sessionScreen').classList.add('hide');$('workspace').classList.add('hide');$('loginScreen').classList.remove('hide');
 $('setupNotice').hidden=ready;$('loginBtn').disabled=!ready;
 note('loginStatus',message,message?'bad':'');
}
function showSessionScreen(message,retry=false){
 $('loginScreen').classList.add('hide');$('workspace').classList.add('hide');$('sessionScreen').classList.remove('hide');
 $('sessionTitle').textContent=retry?'Не удалось подключиться':'Открываем PhotoLink';
 $('sessionMessage').textContent=message;
 $('sessionActions').classList.toggle('hide',!retry);
 $('sessionRetry').disabled=!retry;$('sessionOther').disabled=!retry;
}
async function confirmAccount(){
 // Always validate the server-side allowlist before displaying the workspace.
 let r=await cloudReq('health',{},undefined,false);
 if(r.status===401){
   await accessToken(true);
   r=await cloudReq('health',{},undefined,false);
 }
 let j;
 try{j=await responseJSON(r);}catch(e){if(r.status===401||r.status===403&&/Доступ к PhotoLink не выдан/i.test(e.message)){clearSession();}throw e;}
 if(j.service!=='PhotoLink'||!j.user?.id)throw Error('Сервер PhotoLink не настроен.');
 account=j.user;$('accountEmail').textContent=account.email;
 $('loginScreen').classList.add('hide');$('sessionScreen').classList.add('hide');$('workspace').classList.remove('hide');
 showConnection(true);render();
}
async function resumeSession(){
 if(restoring)return;
 if(!ready){showLogin();return;}
 if(!session){session=loadSession();if(!session){showLogin();return;}}
 restoring=true;showSessionScreen('Восстанавливаем сохранённую сессию…');
 try{await confirmAccount();}
 catch(e){
   if(!session){showLogin(e.message||'Войдите заново.');}
   else showSessionScreen((e.message||'Не удалось проверить сессию.')+' Сохранённый вход не удалён.',true);
 }finally{restoring=false;}
}
$('sessionRetry').onclick=()=>resumeSession();
$('sessionOther').onclick=()=>{if(restoring)return;clearSession();showLogin();};
$('loginShow').onclick=()=>{let p=$('loginPassword');p.type=p.type==='password'?'text':'password';$('loginShow').textContent=p.type==='password'?'Показать':'Скрыть';};
$('loginForm').onsubmit=async e=>{
 e.preventDefault();if(!ready||restoring)return;let b=$('loginBtn');if(b.disabled)return;
 b.disabled=true;note('loginStatus','Проверяем учётную запись…');
 try{rememberSession(await authCall('token?grant_type=password',{email:$('loginEmail').value.trim(),password:$('loginPassword').value}));$('loginPassword').value='';await resumeSession();}
 catch(err){clearSession();showLogin(err.message||'Не удалось войти.');}
 finally{$('loginPassword').value='';b.disabled=!ready;}
};
function size(n){return n>=1048576?(n/1048576).toFixed(1)+' МБ':Math.ceil(n/1024)+' КБ';}
function add(list){if(busy||batch||processing||checking)return;let skipped=0,added=0;for(let f of list){if(files.length>=100||!/\.(jpg|jpeg|png|webp)$/i.test(f.name)||f.size<=0||f.size>max){skipped++;continue;}let url=URL.createObjectURL(f);let item={original:f,originalPreview:url,file:f,preview:url,processed:false,prepError:'',status:'Ожидает обработки',link:'',direct:'',error:'',path:''};files.push(item);if(!selected)selected=item;added++;}if(added){prepMode='pending';note('prepMsg','');}note('fileMsg',skipped?'Пропущено: '+skipped+' (тип, размер или лимит файлов).':'',skipped?'bad':'');render();}
function el(tag,cls,text){let e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
function move(i,j){if(busy||checking||batch||processing||j<0||j>=files.length)return;[files[i],files[j]]=[files[j],files[i]];render();}
function freeItem(f){if(f.preview!==f.originalPreview)URL.revokeObjectURL(f.preview);URL.revokeObjectURL(f.originalPreview);}
function remove(i){if(busy||batch||processing||checking)return;let f=files[i];freeItem(f);files.splice(i,1);if(selected===f)selected=files[Math.min(i,files.length-1)]||null;if(!files.length){prepMode='pending';settingsDirty=false;}render();}
function action(text,title,fn,disabled){let b=el('button','',text);b.title=title;b.setAttribute('aria-label',title);b.disabled=disabled;b.onclick=fn;return b;}
function links(){let mode=$('mode').value;return files.map(f=>({name:(f.uploadFile||f.file).name,url:mode==='direct'?f.direct:mode==='image'?f.imageLink:f.link,path:f.path,item:f})).filter(x=>x.url);}
function output(){
 const mode=$('mode').value,ls=links(),stat=linkCheckSummary(),image=mode==='image',ready=image?stat.complete:ls.length>0;
 let sep=$('separator').value;sep=sep==='newline'?'\n':sep==='custom'?$('custom').value:sep;
 $('custom').classList.toggle('hide',$('separator').value!=='custom');
 $('directBox').classList.toggle('hide',mode!=='direct');$('linkChecks').classList.toggle('hide',!image);
 $('linkNotice').classList.toggle('hide',mode==='direct');
 $('linkNotice').textContent=image?'Ссылки открывают сам файл. Доступ зависит от публикации на Яндекс Диске и доступности серверной функции.':'Публичная ссылка открывает страницу фото на Диске, а не обязательно сам файл.';
 $('linkCheckCount').textContent=stat.ok+' из '+stat.n+' доступно'+(stat.failed?' · ошибок '+stat.failed:'')+(stat.slow?' · медленных '+stat.slow:'');
 $('linkCheckHint').textContent=stat.slow?'Ответ дольше 8 секунд отмечен как медленный. Это ориентир PhotoLink, а не официальный лимит Авито.':stat.failed?'Повторите проверку: фото, уже загруженные на Диск, повторно загружать не нужно.':'Строка для Авито появится, когда все фото скачаны и их содержимое проверено.';
 $('recheckLinks').disabled=busy||checking||processing||exited||!stat.published;
 $('output').value=ready?ls.map(x=>x.url).join(sep):'';
 $('outNote').textContent=image?stat.complete?'Готово: '+stat.n+' из '+stat.n+' ссылок.':stat.published?'Ожидает полной проверки · '+stat.ok+' из '+stat.n:'Ссылки появятся после загрузки и проверки.':ls.length?(ls.length===files.length?'Готово: ':'Внимание: неполный результат — ')+ls.length+' из '+files.length+' ссылок.':mode==='direct'?'Нажмите «Получить / обновить прямые ссылки» после публикации.':'Ссылки появятся после загрузки.';
 $('outNote').className='hint'+(image?stat.published&&!stat.complete||stat.slow?' warntext':'':ls.length&&ls.length<files.length?' warntext':'');
 if(image&&files.some(f=>f.link&&!f.imageLink)){$('outNote').textContent='Часть прямых ссылок не получена. Проверьте функцию Supabase; обычные публичные ссылки сохранены.';$('outNote').className='hint warntext';}
 for(let id of ['copy','txt','csv'])$(id).disabled=!ready||busy||exited;
 $('direct').disabled=busy||!stat.published||exited;
 let rl=$('resultlist');rl.replaceChildren();$('resultCount').textContent=ls.length+' ссылок';
 const rows=image?files.filter(f=>f.link).map(f=>({name:(f.uploadFile||f.file).name,url:f.imageLink,item:f})):ls;
 for(let l of rows){let d=el('div','result');d.append(el('b','',l.name));if(l.url){let a=el('a','',l.url);a.href=l.url;a.target='_blank';a.rel='noopener noreferrer';d.append(a);}if(image)d.append(el('small','linkHealth '+linkCheckClass(l.item.linkCheck),l.url?linkCheckLabel(l.item.linkCheck):'Прямая ссылка отсутствует. Проверьте функцию Supabase.'));rl.append(d);}
 if(!rows.length)rl.append(el('div','empty','Нет готовых ссылок'));
}
function render(){let done=files.filter(f=>f.link).length,errs=files.filter(f=>f.error).length,n=files.length,lock=busy||checking||!!batch||exited||processing;
$('fileCount').textContent=n+' файлов · '+size(files.reduce((a,f)=>a+f.file.size,0));$('total').textContent=String(n).padStart(2,'0');$('done').textContent=String(done).padStart(2,'0');$('errors').textContent=String(errs).padStart(2,'0');
let list=$('list');list.replaceChildren();files.forEach((f,i)=>{let r=el('div','file'+(f===selected&&view==='prep'?' selected':''));r.append(el('div','idx',String(i+1).padStart(2,'0')));let img=el('img','thumb');img.src=f.preview;img.alt='';img.loading='lazy';img.onclick=()=>{selected=f;render();};img.tabIndex=0;img.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();selected=f;render();}};img.onerror=()=>{img.removeAttribute('src');};r.append(img);let txt=el('div');let nm=el('div','fname',view==='prep'?f.original.name:(f.uploadFile||f.file).name);nm.title=(view==='disk'?(f.uploadFile||f.file):f.file).name;nm.onclick=()=>{selected=f;render();};nm.tabIndex=0;nm.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();selected=f;render();}};let st=el('small',(f.error||f.prepError)?'bad':f.link||f.processed?'good':'',size((view==='disk'?(f.uploadFile||f.file):f.file).size)+' · '+(view==='prep'?(f.prepError||(f.processed?'Проверено · '+f.cropLabel:f.status)):(f.error||(!batch&&!busy&&!f.processed?'Без обрезки':f.status)+(f.verified?' · '+f.cropLabel:''))));txt.append(nm,st);if(view==='disk'&&f.uploadInfo)txt.append(el('small','hint',f.uploadInfo.w+' × '+f.uploadInfo.h+' px · '+size(f.uploadInfo.before)+' → '+size(f.uploadFile.size)));r.append(txt);let ac=el('div','actions');if(!batch){ac.append(action('↑','Выше',()=>move(i,i-1),lock||i===0),action('↓','Ниже',()=>move(i,i+1),lock||i===n-1),action('×','Удалить',()=>remove(i),lock));}else if(f.link){ac.append(el('span','good','✓'));}r.append(ac);list.append(r);});if(!n)list.append(el('div','empty','Очередь пуста. Добавьте фотографии.'));
for(let id of ['choose','cloudChoose','picker','sort','clear'])$(id).disabled=lock;$('scope').disabled=busy||!!batch||exited||processing;$('token').disabled=busy||checking||exited;$('check').disabled=busy||checking||exited;$('consent').disabled=busy||exited;$('reset').disabled=busy||checking||exited||processing;$('exit').disabled=busy||checking||exited||processing;$('start').disabled=busy||checking||processing||view!=='disk'||!n||done===n||!$('consent').checked||exited;$('start').textContent=n&&done===n?'Все фотографии загружены':batch?'Продолжить / повторить ошибки':'Загрузить и получить ссылки';$('cancel').disabled=!busy||stop||exited;let pct=n?Math.round((done+errs)/n*100):0;$('percent').textContent=pct+'%';$('progress').style.width=pct+'%';$('batchInfo').textContent=batch?'Папка на Диске: '+batch:'';output();renderPrep();renderDestination();renderUploadFormat();suiteStats();}
$('choose').onclick=()=>$('picker').click();$('picker').onchange=e=>{add(e.target.files);e.target.value='';};let drop=$('drop');['dragenter','dragover'].forEach(x=>drop.addEventListener(x,e=>{e.preventDefault();if(!busy&&!batch&&!processing)drop.classList.add('active');}));['dragleave','drop'].forEach(x=>drop.addEventListener(x,e=>{e.preventDefault();drop.classList.remove('active');}));drop.addEventListener('drop',e=>add(e.dataTransfer.files));document.addEventListener('dragover',e=>e.preventDefault());document.addEventListener('drop',e=>e.preventDefault());
$('sort').onclick=()=>{if(busy||batch||processing||checking)return;files.sort((a,b)=>natural.compare(a.original.name,b.original.name));render();};$('clear').onclick=()=>{if(busy||processing||checking||batch)return;files.forEach(freeItem);files=[];selected=null;prepMode='pending';settingsDirty=false;rejectedVariants=0;note('prepMsg','');render();};$('reset').onclick=()=>{if(busy||checking||processing)return;if(batch&&!confirm('Начать новую партию? Уже загруженные фото останутся на Диске; текущий список ссылок будет очищен.'))return;batch='';startOp='';$('clear').onclick();$('consent').checked=false;note('fileMsg','');note('outputStatus','');$('progressText').textContent='Готов к загрузке';switchView('prep');};
$('show').onclick=()=>{let t=$('token');t.type=t.type==='password'?'text':'password';$('show').textContent=t.type==='password'?'Показать':'Скрыть';};$('token').oninput=()=>{if(!batch){destinationPath='disk:/';$('destSeparate').checked=true;startOp='';renderDestination();}note('authStatus','Токен изменён. Проверьте подключение.');};$('scope').onchange=()=>{startOp='';note('authStatus','Проверьте доступ к выбранной папке.');renderDestination();};$('consent').onchange=render;
function openOAuth(id,status){id=id.trim();if(!/^[a-zA-Z0-9_-]{10,100}$/.test(id)){note(status,'Вставьте Client ID приложения.','bad');return;}for(const field of ['clientid','prepClientId','sourceClientId'])$(field).value=id;note(status,'Разрешите доступ в новой вкладке, затем скопируйте токен или полный адрес.');window.open('https://oauth.yandex.ru/authorize?response_type=token&client_id='+encodeURIComponent(id),'_blank','noopener,noreferrer');}
$('getToken').onclick=()=>openOAuth($('clientid').value,'oauthStatus');
$('prepGetToken').onclick=()=>openOAuth($('prepClientId').value,'prepOAuthStatus');
$('sourceGetToken').onclick=()=>{if(!sourceBusy)openOAuth($('sourceClientId').value,'sourceStatus');};
$('prepSaveToken').onclick=async()=>{if(busy||processing||checking||batch)return;let old=$('token').value; $('token').value=$('prepToken').value;try{let t=validateToken();$('token').value=t;}catch(e){$('token').value=old;note('prepOAuthStatus',e.message,'bad');return;} $('token').oninput();$('prepToken').value='';checking=true;render();note('prepOAuthStatus','Проверяем доступ…');try{await destinationRequest('check-target',destinationParams());note('prepOAuthStatus','Диск подключён. Токен сохранён на текущую сессию.','good');}catch(e){note('prepOAuthStatus',e.message,'bad');}finally{checking=false;render();}};

$('check').onclick=async()=>{if(!token()){note('authStatus','Введите OAuth-токен.','bad');return;}checking=true;render();note('authStatus','Проверяем доступ…');try{await destinationRequest('check-target',destinationParams());note('authStatus','Подключено. Доступ к выбранной папке есть.','good');}catch(e){note('authStatus',e.message,'bad');await checkLocal();}finally{checking=false;render();}};
async function upload(f,i){let file=f.uploadFile||f.file;let v=await destinationRequest('upload-target',{...destinationParams(),batch,op:startOp,index:i+1,name:file.name},file);if(!v.link||!v.path)throw Error('Ссылка не получена. Повторите файл.');f.link=v.link;f.path=v.path;f.imageLink=typeof v.imagePath==='string'&&/^\/functions\/v1\/photolink\/image\/[A-Za-z0-9_-]+\/[a-f0-9]{64}\/photo\.(jpeg|jpg|png|webp)$/.test(v.imagePath)?base+v.imagePath:'';f.status='Готово';delete f.linkCheck;render();}
$('start').onclick=async()=>{if(busy||checking||processing||!files.length||view!=='disk'||!$('consent').checked)return;if(!token()){note('authStatus','Сначала введите OAuth-токен.','bad');$('token').focus();return;}busy=true;stop=false;note('fileMsg','');note('outputStatus','');render();try{if(!batch){await prepareUploads();if(stop){$('progressText').textContent='Подготовка остановлена';return;}$('progressText').textContent='Подготавливаем папку назначения…';if(!startOp){let d=new Date(),stamp=d.toISOString().replace(/[-:]/g,'').slice(0,15).replace('T','-');startOp=stamp+'-'+Array.from(crypto.getRandomValues(new Uint8Array(6)),x=>x.toString(16).padStart(2,'0')).join('');}let result=await destinationRequest('start-target',{...destinationParams(),op:startOp});if(typeof result.batch!=='string'||!result.batch)throw Error('Сервер не подтвердил папку назначения.');batch=result.batch;if($('scope').value==='disk')folderPreference('dest',destinationPath);render();}for(let i=0;i<files.length;i++){if(stop)break;let f=files[i];if(f.link)continue;f.error='';f.status='Передача фото';$('progressText').textContent='Файл '+(i+1)+' из '+files.length;render();try{await upload(f,i);}catch(e){f.error=e.message||'Ошибка связи';f.status='Ошибка';render();if(/Токен недействителен|Доступ запрещён|Нет связи с облачным сервером|Сессия истекла|Доступ к PhotoLink не выдан/.test(f.error))break;}}if(!stop&&files.some(f=>f.link))await verifyPublishedPhotos();let d=files.filter(f=>f.link).length;$('progressText').textContent=stop?'Остановлено после текущего файла':d===files.length?(linkCheckSummary().complete?'Все фотографии и ссылки проверены':'Фото загружены — проверьте ссылки'):'Готово '+d+' из '+files.length+' — можно повторить';note('fileMsg',d===files.length?(linkCheckSummary().complete?'Партия успешно завершена.':'Фото загружены. Повторите проверку ссылок.'):stop?'Нажмите «Продолжить», чтобы обработать оставшиеся фото.':'Проверьте ошибки. Успешные фото повторно не загружаются.',d===files.length&&linkCheckSummary().complete?'good':'');}catch(e){note('fileMsg',e.message,'bad');$('progressText').textContent='Не удалось начать загрузку';}finally{busy=false;stop=false;render();}};
$('cancel').onclick=()=>{stop=true;$('cancel').disabled=true;$('progressText').textContent='Остановка после текущего файла…';};
$('direct').onclick=async()=>{busy=true;stop=false;render();note('outputStatus','Получаем временные прямые ссылки…');let fail=0;try{for(let f of files){f.direct='';}for(let f of files){if(stop)break;if(!f.link)continue;try{f.direct=(await jreq('direct',{public:f.link},undefined,false)).link;}catch(e){fail++;note('outputStatus','Ошибка прямой ссылки: '+e.message,'bad');}output();}let n=files.filter(f=>f.direct).length;note('outputStatus','Получено прямых ссылок: '+n+(fail?'. Ошибок: '+fail:''),fail?'bad':'good');}finally{busy=false;stop=false;render();}};
for(let id of ['separator','custom','mode'])$(id).addEventListener('input',()=>{note('outputStatus','');output();});
$('copy').onclick=async()=>{if($('copy').disabled)return;let text=$('output').value;try{await navigator.clipboard.writeText(text);}catch{let a=$('output');a.focus();a.select();if(!document.execCommand('copy')){note('outputStatus','Нажмите Ctrl+C, чтобы скопировать выделенный текст.','bad');return;}}note('outputStatus','Строка скопирована.','good');};
function save(text,name,type){let url=URL.createObjectURL(new Blob([text],{type})),a=el('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);}
$('txt').onclick=()=>!$('txt').disabled&&save($('output').value,'PhotoLink-links.txt','text/plain;charset=utf-8');const csvCell=s=>'"'+String(s).replace(/^[=+\-@\t\r]/,"'$&").replace(/"/g,'""')+'"';$('csv').onclick=()=>!$('csv').disabled&&save('\ufeff'+['Файл;Ссылка;Путь на Диске',...links().map(l=>[l.name,l.url,l.path].map(csvCell).join(';'))].join('\r\n'),'PhotoLink-links.csv','text/csv;charset=utf-8');
$('exit').onclick=async()=>{if(busy||checking||processing)return;if(!confirm('Выйти из PhotoLink? Несохранённые ссылки и текущая очередь будут очищены.'))return;exited=true;$('exit').disabled=true;const access=session?.access;clearSession();try{if(access)await authCall('logout?scope=local',undefined,access);}catch{}finally{clearSession();$('token').value='';files.forEach(freeItem);location.reload();}};
// Local batch processing. The original File objects are retained throughout.
function canGoDisk(){return files.length>0&&!settingsDirty&&files.every(f=>f.processed&&f.verified&&f.fileHash&&f.pixelHash)&&new Set(files.map(f=>f.fileHash)).size===files.length&&new Set(files.map(f=>f.pixelHash)).size===files.length;}
function switchView(next){
 if(busy||checking||processing||sourceBusy||destBusy||exited||generating)return;
 view=next;
 const p=next==='prep';
 $(p?'prepSlot':'diskSlot').append($('queuePanel'));
 $('uploadControls').classList.toggle('hide',p);
 suiteView(next);render();
}
function setPreview(imgId,emptyId,url){let img=$(imgId),empty=$(emptyId);img.hidden=!url;empty.hidden=!!url;if(url){if(img.getAttribute('src')!==url)img.src=url;}else img.removeAttribute('src');}
function renderPrep(){let n=files.length,done=files.filter(f=>f.processed).length,failed=files.filter(f=>f.prepError).length,locked=busy||processing||!!batch||exited;let pct=n?Math.round(done/n*100):0;$('prepProgress').style.width=pct+'%';$('prepPercent').textContent=pct+'%';if(!processing)$('prepProgressText').textContent=!n?'Добавьте фотографии':settingsDirty?'Настройки изменились — обработайте заново':done===n?'Обработка и проверка завершены':done+' из '+n+' обработано'+(failed?' · ошибок: '+failed:'');for(let id of ['prepPreset','prepFormat','prepQuality','prepRename','cropMin','cropMax','cropEdge','cropMode','useHistory'])$(id).disabled=locked;$('prepRun').disabled=locked||!n;$('prepRun').textContent=!processing&&done===n&&n&&!settingsDirty?'Обработать заново':'Автообработка и проверка';$('prepStop').disabled=!processing||prepStop;$('toDisk').disabled=busy||checking||processing||exited;$('toDisk').classList.toggle('primary',canGoDisk());$('prepRun').classList.toggle('primary',!canGoDisk());$('autoNext').disabled=locked;$('openSettings').disabled=locked;$('openReport').disabled=!n||processing;$('diskReport').disabled=!n||processing;updateSettingsSummary();$('verifiedCount').textContent=files.filter(f=>f.verified).length+' / '+n;$('collisionCount').textContent=String(rejectedVariants);$('tabPrep').disabled=busy||checking||processing||exited;$('tabDisk').disabled=busy||checking||processing||exited;$('savePhoto').disabled=locked||!selected||!selected.processed;let f=selected;setPreview('beforePhoto','beforeEmpty',f?f.originalPreview:'');setPreview('afterPhoto','afterEmpty',f&&f.processed?f.preview:'');$('previewName').textContent=f?f.original.name:'Выберите фото в очереди';$('beforeSize').textContent=f?size(f.original.size)+(f.originalDim?' · '+f.originalDim:''):'';$('afterSize').textContent=f&&f.processed?size(f.file.size)+' · '+f.dim+' · '+f.cropLabel:'';$('afterEmpty').textContent=f&&f.prepError?f.prepError:'Ожидает обработки';}
function restore(f){delete f.uploadFile;delete f.uploadHash;delete f.uploadInfo;delete f.linkCheck;if(f.preview!==f.originalPreview)URL.revokeObjectURL(f.preview);f.file=f.original;f.preview=f.originalPreview;f.processed=false;f.verified=false;f.fileHash='';f.pixelHash='';f.cropLabel='';f.dim='';f.prepError='';f.status='Ожидает обработки';}
function dirty(){$('diskFormat').value=$('prepFormat').value;settingsDirty=files.some(f=>f.processed)||settingsDirty;prepMode='pending';note('prepMsg',settingsDirty?'Новые настройки применятся после повторной обработки.':'');render();}
for(let id of ['prepPreset','prepFormat','prepQuality','prepRename','cropMin','cropMax','cropEdge','cropMode','useHistory'])$(id).onchange=()=>{if(id==='prepPreset')$('presetHint').textContent=$('prepPreset').value==='gentle'?'Без цветокоррекции. Метаданные не переносятся; PNG — без потерь.':'Очень лёгкое изменение яркости (до ±0,5%) и контраста (до ±0,3%) для каждого фото. Проверьте точность цвета товара по предпросмотру.';updateSettingsSummary();dirty();};
function updateSettingsSummary(){let auto=$('cropMode').value==='adaptive';$('manualCrop').classList.toggle('hide',auto);$('cropModeHint').classList.toggle('hide',!auto);$('autoTitle').textContent=auto?'Умный подбор обрезки':'Обрезка по вашим настройкам';let fmt=$('prepFormat').value==='source'?'исходный формат':$('prepFormat').selectedOptions[0].textContent;$('settingsSummary').textContent=(auto?'Автоматически':$('cropMin').value+'–'+$('cropMax').value+' px')+' · качество '+Math.round(Number($('prepQuality').value)*100)+'% · '+fmt;$('autoHint').textContent=(auto?'Начинаем с 1 px; увеличиваем обрезку только при совпадении.':'Подбираем разные края в заданных пределах.')+($('prepPreset').value==='gentle'?' Без цветокоррекции.':' С мягкой коррекцией яркости и контраста.')+' Исходники остаются без изменений.';$('scopeHint').textContent='SHA-256 файла и декодированных пикселей: '+($('useHistory').checked?'текущая партия и история этого браузера.':'только текущая партия.')+' Это точное сравнение, не визуальное сходство.';}
$('openSettings').onclick=()=>{updateSettingsSummary();$('settingsDialog').showModal();};
$('closeSettings').onclick=$('applySettings').onclick=()=>$('settingsDialog').close();
$('resetSettings').onclick=()=>{let defaults={cropMode:'adaptive',cropMin:'1',cropMax:'12',cropEdge:'auto',prepPreset:'gentle',prepFormat:'jpeg',prepQuality:'0.98'};for(let [id,v] of Object.entries(defaults))$(id).value=v;$('prepRename').checked=true;$('useHistory').checked=false;$('autoNext').checked=true;$('prepPreset').onchange();};
function showReport(){let n=files.length,verified=files.filter(f=>f.verified&&f.processed).length;let unique=new Set(files.filter(f=>f.verified).map(f=>f.pixelHash)).size;let scope=$('useHistory').checked?' · с историей этого браузера':' · внутри партии';$('reportSummary').textContent=(canGoDisk()?'Все готовые фотографии различаются по точным отпечаткам. ':'Проверка ещё не завершена. ')+verified+' из '+n+' проверено · '+unique+' разных пиксельных отпечатков'+scope+'.';let list=$('reportList');list.replaceChildren();for(let [i,f] of files.entries()){let row=el('div','reportItem');row.append(el('b','',(i+1)+'. '+f.original.name));row.append(el('small',f.verified?'good':f.prepError?'bad':'',f.verified?(f.cropLabel+' · '+f.dim+' · SHA-256 файла '+f.fileHash.slice(0,16)+'… · пиксели '+f.pixelHash.slice(0,16)+'…'):(f.prepError||'Ожидает обработки')));list.append(row);}$('reportDialog').showModal();}
$('openReport').onclick=$('diskReport').onclick=showReport;$('closeReport').onclick=$('reportDone').onclick=()=>$('reportDialog').close();
$('tabPrep').onclick=()=>switchView('prep');$('tabDisk').onclick=()=>switchView('disk');$('toDisk').onclick=()=>switchView('disk');
function randomSuffix(){return Array.from(crypto.getRandomValues(new Uint8Array(5)),x=>x.toString(16).padStart(2,'0')).join('');}
async function verifyStatic(file,ext){if(ext==='jpg'||ext==='jpeg')return;let b=new Uint8Array(await file.arrayBuffer()),d=new DataView(b.buffer),str=(i,n)=>String.fromCharCode(...b.subarray(i,i+n));if(ext==='png'){if(b.length<8||str(1,3)!=='PNG')throw Error('Файл не является PNG');let i=8;while(i+12<=b.length){let len=d.getUint32(i);if(len>b.length-i-12)throw Error('Повреждён PNG');let type=str(i+4,4);if(type==='acTL')throw Error('Анимированный PNG не поддерживается для кадрирования');if(type==='IEND')break;i+=len+12;}}else if(ext==='webp'){if(b.length<12||str(0,4)!=='RIFF'||str(8,4)!=='WEBP')throw Error('Файл не является WebP');let i=12;while(i+8<=b.length){let type=str(i,4),len=d.getUint32(i+4,true);if(len>b.length-i-8)throw Error('Повреждён WebP');if(type==='ANIM'||type==='ANMF')throw Error('Анимированный WebP не поддерживается для кадрирования');i+=8+len+(len%2);}}}

const formatMime=ext=>({jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp'})[ext];
const fileExt=file=>file.name.split('.').pop().toLowerCase();
function renderUploadFormat(){
 const n=files.length,verified=files.filter(f=>f.verified&&f.processed).length,auto=$('avitoOptimize').checked;
 const locked=busy||checking||processing||!!batch||exited;
 $('avitoOptimize').disabled=locked;$('diskFormat').disabled=locked;
 const fmt=$('diskFormat');if(auto&&!['jpeg','jpg'].includes(fmt.value))fmt.value='jpeg';
 for(const option of (fmt.options||[]))option.disabled=auto&&!['jpeg','jpg'].includes(option.value);
 $('diskFormatHint').textContent=auto?'Оптимизация включена: сохраняем пропорции, не увеличиваем маленькие фото. Для PNG/WebP с прозрачностью используется белый фон.':'Качество перекодирования JPEG / WebP: '+Math.round(Number($('prepQuality').value)*100)+'%. Обрезанные фото сохраняют кадрирование. PNG и WebP с прозрачностью при преобразовании в JPEG получают белый фон.';
 $('diskVerified').textContent=!n?'Добавьте фотографии с компьютера или Диска.':batch?'Файлы для этой партии подготовлены. Формат и оптимизация зафиксированы.':canGoDisk()?'Все '+n+' фото прошли проверку. После оптимизации снова проверим точное совпадение файлов и пикселей.':verified+' из '+n+' фото проверено. Можно загрузить фотографии без обрезки.';
}
$('avitoOptimize').onchange=()=>{if(batch||busy)return;clearUploadPreparation();render();};
$('diskFormat').onchange=()=>{if(batch||busy)return;clearUploadPreparation();render();};
async function convertUpload(file,format){
 const ext=fileExt(file),ending=format==='source'?ext:format,type=formatMime(ending);
 if(!type||!formatMime(ext))throw Error('Неподдерживаемый формат фотографии');
 await verifyStatic(file,ext);
 // A JPEG file with .jpg or .jpeg uses the same encoding. Preserve bytes when possible.
 if(formatMime(ext)===type){
   if(ending===ext)return file;
   return new File([file],file.name.replace(/\.[^.]+$/,'.'+ending),{type,lastModified:file.lastModified});
 }
 let image,canvas;
 try{
   image=await createImageBitmap(file,{imageOrientation:'from-image'});
   const w=image.width,h=image.height;if(!w||!h||w*h>32000000||w>16384||h>16384)throw Error('Слишком большое разрешение (лимит 32 Мп, сторона до 16384 px)');
   canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
   const ctx=canvas.getContext('2d',{alpha:type!=='image/jpeg',colorSpace:'srgb'});
   if(!ctx)throw Error('Не удалось создать изображение');
   if(type==='image/jpeg'){ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h);}
   ctx.drawImage(image,0,0);
   const blob=await new Promise((ok,fail)=>canvas.toBlob(b=>b?ok(b):fail(Error('Не удалось сохранить изображение')),type,Number($('prepQuality').value)));
   if(blob.type!==type)throw Error('Браузер не поддерживает выбранный формат');
   if(blob.size>max)throw Error('Файл после перекодирования больше 20 МБ. Выберите другой формат.');
   return new File([blob],file.name.replace(/\.[^.]+$/,'.'+ending),{type,lastModified:Date.now()});
 }finally{image?.close();if(canvas){canvas.width=0;canvas.height=0;}}
}
async function prepareUploads(){
 const auto=$('avitoOptimize').checked,format=auto&&$('diskFormat').value!=='jpg'?'jpeg':$('diskFormat').value,
 check=canGoDisk(),usedFiles=new Set(),usedPixels=new Set(),prepared=[];
 for(let i=0;i<files.length;i++){
   if(stop)return;
   const f=files[i];$('progressText').textContent=(auto?'Оптимизация ':'Подготовка формата ')+(i+1)+' из '+files.length;
   try{
     let input=f.file,ceiling=AVITO_LONG;
     for(let attempt=0;;attempt++){
       if(stop)return;
       const opt=auto?await optimizeForAvito(input,format,ceiling):null;
       const result=opt?opt.file:await convertUpload(input,format),hash=await fileDigest(result);
       let pixels=f.pixelHash;
       if(check&&hash!==f.fileHash){
         const bmp=await createImageBitmap(result),canvas=document.createElement('canvas');
         try{pixels=await pixelDigest(result,canvas,bmp.width,bmp.height);}finally{bmp.close();canvas.width=0;canvas.height=0;}
       }
       if(check&&(usedFiles.has(hash)||usedPixels.has(pixels))){
         if(!opt||attempt>=100||Math.max(opt.w,opt.h)<=1)throw Error('После оптимизации возникло точное совпадение. Повторите обработку фото или отключите автооптимизацию.');
         ceiling=Math.max(opt.w,opt.h)-1;await new Promise(r=>setTimeout(r,0));continue;
       }
       if(check){usedFiles.add(hash);usedPixels.add(pixels);}
       prepared.push({result,hash,info:opt?{w:opt.w,h:opt.h,quality:opt.quality,before:input.size}:null});break;
     }
   }catch(e){if(stop)return;throw Error(f.file.name+': '+e.message);}
 }
 if(!stop){files.forEach((f,i)=>{f.uploadFile=prepared[i].result;f.uploadHash=prepared[i].hash;f.uploadInfo=prepared[i].info;delete f.linkCheck;});render();}
}

const textEncoder=new TextEncoder();
function hexDigest(bytes){return Array.from(bytes,x=>x.toString(16).padStart(2,'0')).join('');}
async function sha256(bytes){if(!crypto.subtle)throw Error('Для проверки SHA-256 откройте программу по HTTPS в современном браузере.');return new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));}
async function fileDigest(file){return hexDigest(await sha256(await file.arrayBuffer()));}
function cropKey(c){return c.join('-');}
function cropText(c){let names=['слева','сверху','справа','снизу'];return c.map((v,i)=>v?names[i]+' '+v+' px':'').filter(Boolean).join(', ');}
// All crops are applied to the original, never cumulatively or after resizing.
function* crops(w,h,o){
 let xMax=Math.min(o.cropMax,w-1,Math.max(1,Math.floor(w*.05))),yMax=Math.min(o.cropMax,h-1,Math.max(1,Math.floor(h*.05)));
 let sides=[0,1,2,3],map={left:0,top:1,right:2,bottom:3};if(o.edge in map)sides=[map[o.edge]];
 else {let offset=crypto.getRandomValues(new Uint8Array(1))[0]%4;sides=sides.slice(offset).concat(sides.slice(0,offset));}
 let min=o.cropMin,limit=o.edge==='auto'?xMax+yMax:Math.max(xMax,yMax);
 // At a given total number of pixels removed, prefer just one edge.
 for(let sum=min;sum<=limit;sum++){
   for(let side of sides){if(sum>(side%2?yMax:xMax))continue;let c=[0,0,0,0];c[side]=sum;yield c;}
   if(o.edge!=='auto'||sum<min*2)continue;
   for(let x=Math.max(min,sum-yMax);x<=Math.min(xMax,sum-min);x++){
     let y=sum-x;for(let a of [0,2])for(let b of [1,3]){let c=[0,0,0,0];c[a]=x;c[b]=y;yield c;}
   }
 }
}
async function pixelDigest(blob,canvas,w,h){let bitmap=await createImageBitmap(blob);try{if(bitmap.width!==w||bitmap.height!==h)throw Error('Размер сохранённого фото не совпал с размером кадрирования.');canvas.width=w;canvas.height=h;let ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(bitmap,0,0);let blockRows=Math.max(1,Math.floor(1048576/(w*4))),parts=new Uint8Array(8+32*Math.ceil(h/blockRows));let dv=new DataView(parts.buffer);dv.setUint32(0,w);dv.setUint32(4,h);let pos=8;for(let y=0;y<h;y+=blockRows){let block=ctx.getImageData(0,y,w,Math.min(blockRows,h-y)).data;parts.set(await sha256(block),pos);pos+=32;}return hexDigest(await sha256(parts));}finally{bitmap.close();}}
function isFlatSmall(source,w,h){if(w*h>1000000)return false;let c=document.createElement('canvas');c.width=w;c.height=h;try{let ctx=c.getContext('2d',{willReadFrequently:true,colorSpace:'srgb'});ctx.drawImage(source,0,0);let rgba=ctx.getImageData(0,0,w,h).data;let pixels=new Uint32Array(rgba.buffer,rgba.byteOffset,rgba.byteLength/4),first=pixels[0];for(let i=1;i<pixels.length;i++)if(pixels[i]!==first)return false;return true;}finally{c.width=0;c.height=0;}}
async function prepareOne(f,opts,cache,used){let ext=f.original.name.split('.').pop().toLowerCase();if(!['jpg','jpeg','png','webp'].includes(ext))throw Error('Обработка поддерживает JPG, PNG и WebP.');await verifyStatic(f.original,ext);let source=null,canvas=null;try{try{source=await createImageBitmap(f.original,{imageOrientation:'from-image'});}catch(e){let im=new Image();im.src=f.originalPreview;await im.decode();source=im;}let w=source.width,h=source.height;if(!w||!h||w*h>32000000||w>16384||h>16384)throw Error('Слишком большое разрешение (лимит 32 Мп, сторона до 16384 px)');f.originalDim=w+' × '+h+' px';let ending=opts.format==='source'?ext:opts.format,type=formatMime(ending);let originalHash=await fileDigest(f.original);let signature=hexDigest(await sha256(textEncoder.encode(JSON.stringify(['crop-v1',originalHash,type,opts.quality,opts.preset]))));if(!cache.has(signature)){let history=opts.history?await jreq('history',{source:signature},undefined,false):{variants:[]};cache.set(signature,{tried:new Set(history.variants),flat:opts.preset==='gentle'&&isFlatSmall(source,w,h),dimensions:new Set()});}let {tried,flat,dimensions}=cache.get(signature);canvas=document.createElement('canvas');let hasCrop=false;for(let crop of crops(w,h,opts)){hasCrop=true;if(prepStop)throw Error('Обработка остановлена.');let key=cropKey(crop);if(tried.has(key)){rejectedVariants++;continue;}let [l,t,r,b]=crop,ow=w-l-r,oh=h-t-b,dimKey=ow+'x'+oh;if(flat&&dimensions.has(dimKey)){tried.add(key);rejectedVariants++;continue;}canvas.width=ow;canvas.height=oh;let ctx=canvas.getContext('2d',{alpha:type!=='image/jpeg',colorSpace:'srgb',willReadFrequently:true});if(!ctx)throw Error('Не удалось создать изображение');if(type==='image/jpeg'){ctx.fillStyle='#fff';ctx.fillRect(0,0,ow,oh);}if(opts.preset==='soft'){let r=crypto.getRandomValues(new Uint32Array(2)),b=0.995+r[0]/4294967295*0.010,c=0.997+r[1]/4294967295*0.006;ctx.filter='brightness('+b.toFixed(5)+') contrast('+c.toFixed(5)+')';}ctx.drawImage(source,l,t,ow,oh,0,0,ow,oh);let blob=await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('Не удалось сохранить изображение')),type,opts.quality));if(blob.type!==type)throw Error('Браузер не поддерживает выбранный формат');if(blob.size>max)throw Error('Обработанный файл больше 20 МБ. Выберите JPEG или меньшее качество');let fileHash=await fileDigest(blob),pixelHash=await pixelDigest(blob,canvas,ow,oh);if(prepStop)throw Error('Обработка остановлена.');let accepted=!used.files.has(fileHash)&&!used.pixels.has(pixelHash);if(accepted&&opts.history){let claim=await jreq('claim',{source:signature,variant:key,pixels:pixelHash,file:fileHash},undefined,false);accepted=claim.accepted;}tried.add(key);if(flat)dimensions.add(dimKey);if(!accepted){rejectedVariants++;$('collisionCount').textContent=String(rejectedVariants);$('prepProgressText').textContent='Совпадение: ищем другой вариант кадрирования…';await new Promise(r=>setTimeout(r,0));continue;}used.files.add(fileHash);used.pixels.add(pixelHash);let stem=f.original.name.replace(/\.[^.]+$/,'');let suffix=opts.rename?'_'+randomSuffix():'';return {file:new File([blob],stem+suffix+'.'+ending,{type,lastModified:Date.now()}),dim:ow+' × '+oh+' px',cropLabel:cropText(crop),fileHash,pixelHash};}if(!hasCrop)throw Error('Изображение слишком маленькое для выбранной обрезки. Уменьшите минимум пикселей.');throw Error(opts.auto?'Не удалось получить ещё один отличный вариант в пределах безопасной обрезки. Используйте другое фото или уменьшите число одинаковых исходников.':'Допустимые варианты исчерпаны. Включите автоматический подбор или расширьте диапазон.');}finally{if(source&&typeof source.close==='function')source.close();if(canvas){canvas.width=0;canvas.height=0;}}}
$('prepRun').onclick=async()=>{if(processing||busy||batch||!files.length)return;let auto=$('cropMode').value==='adaptive',cropMin=auto?1:Number($('cropMin').value),cropMax=auto?100:Number($('cropMax').value);if(!Number.isInteger(cropMin)||!Number.isInteger(cropMax)||cropMin<1||cropMax>100||cropMin>cropMax){note('prepMsg','Укажите целые значения обрезки от 1 до 100 px; минимум не больше максимума.','bad');return;}let opts={preset:$('prepPreset').value,format:$('prepFormat').value,quality:Number($('prepQuality').value),rename:$('prepRename').checked,cropMin,cropMax,edge:auto?'auto':$('cropEdge').value,auto,history:$('useHistory').checked};processing=true;prepStop=false;prepMode='pending';rejectedVariants=0;let complete=false,cache=new Map();if(settingsDirty||files.every(f=>f.processed)){files.forEach(restore);settingsDirty=false;}let used={files:new Set(files.filter(f=>f.processed&&f.verified).map(f=>f.fileHash)),pixels:new Set(files.filter(f=>f.processed&&f.verified).map(f=>f.pixelHash))};for(let f of files){f.prepError='';}note('prepMsg','');render();try{for(let i=0;i<files.length;i++){if(prepStop)break;let f=files[i];if(f.processed&&f.verified)continue;$('prepProgressText').textContent='Обработка и проверка '+(i+1)+' из '+files.length;f.status='Обработка';render();await new Promise(r=>setTimeout(r,10));try{let result=await prepareOne(f,opts,cache,used);if(f.preview!==f.originalPreview)URL.revokeObjectURL(f.preview);delete f.uploadFile;Object.assign(f,result);f.preview=URL.createObjectURL(f.file);f.processed=true;f.verified=true;f.status='Проверено';}catch(e){f.prepError=e.message||'Ошибка обработки';f.status='Ошибка обработки';if(/Нет связи с облачным сервером|Сессия истекла|Доступ к PhotoLink не выдан/.test(f.prepError)){render();break;}}render();}let done=files.filter(f=>f.processed&&f.verified).length;if(done===files.length&&canGoDisk()){prepMode='processed';complete=true;note('prepMsg','Проверено '+done+' из '+files.length+' фото. Все готовые файлы и пиксельные отпечатки различаются. Пропущено вариантов: '+rejectedVariants+'.','good');}else note('prepMsg',(prepStop?'Обработка остановлена. ':'Проверены не все файлы. ')+'Готово '+done+' из '+files.length+'. Можно повторить проверку или перейти на этап 2 без неё.','bad');}finally{processing=false;prepStop=false;render();if(complete&&$('autoNext').checked)switchView('disk');}};
$('prepStop').onclick=()=>{prepStop=true;$('prepStop').disabled=true;$('prepProgressText').textContent='Остановка после текущего фото…';};
$('savePhoto').onclick=()=>{if(!selected||!selected.processed)return;let a=el('a');a.href=selected.preview;a.download=selected.file.name;document.body.append(a);a.click();a.remove();};

// Yandex Disk browser. Private originals are downloaded only after selection, never published.
const SOURCE_PAGE=100;
let sourcePath='disk:/',sourceOffset=0,sourceTotal=0,sourceItems=[],sourceReady=false,sourceBusy=false,sourceWorking='',sourceCancel=false,sourceSelection=new Map();
const sourceImage=/\.(jpe?g|png|webp)$/i;
const sourceRoom=()=>Math.max(0,100-files.length);
const sourceEligible=x=>x.type==='file'&&sourceImage.test(x.name)&&Number.isSafeInteger(x.size)&&x.size>0&&x.size<=max;
function sourceParent(path){let rest=path.slice(6).replace(/\/+$/,'');return rest.includes('/')?'disk:/'+rest.slice(0,rest.lastIndexOf('/')):'disk:/';}
// Only folder paths are saved locally, separately by signed-in PhotoLink user.
function folderPreference(kind,path){
 if(!account?.id)return '';
 const key='photolink:lastFolder:'+account.id+':'+kind;
 try{
   if(path!==undefined)localStorage.setItem(key,path);
   const v=localStorage.getItem(key)||'';
   return v.startsWith('disk:/')&&v.length<=4096?v:'';
 }catch{return '';}
}
function folderShortcut(id,kind,disabled){
 const b=$(id),last=folderPreference(kind);b.classList.toggle('hide',!last);
 b.disabled=disabled||!last;b.textContent=last?'↪ Последняя папка: '+destinationLabel(last):'Последняя папка';b.title=last;
}
function sourceStatus(text,cls=''){note('sourceStatus',text,cls);}
function sourceRender(){
  const room=sourceRoom(),sel=sourceSelection.size,ready=sourceReady,blocked=sourceBusy;folderShortcut('sourceLast','source',blocked||!$('sourceToken').value.trim());
  $('sourceToken').disabled=blocked;$('sourceConnect').disabled=blocked;$('sourceClose').disabled=blocked;$('sourceStop').disabled=!blocked||!['import','select'].includes(sourceWorking)||sourceCancel;
  $('sourceUp').disabled=blocked||!ready||sourcePath==='disk:/';$('sourceRefresh').disabled=blocked||!ready;
  $('sourcePrev').disabled=blocked||!ready||sourceOffset===0;$('sourceNext').disabled=blocked||!ready||sourceOffset+SOURCE_PAGE>=sourceTotal;
  $('sourceClear').disabled=blocked||!sel;$('sourceSelectPage').disabled=blocked||!ready||sel>=room||!sourceItems.some(x=>sourceEligible(x)&&!sourceSelection.has(x.path));
  $('sourceSelectFolder').disabled=blocked||!ready||sel>=room||!sourceTotal;
  $('sourceImport').disabled=blocked||!sel||!room;$('sourceImport').textContent=sel?'Добавить '+sel+' фото':'Добавить в очередь';$('sourceCount').textContent='Выбрано '+sel+' · свободно '+room+' мест в очереди';
  $('sourcePage').textContent=ready?(sourceTotal?(sourceOffset+1)+'–'+Math.min(sourceOffset+SOURCE_PAGE,sourceTotal)+' из '+sourceTotal:'Папка пуста'):'Папки и JPG / PNG / WebP';
  const crumbs=$('sourceCrumbs');crumbs.replaceChildren();let root=action('Мой Диск','Открыть корень',()=>sourceLoad('disk:/'),blocked||!ready);crumbs.append(root);
  let path='disk:/';for(let part of sourcePath.slice(6).split('/').filter(Boolean)){path+=(path==='disk:/'?'':'/')+part;let current=path;crumbs.append(el('span','','/'),action(part,'Открыть '+part,()=>sourceLoad(current),blocked||!ready));}
  const list=$('sourceList');const scroll=list.scrollTop;list.replaceChildren();if(!ready){list.append(el('div','empty',blocked?'Загружаем папку…':'Введите токен и откройте Диск.'));return;}
  const ordered=[...sourceItems].sort((a,b)=>(a.type==='dir'?0:1)-(b.type==='dir'?0:1)||natural.compare(a.name,b.name));
  for(let x of ordered){let row=el('div','sourceItem');if(x.type==='dir'){row.append(el('span','sourceIcon','▰'));let b=action(x.name,'Открыть папку '+x.name,()=>sourceLoad(x.path),blocked);b.className='sourceName';row.append(b,el('small','','Папка ›'));}else if(sourceEligible(x)){let cb=el('input');cb.type='checkbox';cb.checked=sourceSelection.has(x.path);cb.disabled=blocked||(!cb.checked&&sel>=room);cb.setAttribute('aria-label','Выбрать '+x.name);cb.onchange=()=>{if(cb.checked&&sourceSelection.size<sourceRoom())sourceSelection.set(x.path,x);else sourceSelection.delete(x.path);sourceRender();};let label=el('span','sourceName',x.name);label.title=x.path;label.onclick=()=>{if(!cb.disabled)cb.click();};row.append(cb,label,el('small','',size(x.size)));}else{row.classList.add('muted');row.append(el('span','sourceIcon','·'),el('span','sourceName',x.name),el('small','',sourceImage.test(x.name)?'Размер вне лимита':'Не фото'));}list.append(row);}
  if(!ordered.length)list.append(el('div','empty','В этой папке пока нет файлов.'));list.scrollTop=scroll;
}
function sourceBegin(kind){sourceBusy=true;sourceWorking=kind;sourceCancel=false;sourceRender();}
function sourceEnd(){sourceBusy=false;sourceWorking='';sourceCancel=false;sourceRender();}
async function sourceListPage(path,offset){let j=await jreq('list',{path,offset});if(!Array.isArray(j.items)||!Number.isSafeInteger(j.total)||j.total<0)throw Error('Сервер не вернул список папки. Обновите функцию PhotoLink в Supabase.');return j;}
async function sourceLoad(path='disk:/',offset=0){if(sourceBusy)return;sourceBegin('list');sourceStatus('Загружаем содержимое папки…');try{let j=await sourceListPage(path,offset);if(sourcePath!==path||sourceOffset!==offset)$('sourceList').scrollTop=0;sourcePath=path;sourceOffset=offset;sourceItems=j.items;sourceTotal=j.total;sourceReady=true;if(path!=='disk:/')folderPreference('source',path);sourceStatus('Откройте папку или отметьте фотографии.','good');}catch(e){sourceStatus(e.message,'bad');}finally{sourceEnd();}}
$('cloudChoose').onclick=()=>{if(busy||checking||processing||batch)return;sourcePath='disk:/';sourceOffset=0;sourceTotal=0;sourceItems=[];sourceReady=false;sourceSelection.clear();$('sourceToken').value=$('token').value;$('sourceClientId').value=$('prepClientId').value||$('clientid').value;$('sourceProgress').style.width='0%';sourceStatus('');sourceRender();$('sourceDialog').showModal();if(token())sourceLoad();else $('sourceToken').focus();};
$('sourceClose').onclick=()=>{if(!sourceBusy)$('sourceDialog').close();};
$('sourceDialog').addEventListener('cancel',e=>{if(sourceBusy)e.preventDefault();});
$('sourceDialog').addEventListener('close',()=>{$('sourceToken').value='';sourceSelection.clear();sourceItems=[];sourceReady=false;});
$('sourceToken').oninput=()=>{sourceReady=false;sourceSelection.clear();sourceItems=[];sourceRender();sourceStatus('Нажмите «Открыть Диск» для подключения.');};
$('sourceToken').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('sourceConnect').click();}};
function connectSource(path='disk:/'){if(sourceBusy)return;let old=$('token').value;$('token').value=$('sourceToken').value;try{validateToken();}catch(e){$('token').value=old;sourceStatus(e.message,'bad');return;}if(old.trim()!==$('token').value.trim())$('token').oninput();sourceSelection.clear();sourceReady=false;sourceItems=[];sourceLoad(path);}
$('sourceConnect').onclick=()=>connectSource();$('sourceLast').onclick=()=>{const path=folderPreference('source');if(path)connectSource(path);};
$('sourceUp').onclick=()=>sourceLoad(sourceParent(sourcePath));$('sourceRefresh').onclick=()=>sourceLoad(sourcePath,sourceOffset);$('sourcePrev').onclick=()=>sourceLoad(sourcePath,Math.max(0,sourceOffset-SOURCE_PAGE));$('sourceNext').onclick=()=>sourceLoad(sourcePath,sourceOffset+SOURCE_PAGE);
function sourcePick(items){for(let x of items){if(sourceSelection.size>=sourceRoom())break;if(sourceEligible(x)&&!sourceSelection.has(x.path))sourceSelection.set(x.path,x);}}
$('sourceSelectPage').onclick=()=>{sourcePick(sourceItems);sourceRender();sourceStatus('Выбрано '+sourceSelection.size+' фото.');};
$('sourceClear').onclick=()=>{sourceSelection.clear();sourceRender();sourceStatus('Выбор снят.');};
$('sourceSelectFolder').onclick=async()=>{if(sourceBusy||!sourceReady)return;sourceBegin('select');try{let offset=0,total=sourceTotal;while(offset<total&&sourceSelection.size<sourceRoom()&&!sourceCancel){sourceStatus('Просматриваем папку: '+offset+' из '+total+'…');let j=await sourceListPage(sourcePath,offset);total=j.total;sourcePick(j.items);if(!j.items.length&&offset>=total)break;offset+=SOURCE_PAGE;sourceRender();}sourceStatus((sourceCancel?'Остановлено. ':sourceSelection.size>=sourceRoom()?'Достигнут лимит очереди. ':'')+'Выбрано '+sourceSelection.size+' фото. Вложенные папки не включены.','good');}catch(e){sourceStatus(e.message,'bad');}finally{sourceEnd();}};
$('sourceStop').onclick=()=>{sourceCancel=true;$('sourceStop').disabled=true;sourceStatus('Остановка после текущего запроса…');};
$('sourceImport').onclick=async()=>{if(sourceBusy||!sourceSelection.size)return;const chosen=[...sourceSelection.values()].slice(0,sourceRoom()),imported=[];let failures=[];sourceBegin('import');$('sourceProgress').style.width='0%';try{for(let i=0;i<chosen.length&&!sourceCancel;i++){let x=chosen[i];sourceStatus('Получаем '+(i+1)+' из '+chosen.length+': '+x.name);try{const r=await req('download',{path:x.path});if(!r.ok)await responseJSON(r);let b=await r.blob();if(!b.size||b.size>max||!['image/jpeg','image/png','image/webp'].includes(b.type))throw Error('Сервер вернул неподдерживаемый файл.');imported.push(new File([b],x.name,{type:b.type}));sourceSelection.delete(x.path);}catch(e){failures.push(x.name+': '+e.message);if(/Токен недействителен|Доступ запрещён|Сессия истекла|Доступ к PhotoLink не выдан|Нет связи с облачным/.test(e.message))break;}$('sourceProgress').style.width=Math.round(100*(i+1)/chosen.length)+'%';sourceRender();}if(imported.length){folderPreference('source',sourcePath);add(imported);}let msg='Добавлено '+imported.length+' из '+chosen.length+' фото.';if(failures.length)msg+=' Ошибок: '+failures.length+'. '+failures[0];if(sourceCancel)msg+=' Импорт остановлен.';sourceStatus(msg,failures.length?'bad':'good');if(imported.length&&!failures.length&&!sourceCancel&&imported.length===chosen.length){sourceEnd();$('sourceDialog').close();note('fileMsg','Добавлено с Яндекс Диска: '+imported.length+' фото. '+(view==='prep'?'Можно начать обработку.':'Можно начать загрузку.'),'good');return;}}finally{if(sourceBusy)sourceEnd();}};

// Destination browser is independent from source selection.
function destinationParams(){let scope=$('scope').value;return {scope,parent:scope==='app'?'app:/':destinationPath,layout:scope==='app'||$('destSeparate').checked?'batch':'direct'};}
async function destinationRequest(route,params,body){try{return await jreq(route,params,body);}catch(e){if(/Неизвестная операция/.test(e.message))throw Error('Серверная функция старой версии. Обновите photolink в Supabase до v3.4.');throw e;}}
function destinationLabel(path){return 'Мой Диск /'+(path==='disk:/'?'':path.slice(6));}
function renderDestination(){const locked=busy||checking||processing||!!batch||exited||destBusy, app=$('scope').value==='app';folderShortcut('destReuse','dest',locked||app);$('destinationBox').classList.toggle('hide',app);$('destChoose').disabled=locked||app;$('destRoot').disabled=locked||app||destinationPath==='disk:/';$('destSeparate').disabled=locked||app;$('destPathLabel').textContent=destinationLabel(destinationPath);$('destHint').textContent=$('destSeparate').checked?'В выбранной папке будет создана отдельная папка PhotoLink с обработанными файлами.':'Файлы будут загружены прямо в выбранную папку. Имена различаются между партиями; перезапись запрещена.';}
function destRender(){let locked=destBusy,ready=destReady;folderShortcut('destLast','dest',locked);$('destClose').disabled=locked;$('destCancel').disabled=locked;$('destApply').disabled=locked||!ready;$('destUp').disabled=locked||!ready||destBrowsePath==='disk:/';$('destRefresh').disabled=locked;$('destPrev').disabled=locked||!ready||destOffset===0;$('destNext').disabled=locked||!ready||destOffset+SOURCE_PAGE>=destTotal;$('destCurrent').textContent='Текущая папка: '+destinationLabel(destBrowsePath);$('destPage').textContent=ready?(destTotal?(destOffset+1)+'–'+Math.min(destOffset+SOURCE_PAGE,destTotal)+' из '+destTotal:'Папка пуста'):'Папки Диска';let crumbs=$('destCrumbs');crumbs.replaceChildren(action('Мой Диск','Открыть корень',()=>destLoad('disk:/'),locked));let path='disk:/';for(let part of destBrowsePath.slice(6).split('/').filter(Boolean)){path+=(path==='disk:/'?'':'/')+part;let current=path;crumbs.append(el('span','','/'),action(part,'Открыть '+part,()=>destLoad(current),locked));}let list=$('destList');list.replaceChildren();if(!ready){list.append(el('div','empty',locked?'Загружаем папки…':'Не удалось получить папки. Нажмите ↻ для повтора.'));return;}let dirs=destItems.filter(x=>x.type==='dir').sort((a,b)=>natural.compare(a.name,b.name));for(let x of dirs){let row=el('div','sourceItem'),b=action(x.name,'Открыть папку '+x.name,()=>destLoad(x.path),locked);b.className='sourceName';row.append(el('span','sourceIcon','▰'),b,el('small','','Папка ›'));list.append(row);}if(!dirs.length)list.append(el('div','empty','На этой странице нет вложенных папок. Можно выбрать текущую.'));}
async function destLoad(path='disk:/',offset=0){if(destBusy)return;destBusy=true;destReady=false;destBrowsePath=path;destOffset=offset;destItems=[];destTotal=0;destRender();renderDestination();note('destStatus','Получаем список папок…');try{let j=await sourceListPage(path,offset);destItems=j.items;destTotal=j.total;destReady=true;note('destStatus','Выберите папку или откройте вложенную.','good');}catch(e){note('destStatus',e.message,'bad');}finally{destBusy=false;destRender();renderDestination();}}
function chooseDestination(path){if(busy||checking||processing||batch||$('scope').value!=='disk')return;try{validateToken();}catch(e){note('authStatus',e.message,'bad');$('token').focus();return;}$('destDialog').showModal();destLoad(path);}
$('destChoose').onclick=()=>chooseDestination(destinationPath);$('destReuse').onclick=()=>{const path=folderPreference('dest');if(path)chooseDestination(path);};$('destLast').onclick=()=>{const path=folderPreference('dest');if(path)destLoad(path);};
$('destUp').onclick=()=>destLoad(sourceParent(destBrowsePath));$('destRefresh').onclick=()=>destLoad(destBrowsePath,destOffset);$('destPrev').onclick=()=>destLoad(destBrowsePath,Math.max(0,destOffset-SOURCE_PAGE));$('destNext').onclick=()=>destLoad(destBrowsePath,destOffset+SOURCE_PAGE);
$('destClose').onclick=$('destCancel').onclick=()=>{if(!destBusy)$('destDialog').close();};$('destDialog').addEventListener('cancel',e=>{if(destBusy)e.preventDefault();});
$('destApply').onclick=()=>{if(destBusy||!destReady||batch)return;if(destinationPath!==destBrowsePath){destinationPath=destBrowsePath;$('destSeparate').checked=destinationPath==='disk:/';startOp='';}folderPreference('dest',destinationPath);renderDestination();note('authStatus','Папка выбрана. Можно проверить доступ и начать загрузку.','good');$('destDialog').close();};
$('destRoot').onclick=()=>{if(batch||busy)return;destinationPath='disk:/';$('destSeparate').checked=true;startOp='';renderDestination();note('authStatus','Выбран корень Диска.');};$('destSeparate').onchange=()=>{if(!batch){startOp='';renderDestination();}};

window.addEventListener('beforeunload',e=>{if(busy||processing||sourceBusy||destBusy){e.preventDefault();e.returnValue='';}});
// DataBegins 3.1 web generators. Inputs and generated rows never leave this tab.
const dbEngine=(()=>{
 const limit=200000, day=86400000, alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ';
 function number(value){
   const text=String(value).trim();
   if(!/^\d+$/.test(text)||Number(text)<1||Number(text)>limit)throw Error('Введите целое число от 1 до 200 000.');
   return Number(text);
 }
 function dateDay(s){
   if(!/^\d{4}-\d{2}-\d{2}$/.test(s)||s.startsWith('0000'))throw Error('Дата должна быть в формате ГГГГ-ММ-ДД.');
   const x=Date.parse(s+'T00:00:00Z');
   if(!Number.isFinite(x)||new Date(x).toISOString().slice(0,10)!==s)throw Error('Такой календарной даты нет.');
   return x;
 }
 function minute(s){
   if(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s))throw Error('Укажите время в формате ЧЧ:ММ.');
   return Number(s.slice(0,2))*60+Number(s.slice(3));
 }
 function plan(v){
   if(v.kind!=='dates')return {count:number(v.count)};
   const m=/^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d):(\d\d)(Z|[+-]\d\d:\d\d)$/.exec(v.start.trim());
   if(!m)throw Error('Проверьте начало. Пример — 2026-10-31T09:05:20+03:00.');
   const start=dateDay(m[1]),end=dateDay(v.end);
   if(end<start)throw Error('Конечная дата раньше начальной.');
   if((end-start)/day>83332)throw Error('Слишком большой диапазон дат.');
   const from=minute(v.from),to=minute(v.to),reps=number(v.reps);
   if(from>to)throw Error('Конец рабочего дня раньше начала.');
   if(+m[2]>23||+m[3]>59||+m[4]>59)throw Error('Проверьте время в начальной дате.');
   if(m[5]!=='Z')minute(m[5].slice(1));
   const slots=[];
   // Preserve the hourly grid anchored to the starting minute and second.
   // In the desktop app the day rolls over at 23:00 and resumes at 08:xx.
   for(let d=start;d<=end;d+=day){
     for(let h=d===start?Number(m[2]):8;h<=22||(h===23&&d===start&&m[2]==='23');h++){
       const t=h*60+Number(m[3]);
       if(t<from||t>to)continue;
       if((slots.length+1)*reps>limit)throw Error('Больше 200 000 строк. Сократите период или число повторов.');
       slots.push(new Date(d).toISOString().slice(0,10)+'T'+String(h).padStart(2,'0')+':'+m[3]+':'+m[4]+(/^[+-]00:00$/.test(m[5])?'Z':m[5]));
     }
   }
   if(!slots.length)throw Error('Нет подходящих часов. Проверьте начало и рабочий интервал.');
   return {slots,reps,count:slots.length*reps};
 }
 function randomLetters(){
   let buf=new Uint8Array(8192),i=buf.length;
   return ()=>{for(;;){if(i===buf.length){crypto.getRandomValues(buf);i=0;}const n=buf[i++];if(n<234)return alphabet[n%26];}};
 }
 async function build(v,progress=()=>{},cancelled=()=>false){
   const p=plan(v),draw=randomLetters(),seen=new Set(),rows=[];
   const prefix=v.kind==='lots'?Array.from({length:16},draw).join(''):'';
   for(let i=0;i<p.count;i++){
     if(!(i%4096)){progress(i,p.count);await new Promise(r=>setTimeout(r,0));if(cancelled())return null;}
     if(v.kind==='dates')rows.push(p.slots[Math.floor(i/p.reps)]);
     else if(v.kind==='lots')rows.push(prefix+'-'+String(i+1).padStart(2,'0'));
     else{
       let key;
       do{key='';while(key.length<5){const c=draw();if(!key.includes(c))key+=c;}}while(seen.has(key));
       seen.add(key);rows.push(key);
     }
   }
   progress(p.count,p.count);
   return {text:rows.join('\n'),preview:rows.slice(0,300).join('\n'),count:p.count};
 }
 return {build,plan};
})();

const suiteTabs=['prep','disk','dates','lots','sku'];
const suiteButtons=['tabPrep','tabDisk','tabDates','tabLots','tabSku'];
const suiteTitles={home:'Обзор',prep:'Подготовка фотографий',disk:'Яндекс Диск и ссылки',dates:'Генератор дат',lots:'Номера партий',sku:'Генератор артикулов'};
const suiteHints={home:'Выбери инструмент для работы с фотографиями или данными.',prep:'Добавь фото и проверь их перед загрузкой.',disk:'Выбери папку и формат ссылок для публикации.',dates:'Дата и время в формате ISO 8601 с часовым поясом.',lots:'Общий код из 16 латинских букв и порядковый номер от 01.',sku:'Пять разных латинских букв. В одном списке артикулы не повторяются.'};
const suiteFilenames={dates:'DataBegins-даты.txt',lots:'DataBegins-партии.txt',sku:'DataBegins-артикулы.txt'};
let section='home',generating=false,abortGeneration=false;
const results={dates:null,lots:null,sku:null};
const pretty=n=>Number(n).toLocaleString('ru-RU');
function suiteStats(){
 const count=files.length,unique=files.filter(f=>f.processed&&f.verified).length,published=files.filter(f=>f.link).length;
 const counts=[count,published,results.dates?.count||0,results.lots?.count||0,results.sku?.count||0];
 suiteTabs.forEach((key,i)=>{
   $('count-'+key).textContent=pretty(counts[i]);
   const btn=$(suiteButtons[i]);btn.disabled=busy||processing||checking||exited||generating;
   btn.classList.toggle('active',section===key);btn.setAttribute('aria-current',section===key?'page':'false');
 });
 for(const key of ['homeBtn','quickSettings','quickReport','quickCheck'])$(key).disabled=busy||processing||checking||exited||generating;
 $('quickSettings').disabled ||= !!batch;
 $('quickReport').disabled ||= !count;
 $('homeBtn').classList.toggle('active',section==='home');
 $('exit').disabled ||= generating;
 $('homeTotal').textContent=pretty(count);
 $('homeSize').textContent=size(files.reduce((a,f)=>a+f.file.size,0));
 $('homeErrors').textContent=pretty(files.filter(f=>f.error||f.prepError).length);
 $('homeRing').style.setProperty('--value',count+'%');
 for(const [k,n] of [['verify',unique],['publish',published]]){
  const percent=count?Math.round(n/count*100):0;
  $(k+'Dial').style.setProperty('--angle',percent*1.8+'deg');
  $(k+'Pct').textContent=percent+'%';$(k+'Numbers').textContent=n+' из '+count;
 }
}
function suiteView(next){
 section=next;
 const gen=['dates','lots','sku'].includes(next);
 for(const key of ['prep','disk','home'])$(key+'View').classList.toggle('hide',key!==next);
 $('dataView').classList.toggle('hide',!gen);
 document.querySelector('.hero h1').textContent=suiteTitles[next];
 document.querySelector('.hero p').textContent=suiteHints[next];
 $('stepBadge').textContent=gen?'DataBegins':next==='home'?'PhotoLink 4.1':next==='prep'?'Обработка':'Публикация';
 if(gen){
  for(const key of ['dates','lots','sku'])$(key+'Params').classList.toggle('hide',next!==key);
  showData();
 }
 suiteStats();
}
function navigateTool(next){
 if(busy||checking||processing||exited||sourceBusy||destBusy||generating)return;
 if(next==='prep'||next==='disk')switchView(next);else suiteView(next);
}
function inputValues(){
 return {kind:section,start:$('dbStart').value,end:$('dbEnd').value,from:$('dbFrom').value,to:$('dbTo').value,reps:$('dbReps').value,count:$(section==='lots'?'dbLots':'dbSku').value};
}
function showData(){
 const r=results[section];
 $('dbOutput').value=r?.preview||'';
 $('dbCount').textContent=r?'Строк · '+pretty(r.count):'Нет данных';
 $('dbCopy').disabled=$('dbSave').disabled=!r||generating;
 $('dbMore').textContent=r&&r.count>300?'Показаны первые 300 строк. Копирование и TXT включают весь список.':'';
 note('dbMsg','');
}
function setGenerating(active){
 generating=active;
 for(const id of ['dbStart','dbEnd','dbFrom','dbTo','dbReps','dbLots','dbSku','dbReset','dbRun'])$(id).disabled=active;
 $('dbStop').classList.toggle('hide',!active);
 $('dbRun').textContent=active?'Создаём список…':'Сгенерировать';
 $('dbCopy').disabled=$('dbSave').disabled=active||!results[section];
 $('exit').disabled=active||exited;suiteStats();
}
$('homeBtn').onclick=()=>navigateTool('home');
$('quickCheck').onclick=()=>$('connCheck').click();
$('quickReport').onclick=()=>$('openReport').click();
$('quickSettings').onclick=()=>$('openSettings').click();
$('homePhotos').onclick=()=>navigateTool('prep');
$('homeLinks').onclick=()=>navigateTool('disk');
suiteTabs.forEach((key,i)=>$(suiteButtons[i]).onclick=()=>navigateTool(key));
$('dbForm').onsubmit=async e=>{
 e.preventDefault();if(generating||!account)return;
 const key=section;abortGeneration=false;setGenerating(true);
 try{
  const result=await dbEngine.build(inputValues(),(n,total)=>note('dbMsg',pretty(n)+' из '+pretty(total)),()=>abortGeneration);
  if(!result){note('dbMsg','Остановлено.');return;}
  results[key]=result;showData();note('dbMsg','Список готов','good');
 }catch(e){note('dbMsg',e.message||'Не удалось сформировать список.','bad');}
 finally{setGenerating(false);}
};
$('dbStop').onclick=()=>{abortGeneration=true;};
$('dbReset').onclick=()=>{
 if(generating)return;
 for(const input of $(section+'Params').querySelectorAll('input'))input.value=input.defaultValue;
 results[section]=null;showData();suiteStats();
};
$('dbCopy').onclick=async()=>{
 const key=section,r=results[key];if(!r)return;
 try{
  try{await navigator.clipboard.writeText(r.text);}
  catch{
   const t=document.createElement('textarea');t.value=r.text;t.style.position='fixed';t.style.opacity='0';document.body.append(t);
   try{t.select();if(!document.execCommand('copy'))throw Error('copy');}finally{t.remove();}
  }
  if(key===section)note('dbMsg','Скопировано строк · '+pretty(r.count),'good');
 }catch{if(key===section)note('dbMsg','Браузер запретил копирование. Сохрани TXT.','bad');}
};
$('dbSave').onclick=()=>{const r=results[section];if(r)save(r.text,suiteFilenames[section],'text/plain;charset=utf-8');};
window.addEventListener('beforeunload',e=>{if(generating){e.preventDefault();e.returnValue='';}});

// PhotoLink 4.1: automatically prepare smaller JPEGs for importing into Avito.
const AVITO_LONG=2048, AVITO_BYTES=1500000, LINK_SLOW_MS=8000, LINK_TIMEOUT_MS=25000;
function clearUploadPreparation(){for(const f of files){delete f.uploadFile;delete f.uploadHash;delete f.uploadInfo;delete f.linkCheck;}}
async function optimizeForAvito(file,format,ceiling=AVITO_LONG){
 const ext=fileExt(file),ending=format==='jpg'?'jpg':'jpeg';
 if(!formatMime(ext))throw Error('Неподдерживаемый формат фотографии.');
 await verifyStatic(file,ext);
 let image,canvas;
 try{
   image=await createImageBitmap(file,{imageOrientation:'from-image'});
   const iw=image.width,ih=image.height;
   if(!iw||!ih||iw*ih>32000000||iw>16384||ih>16384)throw Error('Слишком большое разрешение (лимит 32 Мп, сторона до 16384 px).');
   let long=Math.min(Math.max(iw,ih),ceiling,AVITO_LONG);
   const name=file.name.replace(/\.[^.]+$/,'.'+ending);
   if(long===Math.max(iw,ih)&&file.size<=AVITO_BYTES&&formatMime(ext)==='image/jpeg'){
     return {file:ext===ending?file:new File([file],name,{type:'image/jpeg',lastModified:file.lastModified}),w:iw,h:ih,quality:null};
   }
   canvas=document.createElement('canvas');
   for(;;){
     if(stop)throw Error('Подготовка остановлена.');
     const scale=long/Math.max(iw,ih),w=Math.max(1,Math.round(iw*scale)),h=Math.max(1,Math.round(ih*scale));
     canvas.width=w;canvas.height=h;
     const ctx=canvas.getContext('2d',{alpha:false,colorSpace:'srgb'});
     if(!ctx)throw Error('Не удалось создать изображение.');
     ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h);
     ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';
     ctx.drawImage(image,0,0,w,h);
     for(const q of [.90,.88,.86,.84,.82]){
       if(stop)throw Error('Подготовка остановлена.');
       const blob=await new Promise((ok,fail)=>canvas.toBlob(b=>b?ok(b):fail(Error('Не удалось сохранить JPEG.')),'image/jpeg',q));
       if(blob.type!=='image/jpeg')throw Error('Браузер не поддерживает JPEG.');
       if(blob.size<=AVITO_BYTES)return {file:new File([blob],name,{type:'image/jpeg',lastModified:Date.now()}),w,h,quality:q};
     }
     if(long<=1)throw Error('Не удалось уложить фото в 1,5 МБ.');
     long=Math.max(1,Math.min(long-1,Math.floor(long*.86)));
     await new Promise(r=>setTimeout(r,0));
   }
 }finally{image?.close();if(canvas){canvas.width=0;canvas.height=0;}}
}
function linkCheckSummary(){
 const n=files.length,ok=files.filter(f=>f.linkCheck?.ok).length,slow=files.filter(f=>f.linkCheck?.ok&&f.linkCheck.slow).length;
 const failed=files.filter(f=>f.linkCheck?.state==='error').length;
 const published=files.filter(f=>f.link).length;
 return {n,ok,slow,failed,published,complete:n>0&&ok===n&&files.every(f=>f.imageLink)};
}
function linkCheckLabel(c){
 if(c?.state==='running')return 'Проверяем публичную ссылку…';
 if(c?.ok)return (c.slow?'Медленный ответ · ':'Доступно · ')+'HTTP 200 · '+(c.ms/1000).toFixed(1)+' с · '+size(c.bytes);
 if(c?.state==='error')return 'Ошибка · '+c.message;
 return 'Ожидает проверки';
}
function linkCheckClass(c){return c?.ok?(c.slow?'warntext':'good'):c?.state==='error'?'bad':'hint';}
async function inspectPublicPhoto(f){
 if(!f.imageLink)throw Error('Сервер не вернул прямую ссылку на изображение.');
 const u=new URL(f.imageLink);
 if(u.origin!==base||!/^\/functions\/v1\/photolink\/image\/[A-Za-z0-9_-]+\/[a-f0-9]{64}\/photo\.(jpeg|jpg|png|webp)$/.test(u.pathname)||u.search||u.hash)throw Error('Некорректная ссылка на изображение.');
 const expected=f.uploadFile||f.file,mime=formatMime(fileExt(expected)),start=performance.now();
 let r;
 try{r=await fetch(f.imageLink,{method:'GET',redirect:'error',cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(LINK_TIMEOUT_MS)});}
 catch(e){throw Error(e.name==='TimeoutError'||e.name==='AbortError'?'Тайм-аут ответа (25 с).':'Нет прямого ответа: сеть, перенаправление или CORS.');}
 if(r.status!==200||r.redirected){await r.body?.cancel();throw Error(r.redirected?'Есть переадресация.':'HTTP '+r.status+'.');}
 const type=(r.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
 if(type!==mime||!r.body){await r.body?.cancel();throw Error('Сервер вернул не '+mime+'.');}
 let reader=r.body.getReader(),chunks=[],bytes=0;
 try{
   for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;
     if(bytes>expected.size){await reader.cancel();throw Error('Размер скачанного файла отличается от загруженного.');}
     chunks.push(value);
   }
 }catch(e){if(e.name==='TimeoutError'||e.name==='AbortError')throw Error('Тайм-аут скачивания (25 с).');throw e;}
 finally{reader.releaseLock();}
 const ms=performance.now()-start;
 if(bytes!==expected.size)throw Error('Файл скачан не полностью или отличается по размеру.');
 const blob=new Blob(chunks,{type});
 const hash=f.uploadHash||await fileDigest(expected);
 if(await fileDigest(blob)!==hash)throw Error('Содержимое фото отличается от загруженного.');
 const bmp=await createImageBitmap(blob);try{if(!bmp.width||!bmp.height)throw Error('Файл не является читаемой фотографией.');}finally{bmp.close();}
 return {state:'ok',ok:true,ms,bytes,slow:ms>LINK_SLOW_MS};
}
async function verifyPublishedPhotos(recheck=false){
 const tasks=files.filter(f=>f.link&&(recheck||!f.linkCheck?.ok));
 let next=0,finished=0;
 for(const f of tasks)delete f.linkCheck;
 const update=()=>{$('progressText').textContent='Проверка ссылок '+finished+' из '+tasks.length;render();};
 update();
 async function worker(){
   while(!stop&&next<tasks.length){
     const f=tasks[next++];f.linkCheck={state:'running'};render();
     let error;
     for(let attempt=0;attempt<(f.imageLink?2:1);attempt++){
       try{f.linkCheck=await inspectPublicPhoto(f);error=null;break;}
       catch(e){error=e;if(!attempt&&f.imageLink&&!stop)await new Promise(r=>setTimeout(r,900));else break;}
     }
     if(error)f.linkCheck={state:'error',ok:false,message:error.message||'Не удалось проверить ссылку.'};
     finished++;update();
   }
 }
 await Promise.all([worker(),worker()]);
 const stat=linkCheckSummary();
 $('progressText').textContent=stop?'Проверка остановлена':stat.complete?'Фотографии и ссылки проверены':'Проверено '+stat.ok+' из '+stat.n;
 if(stat.complete)note('outputStatus',stat.slow?'Все ссылки доступны. '+stat.slow+' с медленным ответом — проверьте повторно при необходимости.':'Все ссылки проверены, можно копировать.',stat.slow?'warntext':'good');
 else note('outputStatus',stop?'Проверка остановлена. Можно продолжить.':'Не все ссылки готовы. Повторите проверку или дозагрузите файлы.','bad');
}
$('recheckLinks').onclick=async()=>{
 if(busy||checking||processing||exited||generating||!files.some(f=>f.link))return;
 busy=true;stop=false;render();
 try{await verifyPublishedPhotos(true);}finally{busy=false;stop=false;render();}
};

switchView('prep');suiteView('home');resumeSession();

