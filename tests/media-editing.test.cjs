const {test}=require('node:test'),assert=require('node:assert/strict'),C=require('../bilibili-cloud-replay.user.js');
const clone=structuredClone,jpeg=()=>new Blob([new Uint8Array([255,216,255,217])],{type:'image/jpeg'});
function fixture(options={}){
 const remote={archive:{aid:1,mid:123,state:-1,title:'合成游戏 2026-01-01 01 初见首领',tag:'原有标签',desc:'简介',cover:'https://i0.hdslb.com/bfs/archive/original.jpg',tid:1,copyright:1},videos:[{cid:11,filename:'synthetic-part',title:'',desc:'',duration:100}]};
 let ledger={version:1,tasks:{}},uid='123';const calls=[];
 const env={now:()=>1000,random:()=>.25,interval:()=>0,sleep:async()=>{},csrf:()=> 'a'.repeat(32),lock:async(_,fn)=>fn(),read:async()=>clone(ledger),write:async(_,book)=>{ledger=clone(book);},readImage:async()=>jpeg(),cropImage:async(blob,rect)=>{assert.equal(rect.width,160);return jpeg();}};
 env.request=async(url,p,method)=>{const route=Object.keys(C.ROUTES).find(k=>C.ROUTES[k]===url);calls.push({route,params:clone(p),method});
  if(route==='nav')return {http:200,json:{code:0,data:{mid:uid,isLogin:true}}};
  if(route==='manuscript')return {http:200,json:{code:0,data:clone(remote)}};
  if(route==='frames')return {http:200,json:options.cloudFailure?{code:-400,message:'expired'}:{code:0,data:{list:[{ts:Number(p.time_list),url:'https://i0.hdslb.com/bfs/live/synthetic.jpg'}]}}};
  if(route==='videoShots')return {http:200,json:{code:0,data:{img_x_len:2,img_y_len:2,img_x_size:160,img_y_size:90,image:['https://i0.hdslb.com/bfs/videoshot/sheet.jpg'],index:[0,30,60,90]}}};
  if(route==='upload'){await options.onUpload?.();return {http:200,json:{code:0,data:{location:options.badUpload?'https://evil.example/x.jpg':'http://i0.hdslb.com/bfs/live/uploaded.jpg'}}};}
  if(route==='editManuscript'){
   if(options.reject)return {http:200,json:{code:21001,message:'synthetic rejection'}};
   if(!options.noApply)Object.assign(remote.archive,{title:p.title,tag:p.tag,desc:p.desc,cover:p.cover});
   if(options.timeout)throw Error('synthetic timeout');return {http:200,json:{code:0,data:{}}};
  }throw Error('Unexpected route '+route);
 };
 const engine=new C.Engine(env);engine.verifiedUID='123';engine.snapshot={uid:'123',published:[]};const editor=new C.ManuscriptEditor(engine);
 return {remote,env,engine,editor,calls,options,ledger:()=>ledger,setUID:v=>uid=v,edits:()=>calls.filter(c=>c.route==='editManuscript')};
}
const session=f=>f.editor.prepare([{avid:'1'}]);
const preview=(f,s,choice,op={})=>f.editor.preview(s,{'1':{...op,...(choice?{coverChoiceId:choice.id}:{})}});

test('local tag suggestions exclude dates and counters, retain topic suffixes and NFC-deduplicate existing tags',()=>{
 const result=C.suggestVideoTags({title:'合成游戏 PC 2026-01-01 02 初见首领【挑战】',existing:['直播回放','e\u0301'],topic:'合成游戏 PC'}).map(t=>t.value);
 assert(result.includes('合成游戏'));assert(result.includes('初见首领'));assert(result.includes('挑战'));assert(!result.includes('直播回放'));assert(result.every(t=>!t.includes('2026')&&t!=='02'));
 assert(!C.suggestVideoTags({title:'【é】',existing:['e\u0301']}).some(t=>t.value==='é'));
 assert.equal(C.suggestVideoTags({title:'主题',existing:Array.from({length:10},(_,i)=>'标签'+i)}).length,0);
 assert.throws(()=>C.approvedVideoTags(['a,b']));assert.throws(()=>C.approvedVideoTags(Array(11).fill(0).map((_,i)=>'标签'+i)));
});

test('dictionary recognizes longest terms in continuous text and reuses subsequent rename and split edits',()=>{
 const dictionary=[['星河',['短词']],['星河行动',['深空行动']],['深空行动',['战术','太空']],['太空',['太空','宇航']]];
 const tags=C.suggestVideoTags({title:'夜间星河行动挑战',dictionary});
 assert.deepEqual(tags.filter(t=>t.reason==='词典').map(t=>t.value),['战术','太空','宇航']);
 assert(!tags.some(t=>t.value==='短词'));
 assert(tags.some(t=>t.value==='星河行动'&&t.side==='default'&&!t.selected));
 assert(tags.some(t=>t.value==='夜间')&&tags.some(t=>t.value==='挑战'));
 assert.equal(C.suggestVideoTags({title:'夜间星河行动挑战'})[0].value,'夜间星河行动挑战');
});

test('dictionary matches words in revised titles and respects existing tags, boundaries and remaining slots',()=>{
 const options={title:'新战术 2026-01-01 02 RPG挑战【单】',topic:'独立主题',dictionary:[['新战术',['战术模式']],['rpg',['角色扮演']],['单',['单']],['tag',['无关词']]]};
 const tags=C.suggestVideoTags(options);
 assert.deepEqual(new Set(tags.filter(t=>t.reason==='词典').map(t=>t.value)),new Set(['战术模式','角色扮演','单']));
 const limited=C.suggestVideoTags({...options,existing:['角色扮演',...Array.from({length:8},(_,i)=>'已有'+i)]});
 assert.equal(limited.filter(t=>t.selected!==false).length,1);assert.equal(limited[0].reason,'词典');assert.notEqual(limited[0].value,'角色扮演');
 const plain={title:'Vintage Studio 2026-01-01 01 初次挑战'};
 assert.deepEqual(C.suggestVideoTags({...plain,dictionary:options.dictionary}),C.suggestVideoTags(plain));
});

test('each dictionary split or merge has its own selectable default counterpart',()=>{
 const dictionary=[['星河行动',['星河','行动']],['合成探险',['合成探险']]];
 const tags=C.suggestVideoTags({title:'星河行动｜合成 · 探险',dictionary});
 const group=(kind,side)=>tags.filter(t=>t.kind===kind&&t.side===side);
 assert.deepEqual(group('词典拆分','dictionary').map(t=>t.value),['星河','行动']);
 assert.deepEqual(group('词典拆分','default').map(t=>t.value),['星河行动']);
 assert.deepEqual(group('词典合并','dictionary').map(t=>t.value),['合成探险']);
 assert.deepEqual(group('词典合并','default').map(t=>t.value),['合成','探险']);
 assert(tags.filter(t=>t.side==='default').every(t=>t.selected===false));
 assert(tags.filter(t=>t.side==='dictionary').every(t=>t.selected));
 const inferred=C.suggestVideoTags({title:'星河远航',dictionary:[['旧名称',['星河']],['远航',['远航']]]});
 assert.deepEqual(inferred.filter(t=>t.side==='dictionary').map(t=>t.value),['星河','远航']);
 assert.deepEqual(inferred.filter(t=>t.side==='default').map(t=>t.value),['星河远航']);
});

test('remembered preferences reserve slots and deselected tags do not consume them',()=>{
 const existing=Array.from({length:9},(_,i)=>'已有'+i);
 const tags=C.suggestVideoTags({existing,title:'探索【首领】',preference:key=>({'探索':false,'直播切片':true})[key]});
 assert.deepEqual(tags.filter(t=>t.selected!==false).map(t=>t.value),['直播切片']);
 assert(tags.some(t=>t.value==='探索'&&t.selected===false));
});

test('dictionary reuses normalized outputs independently and handles cyclic renames',()=>{
 const dictionary=[['旧作',['Café']],['甲方',['乙方']],['乙方',['甲方']]];
 const tags=C.suggestVideoTags({title:'CAFE\u0301 甲方',dictionary});
 assert(tags.some(t=>t.value==='Café'&&t.reason==='词典'));
 assert(tags.some(t=>t.reason==='词典'&&['甲方','乙方'].includes(t.value)));
 assert(!C.suggestVideoTags({title:'Café',existing:['CAFE\u0301'],dictionary}).some(t=>t.reason==='词典'));
});

test('sprite preview selects the correct tile and avoids the previous frame',()=>{
 const data={img_x_len:2,img_y_len:2,img_x_size:160,img_y_size:90,image:['https://i0.hdslb.com/a.jpg','https://i0.hdslb.com/b.jpg'],index:[0,10,20,30,40,50]};
 const frame=C.videoShotFrame(data,()=>.9);assert.equal(frame.index,5);assert.equal(frame.ts,50);assert.equal(frame.url,data.image[1]);assert.deepEqual(frame.rect,{x:160,y:0,width:160,height:90});assert.notEqual(C.videoShotFrame(data,()=>.9,5).index,5);
 assert.throws(()=>C.videoShotFrame({...data,index:[]}));assert.throws(()=>C.videoShotFrame({...data,image:['https://evil.example/a.jpg']}));
});

test('posted cloud clip is read for a cover without reusing blocked publication controls or uploading',async()=>{
 const f=fixture(),s=await f.editor.prepare([{avid:'1',liveKey:'8000',start:100,end:200}]),choice=await f.editor.randomCover(s,'1');
 assert(choice.label.includes('云端'));assert(f.calls.some(c=>c.route==='frames'));assert(!f.calls.some(c=>['upload','editManuscript','publish'].includes(c.route)));assert.equal(f.edits().length,0);
});

test('expired cloud recordings fall back to cached video sprite metadata, with a low-resolution warning',async()=>{
 const f=fixture({cloudFailure:true}),s=await f.editor.prepare([{avid:'1',liveKey:'8000',start:100,end:200}]),choice=await f.editor.randomCover(s,'1');
 assert(choice.label.includes('低清'));assert.equal(choice.blob.type,'image/jpeg');await f.editor.randomCover(s,'1',choice);assert.equal(f.calls.filter(c=>c.route==='videoShots').length,1);assert.equal(f.edits().length,0);
});

test('random cover is uploaded only after confirmation, changes both cover variants and verifies actual cover',async()=>{
 const f=fixture(),s=await session(f),choice=await f.editor.randomCover(s,'1'),p=preview(f,s,choice);await assert.rejects(f.editor.execute(p.token),/明确确认/);
 assert(!f.calls.some(c=>c.route==='upload'));assert.equal((await f.editor.execute(p.token,{confirmed:true}))[0].state,'verified');
 const write=f.edits()[0].params;assert.equal(write.cover,'http://i0.hdslb.com/bfs/live/uploaded.jpg');assert.equal(write.cover43,write.cover);assert.equal(write.title,s.items[0].data.archive.title);assert.equal(write.tag,'原有标签');await f.editor.execute(p.token,{confirmed:true});assert.equal(f.edits().length,1);
 assert(C.matchesEdit({...f.remote,archive:{...f.remote.archive,cover:'https://i2.hdslb.com/bfs/live/uploaded.jpg'}},{title:write.title,tag:write.tag,desc:write.desc,cover:write.cover}));
});

test('cover-only edit is not verified by unchanged title and tags when server still returns the old cover',async()=>{
 const f=fixture({timeout:true,noApply:true}),s=await session(f),choice=await f.editor.randomCover(s,'1'),p=preview(f,s,choice);
 assert.equal((await f.editor.execute(p.token,{confirmed:true}))[0].state,'unknown');await f.editor.execute(p.token,{confirmed:true});assert.equal(f.edits().length,1);
 const restarted=new C.ManuscriptEditor(f.engine),newPlan=restarted.preview(await restarted.prepare([{avid:'1'}]),{'1':{title:'不同目标'}});assert.equal((await restarted.execute(newPlan.token,{confirmed:true}))[0].state,'unknown');assert.equal(f.edits().length,1);
});

test('rejected cover edit reuses stable upload on manual retry and failed upload never edits',async()=>{
 const f=fixture({reject:true}),s=await session(f),choice=await f.editor.randomCover(s,'1'),p=preview(f,s,choice);assert.equal((await f.editor.execute(p.token,{confirmed:true}))[0].state,'rejected');f.options.reject=false;assert.equal((await f.editor.execute(p.token,{confirmed:true}))[0].state,'verified');assert.equal(f.calls.filter(c=>c.route==='upload').length,1);
 const g=fixture({badUpload:true}),t=await session(g),c=await g.editor.randomCover(t,'1');assert.equal((await g.editor.execute(preview(g,t,c).token,{confirmed:true}))[0].state,'failed');assert.equal(g.edits().length,0);
});

test('foreign cover choices, changed metadata, changed accounts and cancellation cannot send an edit',async()=>{
 const f=fixture(),s=await session(f),choice=await f.editor.randomCover(s,'1');assert.throws(()=>f.editor.preview({...s,uid:'456'},{'1':{coverChoiceId:choice.id}}),/不属于/);assert.throws(()=>preview(f,s,{id:'not-issued'}));
 const p=preview(f,s,choice);f.remote.archive.cover='https://i0.hdslb.com/bfs/archive/changed.jpg';assert.equal((await f.editor.execute(p.token,{confirmed:true}))[0].state,'conflict');assert(!f.calls.some(c=>c.route==='upload'));
 f.setUID('456');await assert.rejects(f.editor.execute(p.token,{confirmed:true}),/账号/);assert.equal(f.edits().length,0);
 const g=fixture(),t=await session(g),c=await g.editor.randomCover(t,'1');g.options.onUpload=()=>g.editor.stop();assert.equal((await g.editor.execute(preview(g,t,c).token,{confirmed:true}))[0].state,'cancelled');assert.equal(g.edits().length,0);
});

test('account or manuscript changes during image upload stop before the edit request',async()=>{
 for(const changed of ['account','metadata']){
  const f=fixture(),s=await session(f),c=await f.editor.randomCover(s,'1');
  f.options.onUpload=()=>changed==='account'?f.setUID('456'):f.remote.archive.title='其他窗口的新标题';
  assert.equal((await f.editor.execute(preview(f,s,c).token,{confirmed:true}))[0].state,changed==='account'?'failed':'conflict');assert.equal(f.edits().length,0);
 }
});

test('approved publication tags wait for an archive ID, merge current tags, persist success and never republish',async()=>{
 const f=fixture();f.ledger().tasks.clip={state:'accepted',approvedTags:['补充标签'],tagUpdate:{state:'pending'}};
 assert.equal((await f.editor.applyPublicationTags(['clip']))[0].state,'pending');assert.equal(f.calls.length,0);
 f.ledger().tasks.clip.avid='1';assert.equal((await f.editor.applyPublicationTags(['clip']))[0].state,'verified');assert.equal(f.remote.archive.tag,'原有标签,补充标签');await f.editor.applyPublicationTags(['clip']);assert.equal(f.edits().length,1);assert(!f.calls.some(c=>c.route==='publish'));
});

test('ambiguous label edits remain reconciliation-only across repeated manual attempts',async()=>{
 const f=fixture({timeout:true,noApply:true});f.ledger().tasks.clip={state:'posted',avid:'1',approvedTags:['补充标签'],tagUpdate:{state:'pending'}};
 assert.equal((await f.editor.applyPublicationTags(['clip']))[0].state,'unknown');await f.editor.applyPublicationTags(['clip']);assert.equal(f.edits().length,1);
});

test('current title supersedes a stale topic, even for long titles and cleared inputs',()=>{
 const topic='原有主题',dictionary=[[topic,['旧词典标签']]];
 const tags=title=>C.suggestVideoTags({title,topic,dictionary}).map(t=>t.value);
 assert.ok(tags('当前主题 2026-01-01 补充内容').includes('补充内容'));
 assert.deepEqual(tags('当前主题'),['当前主题','直播回放','直播切片']);
 assert.deepEqual(tags(''),['直播回放','直播切片']);
 assert.deepEqual(tags('合成音游 仮想メロディー MASTER FC SSS+'),['合成音游','仮想メロディー','MASTER','FC','SSS+','直播回放','直播切片']);
});

test('background check resolves only approved slice IDs in one page and never retries archived work',async()=>{
 const f=fixture(),book=f.ledger(),queries=[];
 const pending={state:'accepted',approvedTags:['补充标签'],tagUpdate:{state:'pending'}};
 book.tasks={clip:{...pending,sliceId:'51'},other:{...pending,sliceId:'52'},missing:{...pending,sliceId:'53'},failed:{...pending,sliceId:'54'}};
 f.engine.listPage=async(...args)=>{queries.push(args);return {rows:[
   {slice_id:52,avid:2,av_status:2},{slice_id:51,avid:1,av_status:2},
   {slice_id:53,avid:0,av_status:1},{slice_id:54,avid:4,av_status:3}
 ]};};
 for(const t of Object.values(book.tasks))t.tagUpdate={...t.tagUpdate,autoSlice:t.sliceId};
 const keys=['clip','missing','failed'];
 await f.editor.finishPublicationTags(keys,()=>true);assert.equal(queries.length,0);
 const results=await f.editor.finishPublicationTags(keys);
 assert.deepEqual(queries,[['published',1,20]]);
 assert.deepEqual(results.map(x=>x.state),['verified']);
 assert.equal(f.remote.archive.tag,'原有标签,补充标签');
 for(const k of ['other','missing','failed'])assert.equal(f.ledger().tasks[k].avid,undefined);
 await f.editor.finishPublicationTags(['clip']);
 assert.equal(queries.length,1);assert.equal(f.edits().length,1);
});

test('pending tag queue resumes after pagination and waits for archive review',async()=>{
 const f=fixture(),pages=[];
 f.ledger().tasks.clip={sliceId:'11',state:'accepted',approvedTags:['补充标签'],tagUpdate:{state:'pending'}};
 const tick=()=>f.editor.finishPublicationTags(['clip']);
 f.engine.listPage=async(_,page)=>{pages.push(page);return {total:21,rows:page===1?[]:[{slice_id:11,avid:1,av_status:1}]};};
 await tick();assert.deepEqual(pages,[]);
 f.ledger().tasks.clip.tagUpdate.autoSlice='11';
 for(const state of [-30,-9,undefined,null,-15]){f.remote.archive.state=state;await tick();assert.equal(f.edits().length,0);}
 assert.deepEqual(pages,[1,2]);
 f.remote.archive.state=-1;
 await new C.ManuscriptEditor(f.engine).finishPublicationTags(['clip']);
 await tick();assert.equal(f.edits().length,1);assert.equal(f.remote.archive.tag,'原有标签,补充标签');
 assert.equal(C.autoTagTask(f.ledger().tasks.clip),false);
});
test('passed archive accepts tags once, ambiguous response stays read only',async()=>{
 const f=fixture({timeout:true,noApply:true});f.remote.archive.state=0;
 f.ledger().tasks.clip={avid:'1',sliceId:'11',state:'posted',approvedTags:['标签'],tagUpdate:{state:'pending',autoSlice:'11'}};
 for(let i=0;i<3;i++)await f.editor.finishPublicationTags(['clip']);
 assert.equal(f.edits().length,1);assert.equal(f.ledger().tasks.clip.tagUpdate.state,'unknown');
});
test('timing defaults and invalid values',()=>{
 assert.equal(C.timingValue('publish'),30);assert.equal(C.timingValue('request',0),0);
 for(const n of ['',0,1.5,3601])assert.throws(()=>C.timingValue('publish',n));
});

test('over-limit automatic merge does not discard existing tags',async()=>{
 const f=fixture();f.remote.archive.tag='1,2,3,4,5,6,7,8,9,10';
 f.ledger().tasks.clip={avid:'1',sliceId:'11',state:'posted',approvedTags:['标签'],tagUpdate:{state:'pending',autoSlice:'11'}};
 await f.editor.finishPublicationTags(['clip']);
 assert.equal(f.edits().length,0);assert.equal(f.ledger().tasks.clip.tagUpdate.state,'failed');
});
