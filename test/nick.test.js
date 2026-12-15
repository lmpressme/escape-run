'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),{webcrypto}=require('node:crypto');
// Execute shipped auth handlers + vault in a fresh VM. Never read browser profiles.
const html=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
const fn=name=>html.match(new RegExp('^function '+name+'\\([^)]*\\)\\{[\\s\\S]*?^\\}','m'))[0];
const handler=name=>html.match(new RegExp('^ async function '+name+'\\([^)]*\\)\\{[\\s\\S]*?^ \\}','m'))[0];
const auth=html.slice(html.indexOf(' let chosenLogin='),html.indexOf('// Room stereo.'));
const script=[fn('hqVault'),fn('hqEscape'),html.match(/^ const btn=\(a,label,.*$/m)[0],auth,handler('click'),handler('submit')].join('\n');
const pw='synthetic-pass';
function device(){
 const data=new Map(),messages=[],sent=[];
 const localStorage={get length(){return data.size},key:i=>[...data.keys()][i],
   getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
 const ctx={crypto:webcrypto,localStorage,TextEncoder,TextDecoder,Uint8Array,btoa,atob,
   icon:()=>'',notice:s=>messages.push(s),error:e=>messages.push(e.message),send:m=>sent.push(m),
   members:[],fighting:()=>false,clubTitle(){},refreshFront(){},header(){},guestLook:{look:1},
   sheet:{querySelector:()=>({focus(){}})},
   FormData:class{
     constructor(f){this.fields=f.fields}
     get(k){return this.fields[k]??null}
     getAll(k){return this.fields[k]||[]}
   }};
 const ui=vm.runInNewContext(script+`
   const vault=hqVault(),esc=hqEscape;
   let p=null,page='auth',loading=false,authTab='login',markup='';
   function draw(){if(page==='auth')markup=auth()}
   function signedIn(){loading=false;page='profile'}
   ({vault,click,draw,resolveProfile,
     get html(){return markup},get current(){return p},
     form(id,fields){return submit({id,fields,querySelector:()=>({})})},
     async exit(){await vault.close();loading=false;p=null;page='auth';authTab='login';draw()}
   })
 `,ctx);
 const login=(user,pin=pw)=>ui.form('hqAuth',{user,pin});
 const remember=ui.vault.remember,preferences=[];
 ui.vault.remember=checked=>{preferences.push(checked);return remember(checked)};
 const add=async(name,xp=0)=>{
   const p=await ui.vault.create(name,pw);p.xp=xp;p.mine.push({id:'m',title:'Дело '+xp,done:false});
   await ui.vault.save();await ui.vault.close();
   return p;
 };
 return {ui,login,add,messages,sent,preferences,raw:id=>data.get('escape.hq.v1.'+id)};
}
test('Nick | local creation, explicit opt-in, normalization, password, rename and ID fallback',async()=>{
 const {ui,login,messages,sent,preferences}=device();
 await ui.click('new');
 assert.match(ui.html,/type="checkbox"[^>]*id="hqRemember"/);
 assert.doesNotMatch(ui.html,/type="checkbox"[^>]*checked/);
 await ui.form('hqAuth',{nick:'   Лена   Море  ',pin:pw,remember:'yes'});
 assert.deepEqual(preferences,[true]);
 const {id}=ui.current;
 assert.equal(ui.current.name,'Лена Море');
 await ui.form('whyNick',{nick:'Лена   Ветер'});
 assert.equal(sent.at(-1).t,'rename');assert.equal(sent.at(-1).name,'Лена Ветер');
 await ui.exit();
 await login('Лена Море');assert.equal(ui.current,null);
 await login('Лена Ветер','bad-pass');assert.equal(ui.current,null);
 assert.deepEqual(preferences,[true]);
 await login('  ЛЕНА   вЕтеР  ');assert.equal(ui.current.id,id);await ui.exit();
 assert.deepEqual(preferences,[true,false]);
 await login(id.toUpperCase());assert.equal(ui.current.name,'Лена Ветер');await ui.exit();
 await ui.click('new');await ui.form('hqAuth',{nick:'лена ветер',pin:pw});
 assert.equal(ui.current,null);assert.equal(ui.vault.list().length,1);assert.match(messages.at(-1),/уже есть/);
});
test('Nick | ambiguous login requires choosing an ID, with no fallback to a different profile',async()=>{
 const {ui,login,add,messages}=device();
 const main=await add('Ice',410),alt=await add('lce',30),other=await add('Кит',50);
 ui.draw();
 for(const id of [main.id,alt.id])assert.ok(ui.html.includes('data-hq="pickProfile" data-id="'+id+'"'));
 await login('ＩＣＥ');assert.equal(ui.current,null);assert.match(messages.at(-1),/ID/);
 await ui.click('pickProfile',alt.id);await login('lce');assert.equal(ui.current.id,alt.id);
 await ui.exit();await login(main.id.toUpperCase());assert.equal(ui.current.id,main.id);
 await ui.exit();await login('кит');assert.equal(ui.current.id,other.id);
 await assert.rejects(ui.form('whyNick',{nick:'ICE'}),/уже есть/);assert.equal(ui.current.name,'Кит');
});
test('Nick | selecting a legacy nickname equal to a different ID opens only the selected profile',async()=>{
 const {ui,login,add}=device();
 const owner=await add('Море',14);
 // Legacy imports bypass the nickname checks on new profiles. The shared
 // test password makes choosing the wrong ID a silent login, not a PIN error.
 const legacy=await add(owner.id,61);
 await ui.click('pickProfile',legacy.id);
 const displayed=ui.html.match(/name="user"[^>]*value="([^"]*)"/)?.[1];
 assert.ok(displayed);await login(displayed);
 assert.equal(ui.current?.id,legacy.id);assert.equal(ui.current.xp,61);
 await ui.exit();await ui.click('pickProfile',owner.id);await login(owner.id);
 assert.equal(ui.current.id,owner.id);assert.equal(ui.current.xp,14);
 await ui.exit();await ui.click('new');
 // The legacy profile's own ID is not yet anyone's nickname.
 await ui.form('hqAuth',{nick:legacy.id.toUpperCase(),pin:pw});
 assert.equal(ui.current,null);assert.equal(ui.vault.list().length,2);
});
test('Nick | editing Ice to lce invalidates the previous selection and requires an explicit ID',async()=>{
 const {ui,login,add,messages,preferences}=device();
 const first=await add('Ice',72),second=await add('lce',18);
 await ui.click('pickProfile',first.id);
 await login('lce');
 assert.equal(ui.current?.id,undefined);
 assert.match(messages.at(-1),/ID/);
 assert.deepEqual(preferences,[],'ambiguous login must not change the remembered account');
 await ui.click('pickProfile',second.id);await login('lce');
 assert.equal(ui.current.id,second.id);assert.equal(ui.current.xp,18);
});
test('Nick | duplicate cleanup only on exact confirmation, keep encrypted progress and unselected rows',async()=>{
 const {ui,login,add,raw}=device();
 const keep=await add('Ice',415),r1=await add('lce',12),r2=await add('ＩＣＥ',20),spare=await add('ice',60),other=await add('Кит',0);
 const kept=raw(keep.id),untouched=raw(other.id),spareData=raw(spare.id);
 const clean=(drop,word='УДАЛИТЬ')=>ui.form('whyDuplicates',{drop,word});
 await ui.click('fixProfiles',keep.id);
 assert.match(ui.html,/id="whyDuplicates"/);
 assert.ok(ui.html.includes('value="'+r1.id+'"'));
 assert.ok(!ui.html.includes('value="'+keep.id+'"')&&!ui.html.includes(other.id));
 await clean([]);await clean([r1.id],'удалить');assert.ok(raw(r1.id));
 await assert.rejects(clean([keep.id]));await assert.rejects(clean([r1.id,other.id]));
 assert.ok(raw(r1.id));await clean([r1.id,r2.id]);
 assert.equal(raw(r1.id),undefined);assert.equal(raw(r2.id),undefined);
 assert.equal(raw(keep.id),kept);assert.equal(raw(spare.id),spareData);assert.equal(raw(other.id),untouched);
 await login('Ice');
 assert.equal(ui.current.id,keep.id);assert.equal(ui.current.xp,415);assert.equal(ui.current.mine[0].title,'Дело 415');
});
