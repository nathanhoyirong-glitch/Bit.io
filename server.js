// Airsoft Arena server: game page, accounts, leaderboard, daily spin, join rooms.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),{WebSocketServer}=require('ws');
const PORT=process.env.PORT||3000,DB=path.join(process.env.DATA_DIR||__dirname,'data.json'),PAGE=fs.readFileSync(path.join(__dirname,'index.html.gz')),ETAG='"'+crypto.createHash('sha1').update(PAGE).digest('hex')+'"',MAX=10;
let db={users:{},tokens:{}};
// Accounts: Upstash Redis when its two variables are set (survives restarts), else a local file.
const URL_=process.env.UPSTASH_REDIS_REST_URL,TOK=process.env.UPSTASH_REDIS_REST_TOKEN;
async function redis(cmd){const r=await fetch(URL_,{method:'POST',headers:{authorization:'Bearer '+TOK},body:JSON.stringify(cmd)}),j=await r.json();if(!r.ok||j.error)throw new Error(j.error||r.status);return j.result}
async function load(){const t=URL_?await redis(['GET','airsoft']):fs.existsSync(DB)?fs.readFileSync(DB,'utf8'):null;if(t)db=JSON.parse(t)}
let dirty=false,writing=null;
function save(){dirty=true;if(!writing)writing=flush().finally(()=>{writing=null})}
async function flush(){while(dirty){await new Promise(r=>setTimeout(r,500));dirty=false;try{const t=JSON.stringify(db);if(URL_)await redis(['SET','airsoft',t]);else{fs.writeFileSync(DB+'.tmp',t);fs.renameSync(DB+'.tmp',DB)}}catch(e){console.error('Save failed, retrying:',e.message);dirty=true}}}
process.on('SIGTERM',async()=>{await Promise.race([writing,new Promise(r=>setTimeout(r,5000))]);process.exit(0)});
const hash=(pw,salt)=>crypto.scryptSync(pw,salt,32).toString('hex');
const num=v=>Math.max(0,Math.floor(+v)||0),today=()=>new Date().toISOString().slice(0,10);
const fresh=()=>({coins:75,owned:[],smokes:0,frags:0,mags:0,offers:[],upgrades:{},wins:0,kills:0,matches:0,score:0,load:{s:11,m:20,p:8,o:0},lastSpin:'',spinCount:0});

// Which weapon ids /api/save is allowed to accept upgrade levels for (must match the client's gun list).
const UPGRADABLE=[0,1,2,3,4,5,6,7,17,18,19,20,22,23,24];
// Daily spin: the server picks the prize, so it cannot be re-rolled from the browser.
// Gold-only prizes, weighted so -1/0/+1 are common, +2 is a bit rarer, and +5/+10 are hard to get.
// Order and weights must match the client's SPIN_PRIZES table so the wheel landing matches the prize.
const PRIZES=[['-1 gold',p=>p.coins=Math.max(0,p.coins-1)],['0 gold',p=>{}],['+1 gold',p=>p.coins+=1],
 ['+2 gold',p=>p.coins+=2],['+5 gold',p=>p.coins+=5],['+10 gold',p=>p.coins+=10]];
const ODDS=[30,25,25,15,3,2]; // out of 100
// First spin of the day is free; up to this many more can be bought with gold the same day (must match client).
const EXTRA_SPIN_COST=3,EXTRA_SPIN_MAX=3;

const api={
 register({u,p}){if(!/^[A-Za-z0-9_-]{3,16}$/.test(u||'')||typeof p!=='string'||p.length<4||p.length>64)throw'Bad username or password';
  const id=u.toLowerCase();if(Object.hasOwn(db.users,id))throw'That username is taken';
  const salt=crypto.randomBytes(12).toString('hex');db.users[id]={name:u,salt,hash:hash(p,salt),profile:fresh()};return session(id)},
 login({u,p}){const id=String(u||'').toLowerCase();if(!Object.hasOwn(db.users,id))throw'No account with that name';
  if(hash(String(p),db.users[id].salt)!==db.users[id].hash)throw'Wrong password';return session(id)},
 save({token,profile}){const x=user(token),o=x.profile,d=profile||{};
  // NOTE: match results come from the browser, so a determined cheater can still edit these.
  for(const k of ['coins','smokes','frags','mags','wins','kills','matches','score'])o[k]=num(d[k]);
  for(const k of ['owned','offers'])if(Array.isArray(d[k]))o[k]=d[k].slice(0,100);
  if(d.upgrades&&typeof d.upgrades==='object')o.upgrades=Object.fromEntries(UPGRADABLE.filter(i=>d.upgrades[i]).map(i=>[i,Math.min(50,num(d.upgrades[i]))]));
  if(d.load&&typeof d.load==='object')o.load={s:num(d.load.s),m:num(d.load.m),p:num(d.load.p),o:num(d.load.o)};
  save();return{ok:true}},
 spin({token}){const x=user(token),t=today();if(x.profile.lastSpin!==t){x.profile.lastSpin=t;x.profile.spinCount=0}
  const used=x.profile.spinCount|0;if(used>=1+EXTRA_SPIN_MAX)throw'No spins left today. Come back tomorrow!';
  const cost=used===0?0:EXTRA_SPIN_COST;if(cost>0){if((x.profile.coins|0)<cost)throw'Not enough gold to spin again';x.profile.coins-=cost}
  let r=crypto.randomInt(100),i=0;while(r>=ODDS[i])r-=ODDS[i++];
  const note=PRIZES[i][1](x.profile);x.profile.spinCount=used+1;save();
  return{index:i,prize:PRIZES[i][0]+(typeof note==='string'?note:''),profile:x.profile,spinsLeft:1+EXTRA_SPIN_MAX-x.profile.spinCount}}
};
function session(id){const token=crypto.randomBytes(24).toString('hex');for(const t in db.tokens)if(db.tokens[t]===id)delete db.tokens[t];db.tokens[token]=id;save();return{token,name:db.users[id].name,profile:db.users[id].profile}}
function user(t){if(!Object.hasOwn(db.tokens,t||''))throw'Please sign in again';return db.users[db.tokens[t]]}

const server=http.createServer((req,res)=>{
 const send=(code,body,type='application/json')=>{res.writeHead(code,{'content-type':type,'cache-control':'no-store'});res.end(body)};
 const url=req.url.split('?')[0];
 if(req.method==='GET'){
  if(url==='/api/ping')return send(200,'airsoft','text/plain');
  if(url==='/api/top')return send(200,JSON.stringify(Object.values(db.users).map(x=>({name:x.name,score:x.profile.score,wins:x.profile.wins,kills:x.profile.kills})).sort((a,b)=>b.score-a.score).slice(0,10)));
  if(url==='/api/rooms'){const q=new URL(req.url,'http://x').searchParams,gm=String(+q.get('gm')||0);let found=null;
   for(const[code,meta]of roomMeta){if(!meta.pub||meta.gm!==gm)continue;const r=rooms.get(code);if(r&&r.size>0&&r.size<meta.cap){found=code;break}}
   return send(200,JSON.stringify({code:found?found.replace(/^ab-/,''):null}))}
  if(url==='/'||url==='/index.html'){const h={etag:ETAG,'cache-control':'no-cache'};if(req.headers['if-none-match']===ETAG){res.writeHead(304,h);return res.end()}
   res.writeHead(200,{...h,'content-type':'text/html; charset=utf-8','content-encoding':'gzip','content-length':PAGE.length});return res.end(PAGE)}
  return send(404,'{}')}
 const name=url.replace('/api/','');if(req.method!=='POST'||!Object.hasOwn(api,name))return send(404,'{}');
 let body='';req.on('data',c=>{body+=c;if(body.length>1e5)req.destroy()});
 req.on('end',()=>{try{send(200,JSON.stringify(api[name](JSON.parse(body))))}catch(e){send(400,JSON.stringify({error:typeof e==='string'?e:'Bad request'}))}});
});

// Rooms: relays presence and game events between everyone with the same room code.
// roomMeta: set by whichever connection first creates the room (the host, via ?gm=&cap=),
// for EVERY room public or private, so the player cap (e.g. 2 for 1v1, else up to MAX) is
// always enforced. pub:true additionally makes it quick-play discoverable. Cleared once empty.
const rooms=new Map(),roomMeta=new Map(),wss=new WebSocketServer({server,path:'/ws',maxPayload:8192});
wss.on('connection',(ws,req)=>{
 const qs=new URL(req.url,'http://x').searchParams,code=(qs.get('room')||'').slice(0,16);
 const isNew=!rooms.has(code);if(isNew)rooms.set(code,new Map());const room=rooms.get(code);
 if(isNew&&qs.has('cap'))roomMeta.set(code,{gm:String(+qs.get('gm')||0),cap:Math.min(MAX,Math.max(1,+qs.get('cap')||MAX)),pub:qs.get('pub')==='1'});
 const meta=roomMeta.get(code),cap=meta?meta.cap:MAX;
 if(room.size>=cap)return ws.close(4000,'full');
 const id=crypto.randomBytes(6).toString('hex'),me={ws,presence:{}};room.set(id,me);
 const out=(w,m)=>w.readyState===1&&w.send(JSON.stringify(m));
 out(ws,{k:'hi',id,peers:[...room].map(([peer,c])=>({peer,presence:c.presence}))});
 for(const c of room.values())if(c!==me)out(c.ws,{k:'p',peer:id,presence:{}});
 ws.on('message',raw=>{let m;try{m=JSON.parse(raw)}catch{return}if(!m)return;
  if(m.k==='p'){me.presence=m.d||{};for(const c of room.values())if(c!==me)out(c.ws,{k:'p',peer:id,presence:me.presence})}
  else if(m.k==='e')for(const c of room.values())out(c.ws,{k:'e',peer:id,t:m.t,d:m.d})});
 ws.on('close',()=>{room.delete(id);for(const c of room.values())out(c.ws,{k:'bye',peer:id});if(!room.size){rooms.delete(code);roomMeta.delete(code)}});
});
// never start with an empty database if loading failed, or the next save would wipe accounts
load().then(()=>server.listen(PORT,()=>console.log('Open http://localhost:'+PORT))).catch(e=>{console.error('Could not load accounts:',e.message);process.exit(1)});
