  (async()=>{
    const results=[],check=(condition,name)=>{if(!condition)throw new Error(name);results.push(name);};
    const tick=()=>new Promise(r=>setTimeout(r,0));
    const wait=async()=>{for(let i=0;i<80&&active;i++)await tick();check(!active,'async UI operation finished');};
    mount();uid='123';let posts=0,detailReads=0,detailFailure=false;
    const remote={archive:{aid:1,mid:123,title:'标题【候选】',tag:'已有',desc:'简介',cover:'//i0.hdslb.com/bfs/archive/mock.jpg',tid:1,copyright:1,human_type2:{id:1008,name:'合成分区'},recreate:{switch:-1}},videos:[{filename:'mock',title:'part',cid:11}],subtitle:{allow:false,lan:''}};
    const second=structuredClone(remote);second.archive.aid=2;const remotes={'1':remote,'2':second};
    env.sleep=async()=>{};env.csrf=()=> 'a'.repeat(32);env.lock=async(_,fn)=>fn();env.read=async()=>structuredClone(window.testLedger||{version:1,tasks:{}});env.write=async(_,data)=>{window.testLedger=structuredClone(data);};
    env.request=async(url,p,method)=>{let data;if(url===ROUTES.nav)data={isLogin:true,mid:123};else if(url===ROUTES.manuscript){detailReads++;if(detailFailure)return {http:200,json:{code:-404,message:'合成读取失败'}};data=structuredClone(remotes[p.aid]);}else if(url===ROUTES.editManuscript){check(p.new_web_edit===1&&p.human_type2===1008&&p.recreate===-1&&p.subtitle.open===0,'UI save sends normalized web edit schema');posts++;Object.assign(remotes[p.aid].archive,manuscriptFields({archive:p}));data={};}else throw new Error('Blocked unexpected request');return {http:200,json:{code:0,data}};};
    openManuscriptEditor([{avid:'1',title:'测试稿件',state:'已投稿'}]);
    const ui=()=>editLayer.shadowRoot,btn=text=>[...ui().querySelectorAll('button')].find(b=>b.textContent===text);
    check(btn('确认保存预览中的修改').disabled,'save disabled before preview');check(ui().textContent.includes('正在读取最新稿件信息'),'single manuscript automatically begins reading on open');await wait();check(posts===0,'reading never posts');check(detailReads===1&&ui().querySelector('[aria-label="标题 · av1"]').value===remote.archive.title,'single manuscript loads current details once without a manual click');
    btn('识别标题括号标签').click();const candidate=ui().querySelector('.candidates [type=checkbox]');check(candidate&&!candidate.checked,'candidate initially unchecked');
    check(ui().querySelector('[aria-label="标签（英文逗号分隔） · av1"]').value==='已有','existing tags unchanged by recognition');candidate.checked=true;btn('追加已勾选候选到草稿').click();check(ui().querySelector('[aria-label="标签（英文逗号分隔） · av1"]').value==='已有,候选','selected tag appended');
    btn('生成修改前后预览').click();check(!btn('确认保存预览中的修改').disabled,'save enabled after preview');check(ui().querySelector('[data-field=tag] td:last-child').textContent.startsWith('已有候选'),'before-after preview visible');check(posts===0,'preview never posts');
    const title=ui().querySelector('[aria-label="标题 · av1"]');title.value='更新【候选】';title.dispatchEvent(new Event('input'));check(btn('确认保存预览中的修改').disabled,'editing invalidates approval');btn('生成修改前后预览').click();
    btn('确认保存预览中的修改').click();await wait();check(posts===1&&remote.archive.title==='更新【候选】','confirmed UI saves target once');check(ui().textContent.includes('已回读确认'),'per-item readback result visible');btn('确认保存预览中的修改').click();await wait();check(posts===1,'repeat save is idempotent');
    btn('关闭').click();
    detailFailure=true;openManuscriptEditor([{avid:'1',title:'读取失败测试',state:'已投稿'}]);await wait();check(ui().textContent.includes('合成读取失败')&&!btn('读取所选稿件').disabled&&btn('确认保存预览中的修改').disabled,'auto-read failure retains manual retry without allowing save');detailFailure=false;btn('读取所选稿件').click();await wait();check(!!ui().querySelector('[aria-label="标题 · av1"]')&&posts===1,'failed auto-read can be retried manually without posting');btn('关闭').click();
    const readsBeforeInvalid=detailReads;openManuscriptEditor([{sliceId:'not-a-manuscript',title:'处理中',state:'处理中'}]);await tick();check(detailReads===readsBeforeInvalid&&ui().querySelector('[type=checkbox]').disabled,'missing manuscript ID does not start an automatic read');btn('关闭').click();
    openManuscriptEditor([{avid:'1',title:'测试一',state:'已投稿'},{avid:'1',title:'测试一副本',state:'已投稿'},{sliceId:'no-aid',title:'处理中',state:'处理中'}]);
    const picks=[...ui().querySelectorAll('[type=checkbox]')];check(picks.length===3&&!picks[0].checked&&picks[2].disabled,'history selection explicit; missing ID disabled');
    picks[0].checked=true;picks[1].checked=true;btn('读取所选稿件').click();await wait();check(ui().querySelectorAll('fieldset').length===1,'duplicate selected manuscripts deduplicated');
    btn('关闭').click();openManuscriptEditor([{avid:'1',title:'测试一',state:'已投稿'},{avid:'2',title:'测试二',state:'已投稿'}]);
    [...ui().querySelectorAll('[type=checkbox]')].forEach(c=>c.checked=true);btn('读取所选稿件').click();await wait();
    check(ui().querySelectorAll('fieldset').length===3,'batch rules and both manuscripts rendered');
    ui().querySelector('[aria-label="标题前缀"]').value='批量';ui().querySelector('[aria-label="追加标签（英文逗号分隔）"]').value='批次';ui().querySelector('[aria-label="批量简介"]').value='补充';ui().querySelector('[aria-label="批量简介操作"]').value='append';
    btn('应用规则到草稿').click();btn('应用规则到草稿').click();check(ui().querySelector('[aria-label="标题 · av1"]').value==='批量更新【候选】','applying bulk prefix twice does not duplicate');check(ui().querySelector('[aria-label="视频简介 · av2"]').value==='简介\n补充','bulk append derives from original');
    btn('生成修改前后预览').click();check(ui().querySelectorAll('.edit-diff').length===2,'both before-after previews shown');
    btn('确认保存预览中的修改').click();await wait();check(posts===3&&second.archive.title==='批量标题【候选】','batch confirmation writes each selected manuscript once');
    btn('关闭').click();
    // Cover/tag review uses generated pixels and fake endpoints only.
    const mediaCanvas=document.createElement('canvas');mediaCanvas.width=320;mediaCanvas.height=180;mediaCanvas.getContext('2d').fillRect(0,0,320,180);
    const mediaBlob=await new Promise(resolve=>mediaCanvas.toBlob(resolve,'image/jpeg')),mediaURL=mediaCanvas.toDataURL('image/jpeg');
    const originalRequest=env.request,originalImage=env.readImage,originalCrop=env.cropImage;let uploads=0,publishCalls=0,lastPublish=null,publishedMedia=[];
    env.readImage=async()=>mediaBlob;env.cropImage=cropCoverImage;
    env.request=async(url,p,method)=>{
      if(url===ROUTES.videoShots)return {http:200,json:{code:0,data:{img_x_len:2,img_y_len:2,img_x_size:160,img_y_size:90,image:['https://i0.hdslb.com/bfs/videoshot/synthetic.jpg'],index:[0,30,60,90]}}};
      if(url===ROUTES.upload){uploads++;return {http:200,json:{code:0,data:{location:'http://i0.hdslb.com/bfs/live/media-synthetic.jpg'}}};}
      if(url===ROUTES.publish){publishCalls++;lastPublish={...p};remote.archive.title=p.av_title;return {http:200,json:{code:0,data:{video_slice_id:99}}};}
      if(url===ROUTES.published)return {http:200,json:{code:0,data:{list:publishedMedia,total:publishedMedia.length}}};
      const result=await originalRequest(url,p,method);if(url===ROUTES.editManuscript)remote.archive.cover=p.cover;return result;
    };
    openManuscriptEditor([{avid:'1',title:'合成稿件',state:'已投稿'}]);await wait();
    check(ui().querySelectorAll('.tag-suggestions .tag-toggle[aria-pressed="true"]').length>0,'posted manuscript automatically generates selectable tag suggestions');
    const chipBox=ui().querySelector('.tag-suggestions'),tagToggle=()=>chipBox.querySelector('.tag-toggle'),tagEdit=()=>chipBox.querySelector('.tag-edit'),tagDialog=()=>chipBox.querySelector('.tag-editor'),tagDialogButton=text=>[...tagDialog().querySelectorAll('button')].find(b=>b.textContent===text);
    const mediaTitle=ui().querySelector('[aria-label="标题 · av1"]');mediaTitle.value='合成冒险 PC 2026-01-01 01 初见首领【挑战】';mediaTitle.dispatchEvent(new Event('input'));btn('重新生成标签').click();
    check([...chipBox.querySelectorAll('.tag-toggle')].every(b=>b.getAttribute('aria-pressed')==='true'),'generated tag chips start selected');
    const selectedColor=getComputedStyle(tagToggle().parentElement).backgroundColor;tagToggle().click();await new Promise(r=>setTimeout(r,180));check(tagToggle().getAttribute('aria-pressed')==='false'&&getComputedStyle(tagToggle().parentElement).backgroundColor!==selectedColor,'clicking tag body deselects it and fades its color');tagToggle().click();
    btn('生成修改前后预览').click();const originalTag=tagToggle().textContent;tagEdit().click();check(tagDialog().open&&tagToggle().getAttribute('aria-pressed')==='true','pencil opens a separate edit dialog without toggling selection');
    tagDialog().querySelector('textarea').value='改名标签';tagDialogButton('保存修改').click();check(tagToggle().textContent==='改名标签'&&btn('确认保存预览中的修改').disabled,'renaming a chip changes the actual label and invalidates prior approval');
    tagEdit().click();tagDialogButton('拆分').click();tagDialog().querySelector('textarea').value='拆分甲，拆分乙\n拆分甲';tagDialogButton('确认拆分').click();check([...chipBox.querySelectorAll('.tag-toggle')].slice(0,2).map(b=>b.textContent).join(',')==='拆分甲,拆分乙','split accepts mixed separators and deduplicates the resulting labels');
    tagToggle().click();tagEdit().click();tagDialogButton('拆分').click();tagDialog().querySelector('textarea').value='未选甲;未选乙';tagDialogButton('确认拆分').click();check([...chipBox.querySelectorAll('.tag-toggle')].slice(0,2).every(b=>b.getAttribute('aria-pressed')==='false'),'splitting a discarded tag keeps both new labels discarded');
    tagEdit().click();tagDialogButton('拆分').click();tagDialog().querySelector('textarea').value='只有一个';tagDialogButton('确认拆分').click();check(tagDialog().open&&tagDialog().textContent.includes('至少需要两个'),'invalid split retains the editor with an actionable error');tagDialog().dispatchEvent(new Event('cancel',{bubbles:true,cancelable:true}));check(!tagDialog().open&&editLayer.isConnected,'Escape dismisses only the tag popup');
    const beforeCancel=tagToggle().textContent;tagEdit().click();tagDialog().querySelector('textarea').value='不会保留';tagDialogButton('取消').click();check(tagToggle().textContent===beforeCancel,'cancelled rename preserves the original label');
    const tones=[...chipBox.querySelectorAll('.tag-chip')].map(n=>n.dataset.tone);check(tones[0]!==tones[1],'adjacent tags have different color accents');
    chipBox.scrollIntoView({block:'center'});await window.bcrCapture?.('tag-chips');tagEdit().click();await window.bcrCapture?.('tag-editor');tagDialogButton('取消').click();
    btn('全部丢弃').click();btn('生成修改前后预览').click();check([...ui().querySelectorAll('[data-field=tag] td:last-child .diff-tag')].map(n=>n.textContent).join(',')===remote.archive.tag,'discarded suggestions leave existing tags intact');
    const retainedEditedTag=tagToggle().textContent;tagToggle().click();const existingTagsInput=ui().querySelector('[aria-label="标签（英文逗号分隔） · av1"]'),removedExistingTag=existingTagsInput.value.split(',')[0];existingTagsInput.value=existingTagsInput.value.split(',').slice(1).join(',');existingTagsInput.dispatchEvent(new Event('input'));btn('生成修改前后预览').click();check(ui().querySelectorAll('.edit-diff thead th').length===3&&ui().querySelector('[data-field=desc]').classList.contains('diff-unchanged'),'manuscript diff has named before/after columns and muted unchanged rows');check(ui().querySelector('.diff-tag-added')?.textContent===retainedEditedTag,'new tags are highlighted in the after column');check(ui().querySelector('.diff-tag-removed')?.textContent===removedExistingTag,'removed tags are highlighted and struck through in the before column');
    btn('随机更新封面').click();await wait();await ui().querySelector('.edit-cover').decode();check(uploads===0&&ui().textContent.includes('低清'),'random published cover previews a cropped sprite without uploading');check(btn('确认保存预览中的修改').disabled,'choosing a different cover invalidates the old preview');
    btn('保留当前封面').click();check(ui().textContent.includes('保留当前封面')&&uploads===0,'random cover can be discarded before any write');
    btn('随机更新封面').click();await wait();await ui().querySelector('.edit-cover').decode();btn('生成修改前后预览').click();check(ui().querySelectorAll('[data-field=cover] .diff-cover').length===2,'cover review displays old and new images');ui().querySelector('.edit-diff').scrollIntoView({block:'start'});await window.bcrCapture?.('tag-diff');
    btn('确认保存预览中的修改').click();await wait();check(uploads===1&&remote.archive.cover.includes('media-synthetic'),'confirmed published cover uploads once and saves via web edit');check(remote.archive.tag.split(',').includes(retainedEditedTag)&&!remote.archive.tag.split(',').includes(removedExistingTag),'edited and split tag values and explicit removals reach the submitted manuscript payload');btn('关闭').click();
    openManuscriptEditor([{avid:'1',title:'批量一',state:'已投稿'},{avid:'2',title:'批量二',state:'已投稿'}]);btn('全选稿件').click();btn('读取所选并批量生成标签').click();await wait();check(ui().querySelectorAll('.tag-suggestions').length===2,'selected published videos each receive their own generated tag choices');btn('丢弃全部标签建议').click();check(ui().querySelectorAll('.tag-suggestions .tag-toggle[aria-pressed="true"]').length===0,'batch generated labels can all be discarded');btn('关闭').click();
    // A new cloud publication cannot carry tags; approved tags survive until avid is ready.
    location.hash='#/my-room/live-record';const mediaStart=1792760000,mediaKey='900000000000009000';
    const mediaMade=makeClips({live_key:mediaKey,start_time:mediaStart,end_time:mediaStart+300,live_info:{title:'合成冒险',cover:'https://i0.hdslb.com/bfs/live/default-synthetic.jpg'}},{list:[{start_time:mediaStart,end_time:mediaStart+300}]});
    engine.verifiedUID='123';engine.rememberPublications('123',[]);engine.snapshot={uid:'123',created:env.now(),token:'media-publication',clips:mediaMade.clips,sessions:[{liveKey:mediaKey,start:mediaStart,end:mediaStart+300,ranges:[[mediaStart,mediaStart+300]],topic:'合成冒险',notes:[],publications:[]}],published:[]};plan=engine.snapshot;invalid=false;chosen.clear();chosen.add(mediaMade.clips[0].key);
    const originalRandom=engine.randomCover;engine.randomCover=async()=>{throw Error('Synthetic explicit default selection');};await review();await tick();await tick();
    const reviewUI=()=>reviewLayer.shadowRoot,mediaReviewButton=text=>[...reviewUI().querySelectorAll('button')].find(b=>b.textContent===text);
    const waitMedia=async()=>{for(let i=0;i<200&&mediaReviewButton('刷新投稿状态').disabled;i++)await tick();check(!mediaReviewButton('刷新投稿状态').disabled,'publication dialog finishes current queue operation');};
    check(reviewUI().querySelectorAll('.tag-suggestions .tag-toggle').length>0,'unpublished clip shows generated labels before submitting');
    reviewUI().querySelector('.tag-edit').click();const draftTagEditor=reviewUI().querySelector('.tag-editor[open]'),draftTagButton=text=>[...draftTagEditor.querySelectorAll('button')].find(b=>b.textContent===text);draftTagButton('拆分').click();draftTagEditor.querySelector('textarea').value='待投拆分甲,待投拆分乙';draftTagButton('确认拆分').click();check([...reviewUI().querySelectorAll('.tag-toggle')].slice(0,2).map(b=>b.textContent).join(',')==='待投拆分甲,待投拆分乙'&&publishCalls===0,'unpublished tag editing uses the same popup and stays local before confirmation');
    mediaReviewButton('全部丢弃').click();const keptLabel=reviewUI().querySelector('.tag-suggestions .tag-toggle');keptLabel.click();const retainedLabel=keptLabel.textContent;
    mediaReviewButton('全部使用默认封面').click();reviewUI().querySelector('.cover-preview').src=mediaURL;await reviewUI().querySelector('.cover-preview').decode();mediaReviewButton('确认并开始投稿').click();await waitMedia();
    check(publishCalls===1&&lastPublish.tag===undefined&&ledger.tasks[mediaMade.clips[0].key].approvedTags.join(',')===retainedLabel,'cloud publish records only the retained tag without inventing a publish tag parameter');
    check(reviewUI().textContent.includes('等待稿件ID'),'publication displays deferred tag state while archive is processing');
    publishedMedia=[{slice_id:99,avid:1,av_status:2,av_title:lastPublish.av_title,start_tm:stamp(mediaStart),end_tm:stamp(mediaStart+300)}];mediaReviewButton('刷新投稿状态').click();await waitMedia();mediaReviewButton('补写已确认标签').click();await waitMedia();
    check(publishCalls===1&&ledger.tasks[mediaMade.clips[0].key].tagUpdate.state==='verified'&&remote.archive.tag.split(',').includes(retainedLabel),'deferred labels merge after archive ID appears without republishing');mediaReviewButton('关闭窗口').click();engine.randomCover=originalRandom;env.request=originalRequest;env.readImage=originalImage;env.cropImage=originalCrop;
    const manuscriptPosts=posts;
    const start=1792760794,liveKey='900000000000001002',end=start+600,session={liveKey,start,end,topic:'测试场次',ranges:[[start,end]]};
    const made=makeClips({live_key:liveKey,start_time:start,end_time:end,live_info:{title:'测试场次',cover:'https://i0.hdslb.com/bfs/live/mock.jpg'}},{list:[{start_time:start,end_time:end}]});
    engine.verifiedUID='123';engine.rememberPublications('123',[]);engine.snapshot={uid:'123',created:env.now(),token:'timing-test',clips:made.clips,sessions:[session],published:[]};
    env.readASS=async()=> '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:02:00.00,0:02:05.00,Default,测试用户,0,0,0,,通关<img src=x>\nDialogue: 0,0:02:15.00,0:02:20.00,Default,,0,0,0,,通过';
    env.request=async(url,p,method)=>{check(method==='GET'&&url===ROUTES.sessionData,'timeline only reads official session data');return {http:200,json:{code:0,data:{ass_url:'https://i0.hdslb.com/mock.ass'}}};};
    let applied=null;timingEditor(engine.snapshot,liveKey,[made.clips[0].key],result=>applied=result);
    const t=()=>timingLayer.shadowRoot,tb=text=>[...t().querySelectorAll('button')].find(b=>b.textContent===text),input=label=>t().querySelector(`[aria-label="${label}"]`);
    check(t().querySelectorAll('input[type=range]').length===0&&t().querySelectorAll('.cut-axis [role=slider]').length===2,'only shared timeline has handles; no per-segment sliders');
    tb('从中间分成两段').click();check(t().querySelectorAll('.segment').length===2,'midpoint split creates two parts');
    input('片段 1 结束时间').value='00:04:00';input('片段 1 结束时间').dispatchEvent(new Event('change'));check(input('片段 2 开始时间').value==='00:04:00','manual edit moves shared boundary');
    check(t().querySelectorAll('.boundary').length===3,'two adjoining cuts share exactly one divider');
    let handle=t().querySelector('.boundary[data-index="0"][data-field="end"]');handle.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',shiftKey:true,bubbles:true}));check(input('片段 2 开始时间').value==='00:04:10'&&input('片段 1 结束时间').value==='00:04:10','shared handle keyboard updates both adjacent times');
    handle=t().querySelector('.boundary[data-index="0"][data-field="end"]');let rect=t().querySelector('.cut-axis').getBoundingClientRect();handle.dispatchEvent(new PointerEvent('pointerdown',{pointerId:77,button:0,clientX:rect.left+250/600*rect.width}));handle.dispatchEvent(new PointerEvent('pointermove',{pointerId:77,clientX:rect.left+270/600*rect.width}));check(input('片段 1 结束时间').value==='00:04:30'&&input('片段 2 开始时间').value==='00:04:30','pointer drag updates adjacent fields live');handle.dispatchEvent(new PointerEvent('pointercancel',{pointerId:77}));check(input('片段 2 开始时间').value==='00:04:10','cancelled drag restores both sides');
    handle=t().querySelector('.boundary[data-index="0"][data-field="end"]');handle.dispatchEvent(new PointerEvent('pointerdown',{pointerId:78,button:0}));handle.dispatchEvent(new PointerEvent('pointermove',{pointerId:78,clientX:rect.left+260/600*rect.width}));handle.dispatchEvent(new PointerEvent('pointerup',{pointerId:78}));check(input('片段 2 开始时间').value==='00:04:20','pointer release commits shared boundary');
    input('片段 1 结束时间').value='00:04:10';input('片段 1 结束时间').dispatchEvent(new Event('change'));
    const zoom=input('时间轴缩放');zoom.value='4';zoom.dispatchEvent(new Event('change'));check(t().querySelector('.axis-canvas').style.width==='400%','timeline zoom expands common ruler');zoom.value='1';zoom.dispatchEvent(new Event('change'));

    input('片段 1 结束时间').value='00:70:00';input('片段 1 结束时间').dispatchEvent(new Event('change'));check(input('片段 1 结束时间').value==='00:04:10','invalid manual clock reverted');
    tb('读取本场弹幕').click();for(let i=0;i<20&&!t().querySelector('td');i++)await tick();
    check(t().querySelectorAll('td').length===8,'time-user-content rows loaded');check(t().textContent.includes('未提供'),'absent username labelled honestly');check(!t().querySelector('img'),'danmaku HTML rendered only as text');check(tb('拆出片段').disabled,'timestamp use requires calibration');
    const confirm=t().querySelector('input[type=checkbox]');confirm.checked=true;confirm.dispatchEvent(new Event('change'));input('专题主题').value='通过关卡';tb('拆出片段').click();check(t().querySelectorAll('.segment').length===4,'danmaku window split into before-topic-after');check([...t().querySelectorAll('.topic')].some(i=>i.value==='通过关卡'),'highlight topic applied');
    check(t().querySelector('.bar button').title.includes('2 条'),'dense markers grouped by minute');t().querySelector('.bar button').click();check(t().textContent.includes('00:02:00'),'minute filter visible');
    input('搜索用户或弹幕').value='测试用户';input('搜索用户或弹幕').dispatchEvent(new Event('input'));check(t().querySelectorAll('td').length===4,'user search filters list');
    tb('应用分段并重新确认投稿').click();for(let i=0;i<20&&!applied;i++)await tick();check(applied?.keys.length===4&&!timingLayer,'apply closes editor with revised draft');check(posts===manuscriptPosts,'cut editor performs no publication or manuscript writes');
    const longEnd=start+CHUNK*2+600,longSession={...session,end:longEnd,ranges:[[start,longEnd]]},longMade=makeClips({live_key:liveKey,start_time:start,end_time:longEnd,live_info:{title:'满长片段',cover:'https://i0.hdslb.com/bfs/live/mock.jpg'}},{list:[{start_time:start,end_time:longEnd}]});
    engine.snapshot={uid:'123',created:env.now(),token:'full-length',clips:longMade.clips,sessions:[longSession],published:[]};timingEditor(engine.snapshot,liveKey,longMade.clips.map(c=>c.key),()=>{});
    handle=t().querySelector('.boundary[data-index="0"][data-field="end"]');rect=t().querySelector('.cut-axis').getBoundingClientRect();handle.dispatchEvent(new PointerEvent('pointerdown',{pointerId:80,button:0}));handle.dispatchEvent(new PointerEvent('pointermove',{pointerId:80,clientX:rect.left+(CHUNK+60)/(longEnd-start)*rect.width}));handle.dispatchEvent(new PointerEvent('pointerup',{pointerId:80}));
    check(input('片段 1 结束时间').value===cutClock(CHUNK+60)&&input('片段 2 开始时间').value===cutClock(CHUNK+60),'two maximum-length neighbours can drag right');check(tb('应用分段并重新确认投稿').disabled&&t().querySelector('.segment .notice'),'oversized draft is marked and cannot apply');
    input('片段 1 结束时间').value=cutClock(CHUNK-60);input('片段 1 结束时间').dispatchEvent(new Event('change'));check(input('片段 2 开始时间').value===cutClock(CHUNK-60)&&tb('应用分段并重新确认投稿').disabled,'same boundary can move left; opposite oversized side remains blocked');
    const secondCard=t().querySelectorAll('.segment')[1];[...secondCard.querySelectorAll('button')].find(b=>b.textContent==='从中间分成两段').click();check(!tb('应用分段并重新确认投稿').disabled,'splitting oversized neighbour restores apply');
    const originalFrame=engine.boundaryFrame,frameCalls=[];let releaseFrame;const syntheticImage='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#284b63"/><text x="30" y="100" fill="white">Synthetic frame preview</text></svg>');
    engine.boundaryFrame=async(token,key,ts)=>{frameCalls.push(ts);if(frameCalls.length===1)await new Promise(resolve=>releaseFrame=resolve);return {url:syntheticImage,ts,requested:ts};};
    handle=t().querySelector('.boundary[data-index="0"][data-field="end"]');handle.dispatchEvent(new Event('mouseenter'));await new Promise(r=>setTimeout(r,400));check(frameCalls.length===1,'hover requests a debounced boundary frame');
    handle.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));handle=t().querySelector('.boundary[data-index="0"][data-field="end"]');handle.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));await new Promise(r=>setTimeout(r,400));check(frameCalls.length===1,'frame reads stay serial during rapid movement');releaseFrame();for(let i=0;i<20&&frameCalls.length<2;i++)await tick();await tick();
    check(frameCalls.length===2&&frameCalls[1]===frameCalls[0]+2,'intermediate positions coalesced; latest frame requested');check(t().querySelector('.frame-image img')?.alt.includes(cutClock(frameCalls[1]-start)),'stale frame cannot replace latest selected time');
    const frameThumb=t().querySelector('.frame-image img');await frameThumb.decode();
    const hoverZoom=img=>img.dispatchEvent(new MouseEvent('mouseover',{bubbles:true})),zoomPanel=()=>t().querySelector('.frame-zoom');
    hoverZoom(frameThumb);check(!zoomPanel().hidden&&zoomPanel().matches(':popover-open'),'boundary image hover opens top-layer enlargement');
    check(zoomPanel().querySelector('img').src===frameThumb.src&&zoomPanel().getBoundingClientRect().width>frameThumb.getBoundingClientRect().width,'enlargement uses original image and exceeds thumbnail size');
    let zoomRect=zoomPanel().getBoundingClientRect();check(zoomRect.left>=0&&zoomRect.top>=0&&zoomRect.right<=innerWidth&&zoomRect.bottom<=innerHeight,'enlargement stays within viewport');
    frameThumb.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));check(zoomPanel().hidden&&timingLayer.isConnected,'Escape dismisses enlargement without closing editor');
    frameThumb.focus();check(!zoomPanel().hidden&&frameThumb.tabIndex===0,'keyboard focus opens keyframe enlargement');
    t().querySelector('dialog').dispatchEvent(new Event('scroll'));check(zoomPanel().hidden,'scroll dismisses stale preview');
    hoverZoom(frameThumb);frameThumb.remove();await tick();check(zoomPanel().hidden,'replaced frame removes stale enlargement');t().querySelector('.frame-image').append(frameThumb);
    hoverZoom(frameThumb);window.dispatchEvent(new Event('resize'));check(zoomPanel().hidden,'resize dismisses enlargement');
    // Cover images use the same viewer inside a clipped review-list container.
    const coverBox=el('div',undefined,'review-list'),coverThumb=el('img');coverBox.style.cssText='height:90px;overflow:auto';coverThumb.className='cover-preview';coverThumb.tabIndex=0;coverThumb.alt='合成投稿封面';coverThumb.src=syntheticImage;coverThumb.style.width='160px';coverBox.append(coverThumb);t().querySelector('dialog').append(coverBox);await coverThumb.decode();
    const delayed=el('img');delayed.className='cover-preview';delayed.tabIndex=0;coverBox.append(delayed);delayed.focus({preventScroll:true});delayed.src=syntheticImage;await delayed.decode();await tick();check(!zoomPanel().hidden&&zoomPanel().querySelector('img').src===delayed.src,'focused image opens enlargement when loading finishes');delayed.remove();await tick();
    hoverZoom(coverThumb);check(!zoomPanel().hidden&&zoomPanel().querySelector('img').alt==='合成投稿封面','confirmation cover uses shared enlargement without scroll clipping');
    hoverZoom(frameThumb);check(zoomPanel().querySelector('img').alt===frameThumb.alt&&t().querySelectorAll('.frame-zoom').length===1,'rapid hover switches image without duplicate overlays');
    frameThumb.blur();frameThumb.dispatchEvent(new MouseEvent('mouseout',{bubbles:true}));await new Promise(r=>setTimeout(r,180));check(zoomPanel().hidden,'leaving thumbnail dismisses enlargement');
    hoverZoom(coverThumb);coverThumb.src=syntheticImage+'%20';await tick();check(zoomPanel().hidden,'changing image URL dismisses old enlarged image');coverBox.remove();
    t().querySelector('.frame-image img').dispatchEvent(new Event('error'));check(t().querySelector('.frame-panel').textContent.includes('截图加载失败'),'failed image offers explicit retry');tb('重新读取截图').click();const oldZoom=zoomPanel();tb('取消调整').click();check(!oldZoom.isConnected,'closing editor cleans up enlargement');await new Promise(r=>setTimeout(r,400));check(frameCalls.length===2,'closing cancels queued preview');engine.boundaryFrame=originalFrame;

    // Real DOM, synthetic list transport: paging must never trigger a global replay scan.
    location.hash='#/my-room/live-record';booted=true;engine.snapshot=null;engine.publicationCheck=null;plan=null;chosen.clear();invalid=true;lastPageAttempt='';
    const replayRows=Array.from({length:7},(_,i)=>({live_key:String(8000+i),start_time:start-i*7200,end_time:start-i*7200+600,live_info:{title:'分页场次 '+i,cover:'https://i0.hdslb.com/bfs/live/mock.jpg'},video_info:{replay_status:1}}));
    const pageCalls=[],publicationRows=[];let blockedPage=null,releasePage=null,blockedStream=true,releaseStream=null,observedAt=performance.now()+1000;
    env.request=async(url,p,method)=>{
      const route=Object.keys(ROUTES).find(key=>ROUTES[key]===url);pageCalls.push({route,params:{...p},method});check(method==='GET','page discovery remains read-only');let data;
      if(route==='nav')data={isLogin:true,mid:123};
      else if(route==='replays'){if(p.page===blockedPage)await new Promise(resolve=>releasePage=resolve);data={replay_info:replayRows.slice((p.page-1)*p.page_size,p.page*p.page_size),pagination:{total:replayRows.length}};}
      else if(route==='published')data={list:publicationRows.slice((p.page-1)*p.page_size,p.page*p.page_size),total:publicationRows.length};
      else if(route==='streams'){if(blockedStream){blockedStream=false;await new Promise(resolve=>releaseStream=resolve);}const replay=replayRows.find(row=>row.live_key===p.live_key);data={list:[{start_time:replay.start_time,end_time:replay.end_time}]};}
      else throw Error('Unexpected page-test request');return {http:200,json:{code:0,data}};
    };
    const official=el('section');official.className='replay';official.innerHTML='<div class="replay-tab"><button class="replay-btn active">直播场次</button></div><div class="replay-list"></div><nav class="pagination"><button aria-current="page">1</button></nav>';document.body.append(official);
    const pageList=official.querySelector('.replay-list'),pageNumber=official.querySelector('[aria-current=page]'),nativeTab=official.querySelector('.replay-btn');
    const showPage=(page,size=2)=>{
      pageNumber.textContent=String(page);pageList.replaceChildren();
      for(const row of replayRows.slice((page-1)*size,page*size)){
        const card=el('article');card.className='replay-item';const info=el('div');info.className='info';const title=el('div',row.live_info.title,'title');title.title=row.live_info.title;info.append(title,el('div',stamp(row.start_time).slice(0,16),'date'));card.append(info);pageList.append(card);
      }
      pageTracker.observe([{name:ROUTES.replays+`?page=${page}&page_size=${size}`,startTime:++observedAt}]);paintInline();
    };
    const until=async(predicate,label)=>{for(let i=0;i<160&&!predicate();i++)await new Promise(resolve=>setTimeout(resolve,20));check(predicate(),label);};
    const toolbarButton=text=>[...inlineRoot.querySelectorAll('button')].find(button=>button.textContent===text);
    showPage(1);await until(()=>!!releaseStream,'current page starts fetching first detail without later replay pages');
    check(plan?.partial&&plan.sessions.length===2&&plan.sessions.every(session=>session.pending),'replay cards render while their details are still pending');
    check(pageCalls.slice(0,4).map(call=>call.route).join(',')==='nav,replays,published,streams','UI requests replay page then publication page then details');
    check(toolbarButton('批量投稿…').disabled,'partial scan cannot publish');releaseStream();await until(()=>!active&&!invalid,'first page finishes and becomes actionable');paintInline();
    check(pageCalls.filter(call=>call.route==='replays').length===1&&plan.sessions.length===2,'initial scan does not request hidden replay pages');
    toolbarButton('选择本页可投稿').click();const firstSelection=[...chosen];check(firstSelection.length===2,'first page selection is scoped to visible cards');
    showPage(2);await until(()=>!active&&!invalid&&plan.scope?.page===2,'equal-count next page automatically scans');paintInline();
    toolbarButton('选择本页可投稿').click();check(chosen.size===4&&firstSelection.every(key=>chosen.has(key)),'new toolbar selects current page while retaining earlier chosen clips');
    check(pageCalls.filter(call=>call.route==='replays').map(call=>call.params.page).join(',')==='1,2','page navigation fetches only the destination replay page');
    chosen.clear();showPage(4);await until(()=>!active&&!invalid&&plan.scope?.page===4,'short final page automatically scans');
    check(pageCalls.filter(call=>call.route==='replays').at(-1).params.page_size===2&&plan.sessions.length===1,'last-page card count does not change API page size');
    showPage(1,3);await until(()=>!active&&!invalid&&plan.scope?.size===3,'changing page size rescans the displayed window');check(plan.sessions.length===3,'changed page size uses all and only visible cards');
    blockedPage=2;showPage(2,3);await until(()=>!!releasePage,'old page request can remain outstanding');showPage(3,3);releasePage();blockedPage=null;
    await until(()=>!active&&!invalid&&plan.scope?.page===3&&plan.scope?.size===3,'latest page wins when navigation interrupts a scan');
    check(plan.sessions.length===1&&plan.sessions[0].liveKey===replayRows[6].live_key,'late response does not replace the newer page');
    const beforeDraft=pageCalls.length;nativeTab.textContent='回放剪辑草稿';paintInline();await new Promise(resolve=>setTimeout(resolve,250));check(pageCalls.length===beforeDraft&&inlineBar.hidden,'draft tab does not scan replay history');
    nativeTab.textContent='已发布片段';pageList.replaceChildren();pageNumber.textContent='1';pageTracker.observe([{name:ROUTES.published+'?page=1&page_size=20',startTime:++observedAt}]);engine.publicationCheck=null;paintInline();
    await until(()=>!active&&!invalid&&plan.scope?.mode==='published','published tab scans its current slice page');check(!pageCalls.slice(beforeDraft).some(call=>call.route==='replays'||call.route==='streams'),'published tab never fetches replay history or details');
    nativeTab.textContent='直播场次';pageNumber.textContent='9';check(currentScanContext()===null,'conflicting native page and DOM pager are not guessed');
    // A 12-session page can need more than 20 publication records.
    replayRows.splice(0,replayRows.length,...Array.from({length:12},(_,i)=>({live_key:String(8800+i),start_time:start-i*86400,end_time:start-i*86400+15000,live_info:{title:'十二场回归 '+i,cover:'https://i0.hdslb.com/bfs/live/mock.jpg'},video_info:{replay_status:1}})));
    for(const [i,row] of replayRows.entries())for(let j=0;j<3;j++)publicationRows.push({slice_id:88000+i*3+j,av_status:2,av_title:'合成已投稿 '+i+' '+j,start_tm:stamp(row.start_time+j*5000),end_tm:stamp(row.start_time+(j+1)*5000)});
    publicationRows.push(...Array.from({length:24},(_,i)=>({slice_id:99000+i,av_status:2,av_title:'更早记录 '+i,start_tm:stamp(1000000000+i*100),end_tm:stamp(1000000010+i*100)})));
    engine.snapshot=null;engine.publicationCheck=null;plan=null;chosen.clear();window.testLedger={version:1,tasks:{}};pageCalls.length=0;
    showPage(1,12);await until(()=>!active&&!invalid&&plan?.sessions.length===12,'twelve-session page completes every publication status');paintInline();
    check(plan.sessions.every(s=>s.coverage.status==='已投稿'),'all twelve sessions resolve past the first twenty publication records');
    check([...pageList.querySelectorAll('[data-bcr-card]')].every(n=>n.shadowRoot.querySelector('.line').textContent.includes('已投稿')),'last replay cards show posted instead of pending full verification');
    check(pageCalls.filter(c=>c.route==='published').map(c=>c.params.page).join(',')==='1,2','coverage stops after necessary slice pages instead of reading all history');
    check(pageCalls.filter(c=>c.route==='replays').length===1&&pageCalls.filter(c=>c.route==='streams').length===12,'twelve-card regression fetches one replay page and twelve details');
    official.remove();booted=false;clearTimeout(pageScanTimer);location.hash='';

    // Collection manager: real DOM, isolated synthetic transport, never a real Bilibili call.
    location.hash='#/my-room/live-record';window.testLedger={version:1,tasks:{}};
    const collectionRemotes={},seasons=new Map(),collectionPosts=[],collectionRequests=[];let collectionHook=null;
    for(const [aid,topic]of [[101,'星露谷物语'],[102,'星露谷物语'],[103,'空洞骑士']])collectionRemotes[aid]={archive:{aid,mid:123,title:topic+' 2026-11-08 01',tag:'游戏',desc:'合成简介',cover:'https://i0.hdslb.com/bfs/archive/mock.jpg',tid:1,copyright:1,state:0,season_id:0},videos:[{filename:'mock-'+aid,title:topic,cid:aid+1000}]};
    const makeSeason=(id,title)=>({season:{id,mid:123,title,desc:'',cover:'https://i0.hdslb.com/bfs/archive/mock.jpg'},sections:{sections:[{id:id+1000,seasonId:id,title:'正片',epCount:0}]},episodes:[]});seasons.set(50,makeSeason(50,'空洞骑士'));
    env.request=async(url,p,method)=>{let data;const route=Object.keys(ROUTES).find(key=>ROUTES[key]===url);collectionRequests.push(route);if(method==='POST')collectionPosts.push({route,p:structuredClone(p)});
      const overridden=await collectionHook?.(route,p,method);if(overridden!==undefined)return overridden;
      if(route==='nav')data={isLogin:true,mid:123};
      else if(route==='collections')data={seasons:[...seasons.values()],total:seasons.size};
      else if(route==='collectionDetail')data=structuredClone(seasons.get(Number(p.id)));
      else if(route==='collectionSection'){const s=[...seasons.values()].find(s=>s.sections.sections.some(c=>c.id===Number(p.id)));data={section:structuredClone(s.sections.sections[0]),episodes:structuredClone(s.episodes)};}
      else if(route==='published')data={list:Object.values(collectionRemotes).map(d=>({slice_id:d.archive.aid+10000,avid:d.archive.aid,av_title:d.archive.title,av_cover:d.archive.cover,av_status:2})),total:3};
      else if(route==='manuscript')data=structuredClone(collectionRemotes[p.aid]);
      else if(route==='collectionVideoParts'){const d=collectionRemotes[p.aid];data={archive:{aid:d.archive.aid,title:d.archive.title},videos:d.videos.map(v=>({cid:v.cid,index:1,title:v.title}))};}
      else if(route==='createCollection'){data=51;seasons.set(data,makeSeason(data,p.title));}
      else if(route==='addCollectionEpisodes'){check(typeof p.sectionId==='number'&&p.episodes.every(e=>typeof e.aid==='number'&&typeof e.cid==='number'),'collection JSON identifiers are numeric');const s=[...seasons.values()].find(s=>s.sections.sections[0].id===p.sectionId);for(const e of p.episodes){s.episodes.push({...e,id:e.aid+2000,seasonId:s.season.id,sectionId:p.sectionId});collectionRemotes[e.aid].archive.season_id=s.season.id;}s.sections.sections[0].epCount=s.episodes.length;data={};}
      else throw new Error('Unexpected collection fixture route '+route);return {http:200,json:{code:0,data}};
    };
    openCollectionManager();const cu=()=>collectionLayer.shadowRoot,cb=text=>[...cu().querySelectorAll('button')].find(b=>b.textContent===text);
    check(cb('确认创建并导入 / 追加').disabled,'collection mutation disabled during initial read');await wait();
    check(collectionPosts.length===0&&cu().querySelectorAll('.collection-group').length===2,'collection read suggests existing and new groups without writes');
    check([...cu().querySelectorAll('legend input')].every(n=>!n.checked),'collection groups start unchecked');
    const optionalCheck=()=>cu().querySelector('[aria-label="确认前逐视频详情检查（可选）"]');check(optionalCheck()&&!optionalCheck().checked,'per-video view checking starts off');
    const findGroup=topic=>[...cu().querySelectorAll('.collection-group')].find(n=>n.querySelector('legend').textContent.includes(topic));
    const collapsed=box=>box.querySelector('.group-details').hidden&&box.querySelector('.group-toggle').getAttribute('aria-expanded')==='false';
    check([...cu().querySelectorAll('.collection-group')].every(collapsed),'all collection groups start collapsed');
    check(findGroup('星露谷物语').querySelector('legend').textContent.includes('新建 · 2 个视频')&&findGroup('空洞骑士').querySelector('legend').textContent.includes('追加 · 1 个视频'),'collapsed summaries show keyword, action and video count');
    check(new Set([...cu().querySelectorAll('.collection-group')].map(n=>n.dataset.tone)).size===2,'adjacent collection groups use distinct pastel tones');
    const palette=[...cu().querySelector('style').textContent.matchAll(/--group-(?:bg|border):(#[0-9a-f]{6})/g)].map(m=>m[1]);
    const luminance=hex=>{const rgb=hex.slice(1).match(/../g).map(n=>parseInt(n,16)/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4);return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;};
    check(palette.length===8&&palette.every(hex=>(luminance(hex)+.05)/(luminance('#243b50')+.05)>=4.5),'summary text passes WCAG AA contrast on all four group and badge colors');
    const firstGroup=findGroup('星露谷物语'),firstToggle=firstGroup.querySelector('.group-toggle');firstToggle.click();
    check(!firstGroup.querySelector('.group-details').hidden&&firstToggle.getAttribute('aria-expanded')==='true'&&firstToggle.getAttribute('aria-controls')===firstGroup.querySelector('.group-details').id,'expand reveals the controlled details with accessible state');
    check(!firstGroup.querySelector('legend input').checked&&firstGroup.querySelector('.group-videos input').disabled&&collapsed(findGroup('空洞骑士')),'expanding does not select a group or affect another group');
    firstToggle.click();check(collapsed(firstGroup)&&collectionPosts.length===0,'collapse is read-only');
    cb('关闭').click();openCollectionManager();await wait();check([...cu().querySelectorAll('.collection-group')].every(collapsed),'reopened collection dialog starts collapsed again');
    const chooseGroup=topic=>{const box=findGroup(topic);const input=box.querySelector('legend input');input.checked=true;input.dispatchEvent(new Event('change'));if(collapsed(box))box.querySelector('.group-toggle').click();return box;};
    let farm=chooseGroup('星露谷物语');check(!farm.querySelector('.group-videos input').disabled,'checking a group enables individual video choices');
    check(farm.dataset.selected==='true','selected collection group has an explicit visual state');
    const farmToggle=farm.querySelector('.group-toggle'),secondVideo=farm.querySelectorAll('.group-videos input')[1],farmDescription=farm.querySelector('textarea'),farmTarget=farm.querySelector('select');
    secondVideo.checked=false;secondVideo.dispatchEvent(new Event('change'));farmDescription.value='保留的合成简介';farmDescription.dispatchEvent(new Event('input'));farmToggle.click();
    check(collapsed(farm)&&farm.querySelector('.group-summary').textContent==='新建 · 1/2 个视频','collapsed summary follows individual video selection');
    farmToggle.click();check(!secondVideo.checked&&farmDescription.value==='保留的合成简介'&&farm.querySelector('legend input').checked,'expand and collapse preserve selection and draft fields');
    farmTarget.value='50';farmTarget.dispatchEvent(new Event('change'));check(farm.querySelector('.group-summary').textContent==='追加 · 1/2 个视频','summary follows switching to an existing collection');
    farmTarget.value='';farmTarget.dispatchEvent(new Event('change'));farm.querySelector('input:not([type=checkbox])').value='星露谷物语';secondVideo.checked=true;secondVideo.dispatchEvent(new Event('change'));check(farm.querySelector('.group-summary').textContent==='新建 · 2 个视频','summary restores new-collection action and full count');
    const readsBeforePreview=collectionRequests.length;check(!collectionRequests.includes('manuscript'),'opening collection manager does not eagerly read per-video metadata');
    cb('生成合集变更预览').click();check(farmToggle.disabled,'group toggles are disabled during async work');await wait();check(collectionPosts.length===0&&!cb('确认创建并导入 / 追加').disabled&&cu().querySelector('.preview').textContent.includes('创建免费合集'),'collection preview is read-only and shows creation');
    check(collectionRequests.length===readsBeforePreview&&cu().textContent.includes('已在本地生成方案，未发送请求'),'collection preview performs zero API requests and explains local generation');
    check(cu().querySelectorAll('dialog').length===2&&cu().querySelector('.collection-review').open&&!cu().querySelector('dialog').contains(cu().querySelector('.collection-review')),'review opens in a separate modal instead of appending to the draft');
    check(cu().querySelectorAll('.review-video[data-state=pending]').length===2&&cu().querySelector('.review-summary').textContent.includes('待处理 2'),'every selected video has a pending row before submission');
    check(cu().querySelector('.collection-review').getAttribute('aria-labelledby')&&cu().querySelector('.review-summary').getAttribute('role')==='status'&&cu().querySelector('.job-badge span').getAttribute('aria-hidden')==='true','review has accessible name, live summary and text accompanying icons');
    const reviewDialog=()=>cu().querySelector('.collection-review'),reviewButton=text=>[...reviewDialog().querySelectorAll('button')].find(b=>b.textContent===text);
    reviewDialog().dispatchEvent(new Event('cancel',{cancelable:true}));check(!reviewDialog().open&&collectionLayer&&farmDescription.value==='保留的合成简介'&&cu().activeElement===cb('生成合集变更预览'),'Escape returns to the unchanged draft and restores review-trigger focus');
    cb('查看变更与状态').click();check(reviewDialog().open&&cu().querySelectorAll('.review-video').length===2,'reopening review keeps one row per video');
    check(!cu().querySelector('.preview img')&&cu().querySelector('.preview').textContent.includes('复用下方第一条稿件'),'local preview describes the cover source without loading remote images');
    reviewButton('返回编辑').click();cb('生成合集变更预览').click();cb('生成合集变更预览').click();await wait();check(collectionRequests.length===readsBeforePreview,'repeated and rapid preview clicks do not refetch account or video metadata');
    reviewButton('返回编辑').click();farmToggle.click();farmToggle.click();farmToggle.click();check(collapsed(farm)&&!cb('确认创建并导入 / 追加').disabled&&collectionPosts.length===0,'repeated display toggles preserve a valid preview without writes');farmToggle.click();
    const titleInput=farm.querySelector('input:not([type=checkbox])');titleInput.value='星露谷物语实况';titleInput.dispatchEvent(new Event('input'));check(cb('确认创建并导入 / 追加').disabled,'collection name changes invalidate preview');
    cb('生成合集变更预览').click();await wait();check(collectionRequests.length===readsBeforePreview,'regenerating an edited collection draft stays offline');
    let releaseFirst,releaseSecond,releaseFinal;const firstGate=new Promise(r=>releaseFirst=r),secondGate=new Promise(r=>releaseSecond=r),finalGate=new Promise(r=>releaseFinal=r);let finalWaiting=false;
    collectionHook=async(route,p)=>{if(route==='addCollectionEpisodes')await (p.episodes[0].aid===101?firstGate:secondGate);if(route==='collectionDetail'&&collectionPosts.filter(p=>p.route==='addCollectionEpisodes').length===2){finalWaiting=true;await finalGate;}};
    const collectionUntil=async(predicate)=>{for(let i=0;i<200&&!predicate();i++)await tick();check(predicate(),'expected asynchronous review phase reached');};
    cb('确认创建并导入 / 追加').click();await collectionUntil(()=>collectionPosts.some(p=>p.route==='addCollectionEpisodes'));
    check(cu().querySelector('[data-job=av101]').dataset.state==='submitting'&&cu().querySelector('[data-job=av102]').dataset.state==='pending','in-flight add shows submitting only on its own stable row');
    const row101=cu().querySelector('[data-job=av101]');cb('确认创建并导入 / 追加').click();check(collectionPosts.filter(p=>p.route==='addCollectionEpisodes').length===1&&reviewButton('停止后续').disabled===false,'duplicate confirmation is disabled while stop remains available');
    releaseFirst();await collectionUntil(()=>collectionPosts.filter(p=>p.route==='addCollectionEpisodes').length===2);
    check(row101===cu().querySelector('[data-job=av101]')&&row101.dataset.state==='pending'&&row101.textContent.includes('已受理')&&cu().querySelector('[data-job=av102]').dataset.state==='submitting','accepted row stays pending verification while the next video submits');
    releaseSecond();await collectionUntil(()=>finalWaiting);check(row101.dataset.state==='checking'&&cu().querySelectorAll('.review-video[data-state=done]').length===0,'batch verification is visible and never reports done before readback');
    releaseFinal();await wait();collectionHook=null;
    check(cu().querySelectorAll('.review-video[data-state=done]').length===2&&cu().querySelector('.review-summary').textContent.includes('完成 2'),'final readback updates both rows to done and refreshes summary');
    check(!collectionRequests.includes('manuscript')&&collectionRequests.filter(r=>r==='collectionVideoParts').length===2,'default confirmation skips every view and only resolves required CIDs');
    check(collectionRequests.indexOf('createCollection')<collectionRequests.indexOf('collectionVideoParts'),'default mode creates before per-video CID reads');
    check(collectionPosts.filter(x=>x.route==='createCollection').length===1&&collectionPosts.filter(x=>x.route==='addCollectionEpisodes').length===2,'one confirmation creates collection and imports both selected videos');
    const firstCollectionAdd=collectionRequests.indexOf('addCollectionEpisodes'),lastCollectionAdd=collectionRequests.lastIndexOf('addCollectionEpisodes');
    check(!collectionRequests.slice(firstCollectionAdd+1,lastCollectionAdd).some(route=>['collections','collectionDetail','collectionSection'].includes(route)),'all selected videos are added without intermediate membership reads');
    check(collectionRequests.slice(lastCollectionAdd+1).filter(route=>route==='collectionSection').length===1,'one final section read verifies the complete selected batch');
    check(cu().querySelectorAll('[data-job^="av"]').length===2&&!cu().textContent.includes('已受理，批次结束后核对'),'final results replace pending rows instead of duplicating each video');
    check(cu().textContent.includes('已回读确认'),'collection per-video verified statuses are visible');cb('确认创建并导入 / 追加').click();await wait();check(collectionPosts.length===3,'repeated collection confirmation does not create or import twice');
    reviewButton('返回编辑').click();cb('重新读取投稿与合集').click();await wait();check(cu().querySelectorAll('.collection-group').length===1&&cu().textContent.includes('2 份已在合集'),'collection refresh excludes all existing members');check(collapsed(findGroup('空洞骑士')),'refreshed collection groups start collapsed');
    chooseGroup('空洞骑士');cb('生成合集变更预览').click();await wait();reviewButton('返回编辑').click();optionalCheck().checked=true;optionalCheck().dispatchEvent(new Event('change'));check(cb('确认创建并导入 / 追加').disabled,'changing optional view checks invalidates preview');cb('生成合集变更预览').click();await wait();check(cu().textContent.includes('逐视频详情检查：开启'),'preview exposes enabled validation mode');check(cu().querySelector('.preview').textContent.includes('追加到已有合集'),'existing collection preview names exact target');cb('确认创建并导入 / 追加').click();await wait();check(collectionPosts.length===4&&seasons.get(50).episodes.length===1,'existing collection appends new video without another create');check(collectionRequests.filter(r=>r==='manuscript').length===1,'enabled optional mode uses the full view check');
    reviewButton('返回编辑').click();cb('关闭').click();check(!collectionLayer,'collection dialog closes cleanly');openCollectionManager();await wait();check(!optionalCheck().checked,'reopening resets optional checks to off');check(cu().querySelectorAll('.collection-group').length===0&&collectionPosts.length===4,'reopening after success is read-only with no stale actionable groups');
    cu().querySelector('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));check(!collectionLayer,'Escape dismissal cleans up collection dialog');
    // Interrupted and recovery flows use the same isolated fixture, never a live account.
    const resetCollections=()=>{window.testLedger={version:1,tasks:{}};seasons.clear();seasons.set(50,makeSeason(50,'星露谷物语'));collectionPosts.length=0;collectionRequests.length=0;collectionHook=null;for(const d of Object.values(collectionRemotes))d.archive.season_id=0;};
    const appendReview=async()=>{openCollectionManager();await wait();chooseGroup('星露谷物语');cb('生成合集变更预览').click();await wait();};
    const closeCollection=()=>{if(reviewDialog().open)reviewButton('返回编辑').click();cb('关闭').click();};
    resetCollections();await appendReview();
    let releaseStop;const stopGate=new Promise(resolve=>releaseStop=resolve);collectionHook=async route=>{if(route==='addCollectionEpisodes')await stopGate;};
    cb('确认创建并导入 / 追加').click();await collectionUntil(()=>collectionPosts.length===1);reviewDialog().dispatchEvent(new Event('cancel',{cancelable:true}));
    check(reviewDialog().open&&active&&reviewDialog().textContent.includes('当前请求无法撤销'),'Escape during submission requests stop and keeps progress visible');
    releaseStop();await wait();collectionHook=null;
    check(collectionPosts.length===1&&cu().querySelector('[data-job=av101]').dataset.state==='done'&&cu().querySelector('[data-job=av102]').dataset.state==='stopped','stop waits for in-flight add, verifies it and marks unsent videos stopped');
    reviewButton('返回编辑').click();cb('查看变更与状态').click();check(cu().activeElement===reviewButton('返回编辑')&&cu().querySelectorAll('.review-video').length===2,'reopened result modal focuses its back control without duplicating rows');
    reviewButton('返回编辑').click();check(cu().activeElement===cb('查看变更与状态'),'closing a reopened review restores the matching trigger');cb('查看变更与状态').click();
    cb('确认创建并导入 / 追加').click();await wait();check(collectionPosts.length===2&&cu().querySelectorAll('.review-video[data-state=done]').length===2,'retry after stop adds only the unsent remainder');closeCollection();

    resetCollections();await appendReview();collectionHook=route=>route==='addCollectionEpisodes'?{http:200,json:{code:-400,message:'合成拒绝原因'}}:undefined;
    cb('确认创建并导入 / 追加').click();await wait();check(cu().querySelector('[data-job=av101]').dataset.state==='failed'&&cu().querySelector('[data-job=av101]').textContent.includes('合成拒绝原因')&&cu().querySelector('[data-job=av102]').dataset.state==='stopped','explicit rejection shows a failed row and its reason and stops subsequent videos');
    collectionHook=null;cb('确认创建并导入 / 追加').click();await wait();check(collectionPosts.length===3&&cu().querySelectorAll('.review-video[data-state=done]').length===2,'explicitly rejected item can be retried without duplicate result rows');closeCollection();

    resetCollections();await appendReview();collectionHook=route=>{if(route==='addCollectionEpisodes')throw new Error('合成连接中断');};
    cb('确认创建并导入 / 追加').click();await wait();check(cu().querySelector('[data-job=av101]').dataset.state==='unknown'&&cu().querySelector('[data-job=av101]').textContent.includes('禁止重发'),'uncertain write is marked unknown rather than done or retryable');
    collectionHook=null;reviewButton('只核对未完成结果').click();await wait();check(collectionPosts.length===1&&cu().querySelector('[data-job=av101]').dataset.state==='unknown','check-only recovery leaves unresolved video unknown and never resends');
    // A late result still belongs to the original target, even after editing a new target.
    const originalSeason=seasons.get(50);originalSeason.episodes.push({aid:101,cid:1101,seasonId:50,sectionId:1050});originalSeason.sections.sections[0].epCount=1;
    reviewButton('返回编辑').click();const retarget=findGroup('星露谷物语');retarget.querySelector('select').value='';retarget.querySelector('select').dispatchEvent(new Event('change'));const retitle=retarget.querySelector('input:not([type=checkbox])');retitle.value='不同的新合集';retitle.dispatchEvent(new Event('input'));cb('生成合集变更预览').click();await wait();cb('确认创建并导入 / 追加').click();await wait();
    check(collectionPosts.length===1&&cu().querySelector('[data-job=av101]').dataset.state==='done'&&cu().querySelector('[data-job=av101]').textContent.includes('核对原目标：合集 50 · 章节 1050'),'reconciled old-target result names its original destination in a renamed new-collection preview');
    check(cu().querySelector('[data-job=av102]').dataset.state==='pending'&&cu().querySelector('[data-job=av102]').textContent.includes('尚未发送'),'unattempted videos are not falsely marked done when an older pending intent takes priority');closeCollection();

    resetCollections();await appendReview();collectionHook=route=>route==='collectionDetail'?{http:200,json:{code:-400,message:'合成回读失败'}}:undefined;
    cb('确认创建并导入 / 追加').click();await wait();check(collectionPosts.length===2&&cu().querySelectorAll('.review-video[data-state=pending]').length===2&&cu().querySelector('[data-job=av101]').textContent.includes('回读未完成'),'failed final verification preserves accepted pending rows with actionable details');
    closeCollection();collectionHook=null;openCollectionManager();await wait();cb('只核对未完成结果').click();await wait();check(reviewDialog().open&&cb('确认创建并导入 / 追加').disabled&&cu().querySelectorAll('.review-video[data-state=done]').length===2&&collectionPosts.length===2,'reopened check-only results use a dedicated modal and never enable mutation without a preview');reviewButton('返回编辑').click();check(cu().activeElement===cb('只核对未完成结果'),'check-only modal restores focus to its own trigger');closeCollection();

    resetCollections();await appendReview();collectionHook=route=>route==='nav'?{http:200,json:{code:-400,message:'合成账号不可用'}}:undefined;
    cb('确认创建并导入 / 追加').click();await wait();check(collectionPosts.length===0&&reviewDialog().textContent.includes('合成账号不可用')&&cu().querySelectorAll('.review-video[data-state=pending]').length===2,'preflight failure keeps unsent rows pending and reports the blocker');collectionHook=null;closeCollection();

    resetCollections();seasons.clear();await appendReview();collectionHook=route=>route==='createCollection'?{http:200,json:{code:-400,message:'合成创建拒绝'}}:undefined;
    cb('确认创建并导入 / 追加').click();await wait();check(collectionPosts.length===1&&cu().querySelector('.review-target .job-badge').dataset.state==='failed'&&cu().querySelectorAll('.review-video[data-state=stopped]').length===2,'failed collection creation has one group error and marks all unattempted videos stopped');collectionHook=null;closeCollection();
    resetCollections();await appendReview();location.hash='';cancelCollection();check(!collectionLayer,'navigation cleanup closes both collection dialogs');
    location.hash='';

    const report=document.createElement('pre');report.id='ui-test-result';report.textContent=JSON.stringify({passed:true,checks:results},null,2);document.body.append(report);
  })().catch(error=>{const report=document.createElement('pre');report.id='ui-test-result';report.textContent=JSON.stringify({passed:false,error:error.stack});document.body.append(report);});
