const {test}=require('node:test'),assert=require('node:assert/strict'),C=require('../bilibili-cloud-replay.user.js');
test('offsets are relative to each hit, never jump a gap, and deduplicate shared cut points',()=>{
 const session={start:100,ranges:[[100,200],[210,300]]};
 const cuts=session.ranges.map(([start,end])=>({start,end,topic:'直播'}));
 const rows=[{offset:30,text:'a+b'},{offset:50,text:'A+B'},{offset:95,text:'a+b'}];
 const split=offsets=>C.keywordCuts(cuts,rows,session,'a+b',0,null,offsets).cuts.map(c=>c.start);
 assert.deepEqual(split([-10]),[100,120,140,185,210]);
 assert.deepEqual(split([-10,10]),[100,120,140,160,185,210]);
 assert.throws(()=>split([0,0]));
 assert.throws(()=>split([NaN]));
});

test('keyword cuts use calibrated text hits, deduplicate seconds and respect recording gaps',()=>{
 const session={start:100,ranges:[[100,200],[230,400]]};
 const cuts=session.ranges.map(([start,end])=>({start,end,topic:'合成场次'}));
 const rows=[{offset:5,user:'GG',text:'跳过'},...[40,40.8,50,105,130].map(offset=>({offset,text:'gg'}))];
 const split=C.keywordCuts(cuts,rows,session,'过关，GG',5);
 assert.deepEqual(split.cuts.map(c=>c.start),[100,145,155,230,235]);
 const window=C.keywordCuts(cuts,rows,session,'GG',5,{before:30,after:60,topic:'过关'});
 assert.deepEqual(window.cuts.map(c=>[c.start,c.end]),[[115,200],[230,295]]);
 assert.throws(()=>C.keywordCuts(cuts,rows,session,'空白',5));
});

test('manual titles opt into one prefix and preserve the date and sequence when truncated',async()=>{
 const {engine,key,session,draft}=fixture();
 const first=await engine.planHighlights('original',[key],session.liveKey,draft,true);
 assert.equal(first.plan.clips.find(c=>c.manual).title,'主题 '+C.date(session.start)+' 02');
 const topic='【直播切片】'+'专题'.repeat(50);
 const next=await engine.planHighlights(first.plan.token,[key],session.liveKey,[{...draft[0],topic}],true,true);
 const manual=next.plan.clips.find(c=>c.manual);
 assert.equal(manual.title,C.title(topic,session.start,1));
 assert.equal(manual.title.length,80);
 assert.equal(next.plan.clips.find(c=>!c.manual).title,'主题 '+C.date(session.start)+' 01');
});

test('manual and default posts can cover identical times and reconcile separately',async()=>{
 const f=fixture(),{engine,session}=f,submitted=[];
 f.env.csrf=()=> 'a'.repeat(32);
 f.env.request=async(url,p)=>{
   if(url===C.ROUTES.published)return {http:200,json:{code:0,data:{list:submitted,total:submitted.length}}};
   assert.equal(url,C.ROUTES.publish);
   const id=String(100+submitted.length);
   submitted.push({slice_id:id,av_title:p.av_title,start_tm:C.stamp(p.start_ts),end_tm:C.stamp(p.end_ts),av_status:2});
   return {http:200,json:{code:0,data:{video_slice_id:id}}};
 };
 const result=await engine.planHighlights('original',[f.key],session.liveKey,f.draft,true);
 assert.equal(result.keys.length,2);assert.equal(result.keys[1],f.key);
 await engine.publish(result.keys,result.plan.token);
 assert.equal(submitted.length,2);assert.notEqual(submitted[0].av_title,submitted[1].av_title);
 await engine.reconcile();
 assert.deepEqual(result.keys.map(key=>f.store.tasks[key].sliceId),['100','101']);
 assert(result.keys.every(key=>f.store.tasks[key].state==='posted'));
 await assert.rejects(engine.planHighlights(result.plan.token,[f.key],session.liveKey,f.draft,false));
});

test('a posted session can supply new highlights without resending the replay',async()=>{
 const f=fixture(),{engine,session}=f;
 const replay=engine.snapshot.clips[0];replay.blocked=true;replay.state='posted';
 engine.rememberPublications('123',[{slice_id:'11',av_status:2,av_title:replay.title,start_tm:C.stamp(session.start),end_tm:C.stamp(session.end)}]);
 const result=await engine.planHighlights('original',[f.key],session.liveKey,[{...f.draft[0],end:session.start+60}],true);
 assert.equal(result.keys.length,1);assert(result.keys[0].startsWith('manual:'));
 const clip=result.plan.clips.find(c=>c.manual);
 assert.equal(C.remoteConflict(clip,engine.knownPublications('123')),null);
 assert(C.remoteConflict({...clip,title:replay.title},engine.knownPublications('123')));
 assert.equal(f.calls.length,0);
});

test('published clip lookup only reads streams for its matching replay',async()=>{
 const f=fixture(),{engine,session}=f,calls=[];
 const replay={live_key:session.liveKey,start_time:session.start,end_time:session.end,live_info:{title:'主题',cover:'https://i0.hdslb.com/bfs/live/mock.jpg'}};
 const pub={slice_id:'77',av_title:'标题',av_status:2,start_tm:C.stamp(session.start),end_tm:C.stamp(session.end)};
 f.env.request=async(url,p)=>{
   calls.push(url);
   const data=url===C.ROUTES.nav?{mid:123,isLogin:true}:url===C.ROUTES.replays?{replay_info:[replay],pagination:{total:1}}:
     url===C.ROUTES.published?{list:[pub],total:1}:{list:[{start_time:session.start,end_time:session.end}]};
   return {http:200,json:{code:0,data}};
 };
 const plan=await engine.scan({},{mode:'published',force:true,sourcePublication:C.publicationInfo(pub)});
 assert.equal(plan.sessions[0].liveKey,session.liveKey);
 assert.equal(calls.filter(url=>url===C.ROUTES.streams).length,1);
 assert(plan.clips[0].blocked);
});
const ASS='[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:01:00.25,0:01:05.00,Default,测试用户,0,0,0,,{\\pos(1,2)}通过，第三关,好耶\\N😀\nDialogue: 0,0:00:03.00,0:00:05.00,Default,,0,0,0,,<img src=x>\nDialogue: 0,bad,0:00:05.00,Default,,0,0,0,,skip';
function fixture(){
 let store={version:1,tasks:{}};const calls=[],start=1792760794,end=start+1000,liveKey='900000000000001002';
 const env={now:()=>end+500,read:async()=>structuredClone(store),write:async(_,v)=>{store=structuredClone(v);},lock:async(_,fn)=>fn(),sleep:async()=>{},request:async(url,p,method)=>{calls.push({url,p,method});return {http:200,json:{code:0,data:{ass_url:'https://i0.hdslb.com/bfs/live/mock.ass'}}};},readASS:async()=>ASS};
 const engine=new C.Engine(env),made=C.makeClips({live_key:liveKey,start_time:start,end_time:end,live_info:{title:'主题',cover:'https://i0.hdslb.com/bfs/live/mock.jpg'}},{list:[{start_time:start,end_time:end}]});
 const session={liveKey,start,end,ranges:[[start,end]],topic:'主题'};engine.verifiedUID='123';engine.rememberPublications('123',[]);engine.snapshot={uid:'123',created:env.now(),token:'original',sessions:[session],clips:made.clips,published:[]};
 return {engine,env,session,calls,get store(){return store;},set store(v){store=v;},key:made.clips[0].key,draft:[{start,end,topic:'主题'}]};
}
test('ASS keeps commas, unicode, missing usernames and sorts timestamps; never interprets HTML',()=>{const p=C.parseDanmakuASS(ASS);assert.equal(p.rows.length,2);assert.equal(p.skipped,1);assert.equal(p.rows[0].user,'未提供');assert.equal(p.rows[0].text,'<img src=x>');assert.equal(p.rows[1].offset,60.25);assert.equal(p.rows[1].text,'通过，第三关,好耶\n😀');});
test('ASS requires Events format and bounds input size',()=>{assert.throws(()=>C.parseDanmakuASS('bad'));assert.throws(()=>C.parseDanmakuASS('x'.repeat(8*1024*1024+1)));assert.throws(()=>C.parseDanmakuASS('[Events]\nFormat: Text, Start\nDialogue: hi,0:00:01'));});
test('time input supports >24h and rejects clock overflow, fractions and blanks',()=>{assert.equal(C.cutTime('27:01:02'),97262);assert.equal(C.cutClock(97262),'27:01:02');for(const v of ['1:60:00','1:00:60','-1:00:00','','1:2:3','00:00:01.1'])assert.throws(()=>C.cutTime(v));});
test('minute buckets use confirmed offset and exclude points outside broadcast',()=>{assert.deepEqual(C.minuteBuckets([{offset:0},{offset:30},{offset:90}],-10,100).map(([m,r])=>[m,r.length]),[[0,1],[1,1]]);});
test('split preserves exact coverage and can isolate a complete existing segment',()=>{const cuts=[{start:10,end:100,topic:'原'}];assert.deepEqual(C.splitAround(cuts,0,30,60,'关卡').map(c=>[c.start,c.end,c.topic]),[[10,30,'原'],[30,60,'关卡'],[60,100,'原']]);assert.equal(C.splitAround(cuts,0,10,100,'专题').length,1);assert.throws(()=>C.splitAround(cuts,0,0,60,'bad'));assert.equal(cuts.length,1);});
test('cut validation rejects gaps, overlaps, zero length, >7190s, missing topic and >99 parts',()=>{const s={ranges:[[0,100],[110,10000]]};for(const cuts of [[{start:0,end:110,topic:'a'}],[{start:0,end:20,topic:'a'},{start:19,end:30,topic:'b'}],[{start:0,end:0,topic:'a'}],[{start:110,end:8000,topic:'a'}],[{start:0,end:10,topic:''}],Array.from({length:100},(_,i)=>({start:i,end:i+1,topic:'a'}))])assert.throws(()=>C.validateCuts(s,cuts));assert.equal(C.validateCuts(s,[{start:110,end:7300,topic:'a'}]).length,1);});
test('ASS downloader restricts URLs and strips credentials',async()=>{for(const u of ['http://i0.hdslb.com/a','https://hdslb.com.evil.test/a','https://user:pass@i0.hdslb.com/a','https://127.0.0.1/a'])assert.throws(()=>C.assURL(u));let args;const read=C.createASSReader({mode:()=> 'page-fetch',controller:()=>new AbortController(),fetch:async(u,o)=>{args=o;return {status:200,url:u,text:async()=>ASS};}});assert.equal(await read('https://i0.hdslb.com/a'),ASS);assert.equal(args.credentials,'omit');assert.equal(args.redirect,'error');});
test('danmaku reads only sessionData and does not persist private text',async()=>{const f=fixture(),r=await f.engine.danmaku(f.session.liveKey,'original');assert.equal(r.rows.length,2);assert.equal(f.calls.length,1);assert.equal(f.calls[0].method,'GET');assert.equal(f.calls[0].p.start_tm,C.stamp(f.session.start));assert.equal(JSON.stringify(f.store).includes('测试用户'),false);});
test('revising drafts changes keys, keeps broadcast date, invalidates covers and never posts',async()=>{const f=fixture(),s=f.session.start;f.env.now=()=>f.session.end+7200;f.engine.coverOptions.set(f.key,new Set(['old']));const result=await f.engine.reviseCuts('original',[f.key],f.session.liveKey,C.splitAround(f.draft,0,s+60,s+120,'专题'));assert.equal(result.keys.length,3);assert.notEqual(result.plan.token,'original');assert.equal(f.engine.coverOptions.size,0);for(const c of result.plan.clips){assert.equal(c.broadcastStart,s);assert.ok(c.title.includes(C.date(s)));assert.equal(c.key,`${f.session.liveKey}:${c.start}:${c.end}`);}assert.equal(f.calls.length,0);await assert.rejects(()=>f.engine.reviseCuts('original',[f.key],f.session.liveKey,f.draft));});
test('revising refuses previously attempted, stale, expanded or overlapping published ranges',async()=>{for(const kind of ['attempt','stale','expand','remote']){const f=fixture();if(kind==='attempt')f.store={version:1,tasks:{[f.key]:{attempts:1,state:'unknown'}}};if(kind==='stale')f.engine.snapshot.token='replacement';if(kind==='expand')f.draft[0].start--;if(kind==='remote')f.engine.rememberPublications('123',[{av_title:'其他标题',start_tm:C.stamp(f.session.start),end_tm:C.stamp(f.session.end),av_status:2}]);await assert.rejects(()=>f.engine.reviseCuts('original',[f.key],f.session.liveKey,f.draft));assert.equal(f.engine.snapshot.token,kind==='stale'?'replacement':'original');}});

test('long editor drafts remain blocked by strict application validation',()=>{const session={ranges:[[0,15000]]},cuts=[{start:0,end:7250,topic:'左'},{start:7250,end:14380,topic:'右'}];assert.equal(C.validateCuts(session,cuts,true).length,2);assert.throws(()=>C.validateCuts(session,cuts),/1:59:50/);assert.throws(()=>C.validateCuts(session,[...cuts,{start:14000,end:15000,topic:'重叠'}],true),/重叠/);});
test('boundary preview reads frames without saving or changing cover choices',async()=>{const f=fixture(),times=[];f.env.csrf=()=> 'a'.repeat(32);f.env.request=async(url,p,method)=>{assert.equal(url,C.ROUTES.frames);assert.equal(method,'POST');times.push(Number(p.time_list));return {http:200,json:{code:0,data:{list:[{ts:Number(p.time_list),url:'https://i0.hdslb.com/bfs/live/mock.jpg'}]}}};};const a=await f.engine.boundaryFrame('original',f.session.liveKey,f.session.start+300);assert.equal(a.ts,f.session.start+300);const b=await f.engine.boundaryFrame('original',f.session.liveKey,f.session.end);assert.equal(b.ts,f.session.end-1);assert.equal(b.boundary,f.session.end);assert.equal(f.engine.coverOptions.size,0);assert.deepEqual(f.store,{version:1,tasks:{}});await assert.rejects(()=>f.engine.boundaryFrame('original',f.session.liveKey,f.session.end+1));assert.equal(times.length,2);});
test('boundary preview rejects gap, wrong plan and stale in-flight response',async()=>{const f=fixture();f.env.csrf=()=> 'a'.repeat(32);f.session.ranges=[[f.session.start,f.session.start+100],[f.session.start+200,f.session.end]];await assert.rejects(()=>f.engine.boundaryFrame('wrong',f.session.liveKey,f.session.start));await assert.rejects(()=>f.engine.boundaryFrame('original',f.session.liveKey,f.session.start+150));f.env.request=async(_,p)=>{f.engine.snapshot={...f.engine.snapshot};return {http:200,json:{code:0,data:{list:[{ts:Number(p.time_list),url:'https://i0.hdslb.com/bfs/live/mock.jpg'}]}}};};await assert.rejects(()=>f.engine.boundaryFrame('original',f.session.liveKey,f.session.start),/改变/);});

test('video preview maps wall time across gaps, reuses fragments and keeps adjacent seconds distinct',async()=>{
 const list='#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:3.5,\na.m4s\n#EXTINF:4,\nb.m4s';
 const reads=[],frames=[];
 const view=C.replayPreview(async()=>[{start:100,end:107,url:'https://test.bilivideo.com/a/list.m3u8'},{start:120,end:127,url:'https://test.bilivideo.com/b/list.m3u8'}],
 async(url,signal,manifest)=>{reads.push(url);return manifest?list:url;},async(files,offset)=>{frames.push(offset);return files[1]+':'+offset;});
 assert.equal(await view.at(110),null);
 assert.equal(await view.at(104),'https://test.bilivideo.com/a/b.m4s:0.5');
 assert.equal(await view.at(105),'https://test.bilivideo.com/a/b.m4s:1.5');
 await view.at(104);assert.equal(reads.length,3);
 assert.equal(await view.at(120),'https://test.bilivideo.com/b/a.m4s:0');
 assert.deepEqual(frames,[.5,1.5,0]);
 view.close();assert.equal(await view.at(120),null);
});
test('preview rejects foreign segment hosts, insecure links, encryption and byte ranges',()=>{
 for(const line of ['https://test.bilivideo.com.invalid/a','http://test.hdslb.com/a','#EXT-X-KEY:METHOD=AES-128\na','#EXT-X-BYTERANGE:20\na']){
  assert.throws(()=>C.replayPlaylist('#EXTM3U\n#EXTINF:5,\n'+line,'https://test.hdslb.com/test.m3u8'));
 }
});
test('preview failure falls back once without a retry loop',async()=>{
 let calls=0;const view=C.replayPreview(async()=>{calls++;throw Error('offline')});
 assert.equal(await view.at(1),null);assert.equal(await view.at(2),null);assert.equal(calls,1);view.close();
});

test('playback starts inside the clicked fragment, reuses init and stops at the recording gap',async()=>{
 const list='#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\na.m4s\n#EXTINF:4,\nb.m4s\n#EXTINF:4,\nc.m4s';
 const calls=[],controller=new AbortController(),read=async(url,signal,manifest)=>{calls.push(url.split('/').pop());return manifest?list:new Blob(['mock']);};
 const stream=C.replayPlayback([{start:100,end:112,url:'https://test.bilivideo.com/demo.m3u8'}],[[100,107],[108,112]],103,read,controller.signal);
 const first=await stream.next();assert.equal(first.value.offset,3);assert.deepEqual(calls,['demo.m3u8','init.mp4','a.m4s']);
 const second=await stream.next();assert.equal(second.value.start,104);assert.equal(second.value.end,107);
 assert.equal((await stream.next()).done,true);assert.deepEqual(calls,['demo.m3u8','init.mp4','a.m4s','b.m4s']);
});
test('playback cancellation prevents subsequent fragment downloads',async()=>{
 const controller=new AbortController(),calls=[];
 const stream=C.replayPlayback([{start:100,end:108,url:'https://test.bilivideo.com/demo.m3u8'}],[[100,108]],101,async(url,signal,manifest)=>{
   calls.push(url);return manifest?'#EXTM3U\n#EXTINF:4,\na.m4s\n#EXTINF:4,\nb.m4s':new Blob(['mock']);
 },controller.signal);
 await stream.next();controller.abort();assert((await stream.next()).done);assert.equal(calls.length,2);
});

test('native player converts between recording seconds and wall clock across gaps',()=>{
 const ranges=[[102,112],[115,122]];
 assert.equal(C.nativeTime(ranges,102),0);
 assert.equal(C.nativeTime(ranges,111),9);
 assert.equal(C.nativeTime(ranges,112),null);
 assert.equal(C.nativeTime(ranges,115),10);
 assert.equal(C.nativeTime(ranges,10,true),115);
 assert.equal(C.nativeTime(ranges,16.5,true),121.5);
 assert.equal(C.nativeTime(ranges,17,true),null);
});
test('native embed URL contains only the session, time bounds and local handshake ID',()=>{
 const u=new URL(C.nativeURL({liveKey:'123',start:100,end:140,cover:'private',topic:'private'},'demo'));
 assert.equal(u.origin,'https://live.bilibili.com');
 assert.equal(u.pathname,'/web-cut/quick-publish.html');
 assert.deepEqual([...u.searchParams.keys()],['live_key','start_time','end_time']);
 assert.equal(u.hash,'#bcr-preview=demo');assert(!u.href.includes('private'));
});

test('cut drafts survive reload, isolate accounts and prune only confirmed clips without renewing expiry',()=>{
 const data=new Map();let now=500;
 const open=()=>C.createCutDrafts(k=>data.get(k)||'{}',(k,v)=>data.set(k,v),()=>now);
 const cuts=[{start:1,end:2,topic:'a',url:'private'},{start:2,end:3,topic:'b',publish:false}];
 const clip={liveKey:'42',key:'manual:42:1:2'},other={liveKey:'42',key:'42:1:2'};
 open().save('u','42',cuts,true,false);
 open().title('u',clip,'custom');open().title('u',other,'default title');
 assert.equal(open().get('v','42'),undefined);
 assert.equal(open().get('u','43'),undefined);
 assert.ok(!JSON.stringify([...data]).includes('private'));
 now+=86400;
 for(const state of ['unknown','rejected','sending']){
   open().prune('u',{[clip.key]:{state}});
   assert.equal(open().get('u','42').titles[clip.key],'custom');
 }
 open().prune('u',{[clip.key]:{state:'accepted'}});
 const d=open().get('u','42');
 assert.deepEqual(d.cuts,[cuts[1]]);assert.deepEqual(d.titles,{[other.key]:'default title'});
 now+=13*86400;assert.equal(open().get('u','42'),undefined);
 assert.equal(data.get('cut-drafts-v1-u'),'{}');
});

test('native player starts audible without overriding an existing positive volume',()=>{
 for(const volume of [0,0.2,1]){
   const video={volume,muted:true,defaultMuted:true};
   C.enableNativeAudio(video);
   assert.equal(video.muted,false);
   assert.equal(video.defaultMuted,false);assert.equal(video.volume,volume||0.5);
 }
});

test('manual end moves past a stream break, skips missing seconds and keeps one publish request',async()=>{
 const f=fixture(),{session,engine,env}=f,{start,end,liveKey}=session;
 session.ranges=[[start+2,start+368],[start+371,end]];
 const ranges=session.ranges;
 assert.equal(C.snapEdge(ranges,start+369,'end',false,start+3,end,1),start+372);
 assert.equal(C.snapEdge(ranges,start+370,'start',false,start+2,end-1,-1),start+367);
 const template=engine.snapshot.clips[0];
 engine.snapshot.clips=ranges.map(([start,end],i)=>({...template,key:'part'+i,start,end}));
 const cut={start:start+2,end:start+800,topic:'跨段测试'};
 const planFor=c=>engine.planHighlights('original',['part0','part1'],liveKey,[c],false);
 await assert.rejects(planFor({...cut,end:start+370}),/缺口/);
 await assert.rejects(planFor({...cut,start:start+368}),/缺口/);
 const {plan,keys}=await planFor(cut);
 assert.equal(keys.length,1);assert.equal(plan.clips.find(c=>c.manual).gapSeconds,3);
 const posts=[];env.csrf=()=> 'a'.repeat(32);
 env.request=async(url,p)=>{assert.equal(url,C.ROUTES.publish);posts.push([p.start_ts,p.end_ts]);return {http:200,json:{code:0,data:{video_slice_id:1}}};};
 await engine.publish(keys,plan.token);assert.deepEqual(posts,[[cut.start,cut.end]]);
});

test('native global clock includes inter-stream seconds and maps both sides of a break',()=>{
 const session={start:100,end:3612,ranges:[[102,468],[481,3612]]};
 for(const [duration,seconds] of [[3497,785],[3498,786]]){
  const {ranges,padding}=C.nativeTimeline(session,duration);
  assert.equal(C.nativeTime(ranges,900,false,padding),seconds);
  assert.equal(C.nativeTime(ranges,seconds,true,padding),900);
  assert.equal(C.nativeTime(ranges,481,false,padding),366+padding);
  assert.equal(C.nativeTime(ranges,469,false,padding),null);
 }
 for(const duration of [366,3131,NaN,1000])assert.equal(C.nativeTimeline(session,duration),null);
});

test('identical ranges in independent groups retain unique IDs, serial titles and separate post records',async()=>{
 const f=fixture(),{session,engine,env}=f,requests=[];
 const a={...f.draft[0],groupId:'a',groupName:'甲'},b={...a,groupId:'b',groupName:'乙'};
 await assert.rejects(engine.planHighlights('original',[f.key],session.liveKey,[a,a],false),/甲.*不能重叠/);
 const {plan,keys}=await engine.planHighlights('original',[f.key],session.liveKey,[a,b],true);
 const clips=keys.map(k=>plan.clips.find(c=>c.key===k));
 assert.deepEqual(clips.map(c=>c.groupId),['a','b','default']);
 assert.equal(new Set(keys).size,3);assert.equal(new Set(clips.map(c=>c.title)).size,3);
 assert.equal(C.reviewGroups(clips).get(session.liveKey).size,3);
 env.csrf=()=> 'a'.repeat(32);
 env.request=async(url,p)=>{assert.equal(url,C.ROUTES.publish);requests.push(p.av_title);return {http:200,json:{code:0,data:{video_slice_id:requests.length}}};};
 await engine.publish(keys,plan.token);
 assert.deepEqual(requests,clips.map(c=>c.title));
 assert.deepEqual(keys.map(k=>f.store.tasks[k].sliceId),['1','2','3']);
});
test('group draft titles and completion are scoped to a single group',()=>{
 let raw='{}';const store=C.createCutDrafts(()=>raw,(_,v)=>raw=v,()=>100);
 const cuts=['a','b'].map(groupId=>({groupId,groupName:groupId,topic:'同主题',start:1,end:10,highlightPrefix:false}));
 const [a,b]=cuts.map(c=>C.manualKey('42',c));
 store.save('u','42',cuts,false,false);
 for(const key of [a,b])store.title('u',{key,liveKey:'42'},key);
 store.prune('u',{[a]:{state:'accepted'}});
 const d=store.get('u','42');assert.deepEqual(d.cuts.map(c=>c.groupId),['b']);assert.deepEqual(d.titles,{[b]:b});
 assert.equal(C.manualKey('42',{start:1,end:10}),'manual:42:1:10');
});
test('review hierarchy partitions videos by replay even when group IDs repeat',()=>{
 const groups=C.reviewGroups([{liveKey:'1',start:1,end:2},{liveKey:'1',start:2,end:3},{liveKey:'2',start:1,end:2}]);
 assert.deepEqual([...groups.values()].map(g=>g.size),[2,1]);
});

const recording={liveKey:'123456',start:100,end:502,ranges:[[102,200],[210,500]]};
const song={start:'00:00:00',end:'00:01:30',title:'【游戏】Song  98% FC',tags:[],cover:{mode:'random'}};
const batch=(...clips)=>({version:1,time_base:'recording_start',live_key:recording.liveKey,group:'歌单',clips});
test('JSON import uses recording zero, honors optional selection and all four cover strategies',()=>{
 for(const mode of ['first','random','default','at']){
  const cover=mode==='at'?{mode,time:'00:00:15'}:{mode};
  const result=C.importCuts(batch({...song,cover,selected:false}),recording);
  assert.deepEqual(result.errors,[]);
  const [cut]=result.cuts;
  assert.equal(cut.start,102);assert.equal(cut.end,192);assert.equal(cut.topic,song.title);
  assert.equal(cut.publish,false);assert.deepEqual(cut.imported.tags,[]);
  assert.equal(cut.imported.ts,mode==='at'?117:null);
 }
});
test('import flags invalid rows, gaps, account-independent session mismatch, duplicates and tag limits',()=>{
 for(const invalid of [{tags:['x'.repeat(21)]},{tags:Array.from({length:11},(_,i)=>String(i))},{tags:['A','A']},{selected:1},{end:'00:07:00'},{end:'00:01:42'},{title:' '},{cover:{mode:'at',time:song.end}},{cover:{mode:'url'}},{extra:1}]){
  assert.ok(C.importCuts(batch({...song,...invalid}),recording).errors[0].includes('第 1 条'));
 }
 assert.throws(()=>C.importCuts({...batch(song),live_key:123456},recording));
 assert.throws(()=>C.importCuts({...batch(song),time_base:'broadcast'},recording));
 assert.ok(C.importCuts(batch(song,song),recording).errors.length);
 assert.ok(C.importCuts(batch(song),recording,[],[{title:song.title}]).errors.length);
 const after={...song,start:song.end,end:'00:03:00',title:'other'};
 assert.equal(C.importCuts(batch(song,after),recording).errors.length,0);
 assert.equal(C.importCuts(batch(song,after),recording).warnings.length,1);
 assert.ok(C.importCuts(batch({...after,cover:{mode:'at',time:'00:01:45'}}),recording).errors.length);
});
