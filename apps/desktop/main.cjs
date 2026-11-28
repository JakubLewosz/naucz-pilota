const {app,BrowserWindow,Menu,protocol,net,ipcMain}=require('electron');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const fs=require('node:fs');
// Keep Electron's existing profile directory when changing the display name.
app.setName('naucz-pilota');
protocol.registerSchemesAsPrivileged([{scheme:'app',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
let windowRef,token=null,accessCode='';
const root=app.isPackaged?path.join(__dirname,'web'):path.join(__dirname,'../web/dist');
const configPath=path.join(__dirname,'distribution.json');
const distribution=fs.existsSync(configPath)?JSON.parse(fs.readFileSync(configPath,'utf8')):{apiBaseUrl:''};
let base=app.isPackaged?distribution.apiBaseUrl:(process.env.DESKTOP_API_BASE_URL||distribution.apiBaseUrl);
// Wbudowane AI: lokalny serwer na 127.0.0.1 w procesie głównym; klucz nie trafia do okna gry.
let embedded=null;
async function startEmbeddedAi(){
 const aiPath=path.join(__dirname,'ai.json');
 if(!fs.existsSync(aiPath))return;
 try{
  const cfg=JSON.parse(fs.readFileSync(aiPath,'utf8')),salt=Buffer.from(cfg.s,'base64');
  const key=Buffer.from(Buffer.from(cfg.k,'base64').map((b,i)=>b^salt[i%salt.length])).toString('utf8');
  const server=require(path.join(__dirname,'embedded-server.cjs'));
  // Połączenie z Anthropic przez sieć Chromium: działa za proxy i z antywirusem skanującym HTTPS, jak przeglądarka.
  embedded=await server.startEmbedded({key,dbPath:path.join(app.getPath('userData'),'piko-ai.sqlite'),model:cfg.model,effort:cfg.effort,dailyBudget:cfg.dailyBudget,fetch:(url,init)=>net.fetch(url,init)});
  base=`http://127.0.0.1:${embedded.port}/`;
 }catch(error){console.error('Embedded AI unavailable:',error instanceof Error?error.message:error);embedded=null;}
}
function endpoint(route){
 if(!base)throw new Error('Brak skonfigurowanego serwera AI. Włącz tryb pokazowy.');
 const url=new URL(base);
 if(url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('Nieprawidłowy adres backendu.');
 if(url.protocol!=='https:'&&!(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&(!app.isPackaged||embedded)))throw new Error('Backend wymaga HTTPS.');
 return new URL(route,url).href;
}
async function relay(route,body){
 // The relay runs in main. Node fetch sends the authenticated request directly.
 // Allow the backend's maximum 120 s learner turn plus time for transport.
 const url=endpoint(route),signal=AbortSignal.timeout(route==='/api/learner-turn'?130000:16000);
 try{
  const response=await fetch(url,{method:body?'POST':'GET',redirect:'error',headers:{'Origin':'app://piko','X-Piko-Desktop':'1',...(accessCode?{'X-Piko-Access-Code':accessCode}:{}),...(body?{'Content-Type':'application/json'}:{}),...(token?{'Authorization':`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{}),signal});
  const result=await response.json().catch(()=>null);
  if(!result)throw new Error(response.status===403?'Brak dostępu do serwera AI z tej sieci.':'Serwer AI zwrócił nieczytelną odpowiedź.');
  if(result.token){token=result.token;delete result.token;}
  if(!response.ok&&!result.schemaVersion)throw new Error(result.error?.messagePL||'Serwer AI jest niedostępny.');
  return result;
 }catch(error){
  if(signal.aborted)throw new Error('Przekroczono czas oczekiwania na serwer AI. Twoje wpisy są zachowane.',{cause:error});
  if(error instanceof TypeError)throw new Error('Brak połączenia z serwerem AI. Twoje wpisy są zachowane.',{cause:error});
  throw error;
 }
}
function assertSender(event){if(!windowRef||event.sender!==windowRef.webContents||!event.senderFrame||!/^app:\/\/piko\//.test(event.senderFrame.url))throw new Error('Niedozwolony nadawca IPC.');}
// Jedna kopia aplikacji: drugie uruchomienie pokazuje już otwarte okno.
if(!app.requestSingleInstanceLock())app.exit(0);
app.on('second-instance',()=>{if(windowRef){if(windowRef.isMinimized())windowRef.restore();windowRef.focus();}});
app.whenReady().then(async()=>{
 // Bez domyślnego angielskiego menu Electron (File/Edit/View); gra ma własne przyciski.
 Menu.setApplicationMenu(null);
 await startEmbeddedAi();
 protocol.handle('app',request=>{
  const url=new URL(request.url);
  if(url.host!=='piko'||!['GET','HEAD'].includes(request.method))return new Response('Forbidden',{status:403});
  let rel;try{rel=decodeURIComponent(url.pathname);}catch{return new Response('Bad path',{status:400});}
  const filename=path.resolve(root,'.'+(rel==='/'?'/index.html':rel));
  if(!filename.startsWith(root+path.sep))return new Response('Forbidden',{status:403});
  return net.fetch(pathToFileURL(filename).href);
 });
 const validateRequest=app.isPackaged?require('./relay-validator.cjs').validateRequest:require('../../dist/desktop/relay-validator.cjs').validateRequest;
 ipcMain.handle('piko:access-code',(event,code)=>{
  assertSender(event);
  if(typeof code!=='string'||code.length>256)throw new Error('Nieprawidłowy kod dostępu.');
  accessCode=code;return {ok:true};
 });
 ipcMain.handle('piko:status',event=>{assertSender(event);return base?relay('/api/health').catch(()=>({mode:'unavailable',available:false})):{mode:'demo',available:false};});
 ipcMain.handle('piko:session',event=>{assertSender(event);return relay('/api/session',{});});
 ipcMain.handle('piko:clear-chat',(event,sceneId)=>{
  assertSender(event);
  if(typeof sceneId!=='string'||!/^M0[1-6]-teach$/.test(sceneId))throw new Error('Nieprawidłowa scena rozmowy.');
  return token?relay('/api/conversation/reset',{sceneId}):{ok:true};
 });
 ipcMain.handle('piko:turn',(event,request)=>{assertSender(event);if(!validateRequest(request)||request.requestedMode!=='live')throw new Error('Nieprawidłowe żądanie.');return relay('/api/learner-turn',request);});
 windowRef=new BrowserWindow({width:1440,height:900,minWidth:390,minHeight:600,title:'Piko: Misja Funkcja',backgroundColor:'#f5f8fa',webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true}});
 windowRef.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 windowRef.webContents.on('will-navigate',(event,url)=>{if(url!=='app://piko/index.html')event.preventDefault();});
 windowRef.webContents.session.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
 windowRef.loadURL('app://piko/index.html');
});
// Zamknięcie okna kończy cały proces (także wbudowany serwer AI).
app.on('window-all-closed',()=>{try{embedded?.close();}catch(error){console.error('Embedded AI close failed:',error instanceof Error?error.message:error);}app.exit(0);});
