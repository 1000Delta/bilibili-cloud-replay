// ==UserScript==
// @name         B站云端回放分段助手
// @namespace    local.bilibili.cloud-replay
// @version      0.18.0
// @license      MIT
// @description  缓存并后台发现已结束回放，卡片内多选投稿；同日同主题跨场次连续编号，预览随机帧封面后按钮确认提交。
// @match        https://link.bilibili.com/*
// @run-at       document-idle
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      api.live.bilibili.com
// @connect      api.bilibili.com
// @connect      member.bilibili.com
// @connect      *.hdslb.com
// @connect      *.bilivideo.com
// @match        https://live.bilibili.com/web-cut/quick-publish.html*
// ==/UserScript==
/* No remote dependencies. Scanning never uploads images or publishes videos.
 * Credentials are read from the current browser session only when required.
 * Image upload and publication require explicit confirmation in the review UI.
 */
(function () {
  'use strict';
  const API = 'https://api.live.bilibili.com/xlive/app-blink/v1/anchorVideo/';
  const NAV = 'https://api.bilibili.com/x/web-interface/nav';
  const ROUTES = Object.freeze({videoShots:'https://api.bilibili.com/x/player/videoshot',collections:'https://member.bilibili.com/x2/creative/web/seasons',collectionDetail:'https://member.bilibili.com/x2/creative/web/season',collectionSection:'https://member.bilibili.com/x2/creative/web/season/section',createCollection:'https://member.bilibili.com/x2/creative/web/season/add',addCollectionEpisodes:'https://member.bilibili.com/x2/creative/web/season/section/episodes/add',collectionVideoParts:'https://member.bilibili.com/x/web/archive/videos',sessionData:API+'GetLiveSessionData',manuscript:'https://member.bilibili.com/x/vupre/web/archive/view',editManuscript:'https://member.bilibili.com/x/vu/web/edit',replays: API+'AnchorGetReplayList', published: API+'AnchorGetVideoSliceList', streams: API+'GetSliceStream', publish: API+'AnchorPublishVideoSlice', nav: NAV,frames:API+'GetAnchorVideoKeyFrame',upload:'https://api.bilibili.com/x/upload/web/image'});
  const MAX = 7200, CHUNK = 7190, SETTLE = 300, MAX_PAGES = 250;
  const BLOCKED = new Set(['sending','unknown','accepted','processing','posted','remote_failed','rejected','duplicate']);
  const LABEL = {ready:'待确认',sending:'正在提交',unknown:'结果不明，禁止重发',accepted:'已提交，等待云端处理',processing:'云端处理中',posted:'已投稿，转码审核另查',remote_failed:'云端投稿失败',rejected:'提交被拒绝',duplicate:'已有内容或标题冲突',retry_ready:'待投稿（已重置）'};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const assert = (condition, message) => {if (!condition) throw new Error(message);};
  // Preserve 64-bit identifiers before JSON.parse can round them.
  function parseJSON(text) {
    return JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, (all, string, number) => {
      if (string || !/^-?\d+$/.test(number)) return all;
      return Number.isSafeInteger(Number(number)) ? all : JSON.stringify(number);
    }));
  }
  function time(value) {
    if (typeof value === 'number' || /^\d+$/.test(String(value))) return Number(value);
    if (typeof value !== 'string') return NaN;
    const s = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ','T')+'+08:00' : value;
    return Date.parse(s)/1000;
  }
  function stamp(ts) {return new Date((ts+8*3600)*1000).toISOString().slice(0,19).replace('T',' ');}
  function date(ts) {return stamp(ts).slice(0,10);}
  function duration(s) {return [Math.floor(s/3600),Math.floor(s%3600/60),s%60].map(v=>String(v).padStart(2,'0')).join(':');}
  function title(topic, start, n) {
    assert(n>=1 && n<=99,'同日同主题超过99段，无法使用两位序号');
    const suffix = ` ${date(start)} ${String(n).padStart(2,'0')}`;
    let head = String(topic).replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim();
    assert(head,'直播主题为空，请填写主题');
    while (head.length+suffix.length>80) head=Array.from(head).slice(0,-1).join('');
    return head+suffix;
  }
  function validateTitleDrafts(clips,drafts,known=[]){
    const titles={},errors={},owners=new Map();
    for(const clip of clips){
      const value=drafts===undefined?clip.title:drafts[clip.key];
      if(typeof value!=='string'){errors[clip.key]='标题必须是文字';continue;}
      const clean=value.trim();
      if(!clean)errors[clip.key]='标题不能为空';
      else if(clean.length>80)errors[clip.key]='标题长度超过80，请缩短';
      else if(/[\u0000-\u001f\u007f]/.test(value))errors[clip.key]='标题不能包含换行或控制字符';
      else{
        titles[clip.key]=clean;const group=owners.get(clean)||[];group.push(clip.key);owners.set(clean,group);
        if(known.some(p=>p.title===clean&&p.state!=='投稿失败'))errors[clip.key]='已有同名投稿，请补充或修改标题';
      }
    }
    for(const group of owners.values())if(group.length>1)for(const key of group)errors[key]='本批次标题重复，请分别补充主题';
    return {titles,errors};
  }
  function coverURL(value) {
    const u = new URL(String(value).replace(/^http:/,'https:').replace(/^\/\//,'https://'));
    assert(u.protocol==='https:' && u.hostname.endsWith('.hdslb.com') && !u.username && !u.password,'缺少有效的B站图片封面');
    return u.href;
  }
  function stableCover(value) {
    try{const u=new URL(String(value));return ['http:','https:'].includes(u.protocol)&&u.hostname.endsWith('.hdslb.com')&&!u.username&&!u.password&&u.pathname.startsWith('/bfs/live/')&&!u.search&&!u.hash?u.href:'';}catch(_){return '';}
  }
  function publishCoverURL(value){const url=stableCover(value);assert(url,'封面尚未转换为稳定图片地址，请先上传');return url;}
  function checkedImage(blob){assert(blob&&Number.isFinite(blob.size)&&blob.size>0&&blob.size<=10*1024*1024&&['image/jpeg','image/png','image/webp'].includes(blob.type),'封面图片须为10MB以内的JPEG/PNG/WebP');return blob;}
  function imageFailure(message,stage,details={}){return Object.assign(new Error(message),{imageStage:stage,...details});}
  async function normalizeImage(blob){
    if(!blob||!Number.isFinite(blob.size)||blob.size<=0||blob.size>10*1024*1024)throw imageFailure('已读取响应，但图片为空或超过10MB，未进入上传','size');
    let bytes;try{bytes=new Uint8Array(await blob.slice(0,16).arrayBuffer());}catch(_){throw imageFailure('已读取响应，但无法检查图片文件头，未进入上传','format');}
    let type='';
    if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)type='image/jpeg';
    else if([137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v))type='image/png';
    else if(bytes.length>=12&&[82,73,70,70].every((v,i)=>bytes[i]===v)&&[87,69,66,80].every((v,i)=>bytes[i+8]===v))type='image/webp';
    if(!type)throw imageFailure('已下载 '+blob.size+' 字节，但文件头不是JPEG/PNG/WebP（响应类型 '+String(blob.type||'空').slice(0,80)+'），未进入上传','format');
    return blob.type===type?blob:new Blob([blob],{type});
  }
  function createImageReader(options){return async value=>{
    const url=coverURL(value),mode=options.mode();
    const validate=async(blob,http)=>{const normalized=await normalizeImage(blob);try{options.report?.({http,sourceType:String(blob.type||'空').slice(0,80),detectedType:normalized.type,imageBytes:normalized.size});}catch(_){}return normalized;};
    if(mode==='page-fetch'){
      const controller=options.controller(),timer=setTimeout(()=>controller.abort(),25000);
      try{
        let response;try{response=await options.fetch(url,{method:'GET',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',signal:controller.signal});}
        catch(error){throw imageFailure(error?.name==='AbortError'?'封面下载超时，未取得图片字节':'封面下载失败（网络或CORS），未取得图片字节','download');}
        if(response.status<200||response.status>=300)throw imageFailure('封面下载返回HTTP '+response.status+'，未进入上传','download',{imageHTTP:response.status});
        let blob;try{blob=await response.blob();}catch(_){throw imageFailure('封面响应读取失败，未取得完整图片字节','download');}
        return await validate(blob,response.status);
      }finally{clearTimeout(timer);}
    }
    assert(mode==='extension-http','未知图片请求方式');return new Promise((resolve,reject)=>options.gm({method:'GET',url,responseType:'blob',anonymous:true,timeout:25000,redirect:'error',
      onload:r=>{if(r.status<200||r.status>=300){reject(imageFailure('封面下载返回HTTP '+r.status+'，未进入上传','download',{imageHTTP:r.status}));return;}if(r.finalUrl&&new URL(r.finalUrl).origin!==new URL(url).origin){reject(imageFailure('封面图片重定向，停止读取','download'));return;}validate(r.response,r.status).then(resolve,reject);},
      onerror:()=>reject(imageFailure('封面下载网络错误，未取得图片字节','download')),ontimeout:()=>reject(imageFailure('封面下载超时，未取得图片字节','download'))}));
  };}
  async function cropCoverImage(blob,rect){
    const bitmap=await createImageBitmap(blob);
    try{assert(rect.x>=0&&rect.y>=0&&rect.x+rect.width<=bitmap.width&&rect.y+rect.height<=bitmap.height,'预览帧裁剪位置超出图片');
      const canvas=document.createElement('canvas');canvas.width=rect.width;canvas.height=rect.height;
      canvas.getContext('2d').drawImage(bitmap,rect.x,rect.y,rect.width,rect.height,0,0,rect.width,rect.height);
      return normalizeImage(await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('封面编码失败')),'image/jpeg',.92)));
    }finally{bitmap.close();}
  }
  function overlaps(a,b,c,d) {return a<d && c<b;}
  function merge(ranges) {
    const out=[];
    for (const r of ranges.sort((a,b)=>a[0]-b[0])) {
      if(out.length && r[0]<=out[out.length-1][1]) out[out.length-1][1]=Math.max(out[out.length-1][1],r[1]);
      else out.push([...r]);
    }
    return out;
  }
  function cutTime(value) {
    const m=/^(\d+):([0-5]\d):([0-5]\d)$/.exec(String(value).trim());
    assert(m,'时间请使用 HH:MM:SS（相对本场开播）');
    const n=Number(m[1])*3600+Number(m[2])*60+Number(m[3]);assert(Number.isSafeInteger(n),'时间超出范围');return n;
  }
  function cutClock(seconds) {
    const n=Math.max(0,Math.floor(seconds));return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(x=>String(x).padStart(2,'0')).join(':');
  }
  // ASS event times are relative. Mapping to a broadcast is explicitly confirmed in the UI.
  function parseDanmakuASS(text) {
    assert(typeof text==='string'&&text.length<=8*1024*1024,'弹幕文件超过 8 MiB 或格式无效');
    let events=false,format=null;const rows=[];let skipped=0;
    for(const line of text.replace(/^\uFEFF/,'').split(/\r?\n/)) {
      if(/^\[/.test(line.trim())){events=/^\[Events\]$/i.test(line.trim());continue;}if(!events)continue;
      if(/^Format\s*:/i.test(line)){format=line.replace(/^Format\s*:/i,'').split(',').map(x=>x.trim().toLowerCase());continue;}
      if(!/^Dialogue\s*:/i.test(line))continue;
      assert(format&&format.includes('start')&&format.at(-1)==='text','ASS Events 字段无法识别');
      const fields=line.replace(/^Dialogue\s*:\s*/i,'').split(','),values=fields.splice(0,format.length-1);values.push(fields.join(','));
      const obj=Object.fromEntries(format.map((k,i)=>[k,values[i]||''])),m=/^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(obj.start.trim());
      if(!m){skipped++;continue;}
      const offset=Number(m[1])*3600+Number(m[2])*60+Number(m[3])+Number('0.'+(m[4]||'0'));
      const content=obj.text.replace(/\{[^}]*\}/g,'').replace(/\\[Nn]/g,'\n').replace(/\\h/g,' ');
      if(!content.trim()){skipped++;continue;}
      rows.push({offset,user:obj.name.trim()||'未提供',text:content});assert(rows.length<=100000,'弹幕超过 100000 条，请缩小范围');
    }
    assert(format,'未找到 ASS Events 格式');return {rows:rows.sort((a,b)=>a.offset-b.offset),skipped};
  }
  function minuteBuckets(rows,origin,duration) {
    const buckets=new Map();for(const row of rows){const offset=row.offset+origin;if(offset<0||offset>=duration)continue;const minute=Math.floor(offset/60);if(!buckets.has(minute))buckets.set(minute,[]);buckets.get(minute).push({...row,offset});}return [...buckets].sort((a,b)=>a[0]-b[0]);
  }
  // Manual slices use wall-clock timestamps. Both edges must contain recorded video.
  function importCuts(data,session,existing=[],known=[]){
    const errors=[],warnings=[],cuts=[],names=new Map(),ranges=new Map();
    const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
    function fields(x,allowed,path){
      assert(object(x),path+' 必须是对象');
      for(const key of Object.keys(x))if(!allowed.includes(key))errors.push(path+' 未知字段 '+key);
    }
    fields(data,['version','live_key','time_base','group','clips'],'JSON');
    assert(data.version===1,'version 必须为 1');
    assert(typeof data.live_key==='string'&&data.live_key===session.liveKey,'live_key 与当前场次不符，请复制完整字符串');
    assert(data.time_base==='recording_start','time_base 必须为 recording_start');
    assert(Array.isArray(data.clips)&&data.clips.length&&data.clips.length<=99,'clips 需要 1–99 条');
    const name=typeof data.group==='string'?data.group.trim():'';
    if(!name||name.length>32||existing.some(g=>g.name===name))errors.push('group 须为 1–32 字且不能与已有组重名');
    const zero=session.ranges[0][0],limit=session.ranges.at(-1)[1];
    function absolute(time,field){
      assert(typeof time==='string'&&/^\d{2,}:[0-5]\d:[0-5]\d$/.test(time),field+' 请使用 HH:MM:SS');
      return zero+cutTime(time);
    }
    data.clips.forEach((row,i)=>{
      const path='第 '+(i+1)+' 条 clips['+i+']';
      try{
        fields(row,['start','end','title','tags','cover','selected'],path);
        const start=absolute(row.start,'start'),end=absolute(row.end,'end');
        assert(start<end&&end<=limit,'起止越界或结束不晚于开始');
        const key=start+'-'+end;
        assert(!ranges.has(key),'与第 '+ranges.get(key)+' 条时间重复');
        ranges.set(key,i+1);
        for(const g of existing)if(g.cuts.some(c=>c.imported?.origin===key||c.start===start&&c.end===end&&c.topic===row.title))
          throw Error('已存在于「'+g.name+'」，请直接编辑已有草稿');
        const title=row.title;
        assert(typeof title==='string'&&title===title.trim(),'title 须为文字且首尾不能有空白');
        const issue=validateTitleDrafts([{key,title}],undefined,known).errors[key];
        assert(!issue,'title '+issue);
        assert(!names.has(title),'title 与第 '+names.get(title)+' 条重名');
        names.set(title,i+1);
        assert(row.selected===undefined||typeof row.selected==='boolean','selected 必须是布尔值');
        assert(Array.isArray(row.tags)&&row.tags.every(t=>typeof t==='string'&&t===t.trim()),'tags 须为无首尾空格的字符串数组');
        const tags=approvedVideoTags(row.tags);
        assert(tags.length===row.tags.length,'tags 存在重复标签');
        const cover=row.cover;
        fields(cover,cover?.mode==='at'?['mode','time']:['mode'],path+'.cover');
        assert(['random','first','at','default'].includes(cover.mode),'cover.mode 无效');
        const ts=cover.mode==='at'?absolute(cover.time,'cover.time'):null;
        const cut={start,end,topic:title,publish:row.selected!==false,imported:{origin:key,tags,mode:cover.mode,ts}};
        validateCuts(session,[cut],false,true);
        checkImportedCover(session,cut);
        const gap=gapSeconds(session.ranges,cut);
        if(gap)warnings.push(path+' 跨录像缺口 '+gap+' 秒');
        if(known.some(p=>p.state!=='投稿失败'&&Number.isFinite(p.start)&&Number.isFinite(p.end)&&overlaps(start,end,p.start,p.end)))warnings.push(path+' 与已有投稿时间重叠，请核对');
        for(const prev of cuts)if(overlaps(start,end,prev.start,prev.end))errors.push(path+' 与第 '+ranges.get(prev.imported.origin)+' 条重叠');
        cuts.push(cut);
      }catch(e){errors.push(path+' · '+e.message);}
    });
    return {name,cuts:cuts.sort((a,b)=>a.start-b.start),errors,warnings};
  }
  function checkImportedCover(session,c){
    if(c.imported?.mode!=='at')return;
    const {ts}=c.imported;
    assert(Number.isInteger(ts)&&c.start<=ts&&ts<c.end&&session.ranges.some(([a,b])=>a<=ts&&ts<b),'指定封面时间不在片段可用范围内，请调整封面或起止点');
  }
  function recordedEdges(ranges,c){
    return ranges?.some(([a,b])=>a<=c.start&&c.start<b)&&ranges.some(([a,b])=>a<c.end&&c.end<=b);
  }
  function gapSeconds(ranges,c){
    return c.end-c.start-ranges.reduce((sum,[a,b])=>sum+Math.max(0,Math.min(b,c.end)-Math.max(a,c.start)),0);
  }
  function snapEdge(ranges,n,field,linked,min,max,direction){
    const candidates=[];
    for(const [a,b] of ranges){
      const lo=Math.max(min,a+Number(linked||field==='end')),hi=Math.min(max,b-Number(linked||field==='start'));
      if(lo>hi)continue;
      if(lo<=n&&n<=hi)return n;
      candidates.push(n<lo?lo:hi);
    }
    const forward=candidates.filter(x=>(x-n)*direction>0);
    return (forward.length?forward:candidates).sort((x,y)=>Math.abs(x-n)-Math.abs(y-n))[0];
  }
  function validateCuts(session,cuts,allowLong=false,manual=false) {
    assert(cuts.length>0&&cuts.length<=99,'请保留 1–99 个片段');const sorted=cuts.slice().sort((a,b)=>a.start-b.start);
    for(let i=0;i<sorted.length;i++){const c=sorted[i];assert(Number.isInteger(c.start)&&Number.isInteger(c.end)&&c.end>c.start,'片段起止必须是整数秒，结束须晚于开始');assert(allowLong||c.end-c.start<=CHUNK,'每段最多 1:59:50，请增加分段');assert(manual?recordedEdges(session.ranges,c):session.ranges?.some(([a,b])=>c.start>=a&&c.end<=b),'片段起止超出可用录像或位于缺口中');assert(!i||sorted[i-1].end<=c.start,'片段不能重叠，请调整相邻滑块');assert(typeof c.topic==='string'&&c.topic.trim(),'请填写片段主题');}return sorted;
  }
  function splitAround(cuts,index,start,end,topic) {
    const c=cuts[index];assert(c&&Number.isInteger(start)&&Number.isInteger(end)&&start>=c.start&&end<=c.end&&end>start,'专题范围必须位于所选片段中');
    const pieces=[];if(c.start<start)pieces.push({...c,end:start});pieces.push({...c,start,end,topic:topic.trim()||c.topic});if(end<c.end)pieces.push({...c,start:end});return [...cuts.slice(0,index),...pieces,...cuts.slice(index+1)];
  }
  function keywordTerms(input){
    return uniqueTags(input.toLowerCase().split(/[,，、\n]+/)).sort((a,b)=>b.length-a.length);
  }
  function splitAtTimes(cuts,times){
    const sorted=[...new Set(times)].sort((a,b)=>a-b),next=[];
    for(const cut of cuts){
      let start=cut.start;
      for(const end of sorted)if(end>start&&end<cut.end){
        next.push({...cut,start,end});start=end;
        assert(next.length<99,'切点过多，请缩小关键词范围');
      }
      next.push({...cut,start});
    }
    return next;
  }
  function keywordCuts(cuts,rows,session,keyword,shift,window,offsets=[0]){
    const terms=keywordTerms(keyword);
    assert(terms.length,'请填写弹幕关键词');
    const hits=new Set();
    for(const row of rows){
      const at=session.start+Math.floor(row.offset+shift);
      if(session.ranges.some(([a,b])=>a<=at&&at<b)&&terms.some(term=>row.text.toLowerCase().includes(term))&&cuts.some(c=>at>=c.start&&at<c.end))hits.add(at);
    }
    assert(hits.size,'当前片段范围内没有匹配的弹幕');
    const times=[...hits].sort((a,b)=>a-b),next=[];
    if(window){
      const {before,after,topic}=window;
      assert([before,after].every(n=>Number.isInteger(n)&&n>=0)&&before+after>0,'请填写有效的前后秒数');
      for(const [a,b] of merge(cuts.map(c=>[c.start,c.end]))){
        const ranges=times.filter(t=>t>=a&&t<b).map(t=>[Math.max(a,t-before),Math.min(b,t+after)]).filter(([s,e])=>s<e);
        for(const [start,end] of merge(ranges)){
          const original=cuts.find(c=>start>=c.start&&start<c.end);
          for(let s=start;s<end;s+=CHUNK)next.push({start:s,end:Math.min(end,s+CHUNK),topic:topic.trim()||original.topic});
        }
      }
    }else{
      assert([1,2].includes(offsets.length)&&offsets.every(Number.isSafeInteger),'切点偏移须为整数秒');
      assert(offsets.length===1||offsets[0]!==offsets[1],'两次切分的偏移不能相同');
      const ranges=merge(cuts.map(c=>[c.start,c.end])),points=[];
      for(const hit of times){
        const [a,b]=ranges.find(([start,end])=>hit>=start&&hit<end);
        for(const offset of offsets)if(hit+offset>a&&hit+offset<b)points.push(hit+offset);
      }
      next.push(...splitAtTimes(cuts,points));
      assert(next.length>cuts.length,'切点均已存在或超出可用范围，请调整偏移');
    }
    return {hits:times.length,cuts:validateCuts(session,next,true,true)};
  }
  function assURL(raw) {
    const u=new URL(raw);assert(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&/(^|\.)hdslb\.com$/.test(u.hostname),'弹幕下载地址不在 HTTPS 官方 CDN 白名单');return u;
  }
  function createASSReader(options) {
    return async raw=>{
      const u=assURL(raw),check=(status,url,text)=>{assert(status>=200&&status<300,'弹幕文件读取失败');assert(!url||assURL(url).origin===u.origin,'弹幕文件发生跨来源跳转');assert(typeof text==='string'&&text.length<=8*1024*1024,'弹幕文件过大');return text;};
      if(options.mode()==='extension-http')return new Promise((resolve,reject)=>options.gm({method:'GET',url:u.href,anonymous:true,redirect:'error',timeout:25000,onload:r=>{try{resolve(check(r.status,r.finalUrl,r.responseText));}catch(e){reject(e);}},onerror:()=>reject(new Error('弹幕下载失败')),ontimeout:()=>reject(new Error('弹幕下载超时')),onabort:()=>reject(new Error('弹幕下载中止'))}));
      const controller=options.controller(),timer=setTimeout(()=>controller.abort(),25000);try{const r=await options.fetch(u.href,{credentials:'omit',redirect:'error',signal:controller.signal});return check(r.status,r.url,await r.text());}finally{clearTimeout(timer);}
    };
  }
  function makeClips(replay, streamData, topic) {
    const start=Number(replay.start_time), end=Number(replay.end_time);
    assert(Number.isInteger(start) && Number.isInteger(end) && end>start,'开播或结束时间无效');
    assert(typeof replay.live_key==='string' && /^\d+$/.test(replay.live_key),'场次标识必须为完整数字字符串');
    assert(!replay.alarm_info?.is_ban_publish,'此场回放被禁止投稿');
    const ranges=merge((streamData.list||[]).map(x=>{
      assert(Number.isInteger(x.start_time) && Number.isInteger(x.end_time),'录像时间结构已改变，停止处理');
      return [Math.max(start,x.start_time),Math.min(end,x.end_time)];
    }).filter(x=>x[1]>x[0]));
    assert(ranges.length,'暂无可用录像流，稍后重新扫描');
    for(const b of streamData.ban_list||[]) {
      assert(Number.isFinite(Number(b.start_time)) && Number.isFinite(Number(b.end_time)),'违规范围格式无法识别');
      assert(!ranges.some(r=>overlaps(r[0],r[1],Number(b.start_time),Number(b.end_time))),'此场含不可发布范围，需人工处理');
    }
    const clips=[], cover=coverURL(replay.live_info?.cover);
    // Observed encoder overhang: 7199s selected -> 7202s final. Leave 10s headroom.
    for(const [a,b] of ranges) for(let s=a;s<b;s+=CHUNK) {
      const e=Math.min(b,s+CHUNK), n=clips.length+1;
      clips.push({key:`${replay.live_key}:${s}:${e}`,liveKey:replay.live_key,broadcastStart:start,broadcastEnd:end,start:s,end:e,topic:topic??replay.live_info?.title,title:title(topic??replay.live_info?.title,start,n),cover,defaultCover:cover,sequence:n});
    }
    return {clips,ranges,missingSeconds:end-start-ranges.reduce((n,r)=>n+r[1]-r[0],0)};
  }
  // Daily numbering is shared by all broadcasts with the same rendered topic.
  // Persist reservations so a vanished old replay never renumbers later clips.
  function assignDailyNumbers(clips,ledger,rows) {
    if(ledger.numbering===undefined)ledger.numbering={version:1,groups:{}};
    const book=ledger.numbering;
    assert(book?.version===1&&book.groups&&typeof book.groups==='object'&&!Array.isArray(book.groups),'编号账本格式错误，请保留诊断备份');
    const groups=new Map(),suffix=/^(.*) (0[1-9]|[1-9]\d)$/;
    const ordered=clips.slice().sort((a,b)=>a.broadcastStart-b.broadcastStart||a.liveKey.localeCompare(b.liveKey)||a.start-b.start||a.end-b.end);
    for(const c of ordered){
      if(c.imported){c.title=c.topic;continue;}
      const heading=c.manual&&c.highlightPrefix&&!c.topic.startsWith('【直播切片】')?'【直播切片】'+c.topic:c.topic;
      let prefix=title(heading,c.broadcastStart,1).slice(0,-3);
      const old=ledger.tasks[c.key],saved=old?.attempts>0&&['sending','unknown','accepted','processing','posted'].includes(old.state)&&suffix.exec(old.automaticTitle||old.clip?.automaticTitle||old.clip?.title||'');
      if(saved){prefix=saved[1];c.fixedSequence=Number(saved[2]);}
      const list=groups.get(prefix)||[];list.push(c);groups.set(prefix,list);
    }
    for(const [prefix,list]of groups){
      let group=book.groups[prefix];
      if(group===undefined)group=book.groups[prefix]={last:0,byClip:{}};
      assert(Number.isInteger(group.last)&&group.last>=0&&group.last<=99&&group.byClip&&typeof group.byClip==='object'&&!Array.isArray(group.byClip),'日期编号账本格式错误，请保留诊断备份');
      const owners=new Map(),used=new Set();
      for(const [key,n]of Object.entries(group.byClip)){
        assert(Number.isInteger(n)&&n>=1&&n<=99&&!owners.has(n),'编号账本存在重复或无效编号，请保留诊断备份');
        owners.set(n,key);used.add(n);group.last=Math.max(group.last,n);
      }
      function reserve(c,n){
        if(Object.hasOwn(group.byClip,c.key)){assert(group.byClip[c.key]===n,'已提交片段的编号与本地账本不一致，请人工核对');return;}
        assert(!owners.has(n)||owners.get(n)===c.key,'已提交片段的编号已被另一片段占用，请人工核对');
        group.byClip[c.key]=n;owners.set(n,c.key);used.add(n);group.last=Math.max(group.last,n);
      }
      for(const c of list)if(c.fixedSequence)reserve(c,c.fixedSequence);
      const existing=rows.map(r=>({r,match:suffix.exec(r.av_title||'')})).filter(x=>x.match?.[1]===prefix).sort((a,b)=>Number(a.match[2])-Number(b.match[2]));
      for(const {r,match}of existing){
        const n=Number(match[2]);used.add(n);group.last=Math.max(group.last,n);
        if(owners.has(n))continue;
        const [s,e]=rowRange(r);if(!Number.isFinite(s)||!Number.isFinite(e))continue;
        // An existing differently-sized cut belongs to its largest overlap,
        // never to every clip it touches (e.g. an encoder's 1-second overhang).
        let best=null,overlap=0;
        for(const c of list){if(c.manual||r.manual||Object.hasOwn(group.byClip,c.key))continue;const amount=Math.max(0,Math.min(c.end,e)-Math.max(c.start,s));if(amount>overlap){best=c;overlap=amount;}}
        if(best)reserve(best,n);
      }
      for(const c of list){
        if(!Object.hasOwn(group.byClip,c.key)){
          let n=group.last+1;while(used.has(n))n++;
          assert(n<=99,`${prefix} 的编号超过99，请使用更具体的直播主题`);reserve(c,n);
        }
        c.sequence=group.byClip[c.key];c.title=prefix+' '+String(c.sequence).padStart(2,'0');delete c.fixedSequence;
      }
    }
    return clips;
  }
  function rowID(row) {return String(row.slice_id??row.silce_id??'');}
  function rowRange(row) {return [time(row.start_tm??row.start_time),time(row.end_tm??row.end_time)];}
  function publicationInfo(row) {
    const [start,end]=rowRange(row),avid=/^[1-9]\d*$/.test(String(row.avid||''))?String(row.avid):'',bvid=/^BV[A-Za-z0-9]{10}$/.test(String(row.bvid||''))?String(row.bvid):'';
    const createdAt=time(row.ctime),duration=Number(row.av_duration),liveKey=typeof row.live_key==='string'&&/^\d+$/.test(row.live_key)?row.live_key:'';
    return {createdAt:Number.isFinite(createdAt)?createdAt:null,duration:row.av_duration!==undefined&&Number.isInteger(duration)&&duration>=0?duration:null,liveKey,sliceId:rowID(row),title:String(row.av_title||'未返回标题'),start:Number.isFinite(start)?start:null,end:Number.isFinite(end)?end:null,
      state:({1:'处理中',2:'已投稿',3:'投稿失败'})[Number(row.av_status)]||'状态待核对',avid,bvid,reason:String(row.failed_reason||''),
      href:bvid?'https://www.bilibili.com/video/'+bvid+'/':avid?'https://www.bilibili.com/video/av'+avid:'https://member.bilibili.com/platform/upload-manager/article',direct:!!(avid||bvid)};
  }
  function parseCardDuration(value){
    const parts=String(value||'').trim().split(':');if(![2,3].includes(parts.length)||parts.some(p=>!/^\d+$/.test(p)))return null;
    const n=parts.map(Number);if(n.at(-1)>=60||parts.length===3&&n[1]>=60)return null;
    return parts.length===2?n[0]*60+n[1]:n[0]*3600+n[1]*60+n[2];
  }
  function matchPublishedCard(publications,identity){
    const ids=['sliceId','avid','bvid'].filter(k=>identity[k]);
    let candidates;
    if(ids.length)candidates=publications.filter(p=>ids.every(k=>String(p[k])===String(identity[k])));
    else{
      const text=String(identity.created||'').trim();if(!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(text))return null;
      candidates=publications.filter(p=>p.title===String(identity.title||'').trim()&&Number.isFinite(p.createdAt)&&stamp(p.createdAt).slice(0,text.length)===text);
      const seconds=parseCardDuration(identity.duration);
      if(seconds!==null)candidates=candidates.filter(p=>p.duration===null||p.duration===undefined||p.duration===seconds);
    }
    return candidates.length===1?candidates[0]:null;
  }
  function reversePublication(publication,sessions){
    // Store a compact copy, never a session object containing its publications.
    const summary=s=>({liveKey:s.liveKey,start:s.start,end:s.end,topic:s.topic,originalTopic:s.originalTopic});
    if(publication.liveKey){const found=sessions.filter(s=>s.liveKey===publication.liveKey);
      if(found.length===1)return {kind:'matched',method:'liveKey',session:summary(found[0]),candidates:[]};
      return {kind:found.length?'ambiguous':'missing',method:'liveKey',candidates:found.map(summary),reason:found.length?'场次ID对应多个记录，请核对':'来源场次未在已扫描页面中；可切换到对应回放页核对'};
    }
    const {start,end}=publication;if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return {kind:'invalid',candidates:[],reason:'投稿记录缺少有效切片起止时间，无法反查'};
    const full=sessions.filter(s=>Number.isFinite(s.start)&&Number.isFinite(s.end)&&s.start<=start&&s.end>=end);
    if(full.length===1)return {kind:'matched',method:'range',session:summary(full[0]),candidates:[]};
    if(full.length>1)return {kind:'ambiguous',method:'range',candidates:full.map(summary),reason:'切片时间对应多个直播场次，请核对'};
    const partial=sessions.filter(s=>Number.isFinite(s.start)&&Number.isFinite(s.end)&&overlaps(start,end,s.start,s.end));
    return {kind:partial.length?'partial':'missing',method:'range',candidates:partial.map(summary),reason:partial.length?'切片未被单场完整覆盖，可能跨场或范围不完整，请核对':'来源场次未在已扫描页面中；可切换到对应回放页核对'};
  }
  function indexPublications(rows,sessions){return rows.map(row=>{const p=publicationInfo(row);return {...p,origin:reversePublication(p,sessions)};});}
  function relatedPublications(clip,rows,old={}) {
    return rows.filter(r=>{const [a,b]=rowRange(r);return !(Number(r.av_status)===3&&old.ignoreFailedIDs?.includes(rowID(r)))&&
      (r.av_title===clip.title||(Number.isFinite(a)&&Number.isFinite(b)&&overlaps(clip.start,clip.end,a,b)));})
      .map(r=>{const info=publicationInfo(r);return {...info,match:r.av_title===clip.title?'同名标题'+(info.start!==null&&overlaps(clip.start,clip.end,info.start,info.end)?' / 时间重叠':''):'时间重叠'};});
  }
  function attachPublications(sessions,clips,rows) {
    for(const c of clips)c.publications=relatedPublications(c,rows);
    for(const s of sessions){const map=new Map();for(const r of rows){const [a,b]=rowRange(r);if(Number.isFinite(a)&&Number.isFinite(b)&&overlaps(s.start,s.end,a,b)){const info=publicationInfo(r);map.set(info.sliceId,info);}}
      for(const c of clips.filter(c=>c.liveKey===s.liveKey))for(const info of c.publications)map.set(info.sliceId,info);
      s.publications=[...map.values()];}
  }
  // Coverage measures default replay seconds only. A title match alone is
  // evidence of a conflict, never proof that this broadcast was posted.
  function replayStatus(session,clips,records){
    if(session.pending)return '正在读取详情';
    if(session.error)return '暂不可投稿';
    const defaults=clips.filter(c=>!c.manual);
    const status=session.coverage?.status||'状态待核对';
    if(status==='已投稿')return status;
    if(defaults.some(c=>['sending','accepted','processing','unknown'].includes(c.state)))return '处理中 / 待核对';
    if(status==='部分已投稿'||status==='处理中')return status;
    const related=records.filter(p=>{
      if(p.liveKey&&session.liveKey)return p.liveKey===session.liveKey;
      return Number.isFinite(p.start)&&Number.isFinite(p.end)&&p.end>p.start&&overlaps(session.start,session.end,p.start,p.end);
    });
    if(related.some(p=>p.state==='已投稿'))return '已有片段投稿';
    if(related.some(p=>p.state==='处理中'))return '片段处理中';
    if(defaults.some(c=>c.state==='posted'))return '投稿记录待核对';
    if(defaults.some(c=>c.planConflict||c.state==='duplicate'))return '投稿冲突待核对';
    if(defaults.some(c=>['remote_failed','rejected'].includes(c.state)))return '投稿失败';
    return status;
  }
  function statusTone(status) {
    return ['已投稿','已有片段投稿','posted'].includes(status)?'tone-green':['未投稿','投稿失败','ready','retry_ready','rejected','remote_failed'].includes(status)?'tone-red':
      ['部分已投稿','投稿冲突待核对','duplicate'].includes(status)?'tone-amber':'tone-blue';
  }
  function randomFrameTimestamp(clip,previous,random=Math.random) {
    const seconds=clip.end-clip.start;assert(Number.isInteger(seconds)&&seconds>0,'片段范围无效');
    const margin=Math.min(15,Math.floor((seconds-1)*.05)),lo=clip.start+margin,hi=clip.end-margin-1,n=hi-lo+1;
    const u=random();assert(Number.isFinite(u)&&u>=0&&u<1,'随机数无效');
    const skip=Number.isInteger(previous)&&previous>=lo&&previous<=hi&&n>1;
    let ts=lo+Math.floor(u*(n-(skip?1:0)));if(skip&&ts>=previous)ts++;
    return ts;
  }
  function frameSelection(clip,data,requested) {
    assert(Array.isArray(data?.list),'关键帧返回结构无法识别');
    const row=data.list.find(r=>Number(r.ts)===requested)||(data.list.length===1?data.list[0]:null),ts=Number(row?.ts);
    assert(row&&Number.isInteger(ts)&&ts>=clip.start&&ts<clip.end&&row.url,'未取得本片段内可用关键帧，请重试或选择默认封面');
    return {url:coverURL(row.url),ts,requested,source:'random'};
  }
  function markManualRows(rows,ledger){
    const ids=new Set(Object.values(ledger.tasks).filter(t=>t.clip?.manual&&t.sliceId&&t.attempts).map(t=>String(t.sliceId)));
    for(const row of rows)if(ids.has(rowID(row)))row.manual=true;
    return rows;
  }
  function remoteConflict(clip, rows, old={}) {
    const ownsID=!!old.sliceId&&Number(old.attempts)>0;
    const ordered=ownsID?[...rows].sort((a,b)=>Number(rowID(b)===old.sliceId)-Number(rowID(a)===old.sliceId)):rows;
    for (const r of ordered) {
      const state=Number(r.av_status), id=rowID(r), [s,e]=rowRange(r);
      if (state===3 && old.ignoreFailedIDs?.includes(id)) continue;
      const sameID=ownsID && old.sliceId===id;
      const interval=!clip.manual&&!r.manual&&Number.isFinite(s)&&Number.isFinite(e)&&overlaps(clip.start,clip.end,s,e);
      const sameTitle=r.av_title===clip.title;
      if(sameID || interval || sameTitle) {
        const exact=s===clip.start && e===clip.end && sameTitle;
        return {state:exact||sameID?({1:'processing',2:'posted',3:'remote_failed'}[state]||'unknown'):'duplicate',sliceId:id,avid:r.avid?String(r.avid):'',publications:relatedPublications(clip,rows,old),message:interval&&!exact&&!sameID?'已有片段与此时间范围重叠':sameTitle&&!exact&&!sameID?'服务器已有同名标题':r.failed_reason||'服务器已存在该片段'};
      }
    }
    return null;
  }
  function payload(c,csrf) {
    assert(c.end>c.start && c.end-c.start<=MAX,'单段时长必须大于0且不超过7200秒');
    assert(c.title && c.title.length<=80,'标题长度无效');
    assert(/^[0-9a-f]{32}$/i.test(csrf),'未取得有效CSRF，请检查登录状态');
    return {live_key:c.liveKey,start_ts:c.start,end_ts:c.end,av_title:c.title,av_cover:publishCoverURL(c.cover),av_highlight:0,with_subtitle:0,with_danmaku:0,with_reserve:0,csrf};
  }
  // Page fetch is observable in page DevTools. Never switch transport after a failed POST.
  function createRequestTransport(options) {
    return async (url,params,method,format={})=>{
      assert(Object.values(ROUTES).includes(url),'请求地址不在白名单');
      const u=new URL(url),mode=options.mode(),started=Date.now();
      if((format.json||format.multipart)&&params.csrf)u.searchParams.set('csrf',params.csrf);
      if(method==='GET')for(const [k,v]of Object.entries(params))u.searchParams.set(k,String(v));
      const headers=method==='POST'&&!format.multipart?{'Content-Type':format.json?'application/json':'application/x-www-form-urlencoded'}:{};
      let body=method==='POST'?(format.json?JSON.stringify(Object.fromEntries(Object.entries(params).filter(([k])=>k!=='csrf'))):new URLSearchParams(params).toString()):undefined;
      if(format.multipart){body=options.formData?.()||new FormData();body.append('bucket','live');body.append('file',checkedImage(params.file),'cover.'+({'image/jpeg':'jpg','image/png':'png','image/webp':'webp'}[params.file.type]));}
      const finish=(status,finalURL,text,trace)=>{
        assert(!finalURL||new URL(finalURL).origin===u.origin,'接口跳转到其它来源，停止');
        let json=null;try{json=parseJSON(text);}catch(_){}
        return {http:status,json,transport:mode,elapsedMs:Date.now()-started,traceId:/^[a-zA-Z0-9_-]{1,128}$/.test(trace||'')?trace:''};
      };
      if(mode==='page-fetch'){
        const controller=options.controller(),timer=setTimeout(()=>controller.abort(),options.timeoutMs||25000);
        try{
          const response=await options.fetch(u.href,{method,headers,body,credentials:'include',redirect:'error',signal:controller.signal});
          const text=await response.text();return finish(response.status,response.url,text,response.headers?.get('x-bili-trace-id'));
        }catch(error){throw new Error(error?.name==='AbortError'?'页面请求超时，投稿结果需核对':'页面请求失败（可能为网络、CORS或站点限制）；不会自动切换方式重投');}
        finally{clearTimeout(timer);}
      }
      assert(mode==='extension-http','未知请求方式');
      return new Promise((resolve,reject)=>options.gm({method,url:u.href,anonymous:false,timeout:options.timeoutMs||25000,redirect:'error',headers,data:body,
        onload:r=>{try{resolve(finish(r.status,r.finalUrl,r.responseText,/^x-bili-trace-id:\s*([^\r\n]+)/im.exec(r.responseHeaders||'')?.[1]?.trim()));}catch(error){reject(error);}},
        onerror:()=>reject(new Error('扩展请求网络错误')),ontimeout:()=>reject(new Error('扩展请求超时')),onabort:()=>reject(new Error('扩展请求中止'))}));
    };
  }
  function requestIntervalMs(value=100) {
    assert(value!==''&&value!==null&&Number.isInteger(Number(value))&&Number(value)>=0&&Number(value)<=60000,'请求前间隔须为0–60000之间的整数毫秒');return Number(value);
  }
  const TIMING={
    request:['请求前等待','毫秒',100,0,60000],
    publish:['连续投稿间隔','秒',30,1,3600],
    cooldown:['4001 后冷却','秒',60,1,3600],
    edit:['编辑与合集操作间隔','毫秒',1000,1000,60000],
    scan:['扫描分页与场次间隔','毫秒',200,0,60000],
    retry:['只读请求重试起始间隔','毫秒',1000,100,60000],
    refresh:['自动刷新周期','分钟',5,1,1440],
    tags:['标签首次检查','秒',15,5,3600],
    ceiling:['标签检查最大间隔','秒',60,5,3600],
    strip:['背景缩略图间隔','毫秒',180,50,60000],
    hover:['悬停取帧等待','毫秒',100,0,5000]
  };
  function timingValue(key,value){
    const [name,unit,def,min,max]=TIMING[key];
    if(value===undefined)return def;
    assert(String(value).trim()!==''&&Number.isInteger(Number(value))&&Number(value)>=min&&Number(value)<=max,name+'须为 '+min+'–'+max+' '+unit+'的整数');
    return Number(value);
  }
  const delayFor=(env,key)=>timingValue(key,env.timing?.(key));
  class Engine {
    constructor(env) {this.env=env;this.previewStreams=new WeakMap();this.snapshot=null;this.stopped=false;this.events=[];this.coverOptions=new Map();this.coverWrites=Promise.resolve();this.publicationCheck=null;this.verifiedUID=null;this.scanTicket=null;}
    log(event) {this.events.push({at:new Date(this.env.now()*1000).toISOString(),...event});this.events=this.events.slice(-800);this.env.log?.(event);}
    notify(event) {try {this.env.progress?.(event);} catch (_) {}}
    async call(route,params={},method='GET') {
      assert(Object.hasOwn(ROUTES,route),'接口未列入白名单');
      assert(method==='GET'||(method==='POST'&&['publish','frames','upload','editManuscript','createCollection','addCollectionEpisodes'].includes(route)),'此接口不允许写入');
      for(let attempt=0;;attempt++) {
        try {
          if(route==='streams')await this.requestPause(route);
          const transport=this.env.transport?.()||'custom';this.log({route,method,phase:'start',transport,fields:Object.keys(params).filter(k=>!['csrf','csrf_token'].includes(k))});
          const r=await this.env.request(ROUTES[route],params,method,['frames','editManuscript','addCollectionEpisodes'].includes(route)?{json:true}:route==='upload'?{multipart:true}:undefined);
          this.log({route,method,http:r.http,code:r.json?.code,transport:r.transport||transport,elapsedMs:r.elapsedMs,traceId:r.traceId||'',message:String(r.json?.message||r.json?.msg||(r.json===null?'非JSON响应':'')).slice(0,300)});
          if(r.http<200 || r.http>=300) throw Object.assign(new Error(`HTTP ${r.http}`),{retryable:r.http===429||r.http>=500});
          assert(r.json && typeof r.json.code==='number','接口响应结构无法识别');
          if(r.json.code!==0) throw Object.assign(new Error(`${route}: ${r.json.code} ${r.json.message||r.json.msg||''}`),{apiCode:r.json.code});
          return r.json.data;
        } catch(e) {
          this.log({route,method,error:e.message});
          if(method!=='GET'||e.apiCode!==undefined||e.retryable===false||attempt>=2) throw e;
          this.notify({stage:'retry',text:`读取失败，${2**attempt}秒后重试`});
          await this.env.sleep(delayFor(this.env,'retry')*2**attempt);
        }
      }
    }
    async account() {
      const d=await this.call('nav');
      assert(d?.isLogin && /^\d+$/.test(String(d.mid)),'请先登录B站');
      return String(d.mid);
    }
    async prepareScan() {
      const uid=await this.account();this.verifiedUID=uid;this.scanTicket={uid};return this.scanTicket;
    }
    scannedAccount() {
      assert(this.snapshot&&this.verifiedUID===this.snapshot.uid,'请先扫描以确认当前账号');return this.verifiedUID;
    }
    async requestPause(route) {
      const ms=requestIntervalMs(this.env.interval?.());
      this.log({route,method:route==='publish'?'POST':'GET',phase:'interval',intervalMs:ms,message:`请求前等待 ${ms}ms`});
      if(ms)this.notify({stage:'request-wait',text:`${route} 请求前等待 ${ms}ms`});
      for(let left=ms;left>0;){if(route==='publish'&&this.stopped)return;const step=Math.min(left,1000);await this.env.sleep(step);left-=step;}
    }
    async listPage(route,page=1,size=route==='published'?20:30) {
      assert(['published','replays'].includes(route)&&Number.isInteger(page)&&page>=1&&page<=MAX_PAGES&&Number.isInteger(size)&&size>=1&&size<=100,'分页参数无效');
      const data=await this.call(route,{page,page_size:size}),rows=route==='published'?data?.list:data?.replay_info;
      const total=Number(route==='published'?data?.total:data?.pagination?.total);
      assert((rows===null||Array.isArray(rows))&&Number.isInteger(total)&&total>=0,'列表或分页格式改变，停止处理');
      const items=rows||[],expected=Math.max(0,Math.min(size,total-(page-1)*size)),seen=new Set();
      assert(items.length===expected,items.length<expected?'分页提前结束，无法完整去重':'列表总数不一致');
      for(const row of items){const id=route==='published'?rowID(row):row.live_key;assert(id&&!seen.has(id),'列表存在重复页或缺少标识，请重新扫描');seen.add(id);}
      this.notify({stage:route,text:`${route==='published'?'核对已有投稿':'读取直播场次'} · 第${page}/${Math.max(1,Math.ceil(total/size))}页`,done:items.length,total:expected});
      return {rows:items,total,page,size};
    }
    async list(route) {
      const out=[],seen=new Set();let expected=null;
      for(let page=1;page<=MAX_PAGES;page++) {
        const result=await this.listPage(route,page);
        if(expected===null)expected=result.total;
        assert(expected===result.total,'扫描期间列表发生变化，请重新扫描');
        for(const row of result.rows){const id=route==='published'?rowID(row):row.live_key;assert(!seen.has(id),'列表存在重复页或缺少标识，请重新扫描');seen.add(id);out.push(row);}
        if(out.length===expected)return out;
        await this.env.sleep(delayFor(this.env,'scan'));
      }
      throw new Error('分页超过安全上限，停止处理');
    }
    async load(uid) {
      const ledger=await this.env.read(uid);
      assert(ledger&&ledger.version===1&&ledger.tasks&&typeof ledger.tasks==='object','本地账本格式错误：请保留导出备份');
      return ledger;
    }
    async write(uid,ledger) {await this.env.write(uid,ledger);try {this.env.ledger?.(uid,ledger);} catch (_) {}}
    knownPublications(uid) {
      assert(this.publicationCheck?.uid===uid,'请先完成当前账号的初始投稿检查');return this.publicationCheck.rows;
    }
    rememberPublications(uid,rows) {this.publicationCheck={uid,rows:structuredClone(rows),at:this.env.now(),complete:true};}
    async publicationPage(uid,page,size,force=false) {
      let check=this.publicationCheck;
      if(!force&&check?.uid===uid&&(check.complete||check.pages?.[`${size}:${page}`]))return check.rows;
      const result=await this.listPage('published',page,size);
      if(force||check?.uid!==uid||check.total!==result.total||check.size!==size)check={uid,pages:{},total:result.total,size};
      const pages={...check.pages,[`${size}:${page}`]:structuredClone(result.rows)},rows=[],seen=new Set();
      for(const batch of Object.values(pages))for(const row of batch){const id=rowID(row);assert(!seen.has(id),'投稿分页发生变化，请刷新当前页');seen.add(id);rows.push(row);}
      const complete=Array.from({length:Math.ceil(result.total/size)},(_,i)=>`${size}:${i+1}`).every(key=>Object.hasOwn(pages,key));
      this.publicationCheck={...check,pages,rows,complete,at:this.env.now()};return rows;
    }
    async ensurePublications(uid) {
      if(this.publicationCheck?.uid===uid&&this.publicationCheck.complete)return;
      this.notify({stage:'published',text:'确认投稿前完整核对已有片段，避免跨页重复投稿'});
      this.rememberPublications(uid,await this.list('published'));
    }
    async coverReplayPage(uid,sessions,checkCurrent,onProgress) {
      const targets=sessions.filter(s=>s.ranges?.length),initial=this.publicationCheck;
      if(!targets.length||initial.complete)return;
      const {total,size}=initial;
      // Replay pages contain sessions, while publication pages contain slices.
      // One replay can span several slices: never equate the two page boundaries.
      for(let page=1;!this.publicationCheck.complete;page++) {
        checkCurrent();
        const rows=this.knownPublications(uid);
        if(targets.every(s=>{const c=sessionCoverage(s.ranges,rows,false);return c.total>0&&c.covered>=c.total;}))return;
        assert(page<=MAX_PAGES&&page<=Math.ceil(total/size),'投稿分页超过安全上限，无法核对本页全部场次');
        if(this.publicationCheck.pages?.[`${size}:${page}`])continue;
        this.notify({stage:'published',text:`补全本页场次投稿状态 · 切片第 ${page} 页`});
        await this.publicationPage(uid,page,size);
        checkCurrent();
        assert(this.publicationCheck.total===total&&this.publicationCheck.size===size,'投稿分页发生变化，请刷新当前页');
        onProgress(this.knownPublications(uid));
      }
    }
    dedupRows(uid,ledger,excludeKey) {
      const local=Object.entries(ledger.tasks).filter(([key,t])=>key!==excludeKey&&Number(t.attempts)>0&&t.clip&&['sending','unknown','accepted','processing','posted'].includes(t.state)).map(([key,t])=>({manual:!!t.clip.manual,slice_id:t.sliceId||'local:'+key,av_status:t.state==='posted'?2:0,av_title:t.approvedTitle||t.clip.title,start_tm:stamp(t.clip.start),end_tm:stamp(t.clip.end)}));
      return markManualRows([...this.knownPublications(uid),...local],ledger);
    }
    async lookupReplay(pub,checkCurrent){
      const matches=[];
      for(let page=1;page<=MAX_PAGES;page++){
        checkCurrent();
        const result=await this.listPage('replays',page,30);
        for(const replay of result.rows){
          if(pub.liveKey){
            if(replay.live_key===pub.liveKey)return replay;
          }else if(Number.isFinite(pub.start)&&Number.isFinite(pub.end)&&pub.end>pub.start&&
            replay.start_time<=pub.start&&replay.end_time>=pub.end)matches.push(replay);
        }
        if(page*30>=result.total){
          assert(matches.length<=1,'有多个候选场次，请在直播场次中选择');
          assert(matches.length,'未找到可用的来源回放，录像可能已过期');
          return matches[0];
        }
        await this.env.sleep(delayFor(this.env,'scan'));
      }
      throw new Error('回放分页超过上限，请从直播场次进入');
    }
    async scan(topics={},options={}) {
      const ticket=options.accountTicket||await this.prepareScan();assert(ticket===this.scanTicket&&ticket.uid===this.verifiedUID,'扫描账号凭据已失效，请重试');this.scanTicket=null;const uid=ticket.uid;
      return this.env.lock(uid,async()=>{
        const ledger=await this.load(uid);
        const previousPlan=this.snapshot?.uid===uid?this.snapshot:null,page=options.page??1,size=options.pageSize??30;
        // Fetch a replay page, its publication page, then its ranges. Never walk
        // the entire replay history before showing the first usable page.
        const replayPage=options.mode==='published'?{rows:[],page,total:0,size}:await this.listPage('replays',page,size);
        const checkCurrent=()=>assert(!options.isCurrent||options.isCurrent(),'页面已切换，停止旧页扫描');
        checkCurrent();if(options.mode!=='published')options.validatePage?.('replays',replayPage.rows);
        const publishedPage=options.publishedPage??page,publishedSize=options.publishedPageSize??20;
        let rows=await this.publicationPage(uid,publishedPage,publishedSize,!!options.force);const replays=replayPage.rows;
        checkCurrent();if(options.mode==='published')options.validatePage?.('published',this.publicationCheck.pages?.[`${publishedSize}:${publishedPage}`]||rows.slice((publishedPage-1)*publishedSize,publishedPage*publishedSize));
        if(options.sourcePublication){
          const replay=await this.lookupReplay(options.sourcePublication,checkCurrent);
          checkCurrent();replays.push(replay);
        }
        let cache={};
        try {cache=await this.env.cacheRead?.(uid)||{};}catch(_) {}
        if(cache.policy!==CACHE_POLICY||cache.uid!==uid)cache={};
        const streams=Object.fromEntries(Object.entries(cache.streams||{}).filter(([,entry])=>Number.isFinite(entry.at)&&this.env.now()-entry.at>=0&&this.env.now()-entry.at<21600)),clips=[],sessions=[];
        const retain=new Set(options.retainKeys||[]),currentKeys=new Set(replays.map(r=>r.live_key));
        for(const session of previousPlan?.sessions||[]){
          const at=session.scannedAt??previousPlan.created;
          if(!currentKeys.has(session.liveKey)&&this.env.now()-at>=0&&this.env.now()-at<900&&previousPlan.clips.some(c=>c.liveKey===session.liveKey&&retain.has(c.key))){sessions.push(structuredClone({...session,scannedAt:at}));clips.push(...structuredClone(previousPlan.clips.filter(c=>c.liveKey===session.liveKey)));}
        }
        const preview=()=>{
          const partial={uid,created:this.env.now(),publicationCheckedAt:this.publicationCheck.at,publicationsComplete:this.publicationCheck.complete,partial:true,scope:{mode:options.mode||'replays',page,size,total:replayPage.total},sessions:structuredClone(sessions),clips:structuredClone(clips),published:indexPublications(rows,sessions)};
          attachPublications(partial.sessions,partial.clips,rows);try{options.onProgress?.(partial);}catch(_){}
        };
        for(const r of replays.slice().sort((a,b)=>a.start_time-b.start_time)) {
          sessions.push({liveKey:r.live_key,start:r.start_time,end:r.end_time,topic:topics[r.live_key]??r.live_info?.title??'',originalTopic:(r.live_info?.title||'').trim(),displayStart:Number(r.live_info?.live_time)||r.start_time,scannedAt:this.env.now(),pending:true,notes:[]});
        }
        preview();let done=0;
        for(const session of sessions.filter(s=>s.pending)) {
          checkCurrent();const r=replays.find(r=>r.live_key===session.liveKey);
          this.notify({stage:'streams',text:`读取本页录像范围 · ${done+1}/${replays.length}`,done,total:replays.length,title:r.live_info?.title});
          try {
            assert(r.end_time>r.start_time && r.end_time<=this.env.now()-SETTLE,'直播未结束或结束尚不足5分钟');
            assert(![-1,-6].includes(Number(r.video_info?.replay_status)),'回放状态不允许剪辑');
            const signature=JSON.stringify([r.start_time,r.end_time,r.video_info?.replay_status,r.alarm_info]);
            const previous=cache.streams?.[r.live_key],ttl=this.env.now()-r.end_time<900?60:21600;
            const hit=!options.force&&previous?.signature===signature&&Number.isFinite(previous.at)&&this.env.now()>=previous.at&&this.env.now()-previous.at<ttl;
            const stream=hit?previous.data:await this.call('streams',{live_key:r.live_key,start_time:r.start_time,end_time:r.end_time});
            if(!hit)this.previewStreams.set(session,stream.list?.map(({start_time,end_time,stream})=>({start_time,end_time,stream}))||[]);
            streams[r.live_key]={signature,at:hit?previous.at:this.env.now(),data:cleanStreams(stream)};
            session.cachedRanges=hit;
            const made=makeClips(r,stream,session.topic);
            session.missingSeconds=made.missingSeconds;session.ranges=made.ranges;session.coverage=sessionCoverage(made.ranges,rows,this.publicationCheck.complete);
            if(made.missingSeconds) session.notes.push(`实际录像比开播范围少${made.missingSeconds}秒；只使用可用录像`);
            clips.push(...made.clips);
          } catch(e) {session.error=e.message;if(e.apiCode===-101||e.apiCode===-111)throw e;}
          checkCurrent();delete session.pending;done++;preview();
          if(done<replays.length)await this.env.sleep(delayFor(this.env,'scan'));
        }
        await this.coverReplayPage(uid,sessions.filter(s=>currentKeys.has(s.liveKey)),checkCurrent,updated=>{
          rows=updated;
          for(const session of sessions)if(session.ranges)session.coverage=sessionCoverage(session.ranges,rows,this.publicationCheck.complete);
          preview();
        });
        markManualRows(rows,ledger);checkCurrent();sessions.sort((a,b)=>a.start-b.start);clips.sort((a,b)=>a.broadcastStart-b.broadcastStart||a.start-b.start);
        for(const session of sessions)if(session.ranges)session.coverage=sessionCoverage(session.ranges,rows,this.publicationCheck.complete);
        // Partial-page titles are previews, not durable numbering reservations.
        assignDailyNumbers(clips,this.publicationCheck.complete?ledger:structuredClone(ledger),rows);
        for(const c of clips){const old=ledger.tasks[c.key];if(old?.attempts>0&&typeof old.approvedTitle==='string'){c.automaticTitle=c.title;c.title=old.approvedTitle;}}
        attachPublications(sessions,clips,rows);
        for(const clip of clips){
          const old=ledger.tasks[clip.key]||{},remote=remoteConflict(clip,rows,old);
          if(remote)ledger.tasks[clip.key]={...old,...remote,clip,updated:this.env.now()};
          else if(old.state==='sending'){old.state='unknown';old.message='上次发送中断，必须人工核实';}
          const saved=ledger.tasks[clip.key];
          Object.assign(clip,{state:saved?.state||'ready',message:saved?.message||'',blocked:!!saved&&BLOCKED.has(saved.state)});
        }
        const names=new Map();
        for(const c of clips) {const group=names.get(c.title)||[];group.push(c);names.set(c.title,group);}
        for(const group of names.values()) if(group.length>1) for(const c of group) {c.blocked=true;c.planConflict=true;c.message='已固定编号发生冲突，请保留诊断并人工核对';}
        await this.write(uid,ledger);checkCurrent();
        this.coverOptions.clear();this.snapshot={uid,created:Math.min(this.env.now(),...sessions.map(s=>s.scannedAt)),publicationCheckedAt:this.publicationCheck.at,publicationsComplete:this.publicationCheck.complete,scope:{mode:options.mode||'replays',page,size,total:replayPage.total},token:JSON.stringify(clips.map(c=>[c.key,c.title,c.cover])),sessions,clips,published:indexPublications(rows,sessions)};
        try {await this.env.cacheWrite?.(uid,{policy:CACHE_POLICY,uid,at:this.env.now(),streams,plan:this.snapshot});}catch(e){this.log({error:'扫描缓存写入失败：'+e.message});}
        this.notify({stage:'scanned',text:'当前页扫描完成，等待选择',done:replays.length,total:replays.length});
        return this.snapshot;
      });
    }
    async danmaku(liveKey,token) {
      const snapshot=this.snapshot,session=snapshot?.sessions.find(s=>s.liveKey===liveKey);
      assert(session&&snapshot.token===token&&this.scannedAccount()===snapshot.uid,'计划或账号已改变');
      const data=await this.call('sessionData',{live_key:liveKey,start_tm:stamp(session.start),end_tm:stamp(session.end)});
      assert(data?.ass_url,'此场未提供弹幕文件（可能尚未生成或无权限）');
      const result=parseDanmakuASS(await this.env.readASS(data.ass_url));assert(this.snapshot===snapshot&&this.scannedAccount()===snapshot.uid,'计划或账号已改变');return result;
    }
    async planHighlights(token,keys,liveKey,drafts,includeDefaults,highlightPrefix=false){
      const snapshot=this.snapshot;
      assert(snapshot&&snapshot.token===token,'计划已改变，请重新确认');
      return this.env.lock(snapshot.uid,async()=>{
        const ledger=await this.load(snapshot.uid);
        assert(this.snapshot===snapshot&&this.scannedAccount()===snapshot.uid,'计划或账号已改变');
        const session=snapshot.sessions.find(s=>s.liveKey===liveKey);
        const originals=snapshot.clips.filter(c=>c.liveKey===liveKey&&keys.includes(c.key));
        assert(session&&!session.error&&originals.length,'此场没有可用录像');
        const ranges=merge(originals.map(c=>[c.start,c.end]));
        const defaults=snapshot.clips.filter(c=>!c.manual);
        const selected=drafts.filter(c=>c.publish!==false);
        const cuts=groupCuts(selected).flatMap(group=>{
          try{return validateCuts(session,group.cuts,false,true);}
          catch(error){throw new Error(group.name+' · '+error.message);}
        });
        const clips=cuts.map(c=>{
          assert(recordedEdges(ranges,c)&&gapSeconds(ranges,c)===gapSeconds(session.ranges,c),'请在选中的录像范围内切片');
          checkImportedCover(session,c);
          if(c.imported)approvedVideoTags(c.imported.tags);
          const key=manualKey(liveKey,c);
          const task=ledger.tasks[key];
          assert(!task?.attempts||task.state==='retry_ready','该手动切片已有提交记录，请取消勾选或先核对任务');
          const cover=originals[0].defaultCover||originals[0].cover;
          return {key,manual:true,...(c.imported?{imported:c.imported}:{}),groupId:c.groupId||'',groupName:c.groupName||'手动切片',gapSeconds:gapSeconds(session.ranges,c),highlightPrefix:c.highlightPrefix??highlightPrefix,liveKey,broadcastStart:session.start,broadcastEnd:session.end,
            start:c.start,end:c.end,topic:c.topic.trim(),cover,defaultCover:cover,state:'ready',blocked:false};
        });
        const rows=this.dedupRows(snapshot.uid,ledger);
        const replay=includeDefaults?defaults.filter(c=>c.liveKey===liveKey&&!c.blocked&&!BLOCKED.has(ledger.tasks[c.key]?.state)&&!remoteConflict(c,rows)&&
          (!Array.isArray(includeDefaults)||includeDefaults.some(item=>item.key===c.key))):[];
        const replayKeys=new Set(replay.map(c=>c.key));
        assert(clips.length||replay.length,'请至少选择一段可投稿的录像');
        assignDailyNumbers(defaults.map(c=>({...c})),ledger,rows);
        assignDailyNumbers(clips,ledger,rows);
        const rest=snapshot.clips.filter(c=>!c.manual||c.liveKey!==liveKey).map(c=>{
          if(c.liveKey!==liveKey||c.manual)return c;
          const {groupId,groupName,...base}=c;
          const g=Array.isArray(includeDefaults)&&includeDefaults.find(item=>item.key===c.key);
          return replayKeys.has(c.key)?{...base,groupId:g?.id||'default',groupName:g?.name||'默认分段回放'}:base;
        });
        await this.write(snapshot.uid,ledger);
        assert(this.snapshot===snapshot&&this.scannedAccount()===snapshot.uid,'计划或账号已改变');
        this.coverOptions.clear();if(this.reviewSession)this.endReview(this.reviewSession);
        this.snapshot={...snapshot,clips:[...rest,...clips],token:crypto.randomUUID()};
        return {plan:this.snapshot,keys:[...clips,...replay].map(c=>c.key)};
      });
    }
    async reviseCuts(token,keys,liveKey,drafts) {
      const snapshot=this.snapshot;assert(snapshot&&snapshot.token===token,'计划已改变，请重新确认');assert(this.scannedAccount()===snapshot.uid,'登录账号已改变');
      return this.env.lock(snapshot.uid,async()=>{
        assert(this.snapshot===snapshot,'计划已改变');const ledger=await this.load(snapshot.uid),selected=new Set(keys),old=snapshot.clips.filter(c=>selected.has(c.key)),session=snapshot.sessions.find(s=>s.liveKey===liveKey);
        assert(old.length===selected.size&&old.length&&old.every(c=>c.liveKey===liveKey&&!c.blocked&&!ledger.tasks[c.key]?.attempts),'仅可调整本场尚未尝试投稿的片段');
        const allowed=merge(old.map(c=>[c.start,c.end]));const cuts=validateCuts(session,drafts);
        assert(cuts.every(c=>allowed.some(([a,b])=>c.start>=a&&c.end<=b)),'调整范围不能超出本次选中的片段');
        const remaining=snapshot.clips.filter(c=>!selected.has(c.key));assert(cuts.every(c=>!remaining.some(r=>r.liveKey===liveKey&&overlaps(c.start,c.end,r.start,r.end))),'与未选中的片段重叠');
        const clips=cuts.map(c=>({...old[0],key:`${liveKey}:${c.start}:${c.end}`,start:c.start,end:c.end,topic:c.topic.trim(),cover:old[0].defaultCover||old[0].cover,state:'ready',blocked:false,message:'',automaticTitle:undefined}));
        const rows=this.dedupRows(snapshot.uid,ledger);assignDailyNumbers(clips,ledger,rows);
        for(const c of clips){assert(!ledger.tasks[c.key]?.attempts,'此时间段已有投稿尝试记录，需先核实');assert(!remoteConflict(c,rows,ledger.tasks[c.key]||{}),'调整后的范围与已有投稿冲突');}
        assert(this.scannedAccount()===snapshot.uid&&this.snapshot===snapshot,'计划或账号已改变');await this.write(snapshot.uid,ledger);
        this.coverOptions.clear();if(this.reviewSession)this.endReview(this.reviewSession);
        this.snapshot={...snapshot,clips:[...remaining,...clips].sort((a,b)=>a.start-b.start),token:JSON.stringify([snapshot.token,clips.map(c=>[c.key,c.title]),this.env.now()])};return {plan:this.snapshot,keys:clips.map(c=>c.key)};
      });
    }
    stop() {this.stopped=true;}
    async prepareReview(token) {
      const plan=this.snapshot;assert(plan&&plan.token===token,'计划已改变，请重新确认');
      if(plan.publicationsComplete!==false)return plan;
      return this.env.lock(plan.uid,async()=>{
        await this.ensurePublications(plan.uid);
        assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划或账号已改变，请重新确认');
        const ledger=await this.load(plan.uid),rows=markManualRows(this.knownPublications(plan.uid),ledger),clips=structuredClone(plan.clips),sessions=structuredClone(plan.sessions);
        assignDailyNumbers(clips,ledger,rows);
        for(const clip of clips){
          const old=ledger.tasks[clip.key]||{};
          if(old.attempts>0&&typeof old.approvedTitle==='string'){clip.automaticTitle=clip.title;clip.title=old.approvedTitle;}
          const remote=remoteConflict(clip,rows,old);if(remote)ledger.tasks[clip.key]={...old,...remote,clip,updated:this.env.now()};
          const saved=ledger.tasks[clip.key];Object.assign(clip,{state:saved?.state||'ready',message:saved?.message||'',blocked:!!saved&&BLOCKED.has(saved.state)});
        }
        attachPublications(sessions,clips,rows);for(const session of sessions)if(session.ranges)session.coverage=sessionCoverage(session.ranges,rows);
        await this.write(plan.uid,ledger);assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划或账号已改变，请重新确认');
        this.coverOptions.clear();this.snapshot={...plan,clips,sessions,publicationsComplete:true,publicationCheckedAt:this.publicationCheck.at,published:indexPublications(rows,sessions),token:JSON.stringify(clips.map(c=>[c.key,c.title,c.cover]))};return this.snapshot;
      });
    }
    beginReview(token,keys) {
      const plan=this.snapshot;
      assert(plan&&plan.token===token,'计划已改变，请重新确认');
      assert(plan.publicationsComplete!==false,'请先完整核对投稿并重新确认标题');
      this.reviewSession={plan,keys:new Set(keys),frames:new Map()};return this.reviewSession;
    }
    endReview(session) {
      if(this.reviewSession!==session)return;
      for(const frame of session.frames.values())URL.revokeObjectURL(frame.url);
      this.reviewSession=null;
    }
    async firstCover(key,preview){return this.videoCover(key,preview,undefined,'first');}
    async videoCover(key,preview,ts,source='video'){
      const review=this.reviewSession,c=review?.plan.clips.find(x=>x.key===key);
      assert(c&&review.keys.has(key)&&review.plan===this.snapshot&&this.scannedAccount()===review.plan.uid,'请重新打开投稿确认窗口');
      if(source==='first'){assert(c.manual,'请先确认手动切片');ts=c.start;}
      assert(Number.isInteger(ts)&&ts>=c.start&&ts<c.end,'截图时间不在片段内');
      const file=await preview.at(ts);
      assert(file,source==='first'?'未能解码切片首帧，请重试或切换请求方式':'无法从该时间解码视频帧，请重新随机或选择默认封面');
      const blob=await normalizeImage(file);
      assert(this.reviewSession===review&&review.plan===this.snapshot&&this.scannedAccount()===review.plan.uid,'账号或计划已改变');
      const previous=review.frames.get(key);
      if(previous)URL.revokeObjectURL(previous.url);
      const url=URL.createObjectURL(blob);
      review.frames.set(key,{url,blob,id:crypto.randomUUID(),source,ts});
      return {source,url,ts};
    }
    checkedVideoFrame(c,choice){
      const frame=this.reviewSession?.frames.get(c.key);
      assert(this.reviewCurrent(this.snapshot,c.key)&&frame&&choice?.url===frame.url&&choice.ts===frame.ts&&choice.source===frame.source,'首帧或视频截图未经本次确认，请重新取帧');
      return frame;
    }
    reviewCurrent(plan,key) {return this.reviewSession?.plan===plan&&this.reviewSession.keys.has(key);}
    async replaySources(plan,session){
      assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划或账号已改变');
      let list=this.previewStreams.get(session);
      if(!list){
        const data=await this.call('streams',{live_key:session.liveKey,start_time:session.start,end_time:session.end});
        list=data.list;this.previewStreams.set(session,list);
      }
      assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划或账号已改变');
      return list.filter(row=>row.stream).map(row=>({start:time(row.start_time),end:time(row.end_time),url:replayMediaURL(row.stream)}));
    }
    async boundaryFrame(token,liveKey,boundary) {
      const plan=this.snapshot,session=plan?.sessions.find(s=>s.liveKey===liveKey);
      assert(session&&plan.token===token&&this.scannedAccount()===plan.uid,'计划或账号已改变');
      assert(Number.isInteger(boundary),'分界时间无效');
      // End-exclusive ranges: at a gap/end boundary show the final available second.
      const range=session.ranges?.find(([a,b])=>boundary>=a&&boundary<b)||session.ranges?.find(([,b])=>boundary===b);
      assert(range,'分界不在可用录像范围内');const ts=Math.min(boundary,range[1]-1),csrf=this.env.csrf();assert(/^[0-9a-f]{32}$/i.test(csrf),'未取得有效CSRF，请检查登录状态');
      const data=await this.call('frames',{live_key:liveKey,time_list:String(ts),csrf},'POST');
      assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划或账号已改变');
      return {...frameSelection({start:range[0],end:range[1]},data,ts),boundary};
    }
    async randomCover(key,previous,restoreTimestamp,fallback) {
      const plan=this.snapshot,clip=plan?.clips.find(c=>c.key===key);
      assert(clip&&(!clip.blocked||this.reviewCurrent(plan,key)&&['rejected','remote_failed'].includes(clip.state)),'片段不可用，请重新扫描');
      assert(this.scannedAccount()===plan.uid,'登录账号已改变，停止读取封面');
      const csrf=this.env.csrf();assert(/^[0-9a-f]{32}$/i.test(csrf),'未取得有效CSRF，请检查登录状态');
      const ts=restoreTimestamp===undefined?randomFrameTimestamp(clip,previous,this.env.random||Math.random):restoreTimestamp;assert(Number.isInteger(ts)&&ts>=clip.start&&ts<clip.end,'保存的封面时间不在当前片段内');
      // This POST reads key-frame images only. It never publishes or creates a draft.
      let data;
      try{data=await this.call('frames',{live_key:clip.liveKey,time_list:String(ts),csrf},'POST');}
      catch(error){
        if(!fallback||!this.reviewCurrent(plan,key)||[-101,-111,-403,-412,4001].includes(error.apiCode))throw error;
        return fallback(ts);
      }
      assert(this.snapshot===plan,'计划已改变，请重新打开确认窗口');assert(this.scannedAccount()===plan.uid,'登录账号已改变，停止读取封面');
      let result;
      try{result=frameSelection(clip,data,ts);}
      catch(error){
        if(!fallback||!this.reviewCurrent(plan,key))throw error;
        return fallback(ts);
      }
      const options=this.coverOptions.get(key)||new Set();
      options.add(JSON.stringify([result.url,result.ts]));this.coverOptions.set(key,options);return result;
    }
    async savedCoverChoices(keys) {
      const plan=this.snapshot;assert(plan,'请先扫描');assert(this.scannedAccount()===plan.uid,'账号已改变，停止读取封面选择');
      const ledger=await this.load(plan.uid),out={};
      for(const key of keys){const c=plan.clips.find(c=>c.key===key),task=ledger.tasks[key],previous=task?.approvedCover,d=ledger.coverDrafts?.[key]||(previous&&task.clip?{...previous,liveKey:task.clip.liveKey,start:task.clip.start,end:task.clip.end}:null);
        if(c?.imported&&d?.strategy!==JSON.stringify([c.imported.mode,c.imported.ts]))continue;
        if(c?.manual&&d?.source==='random'&&!d.explicit&&!previous)continue;
        if(c&&d&&d.liveKey===c.liveKey&&d.start===c.start&&d.end===c.end&&(d.source==='default'||c.manual&&d.source==='first'&&d.ts===c.start||['random','video'].includes(d.source)&&Number.isInteger(d.ts)&&d.ts>=c.start&&d.ts<c.end))out[key]={source:d.source,ts:d.ts};
      }return out;
    }
    saveCoverChoice(key,choice) {
      const plan=this.snapshot,c=plan?.clips.find(c=>c.key===key);assert(c,'当前片段不存在');
      const draft={source:choice.source,ts:choice.ts??null,liveKey:c.liveKey,start:c.start,end:c.end,updated:this.env.now()};
      if(c.imported)draft.strategy=JSON.stringify([c.imported.mode,c.imported.ts]);
      if(c.manual&&draft.source==='random')draft.explicit=true;
      if(['first','video'].includes(draft.source))this.checkedVideoFrame(c,choice);
      assert(['default','random','first','video'].includes(draft.source),'未知封面类型');
      if(draft.source==='random')assert(Number.isInteger(draft.ts)&&draft.ts>=c.start&&draft.ts<c.end&&this.coverOptions.get(key)?.has(JSON.stringify([coverURL(choice.url),draft.ts])),'封面未经当前计划读取');
      // Serialize independent image callbacks and merge with the latest account ledger.
      const work=this.coverWrites.catch(()=>{}).then(async()=>{
        assert(this.snapshot===plan,'扫描计划已改变，未保存旧封面');assert(this.scannedAccount()===plan.uid,'账号已改变，未保存封面');
        return this.env.lock(plan.uid,async()=>{const ledger=await this.load(plan.uid);ledger.coverDrafts=ledger.coverDrafts||{};ledger.coverDrafts[key]=draft;await this.write(plan.uid,ledger);});
      });this.coverWrites=work;return work;
    }
    async preparePublishCover(c,ledger,confirmedFrame) {
      const plan=this.snapshot;assert(plan&&this.scannedAccount()===plan.uid,'请先扫描以确认账号');if(['first','video'].includes(c.coverSource)){
        const frame=this.checkedVideoFrame(c,confirmedFrame);
        const identity=frame.source+':'+frame.id,cached=ledger.coverUploads?.[c.key];
        if(cached?.identity===identity&&stableCover(cached.location))return cached.location;
        return this.uploadConfirmedCover(plan,c,ledger,identity,frame.blob);
      }
      const direct=stableCover(c.cover);if(direct)return direct;
      let source=new URL(coverURL(c.cover)),sourcePath=source.origin+source.pathname,identity=JSON.stringify([c.coverSource||'default',c.coverTimestamp??null,sourcePath]);const cached=ledger.coverUploads?.[c.key];
      if(cached?.identity===identity&&stableCover(cached.location))return cached.location;
      assert(this.env.readImage,'未提供封面读取功能，停止投稿');
      this.notify({stage:'cover-upload',text:'正在将所选封面上传为稳定图片地址',title:c.title});
      this.log({route:'cover-image',method:'GET',phase:'start',message:'读取已确认封面；不记录临时图片地址'});
      let file;
      try{file=await normalizeImage(await this.env.readImage(c.cover));}
      catch(error){
        if(this.stopped)return '';
        if(['format','size'].includes(error.imageStage)||c.coverSource!=='random'||!Number.isInteger(c.coverTimestamp))throw error;
        assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划已改变，停止重新取图');
        this.notify({stage:'cover-refresh',text:'图片读取失败，正在按原时间戳重新取图',title:c.title});
        this.log({route:'frames',method:'POST',phase:'renew',message:`自动重新取图一次，保持原时间 ${stamp(c.coverTimestamp)}`});
        const fresh=await this.randomCover(c.key,undefined,c.coverTimestamp);
        assert(fresh.ts===c.coverTimestamp,'重新取图返回了不同时间的画面，请手动重新选择并确认封面');
        if(this.stopped)return '';c.cover=fresh.url;
        try{this.env.coverRefresh?.(c.key,{...fresh});}catch(_){}
        source=new URL(coverURL(c.cover));sourcePath=source.origin+source.pathname;identity=JSON.stringify([c.coverSource,c.coverTimestamp,sourcePath]);
        try{file=await normalizeImage(await this.env.readImage(c.cover));}catch(error){if(['format','size'].includes(error.imageStage))throw error;throw new Error('已按原时间戳重新取图一次，下载仍失败：'+error.message+'；未上传或投稿');}
      }
      return this.uploadConfirmedCover(plan,c,ledger,identity,file);
    }
    async uploadConfirmedCover(plan,c,ledger,identity,file){
      if(this.stopped)return '';assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划已改变，停止上传封面');
      const csrf=this.env.csrf();assert(/^[0-9a-f]{32}$/i.test(csrf),'未取得有效CSRF，请检查登录状态');
      const data=await this.call('upload',{csrf,file,bucket:'live'},'POST'),location=publishCoverURL(data?.location);
      assert(this.snapshot===plan&&this.scannedAccount()===plan.uid,'计划已改变，未保存封面上传结果');ledger.coverUploads=ledger.coverUploads||{};ledger.coverUploads[c.key]={identity,location,at:this.env.now()};
      await this.write(plan.uid,ledger);return location;
    }
    async publish(keys,token,approvedCovers,approvedTitles,approvedTags) {
      const plan=this.snapshot;
      assert(plan&&plan.token===token,'计划已改变，请重新确认');
      assert(plan.publicationsComplete!==false,'请先完整核对投稿并重新确认标题');
      assert(keys.every(k=>this.reviewCurrent(plan,k))||this.env.now()-plan.created<15*60,'计划已超过15分钟，请重新扫描');
      assert(keys.length&&new Set(keys).size===keys.length,'请选择片段，且不可重复选择');
      const base=keys.map(k=>plan.clips.find(c=>c.key===k));
      assert(base.every(c=>c&&!c.blocked),'选中项已被阻止');
      if(approvedTitles!==undefined)assert(approvedTitles&&typeof approvedTitles==='object'&&!Array.isArray(approvedTitles)&&Object.keys(approvedTitles).length===keys.length&&Object.keys(approvedTitles).every(k=>keys.includes(k)),'标题确认与选中片段不一致');
      const checkedTitles=validateTitleDrafts(base,approvedTitles);assert(!Object.keys(checkedTitles.errors).length,Object.values(checkedTitles.errors)[0]||'请检查标题');
      if(approvedCovers)assert(Object.keys(approvedCovers).length===keys.length&&Object.keys(approvedCovers).every(k=>keys.includes(k)),'封面确认与选中片段不一致');
      if(approvedTags!==undefined)assert(approvedTags&&Object.keys(approvedTags).length===keys.length&&Object.keys(approvedTags).every(k=>keys.includes(k)),'标签确认与选中片段不一致');
      const tags=Object.fromEntries(keys.map(k=>[k,approvedTags===undefined?[]:approvedVideoTags(approvedTags[k])]));
      const confirmedFrames=new Map();
      const selected=base.map(c=>{
        const approved={...c,title:checkedTitles.titles[c.key],automaticTitle:c.automaticTitle||c.title};
        if(!approvedCovers)return approved;
        const choice=approvedCovers[c.key];
        if(['first','video'].includes(choice?.source)){
          this.checkedVideoFrame(c,choice);confirmedFrames.set(c.key,{...choice});
          return {...approved,coverSource:choice.source,coverTimestamp:choice.ts};
        }
        assert(choice&&['default','random'].includes(choice.source),'请先确认所有片段封面');
        const cover=coverURL(choice.url);
        if(choice.source==='default')assert(cover===(c.defaultCover||c.cover),'默认封面已改变，请重新确认');
        else assert(Number.isInteger(choice.ts)&&choice.ts>=c.start&&choice.ts<c.end&&this.coverOptions.get(c.key)?.has(JSON.stringify([cover,choice.ts])),'随机封面未经本次计划读取，请重新确认');
        return {...approved,cover,coverSource:choice.source,coverTimestamp:choice.ts??null};
      });
      this.stopped=false;
      return this.env.lock(plan.uid,async()=>{
        assert(this.scannedAccount()===plan.uid,'登录账号已改变，停止投稿');
        let ledger=await this.load(plan.uid);
        await this.ensurePublications(plan.uid);
        for(let index=0;index<selected.length;index++) {
          const c=selected[index];
          if(this.stopped) break;
          // Account-wide durable spacing covers separate clicks, batches and tabs.
          const wait=Math.max(0,Math.ceil((Number(ledger.nextSubmitAt)||0)-this.env.now()));
          for(let left=wait;left>0&&!this.stopped;left--){
            this.notify({stage:'cooldown',text:`投稿间隔等待 ${left} 秒`,title:c.title});await this.env.sleep(1000);
          }
          if(this.stopped)break;
          this.notify({stage:'submit',text:`投稿队列 · ${index+1}/${selected.length}`,done:index,total:selected.length,title:c.title});
          assert(this.scannedAccount()===plan.uid,'登录账号已改变，停止投稿');
          const old=ledger.tasks[c.key]||{};if(BLOCKED.has(old.state))continue;
          const known=markManualRows(this.knownPublications(plan.uid),ledger),conflict=remoteConflict(c,known,old);
          if(conflict) {ledger.tasks[c.key]={...old,...conflict,clip:c};await this.write(plan.uid,ledger);continue;}
          assert(!remoteConflict(c,this.dedupRows(plan.uid,ledger,c.key).slice(known.length),old),'本地已有已受理或结果不明的同名/重叠片段，请修改标题或核对');
          // The scan already obtained available ranges; do not repeat GetSliceStream here.
          const ranges=plan.sessions.find(session=>session.liveKey===c.liveKey)?.ranges;
          assert(c.manual?recordedEdges(ranges,c):ranges?.some(r=>r[0]<=c.start&&r[1]>=c.end),'片段不在扫描确认的录像范围内，请重新扫描');
          c.cover=await this.preparePublishCover(c,ledger,confirmedFrames.get(c.key));if(this.stopped)break;
          await this.requestPause('publish');if(this.stopped)break;assert(this.snapshot===plan,'计划已改变，停止投稿');
          const body=payload(c,this.env.csrf());
          // Persist before POST: a browser crash never causes an automatic resubmission.
          ledger.tasks[c.key]={...old,state:'sending',clip:c,approvedTags:tags[c.key],tagUpdate:{state:tags[c.key].length?'pending':'discarded'},approvedTitle:c.title,automaticTitle:c.automaticTitle,approvedCover:{url:c.cover,source:c.coverSource||'default',ts:c.coverTimestamp??null},updated:this.env.now(),attempts:(old.attempts||0)+1};
          ledger.nextSubmitAt=this.env.now()+delayFor(this.env,'publish');
          await this.write(plan.uid,ledger);
          if(this.stopped) {ledger.tasks[c.key]={...old,state:'retry_ready',clip:c,message:'发送前已停止，未调用投稿接口'};await this.write(plan.uid,ledger);break;}
          try {
            const result=await this.call('publish',body,'POST');
            const id=result?.video_slice_id;
            assert(id!==undefined&&/^\d+$/.test(String(id)),'服务器返回成功但缺少切片ID');
            Object.assign(ledger.tasks[c.key],{state:'accepted',sliceId:String(id),avid:'',message:'已受理，尚未证明投稿完成'});
            if(tags[c.key].length)ledger.tasks[c.key].tagUpdate.autoSlice=String(id);
            if(/^[1-9]\d*$/.test(String(result.avid||'')))ledger.tasks[c.key].avid=String(result.avid);
            await this.write(plan.uid,ledger);
            this.notify({stage:'accepted',text:`已提交 · ${index+1}/${selected.length}`,done:index+1,total:selected.length,title:c.title});
          } catch(e) {
            // No POST retry. A timeout/5xx/malformed success can hide a successful submit.
            Object.assign(ledger.tasks[c.key],{state:e.apiCode===undefined?'unknown':([4002,4006].includes(e.apiCode)?'duplicate':'rejected'),apiCode:e.apiCode??null,message:e.message});
            if(e.apiCode===4001)ledger.nextSubmitAt=Math.max(ledger.nextSubmitAt,this.env.now()+delayFor(this.env,'cooldown'));
            await this.write(plan.uid,ledger);
            throw e;
          }
        }
        this.notify({stage:this.stopped?'stopped':'submitted',text:this.stopped?'队列已停止':'本批次提交结束，云端处理结果请刷新状态'});
        return ledger;
      });
    }
    async reconcile() {
      const uid=this.scannedAccount();
      return this.env.lock(uid,async()=>{
        const ledger=await this.load(uid),rows=markManualRows(await this.list('published'),ledger);this.rememberPublications(uid,rows);
        if(this.snapshot?.uid===uid&&this.snapshot.publicationsComplete===false){
          assignDailyNumbers(this.snapshot.clips,ledger,rows);
          for(const clip of this.snapshot.clips){const old=ledger.tasks[clip.key];if(old?.attempts>0&&typeof old.approvedTitle==='string'){clip.automaticTitle=clip.title;clip.title=old.approvedTitle;}else if(old)old.clip=clip;}
          this.snapshot.token=JSON.stringify(this.snapshot.clips.map(c=>[c.key,c.title,c.cover]));
        }
        for(const task of Object.values(ledger.tasks)) {
          if(!task.clip) continue;
          const remote=remoteConflict(task.clip,rows,task);
          if(remote) Object.assign(task,remote,{updated:this.env.now()});
          else if(task.state==='sending') Object.assign(task,{state:'unknown',message:'未找到确认结果，禁止自动重发'});
        }
        if(this.snapshot?.uid===uid){
          this.snapshot.publicationCheckedAt=this.publicationCheck.at;this.snapshot.publicationsComplete=true;this.snapshot.published=indexPublications(rows,this.snapshot.sessions);attachPublications(this.snapshot.sessions,this.snapshot.clips,rows);
          for(const s of this.snapshot.sessions)if(s.ranges)s.coverage=sessionCoverage(s.ranges,rows);
          for(const c of this.snapshot.clips){const old=ledger.tasks[c.key]||{},remote=remoteConflict(c,rows,old);if(remote)ledger.tasks[c.key]={...old,...remote,clip:c,updated:this.env.now()};}
        }
        await this.write(uid,ledger);return ledger;
      });
    }
    async allowRetry(keys) {
      const plan=this.snapshot;assert(plan,'请先扫描');assert(keys.length&&new Set(keys).size===keys.length,'请选择需要重置的片段');
      const uid=this.scannedAccount();assert(uid===plan.uid,'登录账号已改变');
      return this.env.lock(uid,async()=>{
        const ledger=await this.load(uid),rows=this.knownPublications(uid),updates=[];
        for(const key of keys){
          const task=ledger.tasks[key];
          const clip=plan.clips.find(c=>c.key===key)|| (task?.clip?.manual&&plan.sessions.some(s=>s.liveKey===task.clip.liveKey&&recordedEdges(s.ranges,task.clip))?task.clip:null);
          assert(task&&['remote_failed','rejected','duplicate'].includes(task.state)&&Number(task.attempts)>0,'只能重置有提交记录且明确失败的任务');
          assert(clip&&!clip.planConflict,'片段已过期或存在固定编号冲突，请重新扫描核对');
          // Reuse the initial snapshot and local accepted tasks; no per-reset list request.
          const conflict=remoteConflict(task.clip,this.dedupRows(uid,ledger,key).filter(r=>Number(r.av_status)!==3),task);
          assert(!conflict,'服务器仍有成功、处理中或冲突片段，不能重试');
          const failed=relatedPublications(task.clip,rows.filter(r=>Number(r.av_status)===3),{}).map(p=>p.sliceId);
          if(task.sliceId&&rows.some(r=>rowID(r)===task.sliceId&&Number(r.av_status)===3))failed.push(task.sliceId);
          updates.push({key,task,clip,failed});
        }
        assert(this.snapshot===plan&&this.scannedAccount()===uid,'账号或扫描计划已改变，停止重置');
        for(const {task,clip,failed}of updates){
          task.history=[...(task.history||[]),{state:task.state,message:task.message,sliceId:task.sliceId,apiCode:task.apiCode,at:this.env.now()}];
          task.ignoreFailedIDs=[...new Set([...(task.ignoreFailedIDs||[]),...failed])];
          Object.assign(task,{state:'retry_ready',sliceId:'',avid:'',apiCode:null,updated:this.env.now(),message:'已重置为待投稿，保留原序号；再次确认后才会提交'});
          task.publications=relatedPublications(task.clip,rows,task);
        }
        await this.write(uid,ledger);
        for(const {clip,task}of updates)Object.assign(clip,{state:task.state,blocked:false,message:task.message,publications:task.publications});
        return ledger;
      });
    }
  }
  // Cached plans and stream metadata contain no signed stream URLs or credentials.
  const CACHE_POLICY='v3-daily-7190';
  function replayMediaURL(raw,base){
    const url=new URL(raw,base);
    assert(url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&
      /\.(?:hdslb|bilivideo|bilivideo1|bilibili)\.com$/.test(url.hostname),'录像地址不可用');
    return url.href;
  }
  function replayPlaylist(text,base){
    assert(text.trimStart().startsWith('#EXTM3U'),'录像列表无效');
    let init='',start=0,duration=0,gap=false;
    const parts=[];
    for(const line of text.split(/\r?\n/).map(s=>s.trim())){
      if(line.startsWith('#EXT-X-MAP:')){
        assert(!line.includes('BYTERANGE'),'不支持分段范围');
        const uri=line.match(/URI="([^"]+)"/)?.[1];assert(uri,'缺少初始化地址');
        init=replayMediaURL(uri,base);
      }else if(line.startsWith('#EXTINF:'))duration=parseFloat(line.slice(8));
      else if(line==='#EXT-X-GAP')gap=true;
      else if(/^#EXT-X-(?:KEY|BYTERANGE|STREAM-INF):/.test(line))throw Error('不支持该录像格式');
      else if(line&&!line.startsWith('#')){
        assert(Number.isFinite(duration)&&duration>0,'录像分片时长无效');
        const end=start+duration;
        if(!gap)parts.push({start,end,init,url:replayMediaURL(line,base)});
        start=end;duration=0;gap=false;
      }
    }
    assert(parts.length,'无可用录像分片');
    return parts;
  }
  async function decodeReplayFrame(files,offset,signal,cover=false){
    const video=document.createElement('video'),url=URL.createObjectURL(new Blob(files,{type:'video/mp4'}));
    video.muted=true;video.preload='auto';
    try{
      await new Promise((resolve,reject)=>{
        const fail=()=>reject(Error('无法定位视频帧'));
        video.onerror=fail;
        if(signal.aborted)return fail();
        signal.addEventListener('abort',fail,{once:true});
        video.onloadeddata=()=>{
          // An isolated fMP4 fragment may retain the original media clock.
          const start=video.currentTime;
          if(offset===0)return resolve();
          const target=start+offset;
          if(!Number.isFinite(target)||target>=video.duration)return fail();
          video.onseeked=()=>Math.abs(video.currentTime-target)<.1&&video.readyState>=2?resolve():fail();
          video.currentTime=target;
        };
        video.src=url;
      });
      const canvas=document.createElement('canvas');
      canvas.width=cover?Math.min(1920,video.videoWidth):480;
      canvas.height=Math.max(1,Math.min(cover?3840:960,Math.round(canvas.width*video.videoHeight/video.videoWidth)));
      canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);
      if(cover)return await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.94));
      return canvas.toDataURL('image/jpeg',.85);
    }finally{video.onerror=video.onseeked=video.onloadeddata=null;video.removeAttribute('src');video.load();URL.revokeObjectURL(url);}
  }
  function replayPreview(loadSources,read,decode=decodeReplayFrame){
    let sources,controller,disabled=false;
    const playlists=new Map(),files=new Map(),images=new Map();
    async function bytes(url,signal){
      if(!files.has(url)){
        const data=await read(url,signal,false);
        if(files.size>=3)files.delete(files.keys().next().value);
        files.set(url,data);
      }
      return files.get(url);
    }
    return {
      close(){disabled=true;controller?.abort();files.clear();images.clear();playlists.clear();},
      async at(ts){
        if(disabled)return null;
        if(images.has(ts))return images.get(ts);
        controller=new AbortController();
        const {signal}=controller,timer=setTimeout(()=>controller.abort(),6500);
        try{
          sources??=await loadSources();
          if(signal.aborted||!sources.length){disabled=true;return null;}
          const row=sources.find(r=>ts>=r.start&&ts<r.end);
          if(!row)return null;
          if(!playlists.has(row.url))playlists.set(row.url,replayPlaylist(await read(row.url,signal,true),row.url));
          const local=ts-row.start,part=playlists.get(row.url).find(p=>local>=p.start&&local<p.end);
          if(!part)return null;
          const fragments=await Promise.all([part.init,part.url].filter(Boolean).map(url=>bytes(url,signal)));
          const image=await decode(fragments,local-part.start,signal);
          if(signal.aborted)return null;
          if(images.size>=48)images.delete(images.keys().next().value);
          images.set(ts,image);return image;
        }catch{disabled=true;return null;}
        finally{clearTimeout(timer);controller.abort();}
      }
    };
  }
  // Playback follows the recording clock, independently of the editable cuts.
  async function* replayPlayback(sources,ranges,anchor,read,signal){
    const range=ranges.find(([a,b])=>anchor>=a&&anchor<b);
    assert(range,'该时间没有可用录像');
    let at=anchor,initURL,init;
    while(at<range[1]&&!signal.aborted){
      const row=sources.find(r=>r.start<=at&&at<r.end);
      assert(row,'该时间没有可播放的视频流');
      const parts=replayPlaylist(await read(row.url,signal,true),row.url);
      const limit=Math.min(range[1],row.end);
      for(const part of parts){
        const start=row.start+part.start,end=Math.min(row.start+part.end,limit);
        if(end<=at)continue;
        if(start>at+.001)return;
        if(signal.aborted)return;
        if(initURL!==part.init){
          initURL=part.init;init=initURL?await read(initURL,signal,false):null;
        }
        if(signal.aborted)return;
        const media=await read(part.url,signal,false);
        if(signal.aborted)return;
        yield {blob:new Blob(init?[init,media]:[media],{type:'video/mp4'}),start,end,offset:Math.max(0,at-start)};
        at=end;
        if(at>=limit)break;
      }
      if(at<limit)return;
    }
  }
  async function readReplayMedia(url,signal,playlist){
    const limit=playlist?8*1024*1024:64*1024*1024;
    replayMediaURL(url);
    if(env.transport()==='extension-http'){
      const blob=await new Promise((resolve,reject)=>{
        const fail=()=>reject(Error('扩展读取录像失败'));
        if(signal.aborted)return fail();
        const request=GM_xmlhttpRequest({method:'GET',url,responseType:'blob',anonymous:true,redirect:'error',timeout:6500,
          onerror:fail,onabort:fail,ontimeout:fail,
          onprogress:e=>{if(e.loaded>limit){fail();request?.abort();}},
          onload:r=>{
            if(r.status!==200||r.finalUrl&&r.finalUrl!==url||!r.response?.size||r.response.size>limit)return fail();
            resolve(r.response);
          }});
        signal.addEventListener('abort',()=>{request?.abort();fail();},{once:true});
      });
      return playlist?blob.text():blob;
    }
    const response=await fetch(url,{signal,credentials:'omit',redirect:'error',referrerPolicy:'strict-origin'});
    assert(response.ok&&Number(response.headers.get('content-length'))<=limit,'录像读取失败');
    const reader=response.body.getReader(),chunks=[];let size=0;
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.length;if(size>limit){await reader.cancel();throw Error('分片过大');}
      chunks.push(value);
    }
    const blob=new Blob(chunks);
    return playlist?blob.text():blob;
  }
  function cleanStreams(data) {
    return {list:(data.list||[]).map(x=>({start_time:x.start_time,end_time:x.end_time})),
      ban_list:(data.ban_list||[]).map(x=>({start_time:x.start_time,end_time:x.end_time}))};
  }
  function sessionCoverage(ranges,rows,complete=true) {
    const count=statuses=>merge(rows.filter(r=>!r.manual&&statuses.includes(Number(r.av_status))).map(r=>[time(r.start_tm),time(r.end_tm)]).filter(r=>r.every(Number.isFinite)&&r[1]>r[0]))
      .reduce((n,r)=>n+ranges.reduce((m,a)=>m+Math.max(0,Math.min(a[1],r[1])-Math.max(a[0],r[0])),0),0);
    const total=ranges.reduce((n,r)=>n+r[1]-r[0],0),posted=count([2]),covered=count([1,2]);
    return {total,posted,covered,status:total&&posted>=total?'已投稿':total&&covered>=total?'处理中':covered>0?'部分已投稿':complete?'未投稿':'待完整核对'};
  }
  // Match only the visible official replay card fields; ambiguous matches are never actionable.
  function matchSession(sessions,topic,minute) {
    const found=sessions.filter(s=>s.originalTopic===String(topic).trim()&&stamp(s.displayStart||s.start).slice(0,16)===String(minute).trim());
    return found.length===1?found[0]:null;
  }
  // Manuscript editing is independent of the replay numbering and publication ledger.
  function uniqueTags(values) {
    const seen=new Set();return values.map(v=>String(v).trim()).filter(v=>{const key=v.normalize('NFC');if(!v||seen.has(key))return false;seen.add(key);return true;});
  }
  const tagKey=value=>value.normalize('NFC').toLowerCase();
  function dictionaryTokenizer(edits){
    const rules=new Map(),buckets=new Map();
    for(const [original,labels] of edits){
      for(const label of labels)if(!rules.has(tagKey(label)))rules.set(tagKey(label),[label]);
      rules.set(tagKey(original),labels);
    }
    for(const term of rules.keys()){
      const initial=term[0];
      if(!buckets.has(initial))buckets.set(initial,[]);
      buckets.get(initial).push(term);
    }
    const separator=/[\s|｜·:：,，、;；]/u;
    // Match learned compounds both as a single token and across default word separators.
    const patterns=new Map();
    for(const [initial,terms] of buckets){
      const patternsHere=terms.map(term=>{
        const letters=Array.from(term).filter(c=>!separator.test(c));
        const escape=c=>c.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&');
        return {term,size:letters.length,pattern:new RegExp(letters.map(escape).join('[\\s|｜·:：,，、;；]*'),'iuy')};
      }).filter(p=>p.size&& !separator.test(initial)).sort((a,b)=>b.size-a.size||b.term.length-a.term.length);
      patterns.set(initial,patternsHere);
    }
    // A previously learned output can itself be renamed or split later.
    function expand(term){
      const stack=[term],expanded=new Set(),result=new Set();
      while(stack.length){
        const key=stack.pop();
        if(typeof key!=='string'){result.add(key.label);continue;}
        if(expanded.has(key))continue;
        expanded.add(key);
        for(const label of [...rules.get(key)].reverse()){
          const next=tagKey(label);
          stack.push(next===key||!rules.has(next)?{label}:next);
        }
      }
      return result.size?result:rules.get(term);
    }
    const wordChar=c=>!!c&&/[a-z0-9_]/i.test(c);
    return text=>{
      const input=text.normalize('NFC'),parts=[];
      let gap=0,index=0;
      while(index<input.length){
        let match,term;
        for(const entry of patterns.get(input[index].toLowerCase())||[]){
          entry.pattern.lastIndex=index;
          const found=entry.pattern.exec(input);
          if(!found||wordChar(input[index])&&wordChar(input[index-1])||
             wordChar(found[0].at(-1))&&wordChar(input[index+found[0].length]))continue;
          match=found[0];term=entry.term;break;
        }
        if(!match){index++;continue;}
        if(index>gap)parts.push({value:input.slice(gap,index)});
        parts.push({value:match,labels:[...expand(term)]});
        index+=match.length;gap=index;
      }
      if(gap<input.length)parts.push({value:input.slice(gap)});
      return parts;
    };
  }
  // Suggestions are local and deterministic. Dates and episode counters are not tags.
  const TAG_EXAMPLE={
    name:'节奏光剑',enabled:true,priority:100,flags:'u',
    pattern:'^【节奏光剑】\\s*(?<song>.+?)\\s+(?<score>\\d{1,3}(?:\\.\\d+)?%)(?:\\s+(?<fc>FC))?(?:\\s*\\[!bsr\\s+(?<bsr>[0-9a-fA-F]+)\\])?(?:\\s+\\d{4}-\\d{2}-\\d{2}\\s+\\d{2})?$',
    mapping:'节奏光剑\n{song}\n{score}\n{fc}\n!bsr {bsr}'
  };
  // Self-contained worker entry. Never execute a user pattern on the UI thread.
  function matchTagRule(rule,titles){
    const {pattern,flags,mapping}=rule;
    if(!pattern.trim()||pattern.length>1000||!/^(?:i?u?|ui)$/.test(flags))throw Error('请填写正则正文，标志仅支持 i 和 u');
    const regex=new RegExp('^(?:'+pattern+')$',flags);
    if(regex.test(''))throw Error('模板不能匹配空标题');
    const lines=mapping.split('\n').map(s=>s.trim()).filter(Boolean);
    const fields=lines.flatMap(line=>[...line.matchAll(/\{([a-zA-Z_]\w*)\}/g)].map(m=>m[1]));
    if(!fields.length||lines.length>10||mapping.length>500||/[{},，]/.test(mapping.replace(/\{[a-zA-Z_]\w*\}/g,'')))throw Error('每行一个标签，至少映射一个 {英文组名}，最多 10 行');
    // The empty alternative exposes the actual group names even without a sample match.
    const groups=new RegExp('(?:'+pattern+')|',flags).exec('').groups||{};
    for(const field of fields)if(!Object.hasOwn(groups,field))throw Error('找不到捕获组 '+field);
    return titles.map(title=>{
      const match=regex.exec(title);
      if(!match)return null;
      const values=[];
      for(const line of lines){
        let missing=false;
        const value=line.replace(/\{(\w+)\}/g,(_,key)=>{
          const part=match.groups[key]?.trim();
          if(!part)missing=true;
          return part||'';
        }).trim();
        if(!missing&&value&&!values.includes(value))values.push(value);
      }
      return values.length?values:null;
    });
  }
  function runTagWorker(rule,titles){
    return new Promise((resolve,reject)=>{
      const url=URL.createObjectURL(new Blob(['onmessage=e=>{try{postMessage({values:('+matchTagRule.toString()+')(...e.data)})}catch(err){postMessage({error:err.message})}}'],{type:'text/javascript'}));
      let worker,timer;
      function finish(error,values){
        clearTimeout(timer);worker?.terminate();URL.revokeObjectURL(url);
        if(error)reject(new Error(error));else resolve(values);
      }
      try{
        worker=new Worker(url);
        worker.onmessage=e=>finish(e.data.error,e.data.values);
        worker.onerror=e=>{e.preventDefault();finish('无法运行模板线程，请检查浏览器策略');};
        timer=setTimeout(()=>finish('匹配超时，本轮已跳过'),800);
        worker.postMessage([rule,titles]);
      }catch(e){finish(e.message);}
    });
  }
  async function matchTagLibrary(rules,titles,run=runTagWorker){
    const hits=titles.map(()=>[]),errors=[];
    for(const rule of rules.filter(r=>r.enabled).sort((a,b)=>b.priority-a.priority)){
      try{
        const results=await run(rule,titles);
        results.forEach((values,i)=>{
          if(values&&!hits[i].some(h=>JSON.stringify(h.values)===JSON.stringify(values)))hits[i].push({name:rule.name,values});
        });
      }catch(e){errors.push(rule.name+' · '+e.message);}
    }
    return {hits,errors};
  }
  function templateSuggestions(hit,defaults,dictionary,existing,preference){
    const aliases=new Map(dictionary.map(([term,labels])=>[tagKey(term),labels]));
    const seen=new Set(existing.map(tagKey)),out=[];
    let slots=Math.max(0,10-seen.size);
    const group='模板 · '+hit.name,kind=group+' ｜ '+hit.values.join(' · ');
    for(const original of hit.values){
      for(const value of aliases.get(tagKey(original))||[original]){
        const key=tagKey(value);
        if(seen.has(key))continue;
        seen.add(key);
        const invalid=value.length>20||/[,\r\n]/.test(value);
        const selected=false;
        out.push({group,kind,value,reason:'模板 · '+original,side:'dictionary',selected,invalid});
      }
    }
    for(const {value} of defaults){
      const key=tagKey(value);
      if(seen.has(key))continue;
      seen.add(key);
      const selected=false;
      out.push({group,kind,value,reason:'默认分词标签',side:'default',selected});
    }
    // Explicitly retained alternatives have first claim on the remaining slots.
    for(const explicit of [true,false]){
      for(const row of out){
        const choice=preference(tagKey(row.value));
        if(!slots||row.invalid||choice===false||(choice===true)!==explicit||(!explicit&&row.side==='default'))continue;
        row.selected=true;slots--;
      }
    }
    return out;
  }
  function suggestVideoTags({title,topic='',existing=[],dictionary=[],preference=()=>null}={}){
    const seen=new Set(uniqueTags(existing).map(tagKey)),out=[],budget=Math.max(0,10-seen.size);
    const candidates=[],offer=(value,reason)=>candidates.push({value,reason});
    const clean=value=>String(value).replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b.*$/u,'').replace(/[【（\[(].*?[】）\])]/gu,' ').replace(/\s+\d{2,3}\s*$/u,'').trim();
    title=String(title??topic).trim();
    const base=clean(title);offer(base,'当前标题');
    for(const part of base.split(/\s*[|｜·:：]\s*|\s+(?:PC|PS[345]|XBOX|NS|困难难度|最高难度|实况|直播回放)\b/iu))offer(part,'主题关键词');
    for(const tag of bracketTags(title))offer(tag,'标题括号');
    const suffix=/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\s+(?:\d{1,3}(?:\s+|$))?(.+)$/u.exec(title)?.[1];
    if(suffix)for(const part of suffix.split(/[|｜·，,：:]/u))offer(clean(part),'本段主题');
    for(const tag of String(title).matchAll(/[#＃]([^#＃\s,，]{2,20})/gu))offer(tag[1],'标题话题');
    offer('直播回放','视频类型');offer('直播切片','视频类型');
    const known=[],ordinary=[],groups=new Map();
    function addGroup(original,defaults,labels){
      const group=tagKey(original),different=defaults.map(tagKey).join('\n')!==labels.map(tagKey).join('\n');
      if(!different){for(const value of labels)known.push({value,reason:'词典'});return;}
      if(groups.has(group))return;
      const kind=defaults.length>labels.length?'词典合并':defaults.length<labels.length?'词典拆分':'词典改写';
      groups.set(group,{defaults,labels,kind});
      for(const value of labels)known.push({value,reason:'词典',group,kind,side:'dictionary'});
    }
    const splitWords=value=>value.split(/[\s|｜·:：,，、;；]+/u).filter(Boolean);
    if(dictionary.length){
      const tokenize=dictionaryTokenizer(dictionary);
      for(const candidate of candidates){
        const parts=tokenize(candidate.value);
        if(!parts.some(p=>p.labels)){ordinary.push(candidate);continue;}
        // With no default boundary around a hit, the original one-piece tag is the alternative.
        const hits=parts.filter(p=>p.labels);
        const onlyKnownWords=hits.every(hit=>hit.labels.length===1&&tagKey(hit.labels[0])===tagKey(hit.value));
        if(parts.length>1&&onlyKnownWords&&splitWords(candidate.value).length===1&&candidate.value.length<=20){
          const labels=parts.flatMap(p=>p.labels||[p.value]).filter(Boolean);
          addGroup(candidate.value,[candidate.value],labels);
          continue;
        }
        for(const part of parts){
          if(part.labels)addGroup(part.value,part.labels.length>1?[part.value]:splitWords(part.value),part.labels);
          else for(const value of splitWords(part.value))ordinary.push({value,reason:candidate.reason});
        }
      }
    }else ordinary.push(...candidates);
    // Split long phrases after dictionary matching, so known multi-word names stay intact.
    const phrases=ordinary.flatMap(row=>row.value.length>20
      ?splitWords(row.value).map(value=>({...row,value})):row);
    const occupied=new Set(seen),selected=new Set();
    const suppress=new Set([...groups.values()].flatMap(g=>g.defaults.map(tagKey)));
    for(const candidate of [...known,...phrases]){
      const learned=candidate.reason==='词典',value=learned?candidate.value:candidate.value.replace(/[,，\r\n\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim();
      const key=tagKey(value);
      if(!value||value.length>20||(!learned&&(value.length<2||/^\d+$/.test(value)||suppress.has(key)))||occupied.has(key))continue;
      if(!candidate.group&&seen.has(key))continue;
      if(candidate.group&&out.some(r=>r.group===candidate.group&&tagKey(r.value)===key))continue;
      out.push({...candidate,value});seen.add(key);
    }
    for(const [group,{defaults,kind}] of groups){
      for(const value of uniqueTags(defaults)){
        const key=tagKey(value);
        if(value.length<=20&&!occupied.has(key))out.push({value,reason:'默认分词标签',group,kind,side:'default',selected:false});
      }
    }
    // Reserve slots for explicit choices before applying automatic defaults.
    const choices=new Map();
    for(const row of out){
      const key=tagKey(row.value);
      if(!choices.has(key))choices.set(key,preference(key));
      if(choices.get(key)===true&&selected.size<budget)selected.add(key);
    }
    return out.filter(row=>{
      const key=tagKey(row.value),choice=choices.get(key);
      if(choice===false){row.selected=false;return true;}
      if(row.side==='default'&&choice!==true)return true;
      if(selected.size<budget)selected.add(key);
      if(row.group||choice===true)row.selected=selected.has(key);
      return row.group||choice===true||selected.has(key);
    });
  }
  function approvedVideoTags(values){
    assert(Array.isArray(values)&&values.every(v=>typeof v==='string'&&v.trim()&&v.trim().length<=20&&!/[,\r\n\u0000-\u001f]/.test(v)),'请选择有效标签（每项1–20字符，不含英文逗号或换行）');
    const result=uniqueTags(values);assert(result.length<=10,'本工具每次最多确认10个标签');return result;
  }
  function videoShotFrame(data,random=Math.random,previous){
    const cols=Number(data?.img_x_len),rows=Number(data?.img_y_len),width=Number(data?.img_x_size),height=Number(data?.img_y_size);
    assert([cols,rows,width,height].every(v=>Number.isInteger(v)&&v>0&&v<=4096)&&cols*width<=16384&&rows*height<=16384,'视频预览帧尺寸无法识别');
    assert(Array.isArray(data.image)&&data.image.length&&Array.isArray(data.index)&&data.index.length,'此视频尚无预览帧，请稍后重试或使用仍保留的云端回放');
    const count=Math.min(data.index.length,data.image.length*cols*rows),u=random();assert(u>=0&&u<1,'随机数无效');
    const skip=Number.isInteger(previous)&&previous>=0&&previous<count&&count>1;let index=Math.floor(u*(count-(skip?1:0)));if(skip&&index>=previous)index++;
    const ts=Number(data.index[index]);assert(Number.isFinite(ts)&&ts>=0,'视频预览帧时间无效');
    return {index,ts,url:coverURL(data.image[Math.floor(index/(cols*rows))]),rect:{x:index%cols*width,y:Math.floor(index%(cols*rows)/cols)*height,width,height}};
  }
  function matchesEdit(data,target){return stableJSON(manuscriptFields(data))===stableJSON({title:target.title,tag:target.tag,desc:target.desc})&&(!target.cover||new URL(coverURL(data.archive.cover)).pathname===new URL(coverURL(target.cover)).pathname);}
  function bracketTags(text) {
    const pairs={'（':'）','【':'】','(':')','[':']'},closing=new Set(Object.values(pairs)),stack=[],out=[];
    for(const char of String(text)){
      if(Object.hasOwn(pairs,char)){if(stack.length)stack.at(-1).nested=true;stack.push({end:pairs[char],text:'',nested:false});}
      else if(closing.has(char)){
        if(!stack.length)continue;
        if(stack.at(-1).end!==char){stack.length=0;continue;}
        const frame=stack.pop();if(!frame.nested)out.push(frame.text);
      }else if(stack.length)stack.at(-1).text+=char;
    }
    return uniqueTags(out);
  }
  function stableJSON(value){
    if(Array.isArray(value))return '['+value.map(stableJSON).join(',')+']';
    if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stableJSON(value[k])).join(',')+'}';
    return JSON.stringify(value);
  }
  function manuscriptIdentity(info){
    const aid=String(info.avid||info.aid||''),bvid=String(info.bvid||'');
    assert(/^[1-9]\d*$/.test(aid)||/^BV[A-Za-z0-9]{10}$/.test(bvid),'稿件ID尚未返回，请刷新投稿状态；切片ID不能用于编辑');
    return /^[1-9]\d*$/.test(aid)?{aid}:{bvid};
  }
  function manuscriptData(data,identity,uid){
    const a=data?.archive;
    assert(a&&/^[1-9]\d*$/.test(String(a.aid))&&String(a.mid)===uid,'稿件归属无法确认，请检查当前账号');
    assert((!identity.aid||String(a.aid)===identity.aid)&&(!identity.bvid||a.bvid===identity.bvid),'返回稿件ID不一致，停止编辑');
    assert(['title','tag','desc','cover'].every(k=>typeof a[k]==='string')&&Number(a.tid)>0&&[1,2].includes(Number(a.copyright)),'稿件元数据不完整，停止编辑');
    assert(Array.isArray(data.videos)&&data.videos.length&&data.videos.every(v=>typeof v.filename==='string'&&v.filename&&typeof v.title==='string'),'视频列表尚未就绪，稍后刷新；不会覆盖空视频列表');
    return structuredClone(data);
  }
  function manuscriptFields(data){const {title,tag,desc}=data.archive;return {title,tag,desc};}
  function editTarget(data,operation={}){
    const before=manuscriptFields(data),out={...before};
    if(operation.title!==undefined)out.title=operation.title;
    else out.title=(operation.prefix||'')+(operation.find?before.title.split(operation.find).join(operation.replace||''):before.title)+(operation.suffix||'');
    if(operation.tags!==undefined)out.tag=uniqueTags(operation.tags).join(',');
    else if(operation.addTags?.length||operation.removeTags?.length){const remove=new Set(uniqueTags(operation.removeTags||[]).map(t=>t.normalize('NFC')));out.tag=uniqueTags([...before.tag.split(',').filter(t=>!remove.has(t.trim().normalize('NFC'))),...(operation.addTags||[])]).join(',');}
    if(operation.descMode==='replace')out.desc=operation.desc||'';
    if(operation.descMode==='append'&&operation.desc)out.desc=before.desc+(before.desc?'\n':'')+operation.desc;
    assert(typeof out.title==='string'&&out.title.trim()&&out.title.length<=80&&!/[\u0000-\u001f\u007f]/.test(out.title),'标题须为1–80字符，且不含换行或控制字符');
    out.title=out.title.trim();assert(typeof out.desc==='string','简介必须是文字');
    const tags=operation.tags||operation.addTags||[];
    assert(tags.every(t=>typeof t==='string'&&!/[,\r\n\u0000]/.test(t)),'每个标签不能包含英文逗号、换行或空字符');
    if(out.desc!==before.desc)assert(!data.archive.desc_v2?.length&&!data.desc_v2?.length,'此稿件使用富文本简介，请在创作中心编辑以保留提及等信息');
    return out;
  }
  function editPayload(data,target,csrf){
    assert(/^[0-9a-f]{32}$/i.test(csrf),'未取得有效CSRF');
    // archive/view is a read model, not an edit request. In particular its category
    // and recreate values are objects, and subtitle uses "allow" instead of "open".
    const a=data.archive,body={cover:a.cover,title:target.title,copyright:a.copyright,tid:a.tid,tag:target.tag,desc:target.desc,
      videos:data.videos.map(v=>({filename:v.filename,title:v.title,desc:v.desc||'',cid:v.cid})),
      aid:a.aid,new_web_edit:1,handle_staff:false,topic_grey:1,web_os:1};
    for(const key of ['cover43','ai_cover','is_ab_cover','creation_statement','dynamic','interactive','mission_id','is_only_self','no_reprint','is_360','lossless_music','source','dtime','desc_v2','dynamic_v2']){
      if(a[key]!==undefined&&a[key]!==null)body[key]=structuredClone(a[key]);
    }
    if(a.human_type2!==undefined&&a.human_type2!==null){
      const id=typeof a.human_type2==='object'?a.human_type2.id:a.human_type2;
      assert(Number.isInteger(Number(id))&&Number(id)>0,'稿件内容分区无法识别，请在创作中心编辑');body.human_type2=Number(id);
    }
    if(a.recreate!==undefined&&a.recreate!==null){
      const value=typeof a.recreate==='object'?a.recreate.switch:a.recreate;
      assert(Number.isInteger(Number(value))&&value!==null&&value!==undefined,'稿件二创开关无法识别，请在创作中心编辑');body.recreate=Number(value);
    }
    if(a.is_ab_cover!==undefined)body.ab_cover_info=Number(a.is_ab_cover)?structuredClone(a.ab_cover_info):null;
    if(data.space_hidden!==undefined)body.space_hidden=data.space_hidden;
    if(a.is_dolby!==undefined||a.attrs?.is_dolby!==undefined)body.dolby=a.is_dolby??a.attrs.is_dolby;
    if(data.watermark){assert([0,1].includes(Number(data.watermark.state)),'稿件水印设置无法识别');body.watermark={state:Number(data.watermark.state)};}
    if(data.subtitle){
      const open=data.subtitle.open??(typeof data.subtitle.allow==='boolean'?Number(data.subtitle.allow):undefined);
      assert([0,1].includes(Number(open))&&open!==null&&open!==undefined,'稿件字幕设置无法识别');
      body.subtitle={open:Number(open),lan:data.subtitle.lan||''};
    }
    if(target.cover){body.cover=publishCoverURL(target.cover);body.cover43=body.cover;body.ai_cover=0;}
    return {...body,csrf};
  }
  const REVIEW_STATES={'-1':'审核中','0':'已通过','-2':'已退回','-4':'已锁定','-7':'暂缓审核','-9':'等待转码','-15':'分发中','-16':'转码失败','-30':'创建已提交','-40':'定时发布','-50':'仅自己可见','-100':'已删除'};
  function archiveStatus(archive){
    const code=String(archive?.state??'');
    return Object.hasOwn(REVIEW_STATES,code)?REVIEW_STATES[code]:code?'状态未知（'+code+'）':'状态未知';
  }
  function tagReviewReady(archive){return ['-1','0'].includes(String(archive?.state));}
  function autoTagTask(t){
    return !!(t?.approvedTags?.length&&t.sliceId&&t.tagUpdate?.autoSlice===t.sliceId&&
      ['accepted','processing','posted'].includes(t.state)&&['pending','accepted','unknown'].includes(t.tagUpdate.state));
  }
  const EDIT_LABEL={ready:'待确认',sending:'正在保存',verified:'提交成功',accepted:'提交成功',unknown:'结果不明，禁止重发',rejected:'服务器拒绝，可重试固定目标',conflict:'数据已变化，请重新预览',failed:'发送前失败，可重试',cancelled:'已取消后续',unchanged:'没有变化'};
  class ManuscriptEditor {
    constructor(engine){this.engine=engine;this.env=engine.env;this.plans=new Map();this.running=false;this.stopped=false;this.coverChoices=new Map();this.shots=new Map();this.sprites=new Map();}
    stop(){this.stopped=true;}
    async read(identity,uid){return manuscriptData(await this.engine.call('manuscript',identity),identity,uid);}
    async prepare(infos){
      assert(!this.running,'正在编辑，请等待当前队列结束');const uid=await this.engine.account(),items=[],seen=new Set();
      for(const info of infos){
        const identity=manuscriptIdentity(info),data=await this.read(identity,uid),aid=String(data.archive.aid);
        if(seen.has(aid))continue;seen.add(aid);
        const known=this.engine.snapshot?.uid===uid?this.engine.snapshot.published?.find(p=>p.avid===aid||p.bvid&&p.bvid===data.archive.bvid):null;
        let source=known||info;
        const book=await this.engine.load(uid),own=Object.values(book.tasks).find(t=>String(t.avid)===aid&&t.clip);
        if(own)source={...source,...own.clip,liveKey:own.clip.liveKey};
        const liveKey=source.liveKey||source.origin?.session?.liveKey,start=source.start,end=source.end;
        items.push({aid,data,source:/^\d+$/.test(liveKey||'')&&Number.isInteger(start)&&Number.isInteger(end)&&end>start?{liveKey,start,end}:null,approvedTags:own?.approvedTags||[]});
      }
      assert(items.length,'请选择已有稿件');return {uid,items};
    }
    preview(session,operations){
      assert(!this.running,'正在编辑');const items=session.items.map(item=>{
        const op=operations[item.aid]||{},choice=op.coverChoiceId?this.coverChoices.get(op.coverChoiceId):null;
        if(op.coverChoiceId)assert(choice&&choice.uid===session.uid&&choice.aid===item.aid,'随机封面不属于本次稿件，请重新选择');
        return {aid:item.aid,before:structuredClone(item.data),target:editTarget(item.data,op),...(choice?{coverChoice:{id:choice.id,label:choice.label}}:{})};
      });
      const token='edit-'+crypto.randomUUID(),plan={uid:session.uid,items};this.plans.set(token,structuredClone(plan));
      return {token,uid:plan.uid,items:structuredClone(items)};
    }
    async reconcile(uid,job){
      try{const current=await this.read({aid:job.aid},uid);job.archiveStatus=archiveStatus(current.archive);if(matchesEdit(current,job.target)){job.state='verified';job.message='';}}
      catch(error){job.message='回读未完成：'+error.message;}
      return job;
    }
    async randomCover(session,aid,previous){
      assert(!this.running&&await this.engine.account()===session.uid,'账号已改变，停止读取封面');
      const item=session.items.find(i=>i.aid===aid);assert(item,'稿件不在当前编辑范围');assert(!item.data.archive.is_ab_cover,'AB封面稿件请在创作中心修改封面');
      let file,label,ts,frameIndex,partIndex=0;
      if(item.source){
        try{ts=randomFrameTimestamp(item.source,previous?.ts,this.env.random||Math.random);
          const d=await this.engine.call('frames',{live_key:item.source.liveKey,time_list:String(ts),csrf:this.env.csrf()},'POST'),frame=frameSelection(item.source,d,ts);
          file=await normalizeImage(await this.env.readImage(frame.url));label='云端关键帧 · '+stamp(frame.ts);ts=frame.ts;
        }catch(error){if(error.apiCode===-101)throw error;this.engine.log({route:'edit-cover',method:'GET',phase:'fallback',message:'云端帧不可用，改读稿件预览帧'});}
      }
      if(!file){
        const parts=item.data.videos;partIndex=parts.length>1?Math.floor((this.env.random||Math.random)()*parts.length):0;const part=parts[partIndex];
        assert(/^[1-9]\d*$/.test(String(part.cid)),'视频CID尚未就绪');const key=aid+':'+part.cid;
        let data=this.shots.get(key);if(!data){data=await this.engine.call('videoShots',{aid,cid:part.cid,index:1});this.shots.set(key,data);}
        const frame=videoShotFrame(data,this.env.random||Math.random,previous?.partIndex===partIndex?previous.frameIndex:undefined);
        let sprite=this.sprites.get(frame.url);if(!sprite){sprite=await this.env.readImage(frame.url);if(this.sprites.size>=4)this.sprites.delete(this.sprites.keys().next().value);this.sprites.set(frame.url,sprite);}
        file=await normalizeImage(await this.env.cropImage(sprite,frame.rect));ts=frame.ts;frameIndex=frame.index;
        label=`视频预览帧 · 第${partIndex+1}P ${duration(Math.floor(ts))} · ${frame.rect.width}×${frame.rect.height}（低清）`;
      }
      assert(await this.engine.account()===session.uid,'账号已改变，未采用封面');
      const choice={id:crypto.randomUUID(),uid:session.uid,aid,file,label,ts,frameIndex,partIndex};this.coverChoices.set(choice.id,choice);
      return {id:choice.id,blob:file,label,ts,frameIndex,partIndex};
    }
    async uploadCover(uid,item,ledger){
      const key=item.aid+':'+item.coverChoice.id,cached=ledger.editCoverUploads?.[key];if(cached&&stableCover(cached))return cached;
      const choice=this.coverChoices.get(item.coverChoice.id);assert(choice&&choice.uid===uid&&choice.aid===item.aid,'封面预览已失效，请重新打开选择');
      const result=await this.engine.call('upload',{file:choice.file,bucket:'live',csrf:this.env.csrf()},'POST'),url=publishCoverURL(result?.location);
      ledger.editCoverUploads||={};ledger.editCoverUploads[key]=url;await this.engine.write(uid,ledger);return url;
    }
    async finishPublicationTags(keys,shouldStop=()=>false){
      const uid=this.engine.scannedAccount(),book=await this.engine.load(uid);
      const waiting=new Map(),ready=[];
      for(const key of new Set(keys)){
        const t=book.tasks[key];
        if(!autoTagTask(t))continue;
        if(/^[1-9]\d*$/.test(String(t.avid||'')))ready.push(key);else waiting.set(t.sliceId,key);
      }
      if(shouldStop())return [];
      if(waiting.size){
        // One page per round, including older tasks after the tab has been closed.
        const size=20,page=this.tagPage||1;
        try{
          const {rows,total}=await this.engine.listPage('published',page,size);
          this.tagPage=page<MAX_PAGES&&page*size<total?page+1:1;
          if(shouldStop())return [];
          await this.env.lock(uid,async()=>{
            assert(this.engine.scannedAccount()===uid,'账号已改变，停止补写');
            const current=await this.engine.load(uid);
            let changed=false;
            for(const row of rows){
              const id=rowID(row),key=waiting.get(id),t=current.tasks[key];
              if(!key||!autoTagTask(t)||t.sliceId!==id||/^[1-9]\d*$/.test(String(t.avid||'')))continue;
              if(Number(row.av_status)===3){
                t.tagUpdate={state:'failed',message:'切片处理失败，已停止自动补写'};changed=true;continue;
              }
              if(![1,2].includes(Number(row.av_status))||!(/^[1-9]\d*$/.test(String(row.avid||''))))continue;
              t.avid=String(row.avid);ready.push(key);changed=true;
            }
            if(changed)await this.engine.write(uid,current);
          });
        }catch(error){
          this.tagPage=1;
          if(!ready.length)throw error;
          this.engine.log({route:'published',error:error.message});
        }
      }else this.tagPage=1;
      return ready.length&&!shouldStop()?this.applyPublicationTags(ready,{shouldStop,automatic:true}):[];
    }
    async applyPublicationTags(keys,{shouldStop=()=>false,automatic=false}={}){
      const uid=this.engine.scannedAccount(),book=await this.engine.load(uid),results=[];
      for(const key of [...new Set(keys)]){
        if(shouldStop())break;
        const task=book.tasks[key],tags=approvedVideoTags(task?.approvedTags||[]);
        if(!tags.length||task.tagUpdate?.state==='verified'||automatic&&!autoTagTask(task))continue;
        if(!/^[1-9]\d*$/.test(String(task.avid||''))||!['accepted','processing','posted'].includes(task.state)){results.push({key,state:'pending',message:'等待稿件ID；请稍后刷新投稿状态'});continue;}
        let result,token;
        try{
          const data=await this.read({aid:task.avid},uid);
          if(shouldStop()||this.engine.scannedAccount()!==uid)break;
          const current=new Set(uniqueTags(data.archive.tag.split(',')).map(tagKey));
          if(tags.every(tag=>current.has(tagKey(tag))))result={state:'verified',message:''};
          else if(['unknown','accepted'].includes(task.tagUpdate?.state)){
            result={state:task.tagUpdate.state,message:'尚未回读到全部标签，仅核对，不重发'};
          }else if(!tagReviewReady(data.archive)){
            const terminal=['-2','-4','-14','-16','-100'].includes(String(data.archive.state));
            result=terminal?{state:'failed',message:'稿件退回、锁定或处理失败，请人工核对'}:
              {state:'pending',message:'等待稿件进入审核'};
          }else{
            const missing=tags.filter(tag=>!current.has(tagKey(tag)));
            if(current.size+missing.length>10)result={state:'failed',message:'合并后超过10个标签，请手动编辑'};
            else{
              const session={uid,items:[{aid:task.avid,data}]};
              token=this.preview(session,{[task.avid]:{addTags:missing}}).token;
              const guard=ledger=>{
                const t=ledger.tasks[key];
                return !shouldStop()&&t?.avid===task.avid&&t.sliceId===task.sliceId&&
                  (!automatic||autoTagTask(t))&&stableJSON(t.approvedTags)===stableJSON(tags);
              };
              [result]=await this.execute(token,{confirmed:true,tagGuard:guard});
            }
          }
        }catch(error){result={state:token?'failed':['unknown','accepted'].includes(task.tagUpdate?.state)?task.tagUpdate.state:'pending',message:error.message};}
        finally{if(token)this.plans.delete(token);}
        if(!result||result.state==='cancelled'||this.engine.scannedAccount()!==uid)break;
        const state=['verified','unchanged'].includes(result.state)?'verified':result.state;
        await this.env.lock(uid,async()=>{const current=await this.engine.load(uid),t=current.tasks[key];
          assert(t?.avid===task.avid&&t.sliceId===task.sliceId&&stableJSON(t.approvedTags)===stableJSON(tags),'标签任务已改变');
          if(t.tagUpdate?.state==='verified'||automatic&&!autoTagTask(t))return;
          t.tagUpdate={...t.tagUpdate,state,message:result.message||'',updated:this.env.now()};
          await this.engine.write(uid,current);
        });
        results.push({key,state,message:result.message||''});
      }return results;
    }
    async execute(token,{confirmed=false,checkOnly=false,progress=()=>{},tagGuard}={}){
      assert(confirmed||checkOnly,'需要明确确认后才能保存');assert(!this.running,'已有编辑队列正在运行');
      const plan=this.plans.get(token);assert(plan,'预览已失效，请重新预览');this.running=true;this.stopped=false;
      const results=[],report=job=>{results.push(structuredClone(job));try{progress(structuredClone(job));}catch(_){}};
      try{return await this.env.lock(plan.uid,async()=>{
        assert(await this.engine.account()===plan.uid,'登录账号已改变，请重新打开编辑器');
        const ledger=await this.engine.load(plan.uid);ledger.editJobs ||= {};
        for(const item of plan.items){
          let job=ledger.editJobs[item.aid];
          const save=async()=>{ledger.editJobs[item.aid]=job;await this.engine.write(plan.uid,ledger);};
          if(this.stopped){report({aid:item.aid,state:'cancelled'});continue;}
          if(job&&['sending','unknown','accepted'].includes(job.state)){
            if(job.state==='sending')job.state='unknown';await this.reconcile(plan.uid,job);await save();
            if(job.state!=='verified'){report(job);continue;}
          }
          if(checkOnly){report(job||{aid:item.aid,state:'ready'});continue;}
          if(job?.token===token&&job.state==='verified'){report(job);continue;}
          job={aid:item.aid,token,target:structuredClone(item.target),state:'ready'};
          try{
            await this.env.sleep(Math.max(delayFor(this.env,'edit'),requestIntervalMs(this.env.interval?.())));
            if(this.stopped){job.state='cancelled';report(job);continue;}
            assert(await this.engine.account()===plan.uid,'登录账号已改变，停止保存');
            const current=await this.read({aid:item.aid},plan.uid);
            if(tagGuard&&(!tagGuard(ledger)||!tagReviewReady(current.archive)||stableJSON(current)!==stableJSON(item.before))){
              report({aid:item.aid,state:'pending',message:'状态变化，等待下次核对'});continue;
            }
            if(stableJSON(current)!==stableJSON(item.before)){job.state='conflict';job.message='预览后稿件发生变化，未提交';await save();report(job);continue;}
            if(!item.coverChoice&&matchesEdit(current,item.target)){job.state='unchanged';await save();report(job);continue;}
            if(item.coverChoice){
              job.target.cover=await this.uploadCover(plan.uid,item,ledger);
              if(!this.stopped){
                assert(await this.engine.account()===plan.uid,'上传期间登录账号已改变，停止保存');
                if(stableJSON(await this.read({aid:item.aid},plan.uid))!==stableJSON(current)){job.state='conflict';job.message='上传期间稿件发生变化，未提交';await save();report(job);continue;}
              }
            }
            if(this.stopped){job.state='cancelled';await save();report(job);continue;}
            const body=editPayload(current,job.target,this.env.csrf());
            if(this.stopped){job.state='cancelled';report(job);continue;}
            job.state='sending';await save(); // Journal before the only POST; reloads must never repeat it.
            if(this.stopped||(tagGuard&&!tagGuard(ledger))){job.state='cancelled';await save();report(job);continue;}
            try{await this.engine.call('editManuscript',body,'POST');job.state='accepted';}
            catch(error){job.state=error.apiCode!==undefined?'rejected':'unknown';job.message=error.message;}
            await save();
            if(['accepted','unknown'].includes(job.state)){await this.reconcile(plan.uid,job);await save();}
          }catch(error){if(job.state==='sending')job.state='unknown';else if(job.state==='ready')job.state='failed';job.message=error.message;}
          report(job);
        }
        return results;
      });}finally{this.running=false;}
    }
  }
  // Pure suggestions only: nothing here selects videos, mutates inputs, or writes remotely.
  function collectionNormalize(text) {
    return String(text == null ? '' : text).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  }
  function collectionKeywordValid(text) {
    const key = collectionNormalize(text).replace(/[【】\[\]「」《》()]/gu, '').trim();
    if (Array.from(key.replace(/[\p{P}\p{S}\s]/gu, '')).length < 2 || key.length > 100 || !/[\p{L}]/u.test(key)) return false;
    if (/^(?:直播|回放|录播|直播回放|直播录播|合集|视频|直播合集|回放合集|录播合集|完整版|未命名|测试|live|replay)$/u.test(key)) return false;
    return !/^(?:\d{2,4}[年./-])?\d{1,2}[月./-]\d{1,2}日?$/u.test(key);
  }
  function collectionKeywords(title) {
    const text = collectionNormalize(title), candidates = [];
    const add = value => { const key = collectionNormalize(value); if (collectionKeywordValid(key) && !candidates.includes(key)) candidates.push(key); };
    // Bracketed topic labels are useful even when the rest of a title varies.
    const bracket = /【([^【】]+)】|\[([^\[\]]+)\]|「([^「」]+)」|《([^《》]+)》|\(([^()]+)\)/gu;
    for (const match of text.matchAll(bracket)) {
      add(match.slice(1).find(value => value !== undefined));
      if (candidates.length >= 10) break;
    }
    // The publisher generates "topic YYYY-MM-DD NN". Do not strip ordinary
    // sequel numbers such as Civilization 6, or guess arbitrary common substrings.
    const topic = text.replace(/\s+\d{4}-\d{2}-\d{2}(?:\s+\d{1,3})?\s*$/u, '').trim();
    add(topic);
    const unwrapped = topic.replace(bracket, (_, ...parts) => parts.slice(0, 5).find(value => value !== undefined) || '')
      .replace(/^(?:直播回放|直播录播|直播|回放|录播)[\s:：|·-]+/u, '')
      .replace(/[\s:：|·-]*(?:直播回放合集|直播录播合集|直播合集|回放合集|录播合集|直播回放|直播录播|合集)$/u, '').trim();
    add(unwrapped);
    return candidates;
  }
  function collectionKeywordMatches(title, keyword) {
    // ASCII word boundaries stop Java matching JavaScript (and Go matching Google),
    // while Chinese phrases can match naturally without word segmentation.
    const text = collectionNormalize(title), key = collectionNormalize(keyword);
    if (!key) return false;
    let from = 0, at;
    while ((at = text.indexOf(key, from)) !== -1) {
      const left = text[at - 1] || '', right = text[at + key.length] || '';
      if ((!/[a-z0-9_]/u.test(key[0]) || !/[a-z0-9_]/u.test(left)) &&
          (!/[a-z0-9_]/u.test(key[key.length - 1]) || !/[a-z0-9_]/u.test(right))) return true;
      from = at + key.length;
    }
    return false;
  }
  function suggestCollections(videos, collections, rules = []) {
    const id = value => /^\d+$/u.test(String(value)) && /[1-9]/u.test(String(value)) ? String(value).replace(/^0+/u, '') : null;
    const assigned = new Set(), unique = new Map(), groups = new Map(), covered = new Set();
    for (const video of videos || []) {
      if (!video || !id(video.aid)) continue;
      const aid = id(video.aid);
      // Conflicting duplicate rows are excluded conservatively if any reports membership.
      if (id(video.seasonId) || id(video.season_id)) assigned.add(aid);
      if (!unique.has(aid)) unique.set(aid, video);
    }
    for (const aid of assigned) unique.delete(aid);
    const targets = new Map();
    for (const collection of collections || []) if (collection && id(collection.id)) targets.set(id(collection.id), collection);
    const add = (keyword, title, seasonId, source) => {
      const key = collectionNormalize(keyword);
      if (!collectionKeywordValid(key)) return;
      const groupKey = JSON.stringify([source, seasonId, key]);
      if (groups.has(groupKey)) return;
      groups.set(groupKey, { key: groupKey, keyword: key, title: String(title || keyword), seasonId, source, aids: [], videos: [] });
      if (source !== 'inferred') covered.add(key);
    };
    for (const [seasonId, collection] of targets) {
      for (const keyword of collectionKeywords(collection.title)) add(keyword, collection.title, seasonId, 'existing');
    }
    for (const rule of rules || []) {
      if (!rule || !collectionKeywordValid(rule.keyword)) continue;
      const hasTarget = rule.seasonId != null && String(rule.seasonId).trim() !== '' && String(rule.seasonId) !== '0';
      const seasonId = hasTarget ? id(rule.seasonId) : null;
      if (hasTarget && (!seasonId || !targets.has(seasonId))) continue; // Stale rules must not create a new collection.
      add(rule.keyword, seasonId ? targets.get(seasonId).title : (rule.title || rule.keyword), seasonId, 'rule');
    }
    for (const video of unique.values()) {
      for (const keyword of collectionKeywords(video.title)) if (!covered.has(keyword)) add(keyword, keyword, null, 'inferred');
    }
    for (const group of groups.values()) {
      for (const [aid, video] of unique) if (collectionKeywordMatches(video.title, group.keyword)) {
        group.aids.push(aid); group.videos.push(video);
      }
    }
    return [...groups.values()].filter(group => group.aids.length >= (group.source === 'inferred' ? 2 : 1));
  }

  // Creator seasons (合集), not series/playlists. Only explicit preview execution writes.
  const COLLECTION_LABEL={ready:'待确认',sending:'正在提交',verified:'已回读确认',accepted:'已受理，批次结束后核对',unknown:'结果不明，禁止重发',rejected:'服务器拒绝，可重试',conflict:'内容变化，请重新预览',failed:'发送前失败',cancelled:'已停止后续',unchanged:'已在目标合集中'};
  // Display phases are transient. Only durable ledger states decide whether a write may retry.
  function collectionJobDisplay(job){
    if(job.phase==='checking')return {state:'checking',icon:'◌',label:'核对中 · verifying'};
    if(job.phase==='preparing')return {state:'pending',icon:'◷',label:'准备中 · pending'};
    const states={ready:['pending','○','待提交 · pending'],sending:['submitting','↥','提交中 · submitting'],accepted:['pending','◷','已受理 · 待批后核对'],unknown:['unknown','?','结果不明 · 禁止重发'],verified:['done','✓','已回读确认 · done'],unchanged:['done','✓','已在目标章节 · done'],rejected:['failed','!','服务器拒绝 · 可重试'],failed:['failed','!','发送前失败'],conflict:['failed','!','内容变化 · 需核对'],cancelled:['stopped','Ⅱ','已停止 · 未发送']};
    const [state,icon,label]=states[job.state]||['pending','○',COLLECTION_LABEL[job.state]||'待处理'];return {state,icon,label};
  }
  function collectionNumber(value){const n=Number(collectionID(value));assert(Number.isSafeInteger(n),'标识超出安全范围，停止提交');return n;}
  function collectionID(value,label='合集标识'){assert(typeof value!=='number'||Number.isSafeInteger(value),label+'超出安全范围');const id=String(value??'');assert(/^[1-9]\d*$/.test(id),label+'无效');return id;}
  function collectionDetail(data,uid,id){
    const s=data?.season;assert(s&&String(s.mid)===String(uid),'合集归属无法确认');
    const seasonId=collectionID(s.id);assert(!id||seasonId===String(id),'返回合集ID不一致');assert(typeof s.title==='string'&&s.title.trim(),'合集名称缺失');
    const sections=data.sections?.sections;assert(Array.isArray(sections),'合集章节结构无法识别');const seen=new Set();
    const result=sections.map(section=>{const sid=collectionID(section.id,'章节标识');assert(String(section.seasonId)===seasonId&&!seen.has(sid),'章节归属或重复标识异常');seen.add(sid);assert(Number.isInteger(section.epCount)&&section.epCount>=0,'章节视频数量无法识别');return {id:sid,title:String(section.title||'未命名章节'),count:section.epCount};});
    return {id:seasonId,title:s.title,description:typeof s.desc==='string'?s.desc:'',cover:s.cover||'',sections:result};
  }
  function collectionSection(data,seasonId,sectionId){
    const s=data?.section;assert(s&&String(s.id)===String(sectionId)&&String(s.seasonId)===String(seasonId),'章节归属不一致');
    assert(Number.isInteger(s.epCount)&&s.epCount>=0,'章节视频数量无法识别');const list=data.episodes===null&&s.epCount===0?[]:data.episodes;
    assert(Array.isArray(list)&&list.length===s.epCount,'合集成员未完整返回，停止操作');const seen=new Set();
    return list.map(e=>{const aid=collectionID(e.aid,'稿件ID');assert(String(e.seasonId)===String(seasonId)&&String(e.sectionId)===String(sectionId)&&!seen.has(aid),'合集成员归属或重复标识异常');seen.add(aid);return {aid,cid:collectionID(e.cid,'视频CID')};});
  }
  function collectionVideo(data,aid,uid){
    const d=manuscriptData(data,{aid:String(aid)},String(uid)),a=d.archive;
    assert(a.state===0,'稿件尚未公开审核通过，不能加入合集');assert(d.videos.length===1,'多P视频请在创作中心处理');assert(!Number(a.interactive),'互动视频不能导入合集');
    collectionNumber(a.aid);collectionNumber(d.videos[0].cid);
    const season=a.season_id??d.season_id??d.ugc_season?.id;assert(season===undefined||/^\d+$/.test(String(season)),'稿件合集信息无法识别');
    return {aid:String(a.aid),cid:collectionID(d.videos[0].cid,'视频CID'),title:a.title,cover:coverURL(a.cover),seasonId:season===undefined?null:String(season)==='0'?'':String(season)};
  }
  function collectionCreateFields(item){
    assert(typeof item.title==='string'&&item.title.trim()&&!/[\u0000-\u001f\u007f]/.test(item.title),'合集名称不能为空或包含控制字符');
    assert(typeof item.description==='string'&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item.description),'合集简介须为文字且不能包含控制字符');
    return {title:item.title.trim(),desc:item.description};
  }
  function collectionCreateBody(item,csrf){
    const fields=collectionCreateFields(item);assert(/^[0-9a-f]{32}$/i.test(csrf),'未取得有效CSRF');
    return {...fields,cover:coverURL(item.cover),season_price:0,csrf};
  }
  class CollectionManager {
    constructor(engine){this.engine=engine;this.env=engine.env;this.plans=new Map();this.running=false;this.stopped=false;}
    stop(){this.stopped=true;}
    async list(){
      const uid=await this.engine.account();return {uid,collections:await this.listFor(uid)};
    }
    async listFor(uid){
      const out=[],seen=new Set();let total=null;const ps=30;
      for(let pn=1;pn<=MAX_PAGES;pn++){
        const data=await this.engine.call('collections',{pn,ps});assert(data&&Number.isInteger(data.total)&&data.total>=0&&(Array.isArray(data.seasons)||(data.seasons===null&&data.total===0)),'合集列表结构无法识别');
        if(total===null)total=data.total;assert(total===data.total,'合集分页发生变化，请重新读取');const rows=data.seasons||[];assert(rows.length===Math.min(ps,Math.max(0,total-out.length)),'合集分页未完整返回');
        for(const row of rows){const c=collectionDetail(row,uid);assert(!seen.has(c.id),'合集分页重复，请重新读取');seen.add(c.id);out.push(c);}if(out.length===total)return out;
        await this.env.sleep(delayFor(this.env,'scan'));
      }throw new Error('合集分页超过安全上限');
    }
    async detail(id,uid){return collectionDetail(await this.engine.call('collectionDetail',{id}),uid,id);}
    async members(collection){
      const members=new Map();for(const section of collection.sections){const rows=collectionSection(await this.engine.call('collectionSection',{id:section.id}),collection.id,section.id);assert(rows.length===section.count,'读取期间合集成员发生变化，请重新读取');for(const row of rows){assert(!members.has(row.aid),'同一稿件重复出现在多个章节');members.set(row.aid,{...row,sectionId:section.id});}}
      return members;
    }
    async membershipMap(uid,collections){
      const out=new Map();for(const c of collections||await this.listFor(uid))for(const [aid,member]of await this.members(c)){assert(!out.has(aid),'同一稿件出现在多个合集，请人工核对');out.set(aid,{...member,seasonId:c.id});}return out;
    }
    async membershipSnapshot(uid){
      // One complete preflight per locked execution, never reused across confirmations.
      const collections=await this.listFor(uid),members=await this.membershipMap(uid,collections);return {collections,members};
    }
    async prepare(){
      assert(!this.running,'合集队列正在运行');const {uid,collections}=await this.list(),members=new Map();
      for(const c of collections)for(const aid of (await this.members(c)).keys()){assert(!members.has(aid),'同一稿件出现在多个合集，请到创作中心核对');members.set(aid,c.id);}
      const rows=await this.engine.list('published'),videos=[],seen=new Set();let skipped=0;
      for(const r of rows){const aid=String(r.avid||'');if(Number(r.av_status)!==2||!/^[1-9]\d*$/.test(aid)){skipped++;continue;}if(seen.has(aid))continue;seen.add(aid);videos.push({aid,title:String(r.av_title||''),cover:typeof r.av_cover==='string'?r.av_cover:'',seasonId:members.get(aid)||''});}
      assert(await this.engine.account()===uid,'账号已改变，请重新读取');return {uid,collections,videos,skipped};
    }
    async preview(session,choices,{checkVideos=false}={}){
      // A preview is a local plan, not another archive/view request for every selection.
      // Optional archive/view checks are frozen in the plan; membership checks always run on confirmation.
      assert(!this.running,'合集队列正在运行');assert(session&&Array.isArray(session.videos)&&Array.isArray(session.collections),'请先读取投稿与合集');assert(Array.isArray(choices)&&choices.length,'请选择至少一个合集分组');
      const seen=new Set(),targets=new Set(),items=[];
      for(const choice of choices){
        assert(Array.isArray(choice.aids)&&choice.aids.length,'每个分组至少选择一个视频');const target=choice.seasonId?session.collections.find(c=>c.id===String(choice.seasonId)):null;
        assert(!choice.seasonId||target,'目标合集不在本次读取列表');const title=target?.title||String(choice.title||'').trim(),key=target?'season:'+target.id:'new:'+collectionNormalize(title);
        assert(!targets.has(key),'同一目标合集只保留一个分组');targets.add(key);
        assert(target||!session.collections.some(c=>collectionNormalize(c.title)===collectionNormalize(title)),'已有同名合集，请选择现有合集');
        const section=target?.sections.find(s=>s.id===String(choice.sectionId));assert(!target||section,'请选择目标章节');const videos=[];
        for(const raw of choice.aids){const aid=collectionID(raw,'稿件ID'),source=session.videos.find(v=>v.aid===aid);assert(source&&!source.seasonId,'稿件未在可导入列表中，或已属于合集');assert(!seen.has(aid),'同一视频匹配多个分组，请只保留一个目标');seen.add(aid);
          collectionNumber(aid);assert(typeof source.title==='string'&&source.title.trim(),'稿件标题缺失');videos.push({aid,title:source.title,cover:source.cover||''});
        }
        const item={key,seasonId:target?.id||'',sectionId:section?.id||'',title,description:String(choice.description||''),videos};if(!target)collectionCreateFields(item);items.push(item);
      }
      const token='collection-'+crypto.randomUUID(),plan={uid:session.uid,checkVideos:checkVideos===true,items};this.plans.set(token,structuredClone(plan));return {token,...structuredClone(plan)};
    }
    async readVideo(source,uid,{checkVideos=true}={}){
      // Do not replace the removed preview burst with a burst when confirming many videos.
      await this.env.sleep(Math.max(delayFor(this.env,'edit'),requestIntervalMs(this.env.interval?.())));
      assert(!this.stopped,'已停止后续操作');
      let data;try{data=await this.engine.call(checkVideos?'manuscript':'collectionVideoParts',{aid:source.aid});}catch(error){if(error.apiCode===-702){this.stopped=true;error.message+='；已停止后续请求，请稍后再确认';}throw error;}
      if(!checkVideos){
        assert(String(data?.archive?.aid)===source.aid,'视频基础信息的稿件ID不一致');
        assert(Array.isArray(data.videos)&&data.videos.length===1,'无法确定唯一视频CID；多P视频请在创作中心处理');
        const cid=collectionID(data.videos[0].cid,'视频CID');collectionNumber(cid);
        assert(!source.cid||source.cid===cid,'视频CID已变化，请重新读取并生成预览');
        return {...source,cid}; // Keep the confirmed episode label; do not compare stale list titles.
      }
      const current=collectionVideo(data,source.aid,uid);
      assert(current.title===source.title,'av'+source.aid+'：view 当前标题与回放投稿列表标题不同；请核对标题，或关闭可选的逐视频详情检查后重新预览');
      assert(!source.cid||(current.cid===source.cid&&current.cover===source.cover),'av'+source.aid+'：视频CID或封面已变化，请重新读取并生成预览');
      return current;
    }
    async reconcileImport(job,uid,reads=new Map()){
      // Share complete target reads across a final/check-only pass, including failed reads.
      try{if(!reads.has(job.seasonId))reads.set(job.seasonId,this.detail(job.seasonId,uid).then(c=>this.members(c)));const member=(await reads.get(job.seasonId)).get(job.aid);if(member&&member.sectionId===job.sectionId&&member.cid===job.cid){job.state='verified';job.message='稿件已在目标章节';}else if(member){job.state='conflict';job.message='稿件位于其他章节或分P已变化，请人工核对';}else job.message='目标合集尚未查到稿件；不会重发，请稍后只核对未完成结果';}
      catch(error){job.message='回读未完成：'+error.message;}return job;
    }
    async execute(token,{confirmed=false,checkOnly=false,progress=()=>{}}={}){
      assert(confirmed||checkOnly,'需要明确确认后才能创建或导入');assert(!this.running,'合集队列已经在运行');const plan=this.plans.get(token);assert(plan,'预览已失效');this.running=true;this.stopped=false;const results=[],notify=job=>{try{progress(structuredClone(job));}catch(_){}},report=job=>{results.push(structuredClone(job));notify(job);};
      try{return await this.env.lock(plan.uid,async()=>{
        assert(await this.engine.account()===plan.uid,'登录账号已改变，请重新读取');const ledger=await this.engine.load(plan.uid);ledger.collectionJobs||={version:1,creations:{},imports:{}};const book=ledger.collectionJobs;assert(book.version===1&&book.creations&&book.imports,'合集账本格式错误');
        let snapshot=null;const finalChecks=new Map();
        const save=()=>this.engine.write(plan.uid,ledger),pause=async()=>{await this.env.sleep(Math.max(delayFor(this.env,'edit'),requestIntervalMs(this.env.interval?.())));assert(await this.engine.account()===plan.uid,'登录账号已改变，已停止写入');};
        for(const item of plan.items){
          if(this.stopped){report({key:item.key,state:'cancelled'});continue;}let seasonId=item.seasonId,sectionId=item.sectionId;
          // Pending writes belong to their original intent, even after reopening or renaming.
          const pending=item.videos.map(v=>book.imports[v.aid]).filter(j=>j&&['sending','accepted','unknown'].includes(j.state));
          if(!seasonId&&pending.length){for(const job of pending){if(job.state==='sending')job.state='unknown';finalChecks.set(job.aid,job);}await save();continue;}
          if(!seasonId){
            const unresolved=Object.values(book.creations).find(j=>['sending','unknown'].includes(j.state)&&!j.seasonId&&(j.key===item.key||!Array.isArray(j.aids)||j.aids.some(aid=>item.videos.some(v=>v.aid===aid))));
            if(unresolved){unresolved.state='unknown';unresolved.message='存在结果不明的创建，请到创作中心核对；改名也不会再次创建。若已创建，请重新读取后选择已有合集。';await save();report(unresolved);continue;}
            let job=book.creations[item.key];
            if(job&&['sending','unknown'].includes(job.state)&&!job.seasonId){job.state='unknown';job.message='创建结果不明。请到创作中心核对；若已创建，重新读取后手动选择该合集，不会再次创建。';await save();report(job);continue;}
            if(job?.seasonId){seasonId=job.seasonId;}
            else if(checkOnly){report(job||{key:item.key,state:'ready'});continue;}
            else{
              job={key:item.key,title:item.title,aids:item.videos.map(v=>v.aid),state:'ready'};book.creations[item.key]=job;
              try{
                await pause();if(this.stopped){report({...job,state:'cancelled'});continue;}
                // Default creation uses the loaded cover directly; required CIDs are read only before import.
                if(plan.checkVideos){const validated=[];for(const v of item.videos){const current=await this.readVideo(v,plan.uid);assert(!current.seasonId,'稿件已属于合集，请重新读取');validated.push(current);}item.videos=validated;}
                try{item.cover=coverURL(item.videos[0].cover);}catch(_){throw new Error('首条稿件未提供有效B站封面；请勾选逐视频详情检查后重新预览，或先在创作中心创建合集再追加');}
                // Read membership after any optional paced validation.
                snapshot||=await this.membershipSnapshot(plan.uid);assert(item.videos.every(v=>!snapshot.members.has(v.aid)),'稿件已加入合集，请重新读取');assert(!snapshot.collections.some(c=>collectionNormalize(c.title)===collectionNormalize(item.title)),'已有同名合集，请重新读取并选择该合集');
                assert(await this.engine.account()===plan.uid,'登录账号已改变，停止创建');const body=collectionCreateBody(item,this.env.csrf());if(this.stopped){report({...job,state:'cancelled'});continue;}job.state='sending';await save();notify(job);if(this.stopped){job.state='cancelled';await save();report(job);continue;}
                try{const id=await this.engine.call('createCollection',body,'POST');job.seasonId=collectionID(id,'创建返回的合集ID');job.state='accepted';seasonId=job.seasonId;}
                catch(error){this.stopped=true;job.state=error.apiCode!==undefined?'rejected':'unknown';job.message=error.message;}await save();
              }catch(error){this.stopped=true;if(job.state==='ready')job.state='failed';job.message=error.message;}report(job);if(!seasonId)continue;
            }
            try{const c=await this.detail(seasonId,plan.uid);assert(c.title===item.title,'新建合集名称已变化，请重新读取');assert(c.sections.length===1,'新建合集没有唯一默认章节，请重新读取并手动选择章节');sectionId=c.sections[0].id;
              if(snapshot&&!snapshot.collections.some(row=>row.id===c.id)){const members=c.sections.every(s=>s.count===0)?new Map():await this.members(c);for(const [aid,member]of members){assert(!snapshot.members.has(aid),'同一稿件出现在多个合集，请人工核对');snapshot.members.set(aid,{...member,seasonId:c.id});}snapshot.collections.push(c);}
              job.state='verified';await save();report(job);}
            catch(error){this.stopped=true;report({key:item.key,state:'accepted',seasonId,message:'合集可能已创建，未继续导入：'+error.message});continue;}
          }
          for(const v of item.videos){
            if(this.stopped){report({key:item.key,aid:v.aid,state:'cancelled'});continue;}let job=book.imports[v.aid];
            if(job?.token===token&&['verified','unchanged'].includes(job.state)){report(job);continue;}
            if(job&&['sending','unknown','accepted'].includes(job.state)){if(job.state==='sending')job.state='unknown';finalChecks.set(job.aid,job);continue;}
            if(checkOnly){if(job)finalChecks.set(job.aid,job);else report({key:item.key,aid:v.aid,state:'ready'});continue;}
            job={key:item.key,token,aid:v.aid,title:v.title,cid:v.cid,seasonId,sectionId,state:'ready'};book.imports[v.aid]=job;notify({...job,phase:'preparing'});
            try{
              await pause();if(this.stopped){report({...job,state:'cancelled'});continue;}
              const current=await this.readVideo(v,plan.uid,{checkVideos:plan.checkVideos});Object.assign(v,current);job.cid=current.cid;
              snapshot||=await this.membershipSnapshot(plan.uid);const c=snapshot.collections.find(c=>c.id===seasonId);assert(c&&c.title===item.title&&c.sections.some(s=>s.id===sectionId),'合集或章节已变化，请重新读取');
              const existing=snapshot.members.get(v.aid);if(existing){assert(existing.seasonId===seasonId,'稿件已加入合集，请重新读取，不会移动成员');assert(existing.sectionId===sectionId&&existing.cid===v.cid,'稿件已在其他章节或分P已变化');job.cid=existing.cid;job.state='unchanged';await save();report(job);continue;}
              assert(!current.seasonId,'稿件已属于合集，请重新读取');
              assert(await this.engine.account()===plan.uid,'登录账号已改变，停止导入');const csrf=this.env.csrf();assert(/^[0-9a-f]{32}$/i.test(csrf),'未取得有效CSRF');if(this.stopped){report({...job,state:'cancelled'});continue;}
              job.state='sending';await save();notify(job);if(this.stopped){job.state='cancelled';await save();report(job);continue;}
              try{await this.engine.call('addCollectionEpisodes',{sectionId:collectionNumber(sectionId),episodes:[{aid:collectionNumber(v.aid),cid:collectionNumber(v.cid),title:v.title,charging_pay:0}],csrf},'POST');job.state='accepted';
                snapshot.members.set(v.aid,{aid:v.aid,cid:v.cid,seasonId,sectionId});c.sections.find(s=>s.id===sectionId).count++;}
              catch(error){this.stopped=true;job.state=error.apiCode!==undefined?'rejected':'unknown';job.message=error.message;}
              if(['accepted','unknown'].includes(job.state))finalChecks.set(job.aid,job);await save();
            }catch(error){this.stopped=true;if(job.state==='ready')job.state='failed';job.message=error.message;}report(job);
          }
        }
        // No membership requests between normal add calls. Verify all accepted/uncertain
        // imports only after writes finish (or stop), once per original target collection.
        if(finalChecks.size){const reads=new Map();try{assert(await this.engine.account()===plan.uid,'登录账号已改变，未回读；请切回原账号后只核对未完成结果');for(const job of finalChecks.values()){notify({...job,phase:'checking'});await this.reconcileImport(job,plan.uid,reads);}}catch(error){for(const job of finalChecks.values())job.message='回读未完成：'+error.message;}
          try{await save();}catch(error){for(const job of finalChecks.values())job.message+='；核对结果未保存：'+error.message;}for(const job of finalChecks.values())report(job);}
        return results;
      });}finally{this.running=false;}
    }
    async checkPending(progress=()=>{}){
      assert(!this.running,'合集队列正在运行');this.running=true;
      const notify=job=>{try{progress(structuredClone(job));}catch(_){}};
      try{const uid=await this.engine.account();return await this.env.lock(uid,async()=>{assert(await this.engine.account()===uid,'登录账号已改变，请重新读取');const ledger=await this.engine.load(uid),book=ledger.collectionJobs;const results=[],reads=new Map();if(!book)return results;
        for(const job of Object.values(book.creations)){if(['sending','accepted','unknown'].includes(job.state)){if(job.state==='sending')job.state='unknown';notify({...job,phase:'checking'});if(job.seasonId){try{await this.detail(job.seasonId,uid);job.state='verified';}catch(error){job.message=error.message;}}else job.message='创建结果不明，请到创作中心核对后重新读取并选择已有合集；不会再次创建。';results.push(structuredClone(job));notify(job);}}
        for(const job of Object.values(book.imports)){if(!['sending','accepted','unknown'].includes(job.state))continue;if(job.state==='sending')job.state='unknown';notify({...job,phase:'checking'});await this.reconcileImport(job,uid,reads);results.push(structuredClone(job));notify(job);}await this.engine.write(uid,ledger);return results;
      });}finally{this.running=false;}
    }
  }

  function createListPageTracker(now=()=>performance.now()) {
    const native={},own=[];
    function parse(raw){
      let url;try{url=new URL(raw);}catch(_){return null;}
      const route=['replays','published'].find(key=>url.origin+url.pathname===ROUTES[key]);if(!route)return null;
      const page=Number(url.searchParams.get('page')),pageSize=Number(url.searchParams.get('page_size'));
      return Number.isInteger(page)&&page>=1&&page<=MAX_PAGES&&Number.isInteger(pageSize)&&pageSize>=1&&pageSize<=100?{route,page,pageSize}:null;
    }
    return {native,
      start(route,params){if(!['replays','published'].includes(route))return ()=>{};const span={route,page:params.page,pageSize:params.page_size,start:now(),end:Infinity};own.push(span);if(own.length>1000)own.shift();return ()=>{span.end=now();};},
      observe(entries){let changed=false;for(const entry of entries){const info=parse(entry.name);if(!info||!Number.isFinite(entry.startTime))continue;
        if(own.some(span=>span.route===info.route&&span.page===info.page&&span.pageSize===info.pageSize&&entry.startTime>=span.start-5&&entry.startTime<=span.end+5))continue;
        if(native[info.route]&&native[info.route].startTime>=entry.startTime)continue;
        native[info.route]={...info,startTime:entry.startTime};changed=true;
      }return changed;}
    };
  }
  const LIVE_ORIGIN='https://live.bilibili.com',CENTER_ORIGIN='https://link.bilibili.com';
  const QUICK_PATH='/web-cut/quick-publish.html';
  function nativeTime(ranges,value,reverse=false,padding=0){
    let offset=0;
    for(const [a,b] of ranges){
      if(reverse?value>=offset&&value<offset+b-a:value>=a&&value<b)
        return reverse?a+(value-offset):offset+(value-a);
      offset+=b-a+padding;
    }
    return null;
  }
  // The official editor adds one second after each non-final stream.
  function nativeTimeline(session,duration){
    const {ranges}=session;
    const total=ranges.reduce((sum,[a,b])=>sum+b-a,0);
    const extra=ranges.length-1;
    if(!(duration>0)||!Number.isFinite(duration)||Math.min(Math.abs(duration-total),Math.abs(duration-total-extra))>5)return null;
    return {ranges,padding:extra&&Math.abs(duration-total-extra)<=Math.abs(duration-total)?1:0};
  }
  function nativeClock(bar){
    const parts=bar?.querySelector('.time-info')?.textContent.split('/');
    if(parts?.length!==2)return null;
    try{return {time:cutTime(parts[0]),duration:cutTime(parts[1])};}catch{return null;}
  }
  function seekNativeBar(bar,time,duration){
    const progress=bar.querySelector('.progress-bar'),rect=progress?.getBoundingClientRect();
    assert(rect?.width>0&&time>=0&&time<duration,'轻剪辑进度条尚未就绪');
    // MouseEvent rounds clientX to integer pixels. Preserve subpixel precision on long recordings.
    const x=rect.left+rect.width*time/duration;
    const click=new MouseEvent('click',{bubbles:true,cancelable:true,clientX:x});
    Object.defineProperty(click,'clientX',{value:x});
    progress.dispatchEvent(click);
  }
  function nativeURL(session,id){
    assert(/^\d+$/.test(session.liveKey)&&Number.isSafeInteger(session.start)&&Number.isSafeInteger(session.end)&&session.end>session.start,'场次无效');
    const url=new URL(QUICK_PATH,LIVE_ORIGIN);
    url.search=new URLSearchParams({live_key:session.liveKey,start_time:session.start,end_time:session.end});
    url.hash='bcr-preview='+id;
    return url.href;
  }
  // Only a dedicated, direct child of the replay center can accept playback commands.
  function enableNativeAudio(video){
    if(video.defaultMuted)video.defaultMuted=false;
    if(video.volume===0)video.volume=0.5;
    video.muted=false;
  }
  function nativeChild(){
    const id=location.hash.match(/^#bcr-preview=([a-f0-9-]{36})$/)?.[1];
    if(!id||window.parent===window||window.parent!==window.top||location.pathname!==QUICK_PATH)return;
    const send=(type,details={})=>window.parent.postMessage({id,type,...details},CENTER_ORIGIN);
    const css=document.createElement('style');
    css.textContent=`
      html,body{margin:0!important;min-width:0!important;overflow:hidden!important;background:#101822!important}
      body *{visibility:hidden!important}
      body .section-selector-player-wrapper .flex-box>.container,
      body .section-selector-player-wrapper .flex-box>.container *,
      body .el-popper,body .el-popper *{visibility:visible!important}
      body .section-selector-player-wrapper .flex-box>.container{
        position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;
        min-width:0!important;min-height:0!important;margin:0!important;padding:0!important;z-index:1000!important}
      body .section-selector-player-wrapper .container .player-wrapper{
        position:absolute!important;inset:0 0 48px!important;width:100%!important;height:calc(100% - 48px)!important}
      body .player-wrapper video:not(.framer){width:100%!important;height:100%!important;object-fit:contain!important}
      body .section-selector-player-wrapper .container .control-bar-publish{width:100%!important}
      body .player-wrapper video.framer{visibility:hidden!important}
    `;
    document.head.append(css);
    // Keep keyboard focus out of the surrounding editor and its shortcuts.
    document.addEventListener('keydown',event=>{
      if(!event.target.closest?.('.section-selector-player-wrapper .container,.el-popper'))event.stopImmediatePropagation();
    },true);
    let video,bar,duration,seq=0,ready=false;
    function state(){
      if(!seq||video.seeking)return;
      // Wait for the native control bar to render the global clock after a source switch.
      requestAnimationFrame(()=>{
        const clock=nativeClock(bar);
        if(clock&&!video.seeking&&video.readyState>=1)send('state',{seq,time:clock.time,paused:video.paused,ended:video.ended&&clock.time>=duration-1});
      });
    }
    const poll=setInterval(()=>{
      const v=document.querySelector('.section-selector-player-wrapper .flex-box>.container .player-wrapper video:not(.framer)');
      bar=v?.closest('.section-selector-player-wrapper')?.querySelector('.control-bar-publish');
      duration=nativeClock(bar)?.duration;
      if(!duration||!bar.querySelector('.progress-bar')?.getBoundingClientRect().width)return;
      clearInterval(poll);video=v;video.pause();
      for(const type of ['timeupdate','play','pause','seeked','ended'])video.addEventListener(type,state);
      video.addEventListener('error',()=>send('error'));
      // Let the official initial highlight seek finish before setting the requested anchor.
      setTimeout(()=>{ready=true;send('ready',{duration});},400);
    },120);
    setTimeout(()=>clearInterval(poll),20000);
    window.addEventListener('message',e=>{
      const m=e.data;
      if(!ready||e.origin!==CENTER_ORIGIN||e.source!==window.parent||m?.id!==id||m.type!=='seek'||
        !Number.isSafeInteger(m.seq)||m.seq<=seq||!Number.isFinite(m.time)||m.time<0||m.time>=duration)return;
      const first=seq===0;
      seq=m.seq;
      try{
        seekNativeBar(bar,m.time,duration);
        // The native editor may restore its own mute state during the initial seek.
        if(first){
          enableNativeAudio(video);
          video.addEventListener('playing',()=>{
            if(seq===m.seq&&!navigator.userActivation?.hasBeenActive)enableNativeAudio(video);
          },{once:true});
        }
        const play=()=>{
          if(seq!==m.seq)return;
          video.play().catch(state);
        };
        if(video.readyState>=2)play();
        else video.addEventListener('canplay',play,{once:true});
      }catch{send('error');}
    });
  }
  function manualKey(live,c){
    return 'manual:'+live+':'+(c.groupId?c.groupId+':':'')+c.start+':'+c.end;
  }
  function groupCuts(items){
    const byId=new Map();
    for(const c of items){
      const id=c.groupId||'';
      assert(!id||/^[a-zA-Z0-9_-]{1,80}$/.test(id),'分组标识无效');
      if(!byId.has(id))byId.set(id,{id,name:c.groupName||'手动切片',prefix:!!c.highlightPrefix,cuts:[]});
      byId.get(id).cuts.push(c);
    }
    return [...byId.values()];
  }
  function reviewGroups(clips){
    const replays=new Map();
    for(const c of clips){
      if(!replays.has(c.liveKey))replays.set(c.liveKey,new Map());
      const groups=replays.get(c.liveKey),id=c.manual?c.groupId||'':c.groupId||'v-'+c.start+'-'+c.end;
      if(!groups.has(id))groups.set(id,{id,name:c.groupName||(c.manual?'手动切片':'视频 '+(groups.size+1)),clips:[]});
      groups.get(id).clips.push(c);
    }
    return replays;
  }
  function createCutDrafts(read,write,now){
    function access(uid,change){
      const key='cut-drafts-v1-'+uid,raw=read(key),all=JSON.parse(raw);
      for(const [live,d] of Object.entries(all)){
        if(!(d?.updated>now()-14*86400))delete all[live];
      }
      const result=change(all);
      for(const [live,d] of Object.entries(all)){
        if(!d.cuts?.length&&!Object.keys(d.titles).length)delete all[live];
      }
      const value=JSON.stringify(all);
      if(value!==raw)write(key,value);
      return result;
    }
    function edit(uid,live,change){
      access(uid,all=>{
        const d=all[live]??={titles:{}};
        change(d);
        d.updated=now();
      });
    }
    return {
      get:(uid,live)=>access(uid,all=>all[live]),
      save(uid,live,cuts,prefix,append){
        edit(uid,live,d=>{
          const next=new Map(cuts.map(c=>[manualKey(live,c),c]));
          for(const c of d.cuts||[]){
            const key=manualKey(live,c);
            if((c.highlightPrefix??d.prefix)!==(next.get(key)?.highlightPrefix??prefix)||next.get(key)?.topic!==c.topic)delete d.titles[key];
          }
          d.cuts=cuts.map(({start,end,topic,publish,groupId,groupName,highlightPrefix,imported})=>({
            ...(imported?{imported}:{}),
            start,end,topic,publish:publish!==false,
            ...(groupId!==undefined?{groupId,groupName,highlightPrefix}:{}),
          }));
          d.prefix=prefix;d.append=append;
        });
      },
      tags(uid,clip,tags){
        edit(uid,clip.liveKey,d=>{
          const cut=d.cuts?.find(c=>manualKey(clip.liveKey,c)===clip.key);
          if(cut?.imported)cut.imported.tags=approvedVideoTags(tags);
        });
      },
      title(uid,clip,value){
        edit(uid,clip.liveKey,d=>{
          if(value==null)delete d.titles[clip.key];
          else d.titles[clip.key]=value;
        });
      },
      prune(uid,tasks){
        const done=k=>['accepted','processing','posted'].includes(tasks[k]?.state);
        access(uid,all=>{
          for(const [live,d] of Object.entries(all)){
            if(d.cuts)d.cuts=d.cuts.filter(c=>{
              if(done(manualKey(live,c)))return false;
              const key=live+':'+c.start+':'+c.end;
              return !(c.groupId&&tasks[key]?.clip?.groupId===c.groupId&&done(key));
            });
            for(const key of Object.keys(d.titles))if(done(key))delete d.titles[key];
          }
        });
      }
    };
  }
  const core={importCuts,replayStatus,TAG_EXAMPLE,matchTagRule,matchTagLibrary,templateSuggestions,reviewGroups,groupCuts,manualKey,snapEdge,gapSeconds,timingValue,autoTagTask,tagReviewReady,archiveStatus,enableNativeAudio,createCutDrafts,nativeTime,nativeTimeline,nativeClock,seekNativeBar,nativeURL,replayPlayback,replayPlaylist,replayPreview,replayMediaURL,keywordCuts,suggestVideoTags,approvedVideoTags,videoShotFrame,matchesEdit,CollectionManager,COLLECTION_LABEL,collectionJobDisplay,collectionDetail,collectionSection,collectionVideo,collectionCreateBody,collectionNormalize,collectionKeywords,suggestCollections,createListPageTracker,cutTime,cutClock,parseDanmakuASS,minuteBuckets,validateCuts,splitAround,assURL,createASSReader,ManuscriptEditor,EDIT_LABEL,bracketTags,uniqueTags,stableJSON,manuscriptIdentity,manuscriptData,manuscriptFields,editTarget,editPayload,imageFailure,normalizeImage,stableCover,publishCoverURL,checkedImage,createImageReader,requestIntervalMs,createRequestTransport,validateTitleDrafts,parseCardDuration,matchPublishedCard,reversePublication,indexPublications,publicationInfo,relatedPublications,statusTone,randomFrameTimestamp,frameSelection,CACHE_POLICY,cleanStreams,sessionCoverage,matchSession,Engine,ROUTES,MAX,CHUNK,parseJSON,time,stamp,date,duration,title,makeClips,assignDailyNumbers,remoteConflict,payload};
  if(typeof module==='object'&&module.exports) {module.exports=core;return;}
  if(location.origin===LIVE_ORIGIN){nativeChild();return;}
  if(window.top!==window.self) return;
  const env={
    cropImage:cropCoverImage,
    now:()=>Math.floor(Date.now()/1000),sleep,
    cacheRead:async uid=>parseJSON(GM_getValue('scan-cache-v3-'+uid,'{}')),
    cacheWrite:async(uid,value)=>GM_setValue('scan-cache-v3-'+uid,JSON.stringify(value)),
    csrf:()=>{const match=document.cookie.match(/(?:^|;\s*)bili_jct=([^;]+)/);return match?decodeURIComponent(match[1]):'';},
    read:async uid=>parseJSON(GM_getValue('ledger-v1-'+uid,'{"version":1,"tasks":{}}')),
    write:async(uid,ledger)=>{const key='ledger-v1-'+uid,value=JSON.stringify(ledger);GM_setValue(key,value);assert(GM_getValue(key,'')===value,'本地账本写入未确认，停止发送');},
    lock:async(uid,fn)=>{
      assert(navigator.locks,'此浏览器不支持跨标签页锁，已禁止投稿');
      return navigator.locks.request('bili-cloud-replay-'+uid,{ifAvailable:true},lock=>{assert(lock,'另一个标签页正在工作，请稍后再试');return fn();});
    },
    readASS:createASSReader({mode:()=>GM_getValue('request-mode-v1','page-fetch'),fetch:(...args)=>(typeof unsafeWindow==='object'?unsafeWindow:window).fetch(...args),controller:()=>new (typeof unsafeWindow==='object'?unsafeWindow:window).AbortController(),gm:details=>GM_xmlhttpRequest(details)}),
    readImage:createImageReader({report:meta=>engine.log({route:'cover-image',method:'GET',phase:'validated',...meta,message:`已下载 ${meta.imageBytes} 字节；响应类型 ${meta.sourceType}；文件头识别 ${meta.detectedType}，准备上传`}),mode:()=>GM_getValue('request-mode-v1','page-fetch'),fetch:(...args)=>(typeof unsafeWindow==='object'?unsafeWindow:window).fetch(...args),controller:()=>new (typeof unsafeWindow==='object'?unsafeWindow:window).AbortController(),gm:details=>GM_xmlhttpRequest(details)}),
    timing:key=>key==='request'?env.interval():settings.timing?.[key]??TIMING[key][2],
    interval:()=>GM_getValue('request-interval-ms-v1',100),
    transport:()=>GM_getValue('request-mode-v1','page-fetch'),
    request:createRequestTransport({mode:()=>GM_getValue('request-mode-v1','page-fetch'),
      fetch:(...args)=>(typeof unsafeWindow==='object'?unsafeWindow:window).fetch(...args),
      controller:()=>new (typeof unsafeWindow==='object'?unsafeWindow:window).AbortController(),formData:()=>new (typeof unsafeWindow==='object'?unsafeWindow:window).FormData(),gm:details=>GM_xmlhttpRequest(details)})
  };
  const pageTracker=createListPageTracker(),request=env.request;
  env.request=async(url,params,...args)=>{const route=Object.keys(ROUTES).find(key=>ROUTES[key]===url),finish=pageTracker.start(route,params);try{return await request(url,params,...args);}finally{finish();}};
  const cutDrafts=createCutDrafts(key=>GM_getValue(key,'{}'),(key,value)=>GM_setValue(key,value),env.now);
  function readDraft(uid,live){
    try{return cutDrafts.get(uid,live);}
    catch{addLog('切片草稿读取失败','error');}
  }
  const engine=new Engine(env);
  let host,root,plan=null,active=false,batchActive=false,invalid=false,tab='plan',ledger={version:1,tasks:{}},uid='',phase={text:'等待扫描'},filterText='',filterState='all';
  const chosen=new Set(),topics={},logs=[];
  const stored=GM_getValue('ui-v2','{}');
  let layout;try {layout=JSON.parse(stored);}catch(_){layout={};}
  layout={x:null,y:null,width:660,height:690,collapsed:false,...layout};if(layout.width<360)layout.width=660;if(layout.height<620)layout.height=690;
  let savedSettings={};try{savedSettings=JSON.parse(GM_getValue('settings-v3','{}'));}catch(_){}
  const settings={autoScan:true,...savedSettings};
  let reviewLayer=null,cancelReview=null,reviewRefresh=null,reviewRequests=null,reviewRefreshedCover=null;
  const PHASES={'cover-refresh':'重新取图','cover-upload':'准备封面','request-wait':'间隔等待',scanned:'只读预览',submit:'正在投稿',accepted:'正在投稿',submitted:'批次已提交',stopped:'已停止',refreshed:'状态已更新',error:'需处理'};
  function el(tag,text,cls) {const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;}
  function button(text,action,parent,cls) {const b=el('button',text,cls);b.type='button';b.onclick=action;parent.append(b);return b;}
  function link(text,url,parent) {const n=el('a',text);n.href=url;n.target='_blank';n.rel='noopener noreferrer';parent.append(n);return n;}
  // One viewer for both keyframe surfaces; top-layer popovers escape scrolling dialogs.
  function installFrameZoom(dialog){
    const selector='img.cover-preview',popup=el('div',undefined,'frame-zoom'),css=el('style');
    popup.hidden=true;popup.setAttribute('role','region');popup.setAttribute('aria-label','关键帧放大预览');
    const topLayer=typeof popup.showPopover==='function';if(topLayer)popup.setAttribute('popover','manual');
    css.textContent=`${selector}{cursor:zoom-in}${selector.split(',').map(s=>s+':focus-visible').join(',')}{outline:3px solid #00a1d6;outline-offset:3px}.frame-zoom{position:fixed;inset:auto;margin:0;box-sizing:border-box;padding:8px;background:#132434;color:white;border:1px solid #61768a;border-radius:10px;box-shadow:0 12px 40px #0006;z-index:2147483647;max-width:calc(100vw - 16px);font:12px/1.5 system-ui}.frame-zoom[hidden]{display:none!important}.frame-zoom img{display:block;width:100%;object-fit:contain;background:#0b1621;border-radius:5px}.frame-zoom p{margin:6px 0 0;font-size:12px;overflow-wrap:anywhere}.frame-zoom button{float:right;margin:0 0 0 8px;padding:0 6px;background:transparent;color:white;border:1px solid #71879a;border-radius:4px;cursor:pointer}`;
    dialog.append(css,popup);let source=null,sourceURL=null,timer=null,disposed=false;
    const events=new AbortController(),options={signal:events.signal};
    function hide(){clearTimeout(timer);if(topLayer&&popup.matches(':popover-open'))popup.hidePopover();popup.hidden=true;popup.replaceChildren();source=null;}
    function place(){
      if(!source)return;const rect=source.getBoundingClientRect(),width=Math.max(1,Math.min(900,innerWidth-32)),height=Math.max(1,Math.min(innerHeight*.65,width*source.naturalHeight/source.naturalWidth));
      popup.style.width=width+'px';popup.querySelector('img').style.height=height+'px';
      const box=popup.getBoundingClientRect(),right=rect.right+12,left=rect.left-box.width-12;
      popup.style.left=Math.max(8,Math.min(right+box.width<=innerWidth-8?right:left>=8?left:(innerWidth-box.width)/2,innerWidth-box.width-8))+'px';
      popup.style.top=Math.max(8,Math.min(rect.top,innerHeight-box.height-8))+'px';
    }
    function show(img){
      if(disposed||!img?.matches?.(selector)||!img.complete||!img.naturalWidth)return;
      clearTimeout(timer);if(source===img)return;hide();source=img;sourceURL=img.src;
      const large=el('img'),caption=el('p',img.alt+' · 移开关闭，Esc 收起');large.alt=img.alt;large.referrerPolicy='no-referrer';large.src=img.currentSrc||img.src;large.onerror=hide;
      button('关闭',hide,caption).setAttribute('aria-label','关闭关键帧放大预览');popup.append(large,caption);popup.hidden=false;if(topLayer)popup.showPopover();place();
    }
    function leave(){clearTimeout(timer);timer=setTimeout(()=>{if(source&&dialog.getRootNode().activeElement!==source&&!popup.contains(dialog.getRootNode().activeElement)&&!popup.matches(':hover')&&!source.matches(':hover'))hide();},150);}
    dialog.addEventListener('mouseover',e=>show(e.target),options);
    dialog.addEventListener('focusin',e=>show(e.target),options);
    dialog.addEventListener('load',e=>{if(e.target.matches?.(selector)&&(e.target.matches(':hover')||dialog.getRootNode().activeElement===e.target))show(e.target);},{...options,capture:true});
    dialog.addEventListener('mouseout',e=>{if(e.target===source)leave();},options);
    dialog.addEventListener('focusout',leave,options);
    dialog.addEventListener('keydown',e=>{if(e.key==='Escape'&&source){e.preventDefault();e.stopPropagation();hide();}}, {...options,capture:true});
    dialog.addEventListener('scroll',hide,{...options,capture:true});
    popup.addEventListener('mouseenter',()=>clearTimeout(timer),options);popup.addEventListener('mouseleave',leave,options);
    window.addEventListener('resize',hide,options);window.addEventListener('hashchange',hide,options);
    // Replacing a frame, changing its URL, or removing it must never leave an old preview.
    const observer=new MutationObserver(()=>{if(source&&(!dialog.contains(source)||source.src!==sourceURL))hide();});
    observer.observe(dialog,{subtree:true,childList:true,attributes:true,attributeFilter:['src']});
    return ()=>{disposed=true;hide();observer.disconnect();events.abort();popup.remove();css.remove();};
  }
  const DETAIL_CSS=`.tone-green{color:#16834a!important}.tone-red{color:#c53b42!important}.tone-amber{color:#a56b0b!important}.tone-blue{color:#247da4!important}.pub-wrap{display:inline-block;vertical-align:middle}.pub-trigger{font-weight:650;text-decoration:none;border-bottom:1px dotted currentColor;cursor:pointer;margin:0}.publication-popover{position:fixed;z-index:2147483647;width:min(410px,calc(100vw - 24px));max-height:min(340px,65vh);overflow:auto;background:#fff;color:#344559;border:1px solid #d7e3ec;border-radius:9px;box-shadow:0 8px 30px #193a5540;padding:12px;font:12px/1.6 system-ui,"Microsoft YaHei",sans-serif;text-align:left;white-space:normal}.publication-popover strong{display:block;color:#344559}.publication-info{padding:8px 0;border-bottom:1px solid #e8eef4;overflow-wrap:anywhere}.publication-info:last-child{border:0}.publication-popover small{display:block;color:#758798;font-size:11px}.publication-popover a{color:#008ab7;text-decoration:none}.publication-popover .tip-intro{font-size:11px;color:#72889a;margin-bottom:3px}.cover-row{display:grid;grid-template-columns:160px 1fr;gap:13px;align-items:start}.cover-preview{width:160px;height:90px;object-fit:contain;background:#edf2f6;border:1px solid #e0e8ef;border-radius:6px}.cover-info{min-width:0;overflow-wrap:anywhere}.cover-actions{display:flex;gap:6px;flex-wrap:wrap;margin:7px 0}.cover-actions button{font-size:11px;padding:5px 8px}.cover-message{font-size:11px;line-height:1.5;margin-top:5px;color:#6d8193}.cover-message.error{color:#c53b42}.cover-tools{display:flex;gap:8px;align-items:center;margin:8px 0;flex-wrap:wrap}.cover-progress{font-size:11px;color:#6d8193}.review-list{max-height:48vh!important}.review-list>div{padding:12px 0}dialog{width:min(760px,92vw)!important}[hidden]{display:none!important}@media(max-width:540px){.cover-row{grid-template-columns:1fr}.cover-preview{width:100%;height:auto;max-height:180px;aspect-ratio:16/9}}`;
  const TITLE_CSS=`.reset-task{font-size:11px!important;margin:6px 0 0 22px;color:#bc354a!important}.request-log{max-height:120px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:10px;background:#f3f7fa;padding:8px}.review>details{margin-top:8px;font-size:11px}.review .cover-tools select{font-size:11px;margin-left:8px}.queue-result{font-size:12px;margin-top:8px;font-weight:600}.queue-message{font-size:12px;color:#45677e}.title-input:disabled{background:#f1f5f7!important}.retry-publish{color:#c53b42!important;border-color:#c53b42!important}.review-title-line{display:flex;align-items:center;gap:8px}.review-title-line label{font-size:12px;font-weight:650}.review-title-count{font-size:11px;color:#7c8f9e;margin-left:auto}.restore-title{font-size:10px!important;padding:3px 7px!important}.review .title-input{display:block;width:100%;margin:5px 0 2px;padding:7px 9px;border:1px solid #cedde7;border-radius:6px;color:#263e51;background:white;box-sizing:border-box;line-height:1.4;font-size:12px}.review .title-input[aria-invalid=true]{border-color:#c53b42;background:#fff8f8}.review-title-error{font-size:11px;color:#c53b42;min-height:0;margin-bottom:4px}.review-title-error:empty{display:none}`;
  let publicationTipNumber=0;
  let scanTimer;
  function resetScanTimer(){
    clearInterval(scanTimer);
    scanTimer=setInterval(()=>{if(settings.autoScan&&!active&&!editLayer?.isConnected&&!collectionLayer?.isConnected&&!timingLayer?.isConnected&&!reviewLayer?.isConnected&&location.hash.startsWith('#/my-room/live-record'))run(scan,'自动只读扫描。');},env.timing('refresh')*60000);
  }
  function settingsPage(){
    const page=el('div',undefined,'settings-view'),form=el('fieldset'),note=el('p'),fields={};
    page.append(form);form.append(el('strong','网络请求'));
    const mode=el('select'),label=el('label','请求方式');
    for(const [key,text] of [['page-fetch','页面 fetch'],['extension-http','扩展 HTTP']]){
      const option=el('option',text);option.value=key;mode.append(option);
    }
    label.append(mode);form.append(label,el('small','页面 fetch 可在 Network 中查看。遇到跨域限制可改用扩展 HTTP，已发出的请求不会重发。'));
    const scan=el('input'),auto=el('label','自动刷新当前页');scan.type='checkbox';auto.append(scan);form.append(auto);
    const groups={request:'请求与投稿',refresh:'后台检查',strip:'时间轴'};
    for(const [key,[name,unit,def,min,max]] of Object.entries(TIMING)){
      if(groups[key])form.append(el('strong',groups[key]));
      const row=el('label',name+'（'+unit+'）'),input=fields[key]=el('input');
      input.type='number';input.min=min;input.max=max;input.step=1;input.required=true;input.dataset.delay=key;
      input.title=min+'–'+max+' '+unit+'，默认 '+def;row.append(input);form.append(row);
      if(key==='request')form.append(el('small','用于 streams 和 publish。编辑、合集及背景取图也至少等待该时长。'));
      if(key==='cooldown')form.append(el('small','遇到 4001 取两种冷却时间的较大值。修改不缩短已开始的等待。'));
      if(key==='ceiling')form.append(el('small','标签检查间隔逐次翻倍，达到上限后保持不变。'));
    }
    function fill(defaults){
      mode.value=defaults?'page-fetch':env.transport();scan.checked=defaults||settings.autoScan;
      for(const [key,input] of Object.entries(fields))input.value=defaults?TIMING[key][2]:env.timing(key);
    }
    fill(false);
    form.oninput=()=>{note.textContent='有未保存的更改';};
    const actions=el('div');form.append(actions,note);note.setAttribute('role','status');
    button('保存设置',()=>{
      try{
        const next=Object.fromEntries(Object.entries(fields).map(([key,n])=>[key,timingValue(key,n.value)]));
        assert(next.tags<=next.ceiling,'标签首次检查时间不能超过最大间隔');
        GM_setValue('request-mode-v1',mode.value);GM_setValue('request-interval-ms-v1',next.request);
        settings.autoScan=scan.checked;settings.timing=next;GM_setValue('settings-v3',JSON.stringify(settings));
        resetScanTimer();clearTimeout(tagTimer);tagTimer=null;tagDelay=next.tags*1000;scheduleTags();
        note.style.color='#087953';note.textContent='设置已保存';
      }catch(error){note.style.color='#ba3333';note.textContent=error.message;}
    },actions,'primary');
    button('恢复默认',()=>{fill(true);note.textContent='已填入默认值，保存后生效';},actions);
    return page;
  }
  function publicationBadge(text,records=[],tone=statusTone(text)){
    if(!records.length)return el('span',text,'state '+tone);
    const wrap=el('span',undefined,'pub-wrap'),first=records[0];
    const href=info=>publicationInfo({avid:info.avid,bvid:info.bvid}).href;
    const trigger=link(text,href(first),wrap);trigger.className='pub-trigger state '+tone;trigger.title=`悬停或聚焦查看 ${records.length} 条已有投稿；点击打开${first.direct?'视频':'创作中心'}`;
    const popup=el('div',undefined,'publication-popover');popup.id='bcr-publication-'+(++publicationTipNumber);popup.hidden=true;popup.setAttribute('role','region');popup.setAttribute('aria-label','已有投稿详情');trigger.setAttribute('aria-describedby',popup.id);
    popup.append(el('div',`已有投稿 ${records.length} 条 · 点击标题跳转`,'tip-intro'));
    for(const info of records){const row=el('div',undefined,'publication-info');link(info.title,href(info),row);row.append(el('small',`${info.state}${info.match?' · '+info.match:''}`,'state '+statusTone(info.state)));
      if(Number.isFinite(info.start)&&Number.isFinite(info.end))row.append(el('small',`${stamp(info.start)} → ${stamp(info.end)}`));
      row.append(el('small',`切片 ${info.sliceId||'待返回'}${info.avid?' · av'+info.avid:''}`));
      if(info.reason)row.append(el('small',info.reason));if(info.direct)button('编辑稿件',()=>openManuscriptEditor([info]),row);if(!info.direct)row.append(el('small','稿件ID尚未返回，链接打开创作中心。'));popup.append(row);}
    wrap.append(popup);
    let closeTimer;
    function open(){clearTimeout(closeTimer);popup.hidden=false;popup.style.maxHeight='min(340px,65vh)';const rect=trigger.getBoundingClientRect();let box=popup.getBoundingClientRect();
      const below=innerHeight-rect.bottom-16,above=rect.top-16,useBelow=below>=box.height||below>=above;
      popup.style.maxHeight=Math.max(50,Math.min(box.height,useBelow?below:above))+'px';box=popup.getBoundingClientRect();
      popup.style.left=Math.max(12,Math.min(rect.left,innerWidth-box.width-12))+'px';popup.style.top=Math.max(8,useBelow?rect.bottom+4:rect.top-box.height-4)+'px';}
    function focused(){return wrap.contains(wrap.getRootNode().activeElement);}
    wrap.onmouseenter=open;wrap.onfocusin=open;popup.onmouseenter=()=>clearTimeout(closeTimer);wrap.onmouseleave=()=>{clearTimeout(closeTimer);closeTimer=setTimeout(()=>{if(!focused()&&!wrap.matches(':hover'))popup.hidden=true;},180);};wrap.onfocusout=()=>setTimeout(()=>{if(!focused()&&!wrap.matches(':hover'))popup.hidden=true;},0);
    trigger.onclick=e=>e.stopPropagation();popup.onclick=e=>e.stopPropagation();return wrap;
  }
  const manuscriptEditor=new ManuscriptEditor(engine);
  function tagUpdateText(task){
    if(!task?.approvedTags?.length)return '';
    const label=task.tagUpdate?.state==='verified'?'标签已回读确认':task.tagUpdate?.state==='failed'?'自动补写已停止':task.tagUpdate?.state==='unknown'?'标签结果不明，先核对':task.tagUpdate?.state==='accepted'?'标签提交成功，等待核对':autoTagTask(task)&&task.avid?'等待审核，自动补写标签':task.avid?'标签待补写 / 核对':'标签已保存，等待稿件ID';
    return label+'：'+task.approvedTags.join('、')+(task.tagUpdate?.message?' · '+task.tagUpdate.message:'');
  }
  async function applySavedTags(keys){
    const results=await manuscriptEditor.applyPublicationTags(keys),account=engine.scannedAccount();syncLedger(account,await engine.load(account));render();
    message(`标签处理完成：${results.filter(r=>r.state==='verified').length} 份已确认，其余请查看任务记录。`);return results;
  }
  const TAG_CSS=`.tag-suggestions{background:#f6f9fc;border:1px solid #dce5ed;border-radius:10px;padding:12px;margin:12px 0}.tag-suggestions>small{display:block;color:#63758a;margin:3px 0 8px}.tag-list{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}.tag-suggestions .tag-chip{--tag-fg:#245ba8;--tag-bg:#eaf2ff;--tag-border:#aec8ee;display:inline-flex;align-items:stretch;max-width:100%;border:1px solid var(--tag-border);border-radius:999px;background:var(--tag-bg);overflow:hidden;transition:background .15s,border-color .15s}.tag-suggestions .tag-chip[data-tone="1"]{--tag-fg:#276b4e;--tag-bg:#e9f6ee;--tag-border:#add5bc}.tag-suggestions .tag-chip[data-tone="2"]{--tag-fg:#90581c;--tag-bg:#fff3df;--tag-border:#e6c38c}.tag-suggestions .tag-chip[data-tone="3"]{--tag-fg:#7450a3;--tag-bg:#f3edfb;--tag-border:#cbb5e4}.tag-suggestions .tag-chip[data-tone="4"]{--tag-fg:#9a4766;--tag-bg:#fdeef3;--tag-border:#e4b5c6}.tag-suggestions .tag-chip[data-selected="false"]{background:#fafbfd;border-color:#dfe5ec}.tag-suggestions .tag-chip[data-selected="false"] button{color:#7b8796}.tag-suggestions .tag-chip button{border:0;border-radius:0;margin:0;background:transparent;color:var(--tag-fg);font:inherit;line-height:1.4;min-height:32px;padding:6px 11px;cursor:pointer}.tag-suggestions .tag-chip .tag-toggle{overflow-wrap:anywhere;min-width:0;text-align:left}.tag-suggestions .tag-chip .tag-edit{border-left:1px solid var(--tag-border);padding:6px 9px;display:flex;align-items:center;flex-shrink:0}.tag-suggestions .tag-chip[data-selected="false"] .tag-edit{border-left-color:#e6eaf0}.tag-edit svg{width:14px;height:14px;pointer-events:none}.tag-suggestions .tag-chip button:hover{background:#ffffff70}.tag-suggestions button:focus-visible{outline:2px solid #237bc4;outline-offset:-3px}.tag-suggestions button:disabled{cursor:default;opacity:.5}.tag-notice:empty{display:none}.tag-notice,.tag-edit-error{color:#b13c45;font-size:12px}.tag-editor{box-sizing:border-box;width:min(390px,calc(100vw - 28px))!important;max-height:85vh;overflow:auto;border:1px solid #cbd7e4;border-radius:14px;padding:20px;color:#243b50;background:white;box-shadow:0 12px 44px #20384c38}.tag-editor::backdrop{background:#18354d55}.tag-editor h3{font:600 16px/1.5 system-ui;margin:0 0 12px;overflow-wrap:anywhere}.tag-editor .tag-edit-options{display:flex;gap:6px;padding:4px;background:#f1f5f9;border-radius:8px;margin-bottom:14px}.tag-editor .tag-edit-options button{flex:1;margin:0;border:0;background:transparent;color:#65768a;border-radius:6px;padding:7px}.tag-editor .tag-edit-options button[aria-pressed=true]{background:white;color:#226299;box-shadow:0 1px 4px #20384c18}.tag-editor label{display:block;font-size:13px}.tag-editor textarea{box-sizing:border-box;width:100%;min-height:44px;margin:6px 0 0;padding:9px;border:1px solid #c8d5e2;border-radius:7px;font:14px/1.5 system-ui;resize:vertical}.tag-edit-hint{font:12px/1.6 system-ui;color:#687b90;margin:8px 0}.tag-edit-error{min-height:18px;margin:6px 0}.tag-edit-actions{display:flex;justify-content:flex-end;gap:6px;margin-top:12px}.tag-edit-actions button{border:1px solid #ced9e4;border-radius:7px;padding:7px 12px;background:#fff;color:#52657a}.tag-edit-actions .tag-save{background:#246ba1;color:white;border-color:#246ba1}`;
  const EDIT_DIFF_CSS=`.edit-diff{margin:16px 0;border:1px solid #d5e0ea;border-radius:12px;background:white;overflow:hidden}.edit-diff-header{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 15px;background:#f4f8fb;border-bottom:1px solid #dce5ed}.edit-diff-header h3{margin:0;font:600 14px/1.5 system-ui}.edit-diff-count{margin-left:auto;font-size:12px;color:#2c6d52;background:#e8f5ed;padding:3px 9px;border-radius:12px}.edit-diff table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:13px}.edit-diff th,.edit-diff td{padding:12px 14px;vertical-align:top;border-bottom:1px solid #e4ebf2;text-align:left;overflow-wrap:anywhere;white-space:pre-wrap}.edit-diff thead th{font-size:12px;color:#66798c;background:#fbfcfe}.edit-diff th:first-child{width:78px}.edit-diff tbody th{font-weight:600;color:#4d6379}.edit-diff tr:last-child th,.edit-diff tr:last-child td{border-bottom:0}.edit-diff .diff-before{background:#fff7f5;color:#855950}.edit-diff .diff-after{background:#f0faf4;color:#265d43}.edit-diff .diff-unchanged td{color:#8290a0;background:#fbfcfd}.diff-mark{display:block;font-size:10px;font-weight:400;color:#628574;margin-top:3px}.diff-tag{display:inline-block;margin:2px 5px 2px 0;border:1px solid #d4dee7;border-radius:999px;padding:2px 8px;background:#fff;font-size:12px}.diff-tag-added{background:#ddf3e5;border-color:#a9d5b7;color:#245e3d}.diff-tag-removed{background:#fce9e5;border-color:#eac2b9;color:#934d40;text-decoration:line-through}.edit-diff .diff-empty{color:#96a3b2;font-style:italic}.edit-diff .diff-cover{display:block;width:100%;max-width:240px;max-height:150px;object-fit:contain;border:1px solid #dbe4ec;border-radius:6px;background:white}.diff-caption{display:block;color:#72869a;font-size:11px;margin-top:5px}@media(max-width:560px){.edit-diff table,.edit-diff tbody,.edit-diff tr,.edit-diff th,.edit-diff td{display:block;width:auto!important}.edit-diff thead{display:none}.edit-diff tbody th{padding:8px 12px;background:#edf3f8}.edit-diff td{padding:10px 12px}.edit-diff td:before{content:attr(data-label);display:block;font-size:11px;font-weight:600;color:#728399;margin-bottom:5px}.edit-diff .diff-mark{display:inline;margin-left:8px}.edit-diff .diff-cover{max-height:130px}.edit-diff-header{padding:10px 12px}}`;
  function renderManuscriptDiff(parent,item,choice){
    const before=manuscriptFields(item.before),section=el('section',undefined,'edit-diff'),header=el('div',undefined,'edit-diff-header'),table=el('table'),thead=el('thead'),headRow=el('tr'),tbody=el('tbody');
    const fields=[['title','标题'],['tag','标签'],['desc','简介'],['cover','封面']],changed=fields.filter(([key])=>key==='cover'?!!item.coverChoice:before[key]!==item.target[key]).length;
    section.setAttribute('aria-label','稿件变更 · av'+item.aid);header.append(el('h3','av'+item.aid),el('span',changed?`${changed} 项变更`:'无变更','edit-diff-count'));
    for(const text of ['字段','修改前','修改后']){const th=el('th',text);th.scope='col';headRow.append(th);}thead.append(headRow);table.append(thead,tbody);section.append(header,table);
    for(const [key,label]of fields){const isChanged=key==='cover'?!!item.coverChoice:before[key]!==item.target[key],row=el('tr',undefined,isChanged?'diff-changed':'diff-unchanged'),th=el('th',label);row.dataset.field=key;th.scope='row';th.append(el('span',isChanged?'已修改':'未变化','diff-mark'));row.append(th);
      for(const side of ['before','after']){const cell=el('td',undefined,isChanged?'diff-'+side:'');cell.dataset.label=side==='before'?'修改前':'修改后';
        if(key==='cover'){
          if(isChanged){const image=el('img');image.src=side==='before'?coverURL(item.before.archive.cover):choice.url;image.referrerPolicy='no-referrer';image.alt=side==='before'?'修改前封面':'修改后封面';image.className='diff-cover';cell.append(image,el('small',side==='before'?'当前封面':item.coverChoice.label,'diff-caption'));}else cell.append(el('span','保留当前封面'));
        }else{const value=side==='before'?before[key]:item.target[key];
          if(key==='tag'&&value){const other=(side==='before'?item.target.tag:before.tag).split(',');for(const tag of value.split(',')){cell.append(el('span',tag,'diff-tag'+(!other.includes(tag)?side==='before'?' diff-tag-removed':' diff-tag-added':'')));}}
          else cell.append(el('span',value||'（空）',value?'':'diff-empty'));
        }row.append(cell);
      }tbody.append(row);
    }parent.append(section);
  }
  function savedTagEdits(uid){
    const prefix='tag-dictionary-v1-'+uid+'-',edits=[];
    for(const key of GM_listValues()){
      if(!key.startsWith(prefix))continue;
      const original=key.slice(prefix.length),labels=GM_getValue(key,[]);
      if(!original||!Array.isArray(labels)||!labels.length)continue;
      try{edits.push([original,approvedVideoTags(labels)]);}catch{/* Skip a malformed entry independently. */}
    }
    return edits;
  }
  const templateBoxes=new WeakMap();
  const templateKey=uid=>'tag-templates-v1-'+uid;
  function tagRules(uid){
    const rules=GM_getValue(templateKey(uid),[]);
    return Array.isArray(rules)?rules.filter(r=>r&&typeof r.name==='string'):[];
  }
  const pendingTemplates=new Map();
  function scheduleTemplates(uid,rules,title,callback){
    const key=JSON.stringify([uid,rules]);
    if(!pendingTemplates.has(key)){
      const jobs=[];
      pendingTemplates.set(key,jobs);
      queueMicrotask(async()=>{
        pendingTemplates.delete(key);
        const {hits,errors}=await matchTagLibrary(rules,jobs.map(j=>j.title));
        jobs.forEach((job,i)=>job.callback(hits[i],errors));
      });
    }
    pendingTemplates.get(key).push({title,callback});
  }
  function templateDialog(box,uid){
    const peers=[...box.getRootNode().querySelectorAll('.tag-suggestions')].map(b=>templateBoxes.get(b)).filter(p=>p&&p.available());
    const current=templateBoxes.get(box)||templateBoxes.get(box.closest('fieldset')?.querySelector('.tag-suggestions:not(.tag-manual)'))||peers[0];
    const dialog=el('dialog',undefined,'template-dialog'),form=el('div'),report=el('div'),message=el('p'),actions=el('div');
    dialog.setAttribute('aria-label','正则模板词库');
    dialog.style.cssText='width:min(680px,92vw);max-height:86vh;overflow:auto;box-sizing:border-box;overflow-wrap:anywhere';
    dialog.append(el('h3','标签词库 · 正则模板'),form,message,report,actions);
    box.append(dialog);
    dialog.onclose=()=>dialog.remove();
    dialog.oncancel=e=>e.stopPropagation();
    const library=tagRules(uid),picker=el('select');
    picker.append(new Option('新建 · 节奏光剑示例','-1'));
    library.forEach((r,i)=>picker.append(new Option((r.enabled?'':'已停用 · ')+r.name,String(i))));
    form.append(picker);
    const fields={};
    for(const [key,label,type] of [['name','模板名称'],['enabled','启用','checkbox'],['priority','优先级（较大优先）','number'],['flags','标志（u / i / iu）'],['pattern','完整标题正则（不写两侧斜线）','textarea'],['mapping','每行一个标签，可写固定文字或 {组名}，可选组为空时跳过整行','textarea'],['sample','试匹配标题']]){
      const line=el('label',label),input=fields[key]=el(type==='textarea'?'textarea':'input');
      line.style.cssText='display:block;margin:8px 0';
      if(type==='textarea')input.rows=key==='mapping'?5:3;
      else input.type=type||'text';
      if(type!=='checkbox')input.style.cssText='width:100%;box-sizing:border-box;padding:6px;border:1px solid #bbcede;border-radius:6px;font:14px/1.5 monospace';
      line.append(input);form.append(line);
    }
    fields.sample.value=current?.title()||'【节奏光剑】示例 95.5% FC [!bsr abc]';
    let version=0;
    function reset(){version++;actions.replaceChildren();report.replaceChildren();message.textContent='先预览再保存。仅保存词库不会改动已打开的草稿。';}
    function load(){
      const rule=library[Number(picker.value)]||TAG_EXAMPLE;
      for(const key of Object.keys(rule))if(fields[key])fields[key][key==='enabled'?'checked':'value']=rule[key];
      reset();
    }
    picker.onchange=load;form.oninput=reset;
    async function preview(batch,remove=false){
      reset();const token=version,index=Number(picker.value);
      try{
        const next=library.slice(),rule={name:fields.name.value.trim(),enabled:fields.enabled.checked,priority:fields.priority.valueAsNumber,flags:fields.flags.value.trim(),pattern:fields.pattern.value,mapping:fields.mapping.value};
        if(remove){assert(index>=0,'请选择已有模板');next.splice(index,1);}
        else{
          assert(rule.name&&Number.isFinite(rule.priority)&&!library.some((r,i)=>i!==index&&r.name===rule.name),'请填写不重复的名称和有效优先级');
          next[index<0?next.length:index]=rule;
        }
        const targets=batch?peers:[current].filter(Boolean);
        const titles=batch?targets.map(p=>p.title()):[fields.sample.value.trim()];
        assert(titles.length&&titles.every(Boolean),'请先输入标题');
        message.textContent='正在试匹配…';
        const trial=remove||!rule.enabled?[]:await runTagWorker(rule,titles);
        const {hits,errors}=await matchTagLibrary(next,titles);
        if(version!==token||!dialog.open)return;
        let over=0;
        titles.forEach((title,i)=>{
          const item=el('section',undefined,'tag-comparison'),p=targets[i]||current;
          item.append(el('strong',title),el('div','本模板试算 · '+(remove?'删除':!rule.enabled?'停用':trial[i]?.join(' / ')||'未命中')));
          const before=p?.values()||[],after=p?.preview(title,hits[i][0])||[];
          item.append(el('div','当前建议已选 · '+(before.join(' / ')||'无')),el('div','应用后已选 · '+(after.join(' / ')||'无')));
          for(const h of hits[i]){
            const bad=h.values.filter(v=>v.length>20||v.includes(','));
            if(bad.length)over++;
            item.append(el('div',h.name+' · '+h.values.join(' / ')+(bad.length?' ⚠ 请缩写或拆分（单项 1–20 字，不含英文逗号）':'')));
          }
          report.append(item);
        });
        const count=hits.filter(h=>h.length).length;
        message.textContent='启用规则命中 '+count+'，未命中 '+(titles.length-count)+'，冲突 '+hits.filter(h=>h.length>1).length+'，超限 '+over+'。'+errors.join(' · ');
        const save=apply=>{
          if(token!==version)return;
          if(JSON.stringify(tagRules(uid))!==JSON.stringify(library)){reset();message.textContent='词库已变化，请重新打开';return;}
          GM_setValue(templateKey(uid),next);
          dialog.close();dialog.remove();
          if(apply)targets.forEach(p=>p.apply());
        };
        button(remove?'确认删除':'仅保存词库',()=>save(false),actions);
        if(!remove&&!errors.length&&targets.length&&(batch||titles[0]===current.title()))button(batch?'保存并应用到预览的草稿':'保存并应用到本条',()=>save(true),actions);
      }catch(e){if(token===version)message.textContent=e.message;}
    }
    button('试匹配',()=>preview(false),form);
    button('批量预览',()=>preview(true),form);
    button('预览删除',()=>preview(true,true),form);
    button('取消',()=>dialog.close(),form);
    load();dialog.showModal();
  }
  function helpIcon(text){
    const icon=el('span','?','help-icon');icon.tabIndex=0;icon.setAttribute('aria-label',text);
    const tip=el('span',text);tip.setAttribute('role','tooltip');tip.hidden=true;
    tip.style.cssText='position:fixed;z-index:2147483647;white-space:pre-line;box-sizing:border-box;width:min(360px,90vw);padding:9px 12px;background:#20394e;color:white;border-radius:8px;font:12px/1.55 system-ui;pointer-events:none;text-align:left';
    icon.append(tip);
    icon.onmouseenter=icon.onfocus=()=>{
      const b=icon.getBoundingClientRect();tip.hidden=false;
      tip.style.left=Math.max(6,Math.min(b.left,innerWidth-tip.offsetWidth-8))+'px';
      tip.style.top=(b.bottom+tip.offsetHeight+10<innerHeight?b.bottom+5:Math.max(5,b.top-tip.offsetHeight-5))+'px';
    };
    icon.onmouseleave=icon.onblur=()=>tip.hidden=true;
    icon.style.cssText='display:inline-grid;place-items:center;flex:none;width:16px;height:16px;border:1px solid #94adbf;border-radius:50%;color:#426886;cursor:help;font:600 11px system-ui';
    return icon;
  }
  function tagChooser(parent,source,onChange){
    const manual=Array.isArray(source.initial);
    const selectionPrefix='tag-selection-v1-'+source.uid+'-';
    const box=el('div',undefined,'tag-suggestions'),heading=el('strong','自动生成的标签'),hint=el('small',' 点击标签保留或丢弃；右侧画笔可修改、拆分。'),list=el('div',undefined,'tag-list'),notice=el('p','','tag-notice'),style=el('style');let rows=[],disabled=false,editing=null,mode='rename',nextId=0;
    hint.textContent='词典记住画笔编辑和单个标签的选中状态。框内两侧可同时保留，全部保留或丢弃只影响本次草稿。';
    style.textContent=TAG_CSS+'.tag-comparison{flex:1 1 100%;min-width:0;border:1px solid #b7cfe3;border-radius:10px;background:#fff;padding:10px 12px}.tag-comparison h4{font-size:13px;margin:0 0 8px;color:#345973}.tag-variant{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.tag-variant+.tag-variant{margin-top:8px;padding-top:8px;border-top:1px dashed #cbd8e3}.tag-variant small{color:#536a7d}.tag-source{font-size:10px;padding-left:5px}';
    notice.setAttribute('role','status');box.append(style,heading,hint,list,notice);box.setAttribute('aria-label','标签建议 · '+source.label);
    if(manual){
      box.classList.add('tag-manual');
      heading.textContent=source.heading;
      box.setAttribute('aria-label',source.heading+' · '+source.label);
      hint.textContent=source.hint||'点击标签切换选择，右侧画笔可改名或拆分。';
    }
    const editor=el('dialog',undefined,'tag-editor'),editorTitle=el('h3','编辑标签'),options=el('div',undefined,'tag-edit-options'),label=el('label'),input=el('textarea'),help=el('p','','tag-edit-hint'),error=el('p','','tag-edit-error'),actions=el('div',undefined,'tag-edit-actions');
    editor.setAttribute('aria-label','编辑标签 · '+source.label);error.setAttribute('role','alert');label.append(el('span','标签文字'),input);editor.append(editorTitle,options,label,help,error,actions);box.append(editor);
    const selectedValues=data=>{
      const byKey=new Map();
      for(const row of data)if(row.selected&&!byKey.has(tagKey(row.value)))byKey.set(tagKey(row.value),row.value);
      if(manual){
        const values=uniqueTags(data.filter(r=>r.selected).map(r=>r.value));
        assert(source.rule||values.length<=Math.max(10,source.initial.length),'最多保留10个标签');
        return values;
      }
      const tags=approvedVideoTags([...byKey.values()]);
      const existing=(source.existing?.()||[]).map(v=>v.trim()).filter(Boolean);
      assert(!tags.length||new Set([...existing,...tags].map(tagKey)).size<=10,'已有标签和选中标签合计最多10个');
      return tags;
    };
    const closeEditor=(focus=true)=>{const id=editing?.id;editing=null;if(editor.open)editor.close();if(focus)list.querySelector(`[data-tag-id="${id}"] .tag-edit`)?.focus();};
    const chooseMode=value=>{mode=value;rename.setAttribute('aria-pressed',String(mode==='rename'));split.setAttribute('aria-pressed',String(mode==='split'));input.rows=mode==='split'?3:1;input.setAttribute('aria-label',mode==='split'?'拆分后的标签':'修改标签名称');help.textContent=mode==='split'?'每行一个标签，也可用中英文逗号、顿号或分号分隔；标签内的空格会保留。':'输入新的标签名称，最多20个字符。';error.textContent='';save.textContent=mode==='split'?'确认拆分':'保存修改';};
    const rename=button('修改',()=>chooseMode('rename'),options),split=button('拆分',()=>chooseMode('split'),options);
    button('保存为模板',()=>{closeEditor(false);templateDialog(box,source.uid);},options);
    button('取消',()=>closeEditor(),actions);
    const save=button('保存修改',()=>{
      if(disabled||!editing)return;
      try{
        const values=approvedVideoTags(mode==='split'?input.value.split(/[\r\n,，、;；]+/u).map(v=>v.trim()).filter(Boolean):[input.value]);
        assert(mode!=='split'||values.length>=2,'拆分后至少需要两个不同的标签');
        const proposed=rows.flatMap(r=>r.id===editing.id?values.map(value=>({...r,id:++nextId,value,invalid:false,reason:'手动编辑'})):r),merged=[],seen=new Map();
        for(const row of proposed){const key=JSON.stringify([row.group,row.side,tagKey(row.value)]),old=seen.get(key);if(old)old.selected||=row.selected;else{const fresh={...row};seen.set(key,fresh);merged.push(fresh);}}
        selectedValues(merged);
        GM_setValue('tag-dictionary-v1-'+source.uid+'-'+tagKey(editing.value),values);
        rows=merged;closeEditor(false);paint();onChange();list.querySelector('.tag-toggle')?.focus();
      }catch(e){error.textContent=e.message;}
    },actions);save.className='tag-save';
    input.oninput=()=>error.textContent='';input.onkeydown=e=>{if(e.key==='Enter'&&(mode==='rename'||e.ctrlKey||e.metaKey)){e.preventDefault();save.click();}};
    editor.oncancel=e=>{e.preventDefault();e.stopPropagation();closeEditor();};
    function openEditor(row){if(disabled)return;editing=row;input.value=row.value;editorTitle.textContent='编辑标签：'+row.value;chooseMode('rename');editor.showModal();input.focus();input.select();}
    function paint(){
      list.replaceChildren();notice.textContent='';const groups=new Map();
      for(const [index,row]of rows.entries()){
        let container=list;
        if(row.group){
          let sides=groups.get(row.group);
          if(!sides){
            const frame=el('section',undefined,'tag-comparison');
            frame.setAttribute('aria-label',row.kind+' · '+row.group);frame.append(el('h4',row.kind));
            sides={};groups.set(row.group,sides);
            for(const [side,label] of [['dictionary',row.kind.startsWith('模板 · ')?'模板标签':'词典标签'],['default','默认分词标签']]){
              const line=el('div',undefined,'tag-variant');line.dataset.side=side;line.append(el('small',label));
              if(!rows.some(r=>r.group===row.group&&r.side===side))line.append(el('small','已包含在现有标签中'));
              frame.append(line);sides[side]=line;
            }
            list.append(frame);
          }
          container=sides[row.side];
        }
        const chip=el('span',undefined,'tag-chip'),toggle=button(row.value,()=>{
          if(disabled)return;
          try{
            const selected=!row.selected;
            selectedValues(rows.map(r=>r===row?{...r,selected}:r));
            if(!source.rule)GM_setValue(selectionPrefix+tagKey(row.value),selected);
            row.selected=selected;if(selected)discarded=false;
            chip.dataset.selected=String(selected);
            toggle.setAttribute('aria-pressed',String(selected));
            notice.textContent='';onChange();
          }catch(e){notice.textContent=e.message;}
        },chip,'tag-toggle'),edit=button('',()=>openEditor(row),chip,'tag-edit');
        if(row.invalid)chip.append(el('small','请修改或拆分 · 单标签 1–20 字，不含英文逗号'));
        chip.dataset.tagId=String(row.id);chip.dataset.tone=String(index%5);chip.dataset.selected=String(row.selected);chip.title=row.reason;
        if(row.reason==='词典'&&!row.group)toggle.append(el('span','词典','tag-source'));
        toggle.setAttribute('aria-label','保留标签 '+row.value+(row.reason==='词典'?'（来自词典）':'')+' · '+source.label);toggle.setAttribute('aria-pressed',String(row.selected));toggle.disabled=edit.disabled=disabled;
        edit.title='修改或拆分标签';edit.setAttribute('aria-label','编辑标签 '+row.value+' · '+source.label);edit.setAttribute('aria-haspopup','dialog');
        const icon=document.createElementNS('http://www.w3.org/2000/svg','svg'),path=document.createElementNS(icon.namespaceURI,'path');icon.setAttribute('viewBox','0 0 24 24');icon.setAttribute('aria-hidden','true');path.setAttribute('d','m16 3 5 5-12 12-6 1 1-6ZM14 5l5 5');path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.8');path.setAttribute('stroke-linejoin','round');icon.append(path);edit.append(icon);container.append(chip);
      }if(!rows.length&&!manual)list.append(el('small','没有新的标签建议。'));
    }
    let generatedTitle,discarded=false,revision=0,pending=false;
    const excluded=new Set();
    const templateInfo=el('div',undefined,'template-info');
    function buildRows(title,hit){
      const pinned=rows.filter(r=>r.reason==='手动添加'||r.reason==='手动编辑').map(r=>({...r,group:undefined,side:undefined}));
      const keep=new Set(pinned.map(r=>tagKey(r.value)));
      const reserved=new Set((source.reserved?.()||[]).map(tagKey));
      const existing=[...(source.existing?.()||[]),...pinned.filter(r=>r.selected).map(r=>r.value)];
      const dictionary=savedTagEdits(source.uid),preference=key=>reserved.has(key)?false:GM_getValue(selectionPrefix+key,null);
      const defaults=suggestVideoTags({title,existing,dictionary:hit?[]:dictionary,preference});
      const suggestions=hit?templateSuggestions(hit,defaults,dictionary,existing,preference):defaults;
      const fresh=suggestions.filter(row=>!excluded.has(tagKey(row.value))&&!reserved.has(tagKey(row.value))&&!keep.has(tagKey(row.value)));
      return [...pinned,...fresh.map(r=>({...r,id:++nextId,selected:!discarded&&(r.selected??true)}))];
    }
    function generate(){
      excluded.clear();
      const token=++revision,title=generatedTitle=source.title().trim(),rules=tagRules(source.uid);
      templateInfo.replaceChildren();
      pending=rules.some(r=>r.enabled);
      if(!pending)return buildRows(title);
      templateInfo.textContent='正在匹配标签模板…';
      scheduleTemplates(source.uid,rules,title,(hits,errors)=>{
        if(revision!==token)return;
        pending=false;templateInfo.replaceChildren();
        if(disabled||!box.isConnected||title!==source.title().trim())return;
        if(errors.length)templateInfo.append(el('p',errors.join(' · ')));
        if(hits.length){
          templateInfo.append(el('div',(hits.length>1?'多条模板命中，已按优先级选择第一条 · ':'模板原文 · ')+title));
          const choose=hit=>{
            if(disabled)return;
            rows=buildRows(title,hit);paint();onChange();
            for(const b of templateInfo.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.rule===(hit?.name||'')));
          };
          if(hits.length>1)for(const h of hits)button(h.name+' · '+h.values.join(' / '),()=>choose(h),templateInfo).dataset.rule=h.name;
          button('仅用默认分词',()=>choose(null),templateInfo).dataset.rule='';
          choose(hits[0]);
        }else{
          templateInfo.append(el('small','未命中，使用默认分词'));
          rows=buildRows(title);paint();onChange();
        }
      });
      return rows;
    }
    function refreshTitle(){
      if(manual||source.explicit||generatedTitle===source.title().trim())return;
      rows=generate();paint();
    }
    const regenerate=()=>{closeEditor(false);discarded=false;rows=generate();paint();onChange();};
    const retain=()=>{try{selectedValues(rows.map(r=>({...r,selected:true})));discarded=false;rows.forEach(r=>r.selected=true);paint();onChange();}catch(e){notice.textContent=e.message;}};
    const discard=()=>{discarded=true;rows.forEach(r=>r.selected=false);paint();onChange();};
    function replace(values,selected=true){
      rows=uniqueTags(values).map(value=>({id:++nextId,value,selected,reason:source.heading}));
      paint();
    }
    function add(values){
      try{
        const proposed=rows.map(row=>({...row}));
        for(const value of approvedVideoTags(values)){
          const found=proposed.find(row=>tagKey(row.value)===tagKey(value));
          if(found){found.selected=true;found.reason='手动添加';}
          else proposed.push({id:++nextId,value,selected:true,reason:'手动添加'});
        }
        selectedValues(proposed);
        rows=proposed;paint();onChange();return true;
      }catch(e){notice.textContent=e.message;return false;}
    }
    function exclude(values){
      const keys=new Set(values.map(tagKey));
      for(const key of keys)excluded.add(key);
      rows=rows.filter(row=>!keys.has(tagKey(row.value)));
      paint();
    }
    if(manual)replace(source.initial,source.checked!==false);
    else{
      box.insertBefore(templateInfo,list);
      templateBoxes.set(box,{title:()=>source.title().trim(),available:()=>!disabled,values:()=>selectedValues(rows),preview:(title,hit)=>selectedValues(buildRows(title,hit)),apply:()=>{rows=generate();paint();onChange();}});
      button('正则模板词库',()=>templateDialog(box,source.uid),box);
      if(source.explicit&&!source.saved){generatedTitle=source.title().trim();rows=source.explicit.map(value=>({id:++nextId,value,selected:true,reason:'手动添加'}));}else if(!source.saved)rows=generate();else{generatedTitle=source.title().trim();rows=source.saved.rows;discarded=source.saved.discarded;nextId=Math.max(nextId,...rows.map(r=>r.id));}paint();button('重新生成标签',regenerate,box);}
    if(!source.hideAdd){
      const line=el('div'),field=el('input');
      line.style.cssText='display:flex;align-items:center;gap:6px;flex-wrap:wrap';
      field.style.cssText='flex:1 1 140px;min-width:0';
      field.placeholder='输入标签，多个用逗号分隔';
      field.setAttribute('aria-label','添加标签 · '+(source.heading||source.label));
      const commit=()=>{
        const values=field.value.split(/[,，、;；\n]+/u).map(v=>v.trim()).filter(Boolean);
        if(values.length&&add(values))field.value='';
      };
      field.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();commit();}};
      line.append(field);button('添加标签',commit,line);box.append(line);
    }
    button('全部保留',retain,box);button('全部丢弃',discard,box);parent.append(box);
    return {pending:()=>pending,snapshot:()=>structuredClone({rows,discarded}),values:()=>{assert(!pending,'请等待标签模板匹配完成');return selectedValues(rows);},all:()=>rows.map(r=>r.value),replace,add,exclude,
      disable:value=>{disabled=value;if(value)closeEditor(false);for(const n of box.querySelectorAll('button,input,textarea,select'))n.disabled=value;},refreshTitle,regenerate,retain,discard,box};
  }
  let editLayer=null;
  function openManuscriptEditor(infos){
    if(active||editLayer?.isConnected||collectionLayer?.isConnected)return;
    const layer=el('div'),shadow=layer.attachShadow({mode:'open'}),dialog=el('dialog'),style=el('style');editLayer=layer;
    style.textContent=`dialog{box-sizing:border-box;width:min(900px,94vw);max-height:90vh;border:1px solid #ccdbe7;border-radius:12px;padding:22px;color:#243b50;font:14px/1.6 system-ui;background:#fff}dialog::backdrop{background:#10243d70}h2{margin-top:0}button,input,textarea,select{font:inherit}button{cursor:pointer;padding:6px 12px;margin:4px;border:1px solid #b9cedb;border-radius:6px;background:#f4f9fc;color:#176589}button:disabled{opacity:.5;cursor:default}input:not([type=checkbox]),textarea{box-sizing:border-box;width:100%;padding:7px;border:1px solid #bdcdd9;border-radius:5px}textarea{min-height:70px}label{display:block;margin:8px 0}fieldset{margin:12px 0;border:1px solid #d5e1ea;border-radius:7px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f2f6f9;padding:12px}.status{color:#9c4d12}.actions{position:sticky;bottom:0;background:white;padding:8px 0}.candidates label{display:inline-flex;gap:5px;margin-right:12px}.candidates input[type=text]{width:150px}.hint{color:#586d7d;font-size:12px}`;
    style.textContent+=EDIT_DIFF_CSS+'.edit-cover{max-width:240px;max-height:140px;object-fit:contain;display:block;border-radius:6px}.cover-compare{display:flex;gap:12px;flex-wrap:wrap}';
    const heading=el('h2',infos.length===1?'继续编辑稿件':'历史投稿批量编辑'),hint=el('p',infos.length===1?'打开后自动读取最新稿件，修改对照表会自动更新。保存可能触发重新审核；“已投稿”不代表审核通过。':'先选择稿件并读取最新信息，修改对照表会自动更新。保存可能触发重新审核；“已投稿”不代表审核通过。'),content=el('div'),notice=el('p','','status'),actions=el('div',undefined,'actions');notice.setAttribute('role','status');
    dialog.append(heading,hint,content,notice,actions);shadow.append(style,dialog);document.body.append(layer);dialog.showModal();
    let busy=false,preview=null,session=null,entries=[],previewBox=null;const objectURLs=new Set(),issuedChoices=new Set();
    const close=()=>{if(busy){manuscriptEditor.stop();notice.textContent='已停止后续任务，请等当前请求结束后关闭。';return;}clearPreview();for(const url of objectURLs)URL.revokeObjectURL(url);for(const id of issuedChoices)manuscriptEditor.coverChoices.delete(id);layer.remove();editLayer=null;renderBusy();};
    dialog.oncancel=e=>{e.preventDefault();close();};button('关闭',close,actions);
    const stop=button('停止后续',()=>{manuscriptEditor.stop();notice.textContent='已请求停止，当前请求无法撤销。';},actions);stop.disabled=true;
    const setBusy=value=>{busy=value;active=value;renderBusy();for(const n of content.querySelectorAll('button,input,textarea,select'))n.disabled=value||n.dataset.unavailable==='true';stop.disabled=!value;save.disabled=value||!preview;check.disabled=value||!preview;};
    let refreshQueued=false;
    function clearPreview(){
      if(preview)manuscriptEditor.plans.delete(preview.token);
      preview=null;
      save.disabled=check.disabled=true;
    }
    function invalidate(){
      if(!previewBox||!layer.isConnected)return;
      clearPreview();
      if(refreshQueued)return;
      refreshQueued=true;
      queueMicrotask(()=>{
        refreshQueued=false;
        if(layer.isConnected)refreshPreview();
      });
    }
    async function work(fn){if(busy)return;setBusy(true);try{await fn();}catch(error){notice.textContent=error.message;}finally{setBusy(false);}}
    function field(parent,title,value='',multiline=false){const label=el('label',title),input=el(multiline?'textarea':'input');input.value=value;input.setAttribute('aria-label',title);input.oninput=invalidate;label.append(input);parent.append(label);return input;}
    const save=button('确认保存预览中的修改',()=>work(async()=>{
      const current=preview;if(!current)return;
      const results=await manuscriptEditor.execute(current.token,{confirmed:true,progress:job=>showResult(job)});
      notice.textContent=results.length&&results.every(j=>['verified','accepted'].includes(j.state))?'提交成功':'已处理 '+results.length+' 项，请查看各稿件结果。';
    }),actions);save.disabled=true;
    const check=button('只核对保存结果',()=>work(async()=>{await manuscriptEditor.execute(preview.token,{checkOnly:true,progress:showResult});notice.textContent='核对完成；未确认结果的稿件不会重发。';}),actions);check.disabled=true;
    function showResult(job){const entry=entries.find(e=>e.aid===job.aid);if(!entry)return;
      const success=['verified','accepted'].includes(job.state);
      entry.result.textContent=(EDIT_LABEL[job.state]||job.state)+(!success&&job.message?' · '+job.message:'');
      entry.result.style.color=success?'#087953':'';
      if(success||job.archiveStatus)entry.audit.textContent='审核状态 · '+(job.archiveStatus||'待刷新');
    }
    function renderEditor(){
      content.replaceChildren();entries=[];notice.textContent='已读取最新稿件并生成标签建议。点击标签可切换保留状态。随机封面先预览，确认保存时才上传。';
      if(session.items.length>1){
        button('全部重新生成标签',()=>entries.forEach(e=>e.tagsUI.regenerate()),content);button('丢弃全部标签建议',()=>entries.forEach(e=>e.tagsUI.discard()),content);
        const bulk=el('fieldset');bulk.append(el('legend','批量规则（先应用到下方草稿）'));
        const find=field(bulk,'标题查找文字'),replace=field(bulk,'替换为'),prefix=field(bulk,'标题前缀'),suffix=field(bulk,'标题后缀'),desc=field(bulk,'批量简介', '',true),mode=el('select');mode.setAttribute('aria-label','批量简介操作');
        const rule={uid:session.uid,label:'批量规则',rule:true};
        const add=tagChooser(bulk,{...rule,heading:'追加标签',initial:[]},invalidate);
        const remove=tagChooser(bulk,{...rule,heading:'移除标签',initial:session.items.flatMap(item=>item.data.archive.tag.split(',')),checked:false,hint:'选中要从所选稿件中移除的标签，再应用规则。'},invalidate);
        for(const [value,text]of [['keep','保留简介'],['append','追加简介'],['replace','替换简介']]){const option=el('option',text);option.value=value;mode.append(option);}mode.onchange=invalidate;bulk.append(mode);
        button('应用规则到草稿',()=>{try{
          // Always derive from the fetched base: clicking twice cannot double-append.
          const drafts=session.items.map(item=>editTarget(item.data,{find:find.value,replace:replace.value,prefix:prefix.value,suffix:suffix.value,addTags:add.values(),removeTags:remove.values(),descMode:mode.value,desc:desc.value}));
          entries.forEach((entry,i)=>{entry.title.value=drafts[i].title;entry.tags.replace(drafts[i].tag.split(','));entry.tagsUI.refreshTitle();entry.tagsUI.exclude([...entry.tags.all(),...remove.values()]);entry.desc.value=drafts[i].desc;entry.candidates.replaceChildren();});invalidate();
        }catch(error){notice.textContent=error.message;}},bulk);content.append(bulk);
      }
      for(const item of session.items){
        const box=el('fieldset');box.append(el('legend','av'+item.aid));const title=field(box,'标题 · av'+item.aid,item.data.archive.title),desc=field(box,'视频简介 · av'+item.aid,item.data.archive.desc,true),candidates=el('div',undefined,'candidates'),result=el('p','','status');
        result.setAttribute('role','status');
        const source={uid:session.uid,label:'av'+item.aid};
        const tags=tagChooser(box,{...source,heading:'稿件标签',initial:item.data.archive.tag.split(','),
          hint:'原有标签默认保留。点击取消后，确认保存时会移除该标签。'},()=>{
          entry.tagsUI.exclude(tags.all());
          invalidate();
        });
        button('识别标题括号标签',()=>{
          candidates.replaceChildren();
          const values=bracketTags(title.value);
          if(!values.length){candidates.append(el('span','没有有效的括号候选'));return;}
          const choices=tagChooser(candidates,{...source,heading:'标题括号标签',initial:values,checked:false,hideAdd:true},()=>{});
          button('追加已勾选候选到草稿',()=>tags.add(choices.values()),candidates);
        },box);
        const audit=el('span','审核状态 · '+archiveStatus(item.data.archive),'hint');
        const entry={aid:item.aid,title,tags,desc,candidates,result,audit,coverChoice:null,coverReady:true};
        entry.tagsUI=tagChooser(box,{...source,title:()=>title.value,existing:tags.values,reserved:tags.all,hideAdd:true},invalidate);
        title.oninput=event=>{
          candidates.replaceChildren();
          if(!event.isComposing)entry.tagsUI.refreshTitle();
          invalidate();
        };
        title.oncompositionend=()=>{entry.tagsUI.refreshTitle();invalidate();};
        const coverBox=el('div'),image=el('img'),coverNote=el('p','当前封面；随机预览不会上传。','hint');image.className='edit-cover';image.alt='封面预览 · av'+item.aid;image.referrerPolicy='no-referrer';image.src=coverURL(item.data.archive.cover);coverBox.append(image,coverNote);
        button('随机更新封面',()=>work(async()=>{
          const choice=await manuscriptEditor.randomCover(session,item.aid,entry.coverChoice);issuedChoices.add(choice.id);
          const url=URL.createObjectURL(choice.blob);objectURLs.add(url);entry.coverChoice={...choice,url};entry.coverReady=false;coverNote.textContent=choice.label;
          invalidate();
          image.onload=()=>{entry.coverReady=true;invalidate();};image.onerror=()=>{entry.coverReady=false;coverNote.textContent='所选封面预览失败，请重新随机或保留当前封面。';invalidate();};image.src=url;
        }),coverBox);
        button('保留当前封面',()=>{entry.coverChoice=null;entry.coverReady=true;image.onload=image.onerror=null;image.src=coverURL(item.data.archive.cover);coverNote.textContent='保留当前封面';invalidate();},coverBox);
        box.append(candidates,coverBox,el('p','分区、全部分P等设置保留。富文本简介请使用创作中心编辑。','hint'),result,audit);
        button('刷新审核状态',()=>work(async()=>{
          audit.textContent='正在读取审核状态…';
          try{const data=await manuscriptEditor.read({aid:item.aid},session.uid);audit.textContent='审核状态 · '+archiveStatus(data.archive);}
          catch(error){audit.textContent='审核状态读取失败 · '+error.message;}
        }),box);
        link('打开创作中心','https://member.bilibili.com/platform/upload-manager/article',box);content.append(box);entries.push(entry);
      }
      previewBox=el('div');content.append(previewBox);
      invalidate();
    }
    function refreshPreview(){
      try{
        assert(entries.every(e=>!e.coverChoice||e.coverReady),'请等待所选封面预览成功，或保留当前封面');
        const operations=Object.fromEntries(entries.map(e=>[e.aid,{title:e.title.value,tags:uniqueTags([...e.tags.values(),...e.tagsUI.values()]),descMode:'replace',desc:e.desc.value,...(e.coverChoice?{coverChoiceId:e.coverChoice.id}:{})}]));preview=manuscriptEditor.preview(session,operations);previewBox.replaceChildren();
        for(const item of preview.items)renderManuscriptDiff(previewBox,item,entries.find(e=>e.aid===item.aid).coverChoice);
        save.disabled=check.disabled=busy;
        notice.textContent='预览随草稿自动更新。请核对上方变更后确认保存。';
      }catch(error){
        clearPreview();previewBox.replaceChildren();notice.textContent=error.message;
      }
    }
    const choices=[];
    for(const info of infos){const label=el('label'),input=el('input');input.type='checkbox';let valid=true;try{manuscriptIdentity(info);}catch(_){valid=false;}input.checked=valid&&infos.length===1;input.disabled=!valid;input.dataset.unavailable=String(!valid);label.append(input,document.createTextNode(info.title+' · '+info.state+(valid?'':' · 等待稿件ID，不能编辑')));content.append(label);choices.push({info,input,valid});}
    const loadSelected=()=>work(async()=>{const selected=choices.filter(c=>c.valid&&c.input.checked).map(c=>c.info);assert(selected.length,'请先选择稿件');notice.textContent='正在读取最新稿件信息…';session=await manuscriptEditor.prepare(selected);renderEditor();});
    button('读取所选稿件',loadSelected,content);
    if(infos.length>1){button('全选稿件',()=>{for(const c of choices)if(c.valid)c.input.checked=true;},content);button('清空稿件选择',()=>choices.forEach(c=>c.input.checked=false),content);button('读取所选并批量生成标签',loadSelected,content);}
    renderBusy();
    if(infos.length===1&&choices[0].valid)void loadSelected();
  }
  const collectionManager=new CollectionManager(engine);
  let collectionLayer=null,cancelCollection=null;
  function openCollectionManager(){
    if(active||collectionLayer?.isConnected||editLayer?.isConnected||reviewLayer?.isConnected||timingLayer?.isConnected)return;
    const layer=el('div'),shadow=layer.attachShadow({mode:'open'}),dialog=el('dialog'),style=el('style');collectionLayer=layer;
    style.textContent=`dialog{box-sizing:border-box;width:min(940px,94vw);max-height:90vh;border:1px solid #c9dbe7;border-radius:12px;padding:20px;font:14px/1.6 system-ui;color:#243b50;background:white}dialog::backdrop{background:#10243d70}h2{margin-top:0}button,input,textarea,select{font:inherit}button{padding:6px 12px;margin:4px;border:1px solid #b9cedb;border-radius:6px;cursor:pointer;background:#f4f9fc;color:#176589}button:disabled{opacity:.5;cursor:default}fieldset{min-width:0;border:1px solid #d5e1ea;border-radius:8px;margin:12px 0}label{display:block;margin:7px 0}input:not([type=checkbox]),select,textarea{box-sizing:border-box;max-width:100%;width:100%;padding:6px;border:1px solid #bdcdd9;border-radius:5px}textarea{min-height:65px}small,.hint{color:#586d7d}.status{color:#9c4d12;overflow-wrap:anywhere}.actions{position:sticky;bottom:0;background:white;padding:8px 0}.collection-group{--group-bg:#f2f6fd;--group-border:#ccd9ed;background:var(--group-bg);border-color:var(--group-border);padding:10px 14px}.collection-group[data-tone="1"]{--group-bg:#eff8f3;--group-border:#c7dfd1}.collection-group[data-tone="2"]{--group-bg:#fdf5ec;--group-border:#ead7c1}.collection-group[data-tone="3"]{--group-bg:#f7f2fb;--group-border:#ddd0eb}.collection-group[data-selected="true"]{box-shadow:0 0 0 1px #537c98}.collection-group legend{max-width:100%;box-sizing:border-box;padding:0 6px}.group-header{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.group-header label{flex:1 1 140px;min-width:0;overflow-wrap:anywhere}.group-summary{background:var(--group-border);color:#243b50;border-radius:12px;padding:2px 8px;font-size:12px}.group-toggle{flex-shrink:0}.group-details{background:#ffffffc9;border-radius:6px;padding:8px 12px}.group-details[hidden]{display:none}.group-videos{max-height:240px;overflow:auto}.group-videos label{overflow-wrap:anywhere}.cover{max-width:200px;max-height:115px;object-fit:contain}h3{margin:0;overflow-wrap:anywhere}button:focus-visible{outline:3px solid #1675a5;outline-offset:2px}.collection-review{padding:0;overflow:hidden}.collection-review[open]{display:flex;flex-direction:column}.review-header{padding:18px 20px 10px;border-bottom:1px solid #d5e1ea}.review-header h2{margin:0}.review-header p{margin:6px 0}.review-body{overflow:auto;overscroll-behavior:contain;padding:4px 20px 16px;min-height:0}.review-footer{padding:10px 16px;border-top:1px solid #d5e1ea;background:white;display:flex;flex-wrap:wrap;align-items:center;gap:4px}.review-card{margin:14px 0;border:1px solid #c9dbe7;border-radius:9px;overflow:hidden}.review-target{padding:12px;background:#eff5fa}.review-target p{margin:4px 0;white-space:pre-wrap;overflow-wrap:anywhere}.review-videos{list-style:none;padding:0;margin:0}.review-video{display:flex;align-items:flex-start;gap:12px;padding:12px;border-top:1px solid #dce5ed}.review-video-info{flex:1;min-width:0;overflow-wrap:anywhere}.review-video-info p{margin:4px 0;font-size:12px}.job-badge{display:inline-flex;align-items:center;gap:5px;flex-shrink:0;padding:3px 8px;border-radius:12px;font-size:12px;background:#edf2f7;color:#354d63}.job-badge[hidden]{display:none}.job-badge[data-state=done]{background:#e2f3e9;color:#20513a}.job-badge[data-state=submitting],.job-badge[data-state=checking]{background:#e4effb;color:#254f80}.job-badge[data-state=failed],.job-badge[data-state=unknown]{background:#fff0df;color:#79430d}.review-summary{font-weight:600}.review-message:empty{display:none}@media(max-width:560px){.review-header{padding:14px 12px 8px}.review-body{padding:0 10px 12px}.review-video{flex-direction:column;gap:6px}.review-footer{padding:8px}.review-footer button{flex:1 1 125px}}`;
    const notice=el('p','正在读取全部云端回放投稿与已有合集…','status'),summary=el('p'),controls=el('div'),content=el('div'),actions=el('div',undefined,'actions');notice.setAttribute('role','status');
    const checkLabel=el('label'),checkVideos=el('input');checkVideos.type='checkbox';checkVideos.checked=false;checkVideos.setAttribute('aria-label','确认前逐视频详情检查（可选）');checkLabel.append(checkVideos,document.createTextNode(' 确认前逐视频详情检查（可选，默认关闭）'));
    const checkHint=el('p','关闭时跳过逐视频 view，用投稿列表封面直接创建合集；导入前仍需逐份读取基础分P信息取得必填CID。开启后额外核对归属、审核状态、单P、标题、CID和封面。两种模式均在批次开始时读取完整合集成员，全部添加完成后统一核对，中途不反复读取章节；异常则停止后续添加并核对已发送项。执行期间请勿用其他工具编辑合集。','hint');
    const managerTitle=el('h2','投稿合集管理');managerTitle.id='collection-manager-title';dialog.setAttribute('aria-labelledby',managerTitle.id);
    dialog.append(managerTitle,el('p','只处理本工具的云端回放投稿。选择分组后打开独立的变更预览，确认后才会创建合集或添加视频。不会移动、删除已有合集成员。'),checkLabel,checkHint,summary,controls,content,notice,actions);shadow.append(style,dialog);document.body.append(layer);dialog.showModal();
    // Keep review separate from the editable draft. Each item owns one stable status row.
    const review=el('dialog',undefined,'collection-review'),reviewHeader=el('div',undefined,'review-header'),reviewTitle=el('h2','Review · 合集变更'),reviewSummary=el('p',undefined,'review-summary'),reviewNotice=el('p',undefined,'status'),reviewBody=el('div',undefined,'review-body'),reviewActions=el('div',undefined,'review-footer');
    reviewTitle.id='collection-review-title';reviewNotice.id='collection-review-notice';review.setAttribute('aria-labelledby',reviewTitle.id);review.setAttribute('aria-describedby',reviewNotice.id);reviewSummary.setAttribute('role','status');reviewSummary.setAttribute('aria-atomic','true');reviewNotice.setAttribute('role','status');reviewBody.setAttribute('aria-label','合集变更明细');reviewBody.tabIndex=0;
    reviewHeader.append(reviewTitle,reviewSummary,reviewNotice);review.append(reviewHeader,reviewBody,reviewActions);shadow.append(review);
    let busy=false,preview=null,session=null,entries=[],rules=[],returnFocus=null;
    const rows=new Map(),cards=new Map();
    const tell=text=>{notice.textContent=text;if(review.open)reviewNotice.textContent=text;};
    const stopWork=()=>{collectionManager.stop();tell('已请求停止；当前请求无法撤销，结束后仍核对已发送项。');};
    const dismissReview=()=>{if(busy){stopWork();return;}review.close();returnFocus?.focus();};
    review.oncancel=e=>{e.preventDefault();dismissReview();};
    const close=()=>{if(busy){stopWork();return;}if(review.open)review.close();dialog.close();layer.remove();collectionLayer=null;cancelCollection=null;renderBusy();queueInline();};cancelCollection=close;dialog.oncancel=e=>{e.preventDefault();if(review.open)dismissReview();else close();};
    button('关闭',close,actions);const stop=button('停止后续',stopWork,actions);stop.disabled=true;
    const back=button('返回编辑',dismissReview,reviewActions),reviewStop=button('停止后续',stopWork,reviewActions);reviewStop.disabled=true;
    function invalidate(){preview=null;if(review.open&&!busy)review.close();reviewBody.replaceChildren();rows.clear();cards.clear();save.disabled=true;reopen.disabled=true;notice.textContent='选择或草稿已变化，请重新生成预览。';}
    function updateDisabled(){for(const entry of entries){const enabled=entry.enabled.checked;for(const node of entry.fields)node.disabled=busy||!enabled;entry.section.disabled=busy||!enabled||!entry.target.value;entry.title.disabled=busy||!enabled||!!entry.target.value;entry.description.disabled=busy||!enabled||!!entry.target.value;}}
    function setBusy(value){busy=value;active=value;for(const node of shadow.querySelectorAll('input,textarea,select,button'))node.disabled=value;stop.disabled=!value;reviewStop.disabled=!value;back.disabled=false;save.disabled=value||!preview;reopen.disabled=value||!cards.size;previewButton.disabled=value||!session;updateDisabled();renderBusy();}
    async function work(fn){if(busy)return;setBusy(true);try{await fn();}catch(error){tell(error.message);}finally{setBusy(false);if(!inRoute())close();}}
    checkVideos.onchange=invalidate;
    function refreshSummary(){const counts={pending:0,submitting:0,checking:0,done:0,failed:0,unknown:0,stopped:0};for(const row of rows.values())counts[collectionJobDisplay(row.job).state]++;reviewSummary.textContent=`${cards.size} 个合集 · ${rows.size} 个视频`+Object.entries({pending:'待处理',submitting:'提交中',checking:'核对中',done:'完成',failed:'失败/冲突',unknown:'结果不明',stopped:'已停止'}).filter(([state])=>counts[state]).map(([state,label])=>` · ${label} ${counts[state]}`).join('');}
    function statusBadge(){const badge=el('span',undefined,'job-badge');return badge;}
    function paintBadge(badge,job){const display=collectionJobDisplay(job),icon=el('span',display.icon);icon.setAttribute('aria-hidden','true');badge.dataset.state=display.state;badge.replaceChildren(icon,document.createTextNode(display.label));}
    function makeCard(key,title,detail){const box=el('section',undefined,'review-card preview'),head=el('div',undefined,'review-target'),badge=statusBadge(),message=el('p',undefined,'review-message'),list=el('ul',undefined,'review-videos');head.append(el('h3',title),el('p',detail),badge,message);badge.hidden=true;box.append(head,list);reviewBody.append(box);const card={key,box,badge,message,list};cards.set(key,card);return card;}
    function makeRow(card,video){const node=el('li',undefined,'review-video'),info=el('div',undefined,'review-video-info'),name=el('strong',video.title||'视频 av'+video.aid),identity=el('p','av'+video.aid),message=el('p',undefined,'review-message'),badge=statusBadge();node.dataset.job='av'+video.aid;node.dataset.state='pending';info.append(name,identity,message);node.append(info,badge);card.list.append(node);const row={node,badge,message,card,job:{aid:video.aid,state:'ready'}};rows.set(video.aid,row);paintBadge(badge,row.job);return row;}
    function show(job){
      let card=cards.get(job.key);const row=job.aid&&rows.get(job.aid);
      if(row)card=row.card;
      if(!card)card=makeCard(job.key||'season:'+job.seasonId,job.title&&!job.aid?job.title:'核对原合集 '+(job.seasonId||''),job.seasonId?'合集 '+job.seasonId+(job.sectionId?' · 章节 '+job.sectionId:''):'创建结果');
      if(job.aid){const target=row||makeRow(card,{aid:job.aid,title:job.title||session?.videos.find(v=>v.aid===job.aid)?.title});target.job={...job};target.node.dataset.state=collectionJobDisplay(job).state;paintBadge(target.badge,job);const planned=preview?.items.find(item=>item.videos.some(v=>v.aid===job.aid));const original=job.seasonId&&planned&&(job.key!==planned.key||planned.seasonId&&planned.seasonId!==job.seasonId||planned.sectionId&&planned.sectionId!==job.sectionId)?`核对原目标：合集 ${job.seasonId} · 章节 ${job.sectionId}。 `:'';target.message.textContent=original+(job.message||'');}
      else{card.badge.hidden=false;paintBadge(card.badge,job);card.message.textContent=(job.seasonId?'合集 ID：'+job.seasonId+'。 ':'')+(job.message||'');if(['failed','rejected','unknown','cancelled'].includes(job.state))for(const target of rows.values())if(target.card===card&&target.job.state==='ready')show({aid:target.job.aid,key:card.key,state:'cancelled',message:'尚未导入：请先处理上方合集状态。'});}
      refreshSummary();
    }
    function openReview(trigger=previewButton){if(!review.open){returnFocus=trigger;review.showModal();back.focus();}refreshSummary();}
    function finishRows(error){for(const row of rows.values()){
      if(row.job.phase==='checking'){show({...row.job,phase:undefined,message:error||row.job.message});}
      else if(row.job.state==='sending'){show({...row.job,phase:undefined,state:'unknown',message:error||'结果未确认，请只核对未完成结果。'});}
      else if(row.job.state==='ready'){show({...row.job,phase:undefined,state:collectionManager.stopped?'cancelled':'ready',message:error||'尚未发送；核对上方结果后可再次确认。'});}
    }}
    const save=button('确认创建并导入 / 追加',()=>work(async()=>{const current=preview;if(!current)return;tell('正在逐条提交，全部添加结束后统一核对。只有回读确认才标记 done，可随时停止后续。');try{await collectionManager.execute(current.token,{confirmed:true,progress:show});finishRows();tell('本次执行已结束。请查看各视频状态：done 已回读确认；已受理或结果不明只会核对，不会重发。返回后重新读取可识别新投稿。');}catch(error){finishRows(error.message);throw error;}}),reviewActions);save.disabled=true;
    const previewButton=button('生成合集变更预览',()=>work(async()=>{
      const choices=entries.filter(e=>e.enabled.checked).map(e=>({seasonId:e.target.value,sectionId:e.section.value,title:e.title.value,description:e.description.value,aids:e.videos.filter(v=>v.input.checked).map(v=>v.video.aid)}));
      invalidate();notice.textContent='正在使用已读取的数据生成合集方案（不发送请求）…';preview=await collectionManager.preview(session,choices,{checkVideos:checkVideos.checked});reviewTitle.textContent='Review · 合集变更';
      for(const item of preview.items){const section=session.collections.find(c=>c.id===item.seasonId)?.sections.find(s=>s.id===item.sectionId);const detail=item.seasonId?`合集 ${item.seasonId} · 章节 ${section?.title||''}（${item.sectionId}）`:'简介：'+(item.description||'（空）')+'\n封面：复用下方第一条稿件的B站封面，不上传图片。';const card=makeCard(item.key,(item.seasonId?'追加到已有合集：':'创建免费合集：')+item.title,detail);for(const video of item.videos)makeRow(card,video);}
      openReview();tell('已在本地生成方案，未发送请求。'+(preview.checkVideos?'逐视频详情检查：开启，确认后限速读取 view。':'逐视频详情检查：关闭，仅在确认后取得必填CID，资格由平台判断。')+' 请核对目标与视频，再确认提交。');
    }),actions);previewButton.disabled=true;
    const reopen=button('查看变更与状态',()=>openReview(reopen),actions);reopen.disabled=true;
    const runCheck=event=>{const trigger=event?.currentTarget||previewButton;return work(async()=>{if(!cards.size){reviewTitle.textContent='核对未完成结果';preview=null;}openReview(trigger);tell('正在只读核对原目标，不会创建合集或再次添加视频。');try{const results=await collectionManager.checkPending(show);tell(results.length?'核对完成；请查看各项状态，没有再次创建或导入。':'没有待核对的导入记录。');}catch(error){finishRows(error.message);throw error;}});};
    button('只核对未完成结果',runCheck,actions);button('只核对未完成结果',runCheck,reviewActions);
    button('重新读取投稿与合集',()=>load(),controls);link('到创作中心核对','https://member.bilibili.com/platform/upload-manager/article',controls);
    function inputField(parent,label,value='',tag='input'){const wrap=el('label',label),input=el(tag);input.value=value;input.setAttribute('aria-label',label);input.oninput=invalidate;wrap.append(input);parent.append(wrap);return input;}
    function renderGroups(){
      content.replaceChildren();entries=[];invalidate();const groups=suggestCollections(session.videos,session.collections,rules);summary.textContent=`已读取 ${session.videos.length} 份稿件、${session.collections.length} 个合集；${session.videos.filter(v=>v.seasonId).length} 份已在合集，${session.skipped} 条处理中/失败/无稿件ID记录跳过。`;
      const ruleBox=el('fieldset');ruleBox.append(el('legend','自定义关键词（仅本窗口）'));const keyword=inputField(ruleBox,'关键词'),target=inputField(ruleBox,'关键词目标','','select'),newOption=el('option','新建合集');newOption.value='';target.append(newOption);for(const c of session.collections){const o=el('option',c.title+' · '+c.id);o.value=c.id;target.append(o);}button('按关键词增加分组',()=>{try{assert(collectionKeywordValid(keyword.value),'请填写至少两个字符、有实际主题含义的关键词');rules.push({keyword:keyword.value,seasonId:target.value,title:keyword.value.trim()});renderGroups();}catch(error){notice.textContent=error.message;}},ruleBox);content.append(ruleBox);
      if(!groups.length)content.append(el('p','未发现重复主题或现有合集匹配。可输入自定义关键词；已在合集中或尚未发布的稿件不会列入候选。'));
      groups.forEach((group,index)=>{
        const box=el('fieldset',undefined,'collection-group'),legend=el('legend'),header=el('span',undefined,'group-header'),enabled=el('input'),badge=el('span',undefined,'group-summary'),details=el('div',undefined,'group-details');box.dataset.tone=String(index%4);enabled.type='checkbox';enabled.setAttribute('aria-label','选择合集分组 '+(index+1));const label=el('label');label.append(enabled,document.createTextNode('关键词：'+group.keyword));header.append(label,badge);legend.append(header);details.id='collection-group-details-'+(index+1);details.hidden=true;badge.setAttribute('aria-live','polite');
        const toggle=button('展开',()=>{details.hidden=!details.hidden;toggle.textContent=details.hidden?'展开':'收纳';toggle.setAttribute('aria-expanded',String(!details.hidden));},header,'group-toggle');toggle.setAttribute('aria-expanded','false');toggle.setAttribute('aria-controls',details.id);toggle.setAttribute('aria-label','展开或收纳分组 '+group.keyword);box.append(legend,details);
        details.append(el('p',`候选主题：${group.title} · ${group.aids.length} 个视频`),el('p','可能和其他分组重叠，同一视频只能保留一个目标。','hint'));
        const target=inputField(details,'目标合集 · 分组'+(index+1),'','select'),newOpt=el('option','新建合集');newOpt.value='';target.append(newOpt);for(const c of session.collections){const o=el('option',c.title+' · '+c.id);o.value=c.id;target.append(o);}target.value=group.seasonId||'';
        const title=inputField(details,'合集名称 · 分组'+(index+1),group.title),description=inputField(details,'合集简介 · 分组'+(index+1),'','textarea'),section=inputField(details,'目标章节 · 分组'+(index+1),'','select'),list=el('div',undefined,'group-videos'),videos=[];
        for(const video of group.videos){const label=el('label'),input=el('input');input.type='checkbox';input.checked=true;input.setAttribute('aria-label',`导入 av${video.aid} · 分组${index+1}`);input.onchange=()=>{updateSummary();invalidate();};label.append(input,document.createTextNode(` av${video.aid} · ${video.title}`));list.append(label);videos.push({video,input});}
        const entry={enabled,target,title,description,section,videos,fields:[target,title,description,section,...videos.map(v=>v.input)]};entries.push(entry);
        function updateSummary(){const count=videos.filter(v=>v.input.checked).length;badge.textContent=`${target.value?'追加':'新建'} · ${count===videos.length?count:count+'/'+videos.length} 个视频`;box.dataset.selected=String(enabled.checked);}
        function sections(){section.replaceChildren();const c=session.collections.find(c=>c.id===target.value);if(c){title.value=c.title;for(const s of c.sections){const o=el('option',s.title+' · '+s.count+' 个视频');o.value=s.id;section.append(o);}if(c.sections.length!==1){const o=el('option','请选择章节');o.value='';section.prepend(o);section.value='';}}updateDisabled();}
        target.onchange=()=>{sections();updateSummary();invalidate();};enabled.onchange=()=>{updateDisabled();updateSummary();invalidate();};section.onchange=invalidate;sections();updateSummary();details.append(list);content.append(box);
      });updateDisabled();notice.textContent=`找到 ${groups.length} 个候选分组，默认收纳且不选中。展开并勾选需要处理的分组，再核对视频。`;
    }
    function load(){return work(async()=>{invalidate();notice.textContent='正在完整读取云端回放投稿、合集和所有章节成员…';session=null;session=await collectionManager.prepare();rules=rules.filter(r=>!r.seasonId||session.collections.some(c=>c.id===r.seasonId));renderGroups();});}
    void load();
  }

  function sessionPublications(s){const rows=new Map((s.publications||[]).map(p=>[p.sliceId,p]));for(const c of plan?.clips.filter(c=>c.liveKey===s.liveKey)||[])for(const p of c.publications||[])rows.set(p.sliceId,p);return [...rows.values()];}
  function saveLayout(){GM_setValue('ui-v2',JSON.stringify(layout));}
  function applyLayout() {
    if(!host)return;
    const w=Math.min(layout.collapsed?310:Math.max(360,layout.width),innerWidth-20),h=layout.collapsed?56:Math.min(Math.max(620,layout.height),innerHeight-20);
    const x=Number.isFinite(layout.x)?layout.x:innerWidth-w-18,y=Number.isFinite(layout.y)?layout.y:innerHeight-h-18;
    host.style.width=w+'px';host.style.height=h+'px';host.style.left=Math.max(10,Math.min(x,innerWidth-w-10))+'px';host.style.top=Math.max(10,Math.min(y,innerHeight-h-10))+'px';
    host.style.resize=layout.collapsed?'none':'both';
    root.querySelector('.panel').classList.toggle('collapsed',layout.collapsed);
    root.querySelector('.toggle').textContent=layout.collapsed?'展开':'收起';
    root.querySelector('.toggle').setAttribute('aria-label',layout.collapsed?'展开回放助手':'收起回放助手');
  }
  function addLog(text,level='info') {
    logs.push({at:new Date().toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}),text,level});if(logs.length>150)logs.shift();renderLogs();
  }
  function message(text,error=false) {lastMessage=text;queueInline();if(!root)return;const n=root.querySelector('.message');n.textContent=text;n.classList.toggle('error',error);n.setAttribute('role',error?'alert':'status');}
  function showProgress(event) {
    phase=event;queueInline();if(!root)return;
    if(event.stage==='stopped'||event.stage==='submitted')addLog(event.text);
    root.querySelector('.phase').textContent=PHASES[event.stage]||(active?'读取中':'只读预览');
    root.querySelector('.progress-label').textContent=event.text+(event.title?' · '+event.title:'');
    const p=root.querySelector('progress');p.max=event.total||1;p.value=event.done||0;
    if(!event.total)p.removeAttribute('value');
    root.querySelector('.progress-box').classList.toggle('idle',!active);
  }
  function syncLedger(account,next) {
    try{cutDrafts.prune(account,next.tasks);}catch{addLog('清理已投稿草稿失败','error');}
    uid=account;const previous=ledger;ledger=structuredClone(next);scheduleTags();
    for(const [key,t]of Object.entries(ledger.tasks))if(t.state!==previous.tasks[key]?.state&&['sending','accepted','processing','posted','unknown','remote_failed','rejected'].includes(t.state))addLog(`${t.clip?.title||'任务'}：${LABEL[t.state]||t.state}`,['unknown','remote_failed','rejected'].includes(t.state)?'error':'info');
    if(plan)for(const c of plan.clips){const t=ledger.tasks[c.key];if(t){if(t.approvedTitle&&t.attempts>0){c.automaticTitle=t.automaticTitle||c.automaticTitle||c.title;c.title=t.approvedTitle;}c.state=t.state;if(t.publications)c.publications=t.publications;c.message=c.planConflict?'固定编号发生冲突，请人工核对':t.message||'';c.blocked=!!c.planConflict||BLOCKED.has(t.state);if(c.blocked)chosen.delete(c.key);}}
    reviewRefresh?.();renderStats();if(tab==='tasks')renderTasks();else if(plan)renderPlan();
  }
  env.progress=event=>{showProgress(event);if(['cooldown','request-wait','cover-upload','cover-refresh'].includes(event.stage)&&reviewLayer?.isConnected){const n=reviewLayer.shadowRoot.querySelector('.queue-message');if(n)n.textContent=event.text+(event.title?' · '+event.title:'');}};
  env.ledger=syncLedger;env.coverRefresh=(key,choice)=>reviewRefreshedCover?.(key,choice);
  env.log=e=>{reviewRequests?.();if(e.error)addLog(`读取或提交未完成：${e.error}`,'error');};
  function renderStats() {
    queueInline();if(!root)return;
    const clips=plan?.clips||[],tasks=Object.values(ledger.tasks);
    root.querySelector('[data-stat=scenes]').textContent=plan?.sessions.length??'—';
    root.querySelector('[data-stat=ready]').textContent=clips.filter(c=>!c.blocked).length;
    root.querySelector('[data-stat=blocked]').textContent=clips.filter(c=>c.blocked).length;
    root.querySelector('[data-stat=processing]').textContent=tasks.filter(t=>['sending','accepted','processing'].includes(t.state)).length;
    root.querySelector('.account').textContent=uid?'当前账号 '+uid:'尚未读取账号';
    root.querySelector('.selection').textContent=`已选 ${chosen.size} 段`;
    root.querySelector('.publish-main').disabled=active||invalid||!chosen.size;
  }
  function renderBusy() {
    if(!root)return;root.querySelector('.settings-view fieldset').disabled=active||!!reviewLayer?.isConnected;
    for(const b of root.querySelectorAll('[data-work]'))b.disabled=active;for(const b of root.querySelectorAll('.reset-task,.open-timing'))b.disabled=active||invalid;
    for(const n of root.querySelectorAll('.session input,.clip input'))n.disabled=active||n.dataset.blocked==='true';
    root.querySelector('.stop').disabled=!batchActive;
    renderStats();
  }
  async function run(fn,label) {
    if(active)return;active=true;renderBusy();if(label)addLog(label);
    try{await fn();}catch(e){message(e.message,true);addLog(e.message,'error');showProgress({stage:'error',text:'操作未完成，请查看提示'});}
    finally{active=false;if(tab==='tasks')renderTasks();renderBusy();root.querySelector('.progress-box').classList.add('idle');queueInline();}
  }
  async function scan(force=false,accountTicket) {
    const context=currentScanContext();assert(context,'尚未识别当前分页，请等待列表加载，或切换一次页码后重试。');
    lastPageAttempt=context.key;invalid=true;message('只读扫描当前页：先读回放，再核对切片并逐场显示详情。');
    const isCurrent=()=>currentScanContext()?.key===context.key;
    const ticket=accountTicket||await engine.prepareScan(),account=ticket.uid;
    if(uid&&uid!==account){chosen.clear();plan=null;engine.snapshot=null;ledger={version:1,tasks:{}};for(const key of Object.keys(topics))delete topics[key];}
    uid=account;
    let saved;try{saved=JSON.parse(GM_getValue('topics-v2-'+uid,'{}'));}catch(_){saved={};}Object.assign(topics,saved);
    const retainKeys=[...chosen];
    if(context.mode==='published')for(const c of plan?.clips||[])if(!c.manual)retainKeys.push(c.key);
    const validatePage=(mode,rows)=>{
      const normalized=mode==='replays'?rows.map(r=>({liveKey:r.live_key,originalTopic:(r.live_info?.title||'').trim(),start:r.start_time,displayStart:Number(r.live_info?.live_time)||r.start_time})):rows.map(publicationInfo);
      const matches=mode==='replays'?context.cards.map(card=>matchSession(normalized,card.title,card.created)):context.cards.map(card=>matchPublishedCard(normalized,card));
      assert(rows.length===context.cards.length&&matches.every(Boolean)&&new Set(matches).size===rows.length,'当前页内容尚未与接口一致，请等列表加载完成后刷新当前页；不会扫描其他页。');
    };
    const next=await engine.scan(topics,{force,accountTicket:ticket,page:context.page,pageSize:context.pageSize,mode:context.mode,publishedPage:context.page,publishedPageSize:context.mode==='published'?context.pageSize:20,retainKeys,isCurrent,validatePage,
      onProgress:partial=>{if(isCurrent()){plan=partial;render();}}});
    if(!isCurrent())return;
    plan=next;for(const key of chosen)if(!plan.clips.some(c=>c.key===key&&!c.blocked))chosen.delete(key);invalid=false;if(tab!=='settings')tab='plan';render();
    message(`第 ${context.page} 页扫描完成${plan.publicationsComplete?'':'；打开确认窗口时完整去重并核对最终编号'}。请选择片段，再点击“确认投稿”。`);addLog(`当前页扫描完成：${plan.clips.filter(c=>!c.blocked).length}段待确认，${plan.clips.filter(c=>c.blocked).length}段已拦下。`);
  }
  function setTab(next){tab=next;for(const b of root.querySelectorAll('[data-tab]'))b.setAttribute('aria-selected',String(b.dataset.tab===tab));root.querySelector('.plan-view').hidden=tab!=='plan';root.querySelector('.tasks-view').hidden=tab!=='tasks';root.querySelector('.logs-view').hidden=tab!=='logs';root.querySelector('.settings-view').hidden=tab!=='settings';if(tab==='tasks')renderTasks();if(tab==='logs')renderLogs();}
  function visibleSessions() {
    if(!plan)return[];
    return plan.sessions.slice().reverse().filter(s=>{
      const clips=plan.clips.filter(c=>c.liveKey===s.liveKey);
      return (!filterText||`${s.topic} ${date(s.start)}`.toLowerCase().includes(filterText.toLowerCase()))&&(filterState==='all'||clips.some(c=>filterState==='ready'?!c.blocked:c.blocked));
    });
  }
  function checkedInput(label,onChange,blocked=false,checked=false) {
    const c=el('input');c.type='checkbox';c.setAttribute('aria-label',label);c.dataset.blocked=String(blocked);c.disabled=blocked||active;c.checked=checked;c.onchange=()=>onChange(c.checked);return c;
  }
  function renderPlan() {
    if(!root)return;const list=root.querySelector('.list'),scroll=list.scrollTop;
    const open=new Set([...list.querySelectorAll('details[open]')].map(d=>d.dataset.key));
    const hadDetails=!!list.querySelector('details');list.replaceChildren();
    if(!plan){list.append(el('div','正在自动载入缓存并扫描回放，完成后可选择投稿。','empty'));return;}
    const sessions=visibleSessions();if(!sessions.length){list.append(el('div','没有符合筛选条件的场次。','empty'));return;}
    for(const s of sessions){
      const clips=plan.clips.filter(c=>c.liveKey===s.liveKey),available=clips.filter(c=>!c.blocked);
      const box=el('details',undefined,'session');box.dataset.key=s.liveKey;box.open=hadDetails?open.has(s.liveKey):true;
      const summary=el('summary'),left=el('div'),numbers=clips.map(c=>c.sequence),span=numbers.length?` · 序号${String(Math.min(...numbers)).padStart(2,'0')}–${String(Math.max(...numbers)).padStart(2,'0')}`:'';left.append(el('strong',s.topic),el('small',`${stamp(s.start)} · ${clips.length}段${span}`));const records=sessionPublications(s);summary.append(left,publicationBadge(replayStatus(s,clips,records),records));box.append(summary);
      const body=el('div',undefined,'session-body');
      const line=el('div',undefined,'session-actions'),group=el('label');
      addTimingButton(line,s);
      const allSelected=available.length>0&&available.every(c=>chosen.has(c.key));
      group.append(checkedInput(`选择本场 ${s.topic} ${stamp(s.start)}`,on=>{for(const c of available)on?chosen.add(c.key):chosen.delete(c.key);renderPlan();renderStats();},!available.length,allSelected),document.createTextNode('选择本场'));line.append(group,el('span',`开播日期 ${date(s.start)}`,'muted'));body.append(line);
      const field=el('input');field.type='text';field.value=s.topic;field.maxLength=80;field.placeholder='自定义本场主题';field.setAttribute('aria-label',`主题 ${s.liveKey}`);field.disabled=active;
      field.onchange=()=>{topics[s.liveKey]=field.value;GM_setValue('topics-v2-'+uid,JSON.stringify(topics));invalid=true;chosen.clear();engine.snapshot=null;renderStats();message('本场主题已修改，请重新扫描后确认分段。');addLog('修改了直播主题，需要重新扫描。');};body.append(field);
      if(s.error)body.append(el('p',s.error,'note error'));
      for(const note of s.notes||[])body.append(el('p',note,'note'));
      for(const g of reviewGroups(clips).get(s.liveKey)?.values()||[]){
        body.append(el('strong',g.name+' · '+g.clips.length+' 段','plan-group'));
        for(const c of g.clips){
        const row=el('div',undefined,'clip'),label=el('label'),content=el('div',undefined,'clip-content');
        label.append(checkedInput(c.title,on=>{on?chosen.add(c.key):chosen.delete(c.key);renderStats();},c.blocked,chosen.has(c.key)));content.append(el('b',c.title),el('small',`${stamp(c.start)} → ${stamp(c.end)} · ${duration(c.end-c.start)}`));
        const status=c.blocked&&c.state==='ready'?'已拦下':LABEL[c.state]||c.state;content.append(publicationBadge(status,c.publications||[],statusTone(c.state))); if(c.message)content.append(el('small',c.message,'muted'));label.append(content);row.append(label);if(['rejected','remote_failed','duplicate'].includes(c.state)&&Number(ledger.tasks[c.key]?.attempts)>0)button('重置为待投稿',()=>run(()=>resetFailed([c.key]),'按初始检查及本地记录重置失败片段。'),row,'reset-task').disabled=active||invalid;body.append(row);
        }
      }
      box.append(body);list.append(box);
    }
    list.scrollTop=scroll;renderBusy();
  }
  function renderTasks() {
    if(!root)return;const area=root.querySelector('.tasks-view');area.replaceChildren();
    button('投稿合集管理…',openCollectionManager,area).disabled=active;
    button('历史投稿批量编辑…',()=>openManuscriptEditor(plan?.published||[]),area).disabled=active||!plan?.published?.length;
    button('批量生成标签…',()=>openManuscriptEditor(plan?.published||[]),area).disabled=active||!plan?.published?.length;
    const tagKeys=Object.keys(ledger.tasks).filter(k=>ledger.tasks[k].approvedTags?.length&&ledger.tasks[k].tagUpdate?.state!=='verified');
    button('补写已确认标签',()=>run(()=>applySavedTags(tagKeys),'处理已确认的投稿标签'),area).disabled=active||invalid||!tagKeys.length;
    const tasks=Object.values(ledger.tasks).filter(t=>t.clip&&Number(t.attempts)>0).sort((a,b)=>(b.updated||0)-(a.updated||0));
    if(!tasks.length){area.append(el('div','本地暂无提交任务。服务器已有内容会在回放计划中拦下。','empty'));return;}
    for(const t of tasks){const card=el('div',undefined,'task');card.append(el('strong',t.clip.title),publicationBadge(LABEL[t.state]||t.state,t.publications||[],statusTone(t.state)),el('small',`${stamp(t.clip.start)} → ${stamp(t.clip.end)}`));if(t.message)card.append(el('p',t.message,'note'));if(t.approvedTags?.length)card.append(el('p',tagUpdateText(t),'note'));if(t.avid&&t.approvedTags?.length&&t.tagUpdate?.state!=='verified'&&['accepted','processing','posted'].includes(t.state)){
        button('补写本稿标签',()=>run(()=>applySavedTags([t.clip.key]),'核对本稿标签'),card).disabled=active||invalid;
      }
      if(t.avid)button('继续编辑稿件',()=>openManuscriptEditor([{avid:t.avid,title:t.clip.title,state:LABEL[t.state]}]),card);if(t.avid)link('查看视频（转码审核后可播放）','https://www.bilibili.com/video/av'+encodeURIComponent(t.avid),card);link('创作中心','https://member.bilibili.com/platform/upload-manager/article',card);if(['rejected','remote_failed','duplicate'].includes(t.state))button('重置为待投稿',()=>run(()=>resetFailed([t.clip.key]),'按初始检查及本地记录重置失败任务。'),card,'reset-task').disabled=active||invalid;area.append(card);}
  }
  function renderLogs(){if(!root)return;const area=root.querySelector('.log-lines');if(!area)return;area.replaceChildren();if(!logs.length)area.append(el('p','尚无操作记录。','muted'));for(const log of logs.slice().reverse())area.append(el('div',`${log.at}  ${log.text}`,'log '+log.level));}
  function render(){if(!root)return;renderPlan();renderStats();renderTasks();renderLogs();setTab(tab);}
  function selectOldest(){
    if(!plan||invalid){message('请先扫描回放。');return;}
    const s=plan.sessions.slice().sort((a,b)=>a.start-b.start).find(s=>{const c=plan.clips.filter(c=>c.liveKey===s.liveKey&&!c.manual);return !s.error&&c.length&&c.reduce((n,x)=>n+x.end-x.start,0)>=60&&c.every(x=>!x.blocked);});
    if(!s){message('没有完整可投稿的正常场次。请查看重叠或标题冲突提示。');return;}
    chosen.clear();for(const c of plan.clips.filter(c=>c.liveKey===s.liveKey&&!c.manual))chosen.add(c.key);
    filterText='';filterState='all';root.querySelector('.search').value='';root.querySelector('.filter-state').value='all';renderPlan();renderStats();message(`已选择 ${s.topic} · ${stamp(s.start)}，共${chosen.size}段，尚未投稿。`);
    root.querySelector(`details[data-key="${s.liveKey}"]`)?.scrollIntoView({block:'nearest'});
  }
  function download(name,value){const a=document.createElement('a'),url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:'application/json;charset=utf-8'}));a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);}
  async function refresh(){const account=engine.scannedAccount();if(uid&&account!==uid)throw new Error('账号已改变，请重新扫描');const l=await engine.reconcile();syncLedger(account,l);message('任务状态已刷新。“已投稿”仍需等待转码和审核。');showProgress({stage:'refreshed',text:'任务状态已刷新',done:1,total:1});addLog('已刷新投稿任务状态。');}
  let timingLayer=null,cancelTiming=null;
  function addTimingButton(parent,session,pub){
    if(!pub&&(!plan?.clips.some(c=>c.liveKey===session.liveKey&&!c.manual)||session.error))return;
    const open=async supplementary=>{
      if(active||invalid||timingLayer||reviewLayer)return;
      if(pub&&!session){
        const context=currentScanContext(),original=plan;
        if(context?.mode!=='published')return;
        let found;
        await run(async()=>{
          const ticket=await engine.prepareScan();
          assert(ticket.uid===original.uid,'账号已改变，请重新扫描');
          plan=await engine.scan(topics,{accountTicket:ticket,mode:'published',sourcePublication:pub,
            page:context.page,publishedPage:context.page,publishedPageSize:context.pageSize,
            retainKeys:[...chosen],isCurrent:()=>currentScanContext()?.key===context.key});
          render();
          const origin=reversePublication(pub,plan.sessions);
          assert(origin.kind==='matched','无法唯一确定来源场次');
          const source=plan.sessions.find(s=>s.liveKey===origin.session.liveKey);
          assert(source?.ranges?.length,source?.error||'暂无可用录像');
          found=source;
        },'查找已发布片段的来源回放');
        if(!found)return;
        session=found;
      }
      if(plan.publicationsComplete===false){
        await run(async()=>{plan=await engine.prepareReview(plan.token);render();},'核对本场投稿记录');
        if(plan.publicationsComplete===false||invalid)return;
      }
      const keys=plan.clips.filter(c=>c.liveKey===session.liveKey&&!c.manual).map(c=>c.key);
      if(!keys.length){message('当前回放已不可用，请刷新扫描。',true);return;}
      timingEditor(plan,session.liveKey,keys,result=>{
        plan=result.plan;chosen.clear();
        for(const key of result.keys)chosen.add(key);
        render();review();
      },undefined,supplementary);
    };
    button('弹幕与切片',()=>open(false),parent,'open-timing').disabled=active||invalid;
    if(!pub&&plan.clips.some(c=>c.liveKey===session.liveKey&&!c.manual&&['posted','duplicate'].includes(c.state)))
      button('补充投稿',()=>open(true),parent,'open-timing primary').disabled=active||invalid;
  }
  function timingEditor(snapshot,liveKey,selectedKeys,onApplied,focusGroup,supplementary=false) {
    if(timingLayer)return;const session=snapshot.sessions.find(s=>s.liveKey===liveKey),selected=snapshot.clips.filter(c=>selectedKeys.includes(c.key)&&c.liveKey===liveKey);
    const draft=readDraft(snapshot.uid,liveKey);
    const source=snapshot.clips.filter(c=>c.liveKey===liveKey&&!c.manual);
    const original=selected.some(c=>c.manual)?selected.filter(c=>c.manual):selected;
    const scope=source.length?source:original;
    const baseCuts=items=>items.map(({start,end,topic,imported})=>({start,end,topic,publish:true,...(imported?{imported}:{})}));
    const fromVideos=focusGroup!==undefined;
    const videoId=c=>'v-'+c.start+'-'+c.end;
    const initial=fromVideos?[...reviewGroups(selected).get(liveKey).values()].map(g=>({...g,prefix:!!g.clips[0].highlightPrefix,cuts:baseCuts(g.clips)})):
      [{id:'',name:'手动切片',prefix:false,cuts:baseCuts(original)}];
    let groups=initial;
    let current=groups[0];
    function groupedDrafts(){
      return groups.flatMap(g=>g.cuts.map(c=>({...c,groupId:g.id,groupName:g.name,highlightPrefix:g.prefix})));
    }
    function remember(){
      current.cuts=cuts;current.prefix=prefixChoice.checked;
    }
    let initialized=false;
    const draftStatus=el('small','调整将自动保存到本机，保留 14 天','note');
    function saveDraft(){
      if(!initialized||closed)return;
      try{
        remember();
        cutDrafts.save(snapshot.uid,liveKey,groupedDrafts(),groups[0].prefix,appendReplay.checked);
        draftStatus.textContent='草稿已保存到本机 · 保留 14 天';
      }catch{draftStatus.textContent='草稿保存失败，请先记录时间和标题再刷新';}
    }
    let cuts=current.cuts,rows=[],closed=false,busy=false,page=0,minute=null;
    const layer=el('div'),shadow=layer.attachShadow({mode:'open'}),dialog=el('dialog'),style=el('style'),disposeZoom=installFrameZoom(dialog);timingLayer=layer;layer.id='bcr-timing';
    style.textContent=`:host{font:14px/1.5 system-ui;color:#263445}*{box-sizing:border-box}dialog{width:min(1000px,95vw);max-height:92vh;overflow:auto;border:1px solid #d9e3ed;border-radius:14px;padding:22px;color:#263445}dialog::backdrop{background:#12243599}button,input{font:inherit}button{padding:6px 10px;margin:3px;border:1px solid #cad8e4;border-radius:6px;background:white;cursor:pointer}button:disabled{opacity:.45;cursor:not-allowed}input{padding:5px;border:1px solid #cad8e4;border-radius:5px}input[type=range]{width:100%;accent-color:#00a1d6;padding:0}input[type=text]{max-width:100%}.bar{position:relative;height:56px;margin:12px 0;background:#eef6fa;border-radius:6px}.bar button{position:absolute;top:4px;margin:0;transform:translateX(-50%);padding:2px;min-width:8px;background:#87cfe7;font-size:10px}.segments{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:10px}.segment{padding:12px;border:1px solid #dae5ed;border-radius:8px;background:#f8fbfd}.segment label{display:block;margin:5px 0}.segment input[type=text]{width:120px}.segment .topic{width:100%!important}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}table{width:100%;border-collapse:collapse;table-layout:fixed}td,th{text-align:left;padding:7px;border-bottom:1px solid #e6edf3;overflow-wrap:anywhere;white-space:pre-wrap}th:first-child{width:100px}th:nth-child(2){width:120px}th:last-child{width:100px}.notice{white-space:pre-wrap;color:#926021}.note{font-size:12px;color:#6b7c8c}h3{margin-top:0}.primary{background:#00a1d6;color:white}.list{max-height:320px;overflow:auto}`;

    style.textContent+=`:host{font:13px/1.6 system-ui,-apple-system,"Microsoft YaHei",sans-serif;color:#263747}dialog{width:min(1120px,96vw);padding:28px;background:#f7f9fc;border:1px solid #e1e8f0;border-radius:20px;box-shadow:0 24px 90px #152b4940}dialog::backdrop{background:#10253899;backdrop-filter:blur(4px)}h3{font-size:23px;letter-spacing:-.5px;margin:0 0 6px}h4{font-size:14px;margin:22px 0 10px}button,input,select{font:inherit;transition:background .15s,box-shadow .15s}button{border-color:#e0e7ef;padding:7px 12px;margin:3px 3px 3px 0}button:hover{background:#edf6fc}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #85c9ee;outline-offset:3px}input,select{border:1px solid #dce5ee;background:#fff;border-radius:7px;padding:7px 9px;color:#293e52}input[type=checkbox]{accent-color:#008fbd}.note{color:#75859a}.timeline-panel{background:#fff;border:1px solid #e0e8f0;border-radius:14px;padding:18px 24px 10px;margin:20px 0;box-shadow:0 3px 12px #183c6210}.timeline-header{display:flex;gap:14px;align-items:center}.timeline-header strong{font-size:15px}.timeline-header select{margin-left:auto}.axis-scroll{overflow-x:auto;padding:18px 12px 4px;margin:0 -12px}.axis-canvas{min-width:800px}.cut-axis{height:120px;position:relative;margin:0 0 6px;background:repeating-linear-gradient(90deg,transparent,transparent calc(12.5% - 1px),#eef2f7 calc(12.5% - 1px),#eef2f7 12.5%)}.tick{position:absolute;top:0;transform:translateX(-50%);font:11px ui-monospace,monospace;color:#7b8d9f}.tick:first-child{transform:none}.tick:nth-child(9){transform:translateX(-100%)}.cut-band{position:absolute;top:40px;height:62px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:18px 10px;background:hsl(var(--hue) 65% 92%);color:hsl(var(--hue) 65% 29%);border:1px solid hsl(var(--hue) 50% 80%);font-weight:650;border-radius:6px}.boundary-time{display:none;position:absolute;bottom:calc(100% + 7px);left:50%;transform:translateX(-50%);background:#19364c;color:#fff;border-radius:5px;padding:3px 8px;font:11px ui-monospace,monospace;pointer-events:none}.boundary:hover .boundary-time,.boundary:focus .boundary-time,.boundary.dragging .boundary-time{display:block}.bar{height:30px;background:#f2f7fb;margin:0;border-radius:5px}.bar:empty:after{content:'读取弹幕后将在这里显示时间节点';font-size:11px;color:#8b9bae;padding-left:10px}.bar button{border:0;border-radius:4px;padding:1px 5px;background:#b9e3f1;color:#236b83;top:4px}.segments{grid-template-columns:repeat(auto-fit,minmax(235px,1fr));gap:12px}.segment{background:white;border:1px solid #e2e9f1;border-top:3px solid hsl(var(--hue) 60% 62%);border-radius:10px;padding:14px;position:relative}.cut-duration{float:right;color:#7890a4;font:12px ui-monospace,monospace;padding-top:3px}.segment .topic{margin:10px 0 6px}.time-inputs{display:flex;gap:10px}.time-inputs label{font-size:11px;color:#8191a1;flex:1;min-width:0}.time-inputs input{display:block;width:100%!important;font:13px ui-monospace,monospace;color:#2c475d;margin-top:3px}.segment button{font-size:11px;padding:5px 7px}.list{background:#fff;border:1px solid #e1e8f0;border-radius:10px}th{background:#f0f5f9;color:#627b90;font-size:11px;position:sticky;top:0}td{font-size:12px}.sticky-actions{position:sticky;bottom:-28px;padding:14px 0;margin-bottom:-28px;background:#f7f9fcf5;border-top:1px solid #e1e8f0;justify-content:flex-end;z-index:5}.primary{background:#098eB8!important;border-color:#098eb8;color:white;box-shadow:0 2px 5px #0c84a82b}.notice:empty{display:none}.notice{padding:10px 12px;background:#fff7e8;border-radius:8px}.timeline-panel>.note{white-space:pre-line;max-height:100px;overflow:auto}@media(max-width:600px){dialog{padding:16px}.timeline-panel{padding:14px}.timeline-header .note{display:none}.sticky-actions{bottom:-16px;margin-bottom:-16px;flex-wrap:wrap}th:nth-child(2){width:75px}th:last-child{width:80px}.segments{grid-template-columns:1fr}}`;
    // Keep absolute draft/API boundaries and the broadcast-based ASS origin intact.
    const axisStart=session.ranges[0][0],axisEnd=session.ranges.at(-1)[1];
    const headGap=axisStart-session.start,tailGap=session.end-axisEnd;
    const clockNote=el('p','录像时间轴 · '+stamp(axisStart)+' 至 '+stamp(axisEnd)+' · '+cutClock(axisEnd-axisStart)+
      (headGap||tailGap?'（云端录像范围未覆盖开播后 '+headGap+' 秒、下播前 '+tailGap+' 秒）':''),'note recording-clock');
    const heading=el('h3','弹幕与切片 · '+session.topic),intro=el('p',`时间从可用录像起点算起，内部缺口保留。手动切片可与已有回放重叠。勾选下方追加选项可同时投稿本场尚可发布的默认回放。编辑时可临时超长，标红片段须拆至 1:59:50 内才能应用；专题段拆分当前段，可删除不需要的前后部分。`,'note');
    const notice=el('p','','notice'),segments=el('div',undefined,'segments'),bar=el('div',undefined,'bar'),hover=el('p','时轴按分钟聚集弹幕，悬停查看摘要，点击筛选该分钟。','note');
    const timeline=el('section',undefined,'timeline-panel'),axisScroll=el('div',undefined,'axis-scroll'),axisCanvas=el('div',undefined,'axis-canvas'),axis=el('div',undefined,'cut-axis');
    const timelineHeader=el('div',undefined,'timeline-header');timelineHeader.append(el('strong','剪辑时间轴'),el('span','点击时间轴播放 · 上方 ▼ 起点 · 下方 ▲ 终点 · 灰色区域不参与切片投稿','note'));const zoom=el('select');zoom.setAttribute('aria-label','时间轴缩放');for(const n of [1,2,4,8]){const option=el('option',n+'×');option.value=n;zoom.append(option);}zoom.onchange=()=>{axisCanvas.style.width=(Number(zoom.value)*100)+'%';};timelineHeader.append(zoom);axisCanvas.append(axis,bar);axisScroll.append(axisCanvas);timeline.append(timelineHeader,axisScroll,hover);
    const splitButton=button('手动切分',()=>{
      const enabled=splitButton.getAttribute('aria-pressed')!=='true';
      splitButton.setAttribute('aria-pressed',String(enabled));
      if(enabled)stopPlayback();
      axis.classList.toggle('splitting',enabled);
      splitButton.textContent=enabled?'退出切分':'手动切分';
    },actionSlot(timelineHeader));
    splitButton.setAttribute('aria-pressed','false');
    const strip=el('div',undefined,'filmstrip'),cursor=el('div',undefined,'cut-cursor');
    const popup=el('div',undefined,'time-preview'),caption=el('strong'),picture=el('div',undefined,'preview-picture');
    popup.hidden=true;popup.append(picture,caption);timeline.append(popup);
    style.textContent+=`
      .timeline-header{flex-wrap:wrap;gap:8px}.timeline-header [aria-pressed=true]{background:#087fa5;color:white}
      .filmstrip,.cut-cursor{position:absolute;top:40px;height:62px;pointer-events:none}
      .filmstrip{inset-inline:0;display:flex;background:#344657;overflow:hidden;border-radius:6px}
      .filmstrip span{flex:1;min-width:0;background:center/cover no-repeat}
      .filmstrip span.gap{background:repeating-linear-gradient(135deg,#cbd7df 0 4px,#e0e7ed 4px 8px)}
      .cut-band{background:linear-gradient(transparent,#081a2da8);border:0;border-block:1px solid hsl(var(--hue) 70% 72%);border-radius:0;color:white;text-shadow:0 1px 3px #001125;padding:32px 0 0;text-indent:8px}
      .cut-mask{position:absolute;top:40px;height:62px;background:rgba(80,86,94,.64);backdrop-filter:grayscale(1);pointer-events:none;z-index:1}
      .cut-axis .boundary{--marker:#0089b3;position:absolute;top:18px;width:22px;min-width:0;height:22px;min-height:0;transform:translateX(-50%);margin:0;padding:0;border:0;background:transparent!important;box-shadow:none;overflow:visible;z-index:2;cursor:ew-resize;touch-action:none;user-select:none}
      .boundary::before,.boundary::after{content:"";position:absolute;left:50%;transform:translateX(-50%);background:var(--marker);pointer-events:none}
      .boundary::before{bottom:0;width:16px;height:13px;clip-path:polygon(0 0,100% 0,50% 100%)}
      .cut-axis{height:130px}
      .cut-axis .boundary[data-field=end]{top:102px}
      .boundary[data-field=end]::before{top:0;bottom:auto;clip-path:polygon(50% 0,100% 100%,0 100%)}
      .boundary[data-field=end]::after{top:auto;bottom:100%}
      .boundary[data-field=end] .boundary-time{bottom:calc(100% + 3px)}
      .boundary.shared-start::after{display:none}
      .boundary::after{top:100%;width:1px;height:62px;box-shadow:0 0 2px #fff}
      .cut-axis .boundary:is(:hover,:focus,.dragging){--marker:#005a7a;z-index:4}
      .boundary:is(:hover,:focus,.dragging)::before{width:19px;height:16px}
      .boundary[data-edge=left] .boundary-time{transform:none}.boundary[data-edge=right] .boundary-time{transform:translateX(-100%)}
      .cut-axis.splitting{cursor:crosshair}.cut-cursor{width:2px;background:white;box-shadow:0 0 3px #142333;z-index:3}
      .splitting .cut-cursor{background:#ffcc49;width:3px}
      .time-preview{position:fixed;pointer-events:none;z-index:15;background:#142639;color:white;border:2px solid white;box-shadow:0 5px 24px #10243d55;border-radius:10px;overflow:hidden;width:min(300px,78vw);text-align:center}
      .preview-picture{aspect-ratio:16/9;display:grid;place-items:center;background:#233950;color:#dbe8f3}
      .preview-picture img{width:100%;height:100%;object-fit:contain;min-height:0}
      .time-preview strong{display:block;padding:4px;font:13px ui-monospace,monospace}
      mark{border-radius:3px;padding:1px 2px;background:#ffe28c;color:#592d00}
      .keyword-tools{padding:12px;background:#fff;border:1px solid #dce5ee;border-radius:10px}
      .keyword-tools input[type=number]{width:85px}.keyword-tools label{white-space:nowrap}
      .cut-offsets{display:flex;flex-wrap:wrap;gap:8px 16px;max-width:100%;padding:8px 12px;border:1px solid #b6ccdf;border-radius:9px;background:#f7fafd}
      .cut-offsets>div,.cut-offsets label{display:flex;align-items:center;gap:6px}
      .cut-offsets label{cursor:pointer}
      .cut-offsets label{flex-wrap:wrap}
    `;
    const frameCache=new Map(),requests=new Map(),span=axisEnd-axisStart;
    let version=0,frameTimer,stripTimer,stripVersion=0,activeRead=false,pending=null;
    const modeLabel=el('label',' 视频帧预览'),videoMode=el('input');
    videoMode.type='checkbox';videoMode.checked=true;modeLabel.prepend(videoMode);
    modeLabel.title='悬停时按需读取录像分片。关闭后仅显示近似关键帧。';
    timelineHeader.append(modeLabel);
    const makePreview=()=>replayPreview(()=>engine.replaySources(snapshot,session),readReplayMedia);
    let videoPreview=makePreview();
    videoMode.onchange=()=>{hideFrame();videoPreview.close();if(videoMode.checked)engine.previewStreams.delete(session);videoPreview=makePreview();};
    const player=el('section',undefined,'replay-player'),screen=el('video'),playTools=el('div',undefined,'row');
    player.hidden=true;screen.playsInline=true;screen.preload='auto';screen.muted=true;
    screen.setAttribute('aria-label','锚点回放');player.append(screen,playTools);axisScroll.after(player);
    style.textContent+=`
      .replay-player{margin:12px 0;border-radius:10px;overflow:hidden;background:#102235;color:#fff}
      .replay-player video{display:block;width:100%;height:clamp(160px,34vh,380px);object-fit:contain;background:#09121e}
      .replay-player .row{padding:8px 12px;margin:0;flex-wrap:wrap;gap:8px}
      .replay-player button{color:#194561;margin:0}
      .replay-player output{font:13px ui-monospace,monospace;margin-right:auto}
      .replay-position{position:absolute;top:40px;height:62px;width:2px;background:#ffbd47;box-shadow:0 0 3px #422500;z-index:5;pointer-events:none}
      .cut-axis:not(.splitting){cursor:pointer}
    `;
    const playLine=el('div',undefined,'replay-position'),playClock=el('output'),playState=el('span');
    playLine.hidden=true;playState.setAttribute('role','status');playTools.append(playClock);
    let playback=null,anchorTime=0;
    const togglePlay=button('暂停',()=>{
      if(!playback)return;
      if(screen.paused)resumeVideo(playback);else screen.pause();
    },playTools);
    button('从锚点重播',()=>startPlayback(anchorTime),playTools);
    const sound=button('开启声音',()=>{screen.muted=!screen.muted;sound.textContent=screen.muted?'开启声音':'静音';},playTools);
    button('关闭播放',()=>stopPlayback(),playTools);playTools.append(playState);
    const mode=el('select');mode.setAttribute('aria-label','回放播放器');
    for(const [value,label] of [['native','B站轻剪辑'],['local','兼容播放器']]){
      const option=el('option',label);option.value=value;mode.append(option);
    }
    mode.value=GM_getValue('replay-player-v1','native')==='local'?'local':'native';
    timelineHeader.append(mode);
    let nativeRun=null;
    const full=button('全屏',async()=>{
      try{if(shadow.fullscreenElement===player)await document.exitFullscreen();else await player.requestFullscreen();}
      catch{reportAt(full,'当前浏览器不支持全屏');}
    },playTools);
    player.onfullscreenchange=()=>{full.textContent=shadow.fullscreenElement===player?'退出全屏':'全屏';};
    style.textContent+=`
      .replay-player iframe{width:100%;height:clamp(240px,46vh,540px);display:block;border:0;background:#101822}
      .replay-player [hidden]{display:none!important}
      .replay-player:fullscreen{display:flex;flex-direction:column}
      .replay-player:fullscreen :is(iframe,video){flex:1;min-height:0}
    `;
    mode.onchange=()=>{
      GM_setValue('replay-player-v1',mode.value);
      if(!player.hidden)void startPlayback(anchorTime);
    };
    function disposeNative(){
      if(!nativeRun)return;
      clearTimeout(nativeRun.timer);window.removeEventListener('message',nativeRun.receive);
      nativeRun.frame.remove();nativeRun=null;
      screen.hidden=togglePlay.hidden=sound.hidden=false;
    }
    function startNative(at){
      if(!nativeRun)hover.textContent='';
      if(!nativeRun){
        stopPlayback();
        const frame=el('iframe'),id=crypto.randomUUID();
        frame.title='B站原生轻剪辑播放器';frame.allow='autoplay; fullscreen';
        frame.referrerPolicy='origin';frame.style.visibility='hidden';frame.inert=true;
        const run={frame,id,seq:0,ready:false};nativeRun=run;
        const fallback=reason=>{
          if(nativeRun!==run)return;
          mode.value='local';void startPlayback(anchorTime);
          hover.textContent=reason+'，已切换到兼容播放器。可在上方重新选择。';
        };
        run.seek=()=>{
          const {ranges,padding}=run.timeline;
          let time=nativeTime(ranges,anchorTime,false,padding);
          // Native findCurrentFragment uses an inclusive end. Seek just inside the next stream.
          if(time!==null&&ranges.some(([start],i)=>i>0&&start===anchorTime))time+=0.01;
          if(time===null||time>=run.duration)return fallback('锚点超出播放器范围');
          clearTimeout(run.timer);run.timer=setTimeout(()=>fallback('轻剪辑定位超时'),10000);
          run.target=time;
          frame.contentWindow.postMessage({id,type:'seek',seq:++run.seq,time},LIVE_ORIGIN);
        };
        run.receive=e=>{
          const m=e.data;
          if(nativeRun!==run||e.source!==frame.contentWindow||e.origin!==LIVE_ORIGIN||m?.id!==id)return;
          if(m.type==='error')return fallback('轻剪辑视频加载失败');
          if(m.type==='ready'&&!run.ready){
            run.timeline=nativeTimeline(session,m.duration);
            if(!run.timeline)return fallback('轻剪辑时长与录像区间不符');
            run.ready=true;run.duration=m.duration;run.seek();return;
          }
          if(!run.ready||m.type!=='state'||m.seq!==run.seq||!Number.isFinite(m.time))return;
          if(run.target!==null&&Math.abs(m.time-run.target)>1.5)return;
          const current=nativeTime(run.timeline.ranges,m.time,true,run.timeline.padding);
          if(current===null&&!m.ended)return;
          clearTimeout(run.timer);if(run.target!==null)hover.textContent='';run.target=null;
          frame.style.visibility='visible';frame.inert=false;
          if(current!==null)positionVideo(current);
          playState.textContent=m.ended?'播放结束':m.paused?'已暂停':'原生播放中';
        };
        window.addEventListener('message',run.receive);
        run.timer=setTimeout(()=>fallback('轻剪辑加载超时'),20000);
        screen.hidden=togglePlay.hidden=sound.hidden=true;
        frame.src=nativeURL(session,id);player.prepend(frame);
      }
      anchorTime=at;hideFrame();positionVideo(at);player.hidden=false;
      playState.textContent=nativeRun.ready?'正在定位…':'正在加载B站轻剪辑…';
      player.scrollIntoView({block:'nearest',inline:'nearest'});
      if(nativeRun.ready)nativeRun.seek();
    }
    function releaseVideo(){
      screen.onplay=screen.onpause=screen.onended=screen.onerror=screen.ontimeupdate=screen.onloadeddata=screen.onseeked=null;
      screen.pause();
      if(screen.hasAttribute('src')){const url=screen.src;screen.removeAttribute('src');screen.load();URL.revokeObjectURL(url);}
    }
    function stopPlayback(message=''){
      if(!message&&shadow.fullscreenElement===player)void document.exitFullscreen().catch(()=>{});
      disposeNative();
      const prev=playback;playback=null;
      if(prev){clearTimeout(prev.timer);prev.controller.abort();void prev.iterator?.return().catch(()=>{});}
      releaseVideo();playLine.hidden=player.hidden=!message;
      togglePlay.disabled=true;playState.textContent=message;
    }
    function positionVideo(at){
      playLine.hidden=false;playLine.style.left=((at-axisStart)/span*100)+'%';
      playClock.textContent='锚点 '+cutClock(anchorTime-axisStart)+' · 当前 '+cutClock(at-axisStart);
    }
    function resumeVideo(run){
      screen.play().catch(()=>{if(playback===run){togglePlay.textContent='继续播放';playState.textContent='请点击继续播放';}});
    }
    async function startPlayback(at){
      if(mode.value==='native'){
        try{
          assert(engine.snapshot===snapshot&&engine.scannedAccount()===snapshot.uid,'计划已改变');
          return startNative(at);
        }catch{disposeNative();mode.value='local';}
      }
      stopPlayback('正在定位录像…');hideFrame();anchorTime=at;positionVideo(at);
      player.hidden=false;playState.textContent='正在定位录像…';
      player.scrollIntoView({block:'nearest',inline:'nearest'});
      const run={controller:new AbortController()};playback=run;
      const fail=()=>{if(playback===run)stopPlayback('无法播放，请重试或切换请求方式');};
      const timed=()=>{clearTimeout(run.timer);run.timer=setTimeout(fail,15000);};
      timed();
      try{
        assert(session.ranges.some(([a,b])=>a<=at&&at<b),'录像缺口');
        const sources=await engine.replaySources(snapshot,session);
        if(playback!==run)return;
        run.iterator=replayPlayback(sources,session.ranges,at,readReplayMedia,run.controller.signal);
        const next=()=>run.iterator.next().catch(()=>({failed:true}));
        async function showPart(promise){
          timed();togglePlay.disabled=true;
          const result=await promise;
          if(playback!==run)return;
          if(result.failed||engine.snapshot!==snapshot||engine.scannedAccount()!==snapshot.uid)return fail();
          if(result.done)return stopPlayback('已到可用录像末尾');
          const part=result.value;
          releaseVideo();
          let base=0,advanced=false,queued;
          const advance=()=>{
            if(advanced||playback!==run)return;
            advanced=true;screen.pause();playState.textContent='正在续播…';
            void showPart(queued||next()).catch(fail);
          };
          screen.onerror=fail;screen.onended=advance;
          screen.onplay=()=>{togglePlay.textContent='暂停';playState.textContent='播放中';};
          screen.onpause=()=>{togglePlay.textContent='继续播放';playState.textContent='已暂停';};
          screen.onloadeddata=()=>{
            base=screen.currentTime;
            const ready=()=>{
              screen.onseeked=null;clearTimeout(run.timer);togglePlay.disabled=false;
              positionVideo(part.start+part.offset);
              queued=next();resumeVideo(run);
            };
            if(!part.offset)return ready();
            if(base+part.offset>=screen.duration)return fail();
            screen.onseeked=ready;screen.currentTime=base+part.offset;
          };
          screen.ontimeupdate=()=>{
            if(togglePlay.disabled||advanced)return;
            const current=part.start+Math.max(0,screen.currentTime-base);
            if(current>=part.end)advance();else positionVideo(current);
          };
          screen.src=URL.createObjectURL(part.blob);
        }
        await showPart(next());
      }catch{fail();}
    }
    function getFrame(ts){
      if(frameCache.has(ts))return Promise.resolve(frameCache.get(ts));
      if(!requests.has(ts)){
        const request=engine.boundaryFrame(snapshot.token,liveKey,ts).then(frame=>{
          if(!closed)frameCache.set(ts,frame);
          if(frameCache.size>180)frameCache.delete(frameCache.keys().next().value);
          return frame;
        }).finally(()=>requests.delete(ts));
        requests.set(ts,request);
      }
      return requests.get(ts);
    }
    function hideFrame(){
      clearTimeout(frameTimer);version++;pending=null;popup.hidden=cursor.hidden=true;
    }
    function clearFrames(){
      stopPlayback();hideFrame();clearTimeout(stripTimer);stripVersion++;observer.disconnect();frameCache.clear();videoPreview.close();
    }
    function pointerTime(x){
      const rect=axis.getBoundingClientRect();
      return axisStart+Math.round(Math.max(0,Math.min(1,(x-rect.left)/rect.width))*span);
    }
    async function readFrame(){
      if(closed||activeRead||!pending)return;
      const job=pending;pending=null;activeRead=true;
      try{
        const range=session.ranges.find(([a,b])=>job.ts>=a&&job.ts<b)||session.ranges.find(([,b])=>job.ts===b);
        const ts=range?Math.min(job.ts,range[1]-1):null;
        if(engine.snapshot!==snapshot||engine.scannedAccount()!==snapshot.uid)throw Error('计划已改变');
        const image=range&&videoMode.checked?await videoPreview.at(ts):null;
        if(job.version!==version)return;
        if(engine.snapshot!==snapshot||engine.scannedAccount()!==snapshot.uid)throw Error('计划已改变');
        const frame=image?{url:image,ts}:await getFrame(job.ts);
        if(job.version!==version)return;
        const img=el('img');img.referrerPolicy='no-referrer';img.alt=caption.textContent;
        img.onerror=()=>{if(job.version===version){picture.textContent='截图加载失败';frameCache.delete(job.ts);}};
        caption.textContent+=(image?' · 视频帧':' · 关键帧（近似）')+(frame.ts!==job.ts?' '+cutClock(frame.ts-axisStart):'');
        picture.replaceChildren(img);img.src=frame.url;
      }catch{if(job.version===version)picture.textContent='当前时间暂无截图';}
      finally{activeRead=false;if(pending)void readFrame();}
    }
    function previewFrame(ts,x,y,onMarker=false){
      if(closed)return;
      const rect=axis.getBoundingClientRect(),ratio=(ts-axisStart)/span;
      x??=rect.left+rect.width*ratio;y??=rect.top+65;
      clearTimeout(frameTimer);pending=null;
      const current=++version;
      popup.hidden=false;cursor.hidden=onMarker;cursor.style.left=ratio*100+'%';
      caption.textContent=cutClock(ts-axisStart);
      picture.textContent='加载中…';
      const width=popup.offsetWidth,height=popup.offsetHeight;
      popup.style.left=Math.max(6,Math.min(innerWidth-width-6,x-width/2))+'px';
      popup.style.top=Math.max(6,y>height+20?y-height-14:Math.min(innerHeight-height-6,y+18))+'px';
      frameTimer=setTimeout(()=>{
        if(current!==version||closed)return;
        pending={ts,version:current};void readFrame();
      },env.timing('hover'));
    }
    axis.onpointermove=event=>{
      const handle=event.target.closest('.boundary');
      const ts=handle?cuts[Number(handle.dataset.index)][handle.dataset.field]:pointerTime(event.clientX);
      previewFrame(ts,event.clientX,event.clientY,!!handle);
    };
    axis.onpointerleave=axisScroll.onscroll=dialog.onscroll=hideFrame;
    axis.onpointercancel=hideFrame;
    axis.onclick=event=>{
      if(busy||event.target.closest('.boundary'))return;
      if(!axis.classList.contains('splitting')){
        const at=Math.min(axisEnd-1,pointerTime(event.clientX));
        if(!session.ranges.some(([a,b])=>a<=at&&at<b)){stopPlayback();reportAt(axisScroll,'该时间位于录像缺口，请选择其他位置');return;}
        void startPlayback(at);return;
      }
      try{
        const at=pointerTime(event.clientX),next=splitAtTimes(cuts,[at]);
        assert(next.length>cuts.length,'请点击片段内部，避开已有分界或录像缺口');
        cuts=validateCuts(session,next,true,true);drawCuts();
        cutFeedback.remove();
        hover.textContent='已在 '+cutClock(at-axisStart)+' 切分，可继续点击时间轴。';
      }catch(error){reportAt(splitButton,error.message);}
    };
    let tileCount=0;
    function layoutStrip(){
      const count=Math.max(1,Math.ceil(axis.clientWidth/110));
      if(closed||count===tileCount)return;
      tileCount=count;const generation=++stripVersion;
      clearTimeout(stripTimer);strip.replaceChildren();
      const queue=[];
      for(let i=0;i<count;i++){
        const tile=el('span'),ts=axisStart+Math.floor((i+.5)*span/count);
        strip.append(tile);
        if(session.ranges.some(([a,b])=>ts>=a&&ts<b))queue.push({tile,ts});
        else tile.className='gap';
      }
      async function fill(){
        if(closed||generation!==stripVersion||!queue.length)return;
        const {tile,ts}=queue.shift();
        try{
          const frame=await getFrame(ts);
          if(closed||generation!==stripVersion)return;
          tile.style.backgroundImage='url('+JSON.stringify(frame.url)+')';
        }catch(error){
          if(error.apiCode===4001||closed||generation!==stripVersion)return;
        }
        stripTimer=setTimeout(fill,Math.max(env.timing('strip'),Number(env.interval())));
      }
      stripTimer=setTimeout(fill,250);
    }
    cursor.hidden=true;const observer=new ResizeObserver(layoutStrip);observer.observe(axis);
    const controls=el('div',undefined,'row'),read=button('读取本场弹幕',async()=>{if(busy)return;busy=true;read.disabled=true;notice.textContent='正在读取弹幕…';try{const result=await engine.danmaku(liveKey,snapshot.token);if(closed)return;rows=result.rows;page=0;minute=null;notice.textContent=`读取 ${rows.length} 条，跳过 ${result.skipped} 条。缺失用户名显示“未提供”。`;drawDanmaku();}catch(e){if(!closed)reportAt(read,e.message);}finally{busy=false;read.disabled=false;}},actionSlot(controls));
    const file=el('input');file.type='file';file.accept='.ass,.ssa';file.setAttribute('aria-label','导入 ASS 弹幕文件');file.onchange=async()=>{const f=file.files[0];if(!f)return;try{assert(f.size<=8*1024*1024,'文件超过 8 MiB');const result=parseDanmakuASS(await f.text());if(closed)return;rows=result.rows;page=0;minute=null;notice.textContent=`导入 ${rows.length} 条，跳过 ${result.skipped} 条。`;drawDanmaku();}catch(e){reportAt(file,e.message);}};actionSlot(controls).append(file);
    const calibration=el('details'),calibrationTitle=el('summary','时间校准（可选）'),origin=el('input');origin.type='number';origin.step='1';origin.value='0';origin.style.width='100px';origin.setAttribute('aria-label','ASS 零点相对开播秒数');const originLabel=el('label','ASS 零点相对开播（秒，可为负）：');originLabel.append(origin);calibrationTitle.style.cursor='pointer';calibration.append(calibrationTitle,originLabel);
    calibration.append(el('p','默认偏移 0 秒。正数推迟弹幕，负数提前。调整只影响后续切分，已有切点可先用“重置本次调整”清除。'+(session.missingSeconds?'本场录像有缺口，固定偏移可能无法对齐所有弹幕。':''),'note'));
    origin.oninput=()=>{
      calibrationTitle.textContent='时间校准（可选）'+(!origin.validity.valid?' · 请输入整数秒':Number(origin.value)?' · '+origin.value+' 秒':'');
      page=0;minute=null;drawDanmaku();
    };
    const offsetsBox=el('div',undefined,'cut-offsets'),highlights=el('div',undefined,'row'),before=el('input'),after=el('input'),topic=el('input');
    for(const [input,label,value]of [[before,'弹幕前（秒）','0'],[after,'弹幕后（秒）','30']]){input.type='number';input.min='0';input.max=String(CHUNK);input.step='1';input.value=value;input.style.width='90px';input.setAttribute('aria-label',label);const l=el('label',label);l.append(input);offsetsBox.append(l);}
    topic.type='text';topic.placeholder='专题主题，如：通过第三关';topic.setAttribute('aria-label','专题主题');highlights.append(topic);
    const search=el('input');search.type='text';search.placeholder='搜索用户或弹幕';search.setAttribute('aria-label','搜索用户或弹幕');const filter=el('div',undefined,'row');filter.append(search);button('显示全部分钟',()=>{minute=null;page=0;drawDanmaku();},filter);search.oninput=()=>{page=0;drawDanmaku();};
    const list=el('div',undefined,'list'),pager=el('div',undefined,'row');
    const keywords=el('input'),keywordLine=el('div',undefined,'row');
    keywords.type='text';keywords.placeholder='多个关键词用逗号分隔';keywords.setAttribute('aria-label','弹幕关键词');
    keywordLine.classList.add('keyword-tools');
    keywordLine.append(el('strong','关键弹幕切片'),keywords);
    offsetsBox.setAttribute('role','group');offsetsBox.setAttribute('aria-label','弹幕前后时长');
    const twice=el('input'),twiceLabel=el('label',' 弹幕后再切一刀');
    twice.type='checkbox';twice.setAttribute('aria-label','第二次切分');twiceLabel.prepend(twice);
    function cutTimes(both){
      const pre=before.valueAsNumber,post=both?after.valueAsNumber:0;
      assert([pre,post].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=CHUNK),
        (both?'弹幕前后秒数':'弹幕前秒数')+'须为 0 至 '+CHUNK+' 的整数');
      if(both)assert(pre+post>0,'弹幕前后秒数不能同时为 0');
      return {pre,post};
    }
    const cutFeedback=el('div',undefined,'cut-feedback');
    cutFeedback.setAttribute('role','alert');
    function reportAt(control,text){
      if(closed||!control.isConnected)return;
      cutFeedback.textContent=text;
      control.after(cutFeedback);
      cutFeedback.scrollIntoView({block:'nearest'});
    }
    dialog.addEventListener('input',()=>cutFeedback.remove(),true);
    dialog.addEventListener('click',event=>{
      if(event.target.closest('button'))cutFeedback.remove();
    },true);
    style.textContent+=`
      .cut-feedback{display:block;max-width:34ch;padding:5px 8px;border-radius:6px;background:#fff0ed;color:#a13e20;font-size:12px;overflow-wrap:anywhere}
      .action-slot{display:inline-flex;flex-direction:column;align-items:flex-start;vertical-align:top;max-width:100%}
      .keyword-tools .row{flex-basis:100%;margin:0}
      .single-cut{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 10px;background:#edf5fa;border-radius:8px}
      .publish-options{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;border:1px solid #d5e1ec;padding:6px 10px;border-radius:9px}
      .sticky-actions{flex-wrap:wrap}
      .sticky-actions .cut-feedback{max-width:45ch}
      .cut-feedback:empty{display:none}
      .cut-axis .boundary.new-cut{--marker:#c24e12;z-index:3}
      .cut-axis .boundary.first-cut .boundary-time{display:block}
    `;
    keywords.oninput=()=>{minute=null;page=0;search.value='';drawDanmaku();};
    function divide(useWindow,trigger){
      try{
        assert(rows.length,'请先读取本场弹幕或导入 ASS 文件');
        const {pre,post}=cutTimes(useWindow||twice.checked);
        const offsets=twice.checked?[-pre,post]:[-pre];
        const shift=mapping();
        const result=keywordCuts(cuts,rows,session,keywords.value,shift,useWindow?
          {before:pre,after:post,topic:topic.value}:null,offsets);
        const previous=new Set(cuts.flatMap(c=>[c.start,c.end]));
        cuts=result.cuts;drawCuts();
        const added=[...axis.querySelectorAll('.boundary')].filter(handle=>{
          const at=cuts[Number(handle.dataset.index)][handle.dataset.field];
          return !previous.has(at);
        });
        for(const handle of added)handle.classList.add('new-cut');
        const dividers=added.filter(h=>!h.classList.contains('shared-start'));
        const target=dividers[0]||axis.querySelector('.boundary');
        target.classList.add('first-cut');
        const summary='命中 '+result.hits+' 个时间点，新增 '+dividers.length+' 个切点，共 '+cuts.length+' 段。';
        hover.textContent=summary;
        notice.textContent='';
        target.scrollIntoView({block:'center',inline:'center'});
      }catch(error){
        reportAt(trigger,error.message);
      }
    }
    function actionSlot(parent){
      const slot=el('div',undefined,'action-slot');parent.append(slot);return slot;
    }
    const offsetLine=el('div',undefined,'row');
    offsetLine.append(twiceLabel);
    button('按命中时间切开',e=>divide(false,e.currentTarget),actionSlot(offsetLine));
    offsetLine.append(el('small','默认只在“弹幕前”切一刀。','note'));
    button('只取命中前后片段',e=>divide(true,e.currentTarget),actionSlot(highlights));
    keywordLine.append(offsetsBox,offsetLine,highlights,el('small','只取片段和逐条拆分均使用弹幕前后时长。','note'));
    const singleCut=el('div',undefined,'single-cut');
    singleCut.append(el('strong','逐条拆出片段'),el('small','时长和主题沿用上方设置。','note'));
    function mapping(){const n=Number(origin.value);assert(!origin.validity.badInput&&Number.isSafeInteger(n),'时间偏移必须为整数秒');return n;}
    function drawDanmaku(){
      bar.replaceChildren();list.replaceChildren();pager.replaceChildren();let shift;try{shift=mapping()+session.start-axisStart;}catch(e){reportAt(origin,e.message);return;}
      const terms=keywordTerms(keywords.value);list.scrollTop=0;
      const matches=terms.length?rows.filter(row=>terms.some(term=>row.text.toLowerCase().includes(term))):rows;
      const pattern=terms.length?new RegExp(terms.map(term=>term.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&')).join('|'),'giu'):null;
      function messageCell(text){
        const cell=el('td');let start=0;
        if(pattern)for(const match of text.matchAll(pattern)){
          cell.append(text.slice(start,match.index),el('mark',match[0]));
          start=match.index+match[0].length;
        }
        cell.append(text.slice(start));return cell;
      }
      const buckets=minuteBuckets(matches,shift,axisEnd-axisStart);
      for(const [min,items]of buckets){const b=button(String(items.length),()=>{minute=min;page=0;drawDanmaku();},bar);b.style.left=((min*60+30)/(axisEnd-axisStart)*100).toFixed(3)+'%';b.style.left=`clamp(8px, ${b.style.left}, calc(100% - 8px))`;b.title=`${cutClock(min*60)} · ${items.length} 条\n`+items.slice(0,12).map(r=>`${cutClock(r.offset+shift)} ${r.user}：${r.text}`).join('\n')+(items.length>12?'\n点击查看本分钟全部弹幕':'');b.onmouseenter=b.onfocus=()=>{hover.textContent=b.title;};b.setAttribute('aria-label',`${cutClock(min*60)}，${items.length} 条弹幕`);}
      const q=search.value.toLocaleLowerCase(),filtered=matches.map(r=>({...r,relative:r.offset+shift})).filter(r=>(minute===null||Math.floor(r.relative/60)===minute)&&(!q||(r.user+' '+r.text).toLocaleLowerCase().includes(q)));page=Math.min(page,Math.max(0,Math.ceil(filtered.length/50)-1));
      const table=el('table'),head=el('tr');for(const label of ['录像时间','用户','弹幕','专题片段'])head.append(el('th',label));table.append(head);
      for(const row of filtered.slice(page*50,page*50+50)){const tr=el('tr'),at=row.relative;tr.append(el('td',at<0?'-'+cutClock(-at):cutClock(at)),el('td',row.user),messageCell(row.text));const td=el('td'),b=button('拆出片段',()=>{
        try{const {pre,post}=cutTimes(true);const absolute=axisStart+Math.floor(at),index=cuts.findIndex(c=>absolute>=c.start&&absolute<c.end);assert(index>=0,'此弹幕不在当前待投稿片段内');const c=cuts[index],start=Math.max(c.start,absolute-pre),end=Math.min(c.end,absolute+post);const next=splitAround(cuts,index,start,end,topic.value);validateCuts(session,next,true,true);cuts=next;drawCuts();notice.textContent=`已拆出 ${cutClock(start-axisStart)}–${cutClock(end-axisStart)}${start>absolute-pre||end<absolute+post?'（已截断到当前段边界）':''}。当前仅修改草稿。`;}catch(e){reportAt(b,e.message);}
      },td);b.disabled=at<0||at>=axisEnd-axisStart;tr.append(td);table.append(tr);}list.append(table);if(!filtered.length)list.append(el('p','暂无匹配弹幕。可读取本场弹幕或导入 ASS。'));
      const prev=button('上一页',()=>{page--;drawDanmaku();},pager);prev.disabled=page===0;pager.append(el('span',`${filtered.length} 条 · 第 ${page+1}/${Math.max(1,Math.ceil(filtered.length/50))} 页${minute===null?'':' · '+cutClock(minute*60)}`));const next=button('下一页',()=>{page++;drawDanmaku();},pager);next.disabled=(page+1)*50>=filtered.length;
    }
    if(session.ranges.length>1){
      const breaks=session.ranges.slice(1).map(([a],i)=>cutClock(session.ranges[i][1]-axisStart)+'–'+cutClock(a-axisStart));
      intro.append(el('br'),el('strong','录像缺口 '+breaks.join('、')+'。可拖过缺口或合并相邻段，起止点须有录像。'));
    }
    function boundary(index,field){
      const c=cuts[index],adjIndex=field==='start'?index-1:index+1,other=field==='start'?'end':'start',linked=cuts[adjIndex]?.[other]===c[field];
      const range=[session.ranges[0][0],session.ranges.at(-1)[1]];
      let min=field==='start'?range[0]:c.start+1,max=field==='start'?c.end-1:range[1];
      if(linked){const adj=cuts[adjIndex];if(field==='start')min=Math.max(min,adj.start+1);else max=Math.min(max,adj.end-1);}
      else if(cuts[adjIndex]){if(field==='start')min=Math.max(min,cuts[adjIndex].end);else max=Math.min(max,cuts[adjIndex].start);}
      return {min,max,linked,adjIndex,other};
    }
    function moveBoundary(index,field,n,clamp=false,direction=0){
      const bounds=boundary(index,field);if(clamp)n=snapEdge(session.ranges,n,field,bounds.linked,bounds.min,bounds.max,direction);
      assert(Number.isInteger(n)&&n>=bounds.min&&n<=bounds.max,'分界超出可用范围或片段过短');
      const next=cuts.map(c=>({...c}));next[index][field]=n;if(bounds.linked)next[bounds.adjIndex][bounds.other]=n;
      validateCuts(session,next.map(c=>({...c,topic:'调整时间'})),true,true);cuts=next;return n;
    }
    function drawAxis(){
      axis.replaceChildren();const length=axisEnd-axisStart;
      for(let i=0;i<=8;i++){const tick=el('span',cutClock(length*i/8),'tick');tick.style.left=(i/8*100)+'%';axis.append(tick);}
      cuts.forEach((c,index)=>{const band=el('div',`${String(index+1).padStart(2,'0')} · ${c.topic}`,'cut-band');band.dataset.index=index;band.style.setProperty('--hue',String(195+index%4*18));axis.append(band);});
      for(let i=0;i<=cuts.length;i++)axis.append(el('div',undefined,'cut-mask'));
      const handles=cuts.flatMap((_,index)=>[[index,'start'],[index,'end']]);
      for(const [index,field]of handles){const limits=boundary(index,field),shared=limits.linked,h=el('button','','boundary');h.type='button';h.setAttribute('role','slider');h.dataset.index=index;h.dataset.field=field;h.classList.toggle('shared-start',shared&&field==='start');
        const name='片段 '+(index+1)+(field==='start'?' 起点':' 终点');
        h.setAttribute('aria-label',name+(shared?'（与片段 '+(limits.adjIndex+1)+' 联动）':''));
        h.setAttribute('aria-valuemin',String(limits.min-axisStart));h.setAttribute('aria-valuemax',String(limits.max-axisStart));const tip=el('span','','boundary-time');h.append(tip);axis.append(h);
        h.onpointerenter=e=>previewFrame(cuts[index][field],e.clientX,e.clientY,true);
        h.onfocus=()=>previewFrame(cuts[index][field],undefined,undefined,true);h.onblur=hideFrame;
        const finish=()=>{drawCuts();axis.querySelector(`[data-index="${index}"][data-field="${field}"]`)?.focus({preventScroll:true});};
        h.onkeydown=e=>{let n=cuts[index][field],step=e.shiftKey?10:1;if(['ArrowLeft','ArrowDown'].includes(e.key))n-=step;else if(['ArrowRight','ArrowUp'].includes(e.key))n+=step;else if(e.key==='Home')n=boundary(index,field).min;else if(e.key==='End')n=boundary(index,field).max;else return;e.preventDefault();moveBoundary(index,field,n,true,Math.sign(n-cuts[index][field]));finish();};
        h.onpointerdown=e=>{if(e.button!==0||busy)return;e.preventDefault();const initial=cuts.map(c=>({...c})),pointer=e.pointerId;h.focus({preventScroll:true});try{h.setPointerCapture(pointer);}catch(_){}h.classList.add('dragging');
          const move=event=>{if(event.pointerId!==pointer)return;const n=pointerTime(event.clientX);moveBoundary(index,field,n,true);drawCuts(false);paintAxis();notice.textContent='拖动分界会同步更新相邻两段；方向键微调 1 秒，Shift + 方向键微调 10 秒。';};
          const end=event=>{if(event.pointerId!==pointer)return;if(event.type==='pointercancel')cuts=initial;h.onpointermove=h.onpointerup=h.onpointercancel=h.onlostpointercapture=null;try{h.releasePointerCapture(pointer);}catch(_){}finish();};h.onpointermove=move;h.onpointerup=h.onpointercancel=h.onlostpointercapture=end;
        };
      }axis.append(cursor,playLine);axis.insertBefore(strip,axis.querySelector('.cut-band'));paintAxis();
    }
    function paintAxis(){
      const length=axisEnd-axisStart;for(const band of axis.querySelectorAll('.cut-band')){const c=cuts[Number(band.dataset.index)];band.style.left=((c.start-axisStart)/length*100)+'%';band.style.width=((c.end-c.start)/length*100)+'%';}
      // Each selected interval ends a masked gap. Merge skipped clips into the next gap.
      let from=axisStart,index=0;
      const masks=axis.querySelectorAll('.cut-mask');
      function shade(to){
        if(to<=from)return;
        const mask=masks[index++];mask.hidden=false;
        mask.style.left=((from-axisStart)/length*100)+'%';
        mask.style.width=((to-from)/length*100)+'%';
      }
      for(const c of cuts)if(c.publish!==false){shade(c.start);from=c.end;}
      shade(axisEnd);
      for(;index<masks.length;index++)masks[index].hidden=true;
      for(const h of axis.querySelectorAll('.boundary')){const i=Number(h.dataset.index),field=h.dataset.field,n=cuts[i][field];
        // Keep neighbouring targets on the same side independently reachable.
        const distance=Math.min(n-(cuts[i-1]?.[field]??-Infinity),(cuts[i+1]?.[field]??Infinity)-n);
        h.style.width=Number.isFinite(distance)?'clamp(8px,'+(distance/length*100)+'%,22px)':'22px';
        const ratio=(n-axisStart)/length;h.style.left=(ratio*100)+'%';h.dataset.edge=ratio<.05?'left':ratio>.95?'right':'';h.setAttribute('aria-valuenow',String(n-axisStart));h.setAttribute('aria-valuetext',cutClock(n-axisStart));h.querySelector('span').textContent=cutClock(n-axisStart);}
    }
    function drawCuts(redraw=true){
      if(redraw)saveDraft();
      segments.replaceChildren();cuts.forEach((c,index)=>{
        const box=el('div',undefined,'segment');box.style.setProperty('--hue',String(195+index%4*18));box.append(el('b',`片段 ${String(index+1).padStart(2,'0')}`),el('small',cutClock(c.end-c.start),'cut-duration'));const theme=el('input');theme.type='text';theme.className='topic';theme.value=c.topic;theme.setAttribute('aria-label',`片段 ${index+1} 主题`);theme.oninput=()=>{c.topic=theme.value;saveDraft();const band=axis.querySelector(`.cut-band[data-index="${index}"]`);if(band)band.textContent=`${String(index+1).padStart(2,'0')} · ${c.topic}`;};box.append(theme);if(c.end-c.start>CHUNK){box.style.borderColor='#dc6475';box.append(el('p','超过 1:59:50，请继续拆分后再应用。','notice'));}
        const missing=gapSeconds(session.ranges,c);
        if(missing)box.append(el('p','跨录像缺口 '+cutClock(missing)+' · 按一个片段提交，缺失画面无法恢复，实际时长以平台为准。','notice'));
        const publish=el('input'),publishLabel=el('label');
        publish.type='checkbox';publish.className='publish-cut';publish.checked=c.publish!==false;
        publish.setAttribute('aria-label','发布片段 '+(index+1));
        publish.onchange=()=>{c.publish=publish.checked;drawCuts();};
        publishLabel.append(publish,document.createTextNode(' 发布此段'));box.append(publishLabel);
        if(!publish.checked)box.style.background='#eef1f5';
        const times=el('div',undefined,'time-inputs');for(const [field,label]of [['start','开始'],['end','结束']]){
          const l=el('label',label+' '),text=el('input');text.type='text';text.value=cutClock(c[field]-axisStart);text.setAttribute('aria-label',`片段 ${index+1} ${label}时间`);
          text.onchange=()=>{try{moveBoundary(index,field,axisStart+cutTime(text.value));notice.textContent='分界已调整，相邻片段时间已同步。';drawCuts();}catch(e){reportAt(text,e.message);text.value=cutClock(c[field]-axisStart);}};l.append(text);times.append(l);
        }box.append(times);
        if(c.imported){
          const settings=el('div',undefined,'import-settings'),cover=el('select'),at=el('input'),tags=el('input'),problem=el('div',undefined,'import-error');
          for(const [id,text] of [['first','首帧'],['random','随机'],['at','指定'],['default','默认']])cover.append(new Option(text,id));
          cover.value=c.imported.mode;cover.setAttribute('aria-label','封面策略');
          at.placeholder='HH:MM:SS';at.setAttribute('aria-label','封面时间');at.hidden=cover.value!=='at';at.value=at.hidden?'':cutClock(c.imported.ts-axisStart);
          tags.value=c.imported.tags.join(',');tags.placeholder='标签（逗号分隔）';tags.setAttribute('aria-label','导入标签');
          settings.append(cover,at,tags,problem);box.append(settings);
          const validate=()=>{
            try{checkImportedCover(session,c);approvedVideoTags(c.imported.tags);problem.textContent='';}
            catch(e){problem.textContent=e.message;}
          };
          cover.onchange=at.onchange=tags.onchange=()=>{
            try{
              const values=approvedVideoTags(tags.value.trim()?tags.value.split(',').map(t=>t.trim()):[]);
              const edited={...c.imported,tags:values,mode:cover.value,ts:cover.value==='at'?axisStart+cutTime(at.value||cutClock(c.start-axisStart)):null};
              checkImportedCover(session,{...c,imported:edited});
              c.imported=edited;drawCuts();
            }catch(e){problem.textContent=e.message;cover.value=c.imported.mode;tags.value=c.imported.tags.join(',');at.value=c.imported.mode==='at'?cutClock(c.imported.ts-axisStart):'';}
          };
          validate();
        }
        const midpoint=button('从中间分成两段',()=>{try{const mid=snapEdge(session.ranges,Math.floor((c.start+c.end)/2),'end',true,c.start+1,c.end-1,0);assert(mid>c.start,'无可用分界，请调整片段范围');const next=splitAround(cuts,index,c.start,mid,c.topic);validateCuts(session,next,true,true);cuts=next;drawCuts();}catch(e){reportAt(midpoint,e.message);}},actionSlot(box));
        const following=cuts[index+1];
        if(following&&c.end<following.start&&gapSeconds(session.ranges,{start:c.end,end:following.start})===following.start-c.end){
          const join=button('跨缺口合并下一段',()=>{
            cuts.splice(index,2,{...c,end:following.end});drawCuts();
          },box);
          join.title='保留本段标题和发布选择，合并后请核对';
        }
        const remove=button('移除此段',()=>{cuts.splice(index,1);drawCuts();},box);remove.disabled=cuts.length===1;segments.append(box);
      });remember();
      const all=includedGroups().flatMap(g=>g.cuts).filter(c=>c.publish!==false);
      const long=all.some(c=>c.end-c.start>CHUNK);
      apply.disabled=busy||long||!all.length;
      apply.title=long?'请先拆分超长片段':'';
      count.textContent=(isImport(current)?'仅本导入组':includedGroups().length+' 组')+' · 共选 '+all.length+' 段';
      prefixLabel.hidden=replayLabel.hidden=isImport(current);
      apply.textContent=isImport(current)?'仅预览本组投稿':'应用分段并重新确认投稿';
      if(redraw){drawGroups();drawAxis();drawDanmaku();}
    }
    const actions=el('div',undefined,'row');const close=()=>{if(busy){reportAt(cancel,'正在读取或应用，请稍后关闭。');return;}closed=true;clearFrames();disposeZoom();layer.remove();timingLayer=null;cancelTiming=null;};cancelTiming=()=>{closed=true;clearFrames();disposeZoom();layer.remove();timingLayer=null;cancelTiming=null;};
    const count=el('strong'),appendReplay=el('input'),replayLabel=el('label');
    const defaults=snapshot.clips.filter(c=>c.liveKey===liveKey&&!c.manual&&!c.blocked);
    const groupPanel=el('section',undefined,'cut-groups'),nav=el('div',undefined,'group-nav'),groupTools=el('div',undefined,'row');
    const groupName=el('input'),groupInfo=el('small','','note');
    groupName.setAttribute('aria-label','分组名称');groupName.maxLength=32;
    groupPanel.append(el('strong','回放 · '+session.topic),nav,groupTools,groupInfo);
    groupTools.append(groupName);
    style.textContent+='.cut-groups{background:white;border:1px solid #dae6ee;padding:14px;border-radius:12px;margin:12px 0}.group-nav{display:flex;flex-wrap:wrap;gap:4px;margin:8px 0}.group-nav button{border-radius:18px;overflow-wrap:anywhere}.group-nav [aria-pressed=true]{background:#e4f6ff;color:#006e9a;border-color:#00a1d6;font-weight:650}.cut-groups input{max-width:175px}.cut-groups .row{flex-wrap:wrap}';
    function initialFor(g){
      if(g.id.startsWith('import-'))return g.original||g.cuts;
      if(g.id==='default')return defaults;
      const video=source.find(c=>videoId(c)===g.id);
      return video?[video]:scope;
    }
    const isImport=g=>g.id.startsWith('import-')||g.cuts.some(c=>c.imported);
    const includedGroups=()=>isImport(current)?[current]:groups.filter(g=>!isImport(g));
    function publicationGroups(){
      remember();
      const manual=[],replay=[];
      for(const g of includedGroups()){
        const initial=initialFor(g);
        const exact=g.cuts.map(c=>initial.find(v=>v.start===c.start&&v.end===c.end&&v.topic===c.topic&&!v.blocked));
        const unchanged=(g.id==='default'||g.id.startsWith('v-')&&!appendReplay.checked)&&!g.prefix&&exact.every(Boolean);
        if(unchanged){
          g.cuts.forEach((c,i)=>{if(c.publish!==false)replay.push({key:exact[i].key,id:g.id,name:g.name});});
        }else for(const c of g.cuts)manual.push({...c,groupId:g.id,groupName:g.name,highlightPrefix:g.prefix});
      }
      return [manual,replay,false];
    }
    function drawGroups(){
      nav.replaceChildren();
      for(const g of groups){
        if(isImport(g)&&!g.original)g.original=structuredClone(g.cuts);
        const selected=g.cuts.filter(c=>c.publish!==false);
        const label=g.name+' · '+selected.length+'/'+g.cuts.length+(selected.some(c=>c.end-c.start>CHUNK)?' 超长':'');
        const tab=button(label,()=>{if(!busy&&g!==current){remember();switchGroup(g);}},nav);
        tab.setAttribute('aria-pressed',String(current===g));tab.dataset.group=g.id;
      }
      groupName.value=current.name;
      removeGroup.textContent='移除当前组';removeGroup.disabled=groups.length===1||busy;
      groupInfo.replaceChildren(helpIcon('组内切片不能重叠。不同组可使用相同时间，投稿标题须不同。'+(current.id==='default'?' 修改默认分段的时间或主题后，本组按手动切片投稿。':'')));
    }
    function switchGroup(g){
      current.zoom=zoom.value;current.scroll=axisScroll.scrollLeft;
      current=g;cuts=g.cuts;prefixChoice.checked=g.prefix;
      zoom.value=g.zoom||'1';zoom.onchange();axisScroll.scrollLeft=g.scroll||0;
      if(axis.classList.contains('splitting'))splitButton.click();
      appendReplay.checked=groups.some(x=>x.id==='default');
      notice.textContent='';hideFrame();drawCuts();
    }
    groupName.onchange=()=>{
      current.name=groupName.value.trim()||current.name;drawGroups();saveDraft();
    };
    function addGroup(copy){
      if(busy)return;
      remember();
      const name=copy?current.name.slice(0,26)+' 副本':'分组 '+(groups.length+1);
      const group={id:(copy&&isImport(current)?'import-':'')+crypto.randomUUID(),name,prefix:copy&&current.prefix,cuts:copy?structuredClone(cuts):baseCuts(scope)};
      groups.push(group);switchGroup(group);
    }
    function openImport(){
      if(busy)return;
      remember();
      const panel=el('dialog',undefined,'json-import'),head=el('div',undefined,'row'),input=el('textarea'),file=el('input'),report=el('div'),grid=el('div'),footer=el('div',undefined,'row');
      panel.setAttribute('aria-label','导入 JSON');
      panel.oncancel=e=>e.stopPropagation();panel.onclose=()=>panel.remove();
      head.append(el('strong','批量导入 · '+session.topic),el('code',liveKey));
      button('复制场次标识',async()=>{try{await navigator.clipboard.writeText(liveKey);}catch{input.focus();report.textContent='请手动复制上方场次标识';}},head);
      head.append(helpIcon('时间从可用录像起点算起，结束秒不包含在片段内。导入仅新增独立草稿组。完整标题和标签会原样保留。'));
      file.type='file';file.accept='.json,application/json';file.setAttribute('aria-label','选择 JSON 文件');
      input.placeholder='粘贴 JSON 或选择文件';input.setAttribute('aria-label','切片 JSON');input.spellcheck=false;
      report.setAttribute('role','status');
      let data,revision=0;
      function reset(){revision++;data=null;report.replaceChildren();grid.replaceChildren();commit.disabled=true;}
      input.oninput=reset;
      file.onchange=async()=>{
        const f=file.files[0];if(!f)return;
        reset();const token=revision;input.value='';
        try{
          assert(f.size<=1048576,'文件请控制在 1 MB 以内');
          const text=await f.text();if(revision!==token)return;
          input.value=text;preview();
        }catch(e){if(revision===token)report.textContent=e.message;}
        finally{file.value='';}
      };
      function validate(){
        commit.disabled=true;report.replaceChildren();
        try{
          const result=importCuts(data,session,groups,snapshot.published||[]);
          report.append(el('strong',result.name+' · '+data.clips.length+' 段 · 选中 '+result.cuts.filter(c=>c.publish).length+' 段'));
          for(const message of result.errors)report.append(el('div',message,'import-error'));
          for(const message of result.warnings)report.append(el('div',message,'import-warning'));
          commit.disabled=!!result.errors.length;
          if(!commit.disabled)return result;
        }catch(e){report.textContent=e.message;}
      }
      function preview(){
        reset();
        try{
          assert(input.value.length<=1048576,'JSON 过长');
          data=JSON.parse(input.value.replace(/^\uFEFF/,''));
          validate();
          if(!Array.isArray(data?.clips)||data.clips.length>99)return;
          const table=el('table'),header=el('tr');
          for(const h of ['行','选','开始','结束','时长','完整标题','标签（逗号分隔）','封面'])header.append(el('th',h));
          table.append(header);
          for(const [i,row] of data.clips.entries()){
            if(!row||typeof row!=='object')continue;
            const tr=el('tr');tr.append(el('td',String(i+1)));
            const length=el('td');
            const durationCell=()=>{try{const seconds=cutTime(row.end)-cutTime(row.start);length.textContent=seconds>0?cutClock(seconds):'—';}catch{length.textContent='—';}};
            const changed=()=>{input.value=JSON.stringify(data,null,2);durationCell();validate();};
            for(const key of ['selected','start','end','title','tags','cover']){
              if(key==='title'){durationCell();tr.append(length);}
              const td=el('td'),node=el(key==='cover'?'select':'input');
              node.setAttribute('aria-label','第 '+(i+1)+' 条 '+key);td.append(node);tr.append(td);
              if(key==='selected'){
                node.type='checkbox';node.checked=row.selected!==false;node.onchange=()=>{row.selected=node.checked;changed();};
              }else if(key==='cover'){
                for(const [id,label] of [['random','随机'],['first','首帧'],['default','默认'],['at','指定']])node.append(new Option(label,id));
                node.value=row.cover?.mode||'';
                const at=el('input');at.placeholder='HH:MM:SS';at.value=row.cover?.time||'';at.hidden=node.value!=='at';td.append(at);
                node.onchange=at.oninput=()=>{at.hidden=node.value!=='at';row.cover=at.hidden?{mode:node.value}:{mode:'at',time:at.value};changed();};
              }else{
                node.value=key==='tags'&&Array.isArray(row.tags)?row.tags.join(','):row[key]??'';
                node.oninput=()=>{row[key]=key==='tags'?(node.value.trim()?node.value.split(',').map(v=>v.trim()):[]):node.value;changed();};
              }
            }
            table.append(tr);
          }
          grid.append(table);
        }catch(e){report.textContent='JSON 解析失败 · '+e.message;}
      }
      button('校验并预览',preview,footer);
      button('取消',()=>panel.close(),footer);
      const commit=button('创建独立草稿组',()=>{
        const result=validate();if(!result)return;
        try{
          assert(engine.snapshot===snapshot&&engine.scannedAccount()===snapshot.uid,'场次或账号已改变，请重新打开');
          const group={id:'import-'+crypto.randomUUID(),name:result.name,prefix:false,cuts:result.cuts};
          const added=group.cuts.map(c=>({...c,groupId:group.id,groupName:group.name,highlightPrefix:false}));
          const stored=cutDrafts.get(snapshot.uid,liveKey);
          const previous=stored?.cuts||[];
          assert(!previous.some(c=>c.groupName===group.name||added.some(item=>c.imported?.origin===item.imported.origin)),'已有相同分组或片段，请重新打开核对');
          assert(previous.every(c=>groups.some(g=>g.id===(c.groupId||''))),'存在未载入的草稿，请从回放卡片重新打开后导入');
          cutDrafts.save(snapshot.uid,liveKey,[...groupedDrafts(),...added],groups[0].prefix,appendReplay.checked);
          groups.push(group);panel.close();switchGroup(group);
          draftStatus.textContent='已导入 '+group.cuts.length+' 段 · 仅确认本组勾选项';
        }catch(e){report.textContent=e.message;}
      },footer,'primary');
      commit.disabled=true;
      panel.append(head,file,input,report,grid,footer);dialog.append(panel);panel.showModal();input.focus();
    }
    button('导入 JSON',openImport,groupTools,'primary');
    style.textContent+='.import-settings{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin:4px 0}.import-settings input{min-width:0;flex:1 1 95px}.import-settings .import-error{flex-basis:100%}dialog:has(>.cut-groups){width:min(1480px,97vw);padding:14px}.json-import{width:min(1400px,97vw);padding:14px}.json-import textarea{display:block;width:100%;height:92px;font:12px monospace;padding:6px}.json-import>div{margin:6px 0;overflow:auto}.json-import table{min-width:920px;width:100%;table-layout:fixed}.json-import :is(td,th){padding:3px}.json-import :is(td,th):nth-child(-n+2){width:34px}.json-import :is(td,th):nth-child(3),.json-import :is(td,th):nth-child(4),.json-import :is(td,th):nth-child(5){width:92px}.json-import :is(td,th):last-child{width:160px}.json-import td input:not([type=checkbox]){width:100%;font-size:12px}.json-import td:last-child input{width:85px}.import-error{color:#bf2039}.import-warning{color:#965409}';
    button('新建分组',()=>addGroup(false),groupTools);
    button('复制当前组',()=>addGroup(true),groupTools);
    const removeGroup=button('移除当前组',()=>{
      if(busy||groups.length<2)return;
      if(removeGroup.textContent!=='确认移除本组'){removeGroup.textContent='确认移除本组';return;}
      const i=groups.indexOf(current);
      groups.splice(i,1);switchGroup(groups[Math.max(0,i-1)]);
    },groupTools);
    appendReplay.type='checkbox';appendReplay.disabled=!defaults.length;
    let detachedDefault;
    const defaultGroup=()=>({id:'default',name:'默认分段回放',cuts:baseCuts(defaults),prefix:false});
    appendReplay.onchange=()=>{
      remember();
      if(appendReplay.checked){
        if(!groups.some(g=>g.id==='default'))groups.push(detachedDefault||defaultGroup());
      }else{
        detachedDefault=groups.find(g=>g.id==='default');
        groups=groups.filter(g=>g.id!=='default');
        if(!groups.length)groups.push({id:'',name:'手动切片',prefix:false,cuts:baseCuts(scope)});
        if(current.id==='default')return switchGroup(groups[0]);
      }
      drawCuts();
    };
    appendReplay.className='append-replay';
    replayLabel.append(appendReplay,document.createTextNode(' 追加默认投稿（独立分组）'));
    const prefixChoice=el('input'),prefixLabel=el('label');
    prefixChoice.type='checkbox';prefixChoice.className='highlight-prefix';
    prefixLabel.append(prefixChoice,document.createTextNode(' 本组标题加【直播切片】前缀'));
    prefixChoice.onchange=saveDraft;
    if(draft?.cuts?.length){
      try{
        const ranges=merge(source.map(c=>[c.start,c.end]));
        const restored=groupCuts(draft.cuts.map(c=>({...c,highlightPrefix:c.highlightPrefix??draft.prefix})));
        for(const g of restored){
          validateCuts(session,g.cuts.map(c=>({...c,topic:'草稿'})),true,true);
          assert(g.cuts.every(c=>typeof c.topic==='string'&&recordedEdges(ranges,c)),'范围不符');
        }
        if(draft.append&&!draft.cuts.some(c=>c.groupId!==undefined)&&defaults.length)restored.push(defaultGroup());
        const available=restored.filter(g=>g.id!=='default'||defaults.length);
        if(available.length){
          if(fromVideos){
            // Restored cuts outside the current selection stay editable but are not reselected.
            for(const g of available){
              if(isImport(g)||String(focusGroup).startsWith('import-'))continue;
              const picked=initial.find(a=>a.id===g.id);
              for(const c of g.cuts){
                if(!picked||!picked.cuts.some(x=>x.start<c.end&&c.start<x.end))c.publish=false;
              }
            }
            for(const g of initial)if(!available.some(a=>a.id===g.id))available.push(g);
          }
          groups=available;
          draftStatus.textContent='已恢复本场切片草稿 · 请核对分组、时间和标题';
        }
      }catch{draftStatus.textContent='草稿与当前录像范围不符，未恢复。继续编辑将覆盖草稿。';}
    }
    if(supplementary){
      const previous=groups===initial?[]:groups;
      const existing=previous.find(g=>g.id.startsWith('supp-'));
      const extra=existing||{id:'supp-'+crypto.randomUUID(),name:'补充投稿',prefix:false,cuts:baseCuts(scope)};
      for(const g of previous)if(g!==extra&&!isImport(g))for(const c of g.cuts)c.publish=false;
      groups=existing?previous:[...previous,extra];
      focusGroup=extra.id;
      heading.textContent='补充投稿 · '+session.topic;
      intro.textContent=(existing?'已恢复补充投稿草稿。':'已按整场可用录像建立独立分组。')+'允许与原稿重叠，请调整时间或取消不需要的段。其他草稿组已取消勾选，标题须与已有稿件不同。应用后还需确认投稿。';
    }
    current=groups.find(g=>g.id===focusGroup)||groups[0];
    cuts=current.cuts;prefixChoice.checked=current.prefix;
    appendReplay.checked=groups.some(g=>g.id==='default');
    actions.append(count);
    const publishOptions=el('div',undefined,'publish-options');
    publishOptions.append(prefixLabel,replayLabel);
    const cancel=button('取消调整',close,actionSlot(actions));button('重置本次调整',()=>{cuts=isImport(current)?structuredClone(initialFor(current)):baseCuts(initialFor(current));drawCuts();},actions);
    actions.append(publishOptions);
    const apply=button('应用分段并重新确认投稿',async()=>{if(busy||closed)return;busy=true;apply.disabled=true;saveDraft();try{const result=await engine.planHighlights(snapshot.token,scope.map(c=>c.key),liveKey,...publicationGroups());if(closed)return;busy=false;close();onApplied(result);}catch(e){reportAt(apply,e.message);}finally{busy=false;apply.disabled=false;}},actionSlot(publishOptions));apply.className='primary';
    heading.append(helpIcon(intro.textContent));actions.classList.add('sticky-actions');dialog.append(heading,draftStatus,groupPanel,clockNote,timeline,el('h4','片段详情'),segments,el('h4','弹幕素材'),controls,notice,calibration,keywordLine,filter,singleCut,list,pager,actions);dialog.oncancel=e=>{e.preventDefault();close();};shadow.append(style,dialog);document.body.append(layer);drawCuts();drawDanmaku();dialog.showModal();initialized=true;
  }
  const COMPACT_REVIEW=`
    dialog.compact{width:min(1580px,97vw)!important;max-width:97vw;max-height:95vh;box-sizing:border-box;padding:12px 16px;font:13px/1.4 system-ui}
    .compact .review h3,.compact .review p{margin:3px 0}
    .compact .cover-tools,.compact .dialog-actions,.compact .review>details{margin:5px 0;gap:6px;flex-wrap:wrap}
    .compact .review-list{max-height:calc(94vh - 204px)!important;min-height:90px;padding:0 8px}
    .compact .review-replay{padding:5px 0}.compact .review-group{margin:4px 0;padding:0 7px}
    .compact .group-head{padding:3px 0}.compact .group-head button,.compact .cover-tools button,.compact .dialog-actions button{padding:4px 9px;font-size:12px}
    .compact .review-group .cover-row{display:grid;grid-template-columns:104px minmax(0,1fr);align-items:center;gap:9px;border-bottom:1px solid #e3edf4;padding:5px 0}
    .compact .cover-row:last-child{border:none}.compact .cover-preview{display:block;width:104px;height:58px;object-fit:contain}
    .compact .cover-info{display:grid;align-items:center;grid-template-columns:minmax(260px,1fr) minmax(240px,1.16fr) 276px;gap:2px 10px;font-size:11px}
    .compact .cover-info>.title-input{grid-area:1/1;margin:0;padding:4px 6px;height:26px;font-size:13px}
    .compact .cover-info>small{grid-area:2/1;font-size:11px;color:#4b667f;line-height:16px}
    .compact .cover-info>.review-title-line{grid-area:3/1;gap:5px;font-size:11px}
    .compact .review-title-line label{display:none}.compact .review-title-line button{padding:0 4px;margin:0;font-size:11px}
    .compact .cover-info>.cover-actions{grid-area:1/3;margin:0;gap:3px;align-items:center}
    .compact .cover-actions button,.compact .tag-tools button{font-size:11px;line-height:16px;padding:2px 5px;margin:0}
    .compact .cover-info>.cover-message{grid-area:2/3;margin:0;line-height:15px}
    .compact .cover-info>.queue-result{grid-area:3/3;margin:0;line-height:15px;font-size:11px}
    .compact .cover-info>.note,.compact .cover-info>.review-title-error{grid-column:1/-1;margin:0}
    .compact .cover-info>.note:empty,.compact .tag-notice:empty,.compact .template-info:empty{display:none}
    .compact .cover-info>.tag-suggestions{grid-area:1/2/4/3;min-width:0;padding:0;margin:0;border:0;background:none}
    .compact .tag-suggestions>.tag-list{margin:0;gap:3px;align-items:center}
    .compact .tag-list .tag-chip button{font-size:11px;line-height:16px;min-height:0;height:auto;padding:1px 5px;margin:0}
    .compact .tag-list .tag-chip .tag-edit{padding:1px 4px}.compact .tag-edit svg{width:10px;height:10px}
    .compact .tag-list .tag-comparison{padding:2px 5px;border-radius:6px}
    .compact .tag-comparison h4,.compact .tag-variant small{font-size:10px;margin:0}
    .compact .tag-comparison .tag-variant{gap:3px;margin:0;padding:1px 0}
    .compact .tag-tools{margin:2px 0 0}.compact .tag-tools summary{font-size:11px;color:#1676a1;cursor:pointer}
    .compact .tag-tools input{margin:2px 0;padding:3px}.compact .tag-tools .help-icon{margin-left:6px}
    .compact .tag-tools .template-info{overflow-wrap:anywhere}
    .compact .review>h3{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .compact .review>h3 small{font-size:12px;font-weight:400;color:#92510e}
    .compact .review-replay>small{display:inline}
    .compact .urgent-actions:has(>button:not([hidden])){grid-column:1/-1}
    .compact .urgent-actions:not(:has(>button:not([hidden]))){display:none}
    @media(max-width:1100px){
      .compact .cover-info{grid-template-columns:minmax(0,1fr) 230px}
      .compact .cover-info>.cover-message{grid-area:1/2}
      .compact .cover-info>.queue-result{grid-area:2/2}
      .compact .cover-info>.tag-suggestions{grid-area:3/1/4/3}
      .compact .tag-tools[open]{display:block}
      .compact .tag-tools summary{display:inline-flex;gap:3px;margin-left:4px}
      .compact .tag-tools summary:before{content:'⋯'}

      .compact .tag-suggestions>.tag-list{display:inline-flex}.compact .tag-tools{display:inline-block;vertical-align:middle}
    }
    @media(max-width:760px){
      dialog.compact{padding:8px}.compact .review-group .cover-row{grid-template-columns:72px minmax(0,1fr);align-items:start;gap:5px}
      .compact .cover-preview{width:72px;height:44px}.compact .cover-info{display:flex;flex-direction:column;align-items:stretch;gap:3px}
      .compact .review-list{padding:0 3px;max-height:60vh!important}.compact .cover-info>.review-title-line{order:1}
      .compact .cover-info>.tag-suggestions{order:2;display:flex;align-items:center;gap:2px}
      .compact .cover-info>.tag-suggestions:has(.tag-tools[open]){display:block}
      .compact .tag-tools{flex:none;margin:0}
      .compact .cover-info>.title-input{height:23px;padding:2px 4px}
      .compact .review-group .cover-row{padding:3px 0}
      .compact .cover-info>.tag-suggestions>.tag-list::-webkit-scrollbar{height:0}
      .compact .cover-info>.tag-suggestions>.tag-list{scrollbar-width:none!important}
      .compact .cover-info>.tag-suggestions>.tag-list:focus-within{scrollbar-width:thin!important}
      .compact .cover-info>.cover-message:not(.error),.compact .cover-info>.queue-result.idle{display:none}
      .compact .cover-info>.tag-suggestions>.tag-list{flex-wrap:nowrap;max-width:calc(100% - 49px);overflow-x:auto;vertical-align:middle;scrollbar-width:thin}
      .compact .tag-chip{flex-shrink:0}.compact .tag-tools summary .help-icon{display:none}
      .compact .tag-tools[open] summary{color:#0b5779}
      .compact .cover-info>small{font-size:10px}
      .compact .cover-info>.tag-suggestions:has(.tag-tools[open])>.tag-list{max-width:100%;flex-wrap:wrap}
      .compact .cover-info:has(.tag-tools[open])>.cover-message{display:block}
    }`;
  function compactReview(body,queueMessage){
    const heading=body.querySelector('h3');
    heading.append(el('small','账号 '+plan.uid+' · 确认后逐段投稿，成功后可能公开'));
    const tips=[...body.querySelectorAll(':scope > p:not(.queue-message)')];
    heading.append(helpIcon([...tips.map(n=>n.textContent),queueMessage.textContent].join('\n')));
    tips.forEach(n=>n.remove());queueMessage.textContent='';
    for(const box of body.querySelectorAll('.cover-info>.tag-suggestions')){
      const tools=el('details',undefined,'tag-tools'),summary=el('summary','标签操作');
      const hint=box.querySelector(':scope > small');
      summary.append(helpIcon(hint.textContent));tools.append(summary);
      hint.remove();box.querySelector(':scope > strong').remove();
      for(const node of [...box.children])if(node.matches('button,div:not(.tag-list):not(.template-info)'))tools.append(node);
      box.append(tools);
      const info=box.parentElement;
      if(matchMedia('(max-width:1100px)').matches){
        summary.firstChild.textContent='更多';
        const actions=info.querySelector('.cover-actions');
        const urgent=el('div',undefined,'urgent-actions');
        urgent.append(...[...actions.querySelectorAll('.retry-publish,button:last-child')]);
        info.append(urgent);
        tools.append(info.querySelector('.review-title-line'),actions);
      }
    }
  }
  async function review(preservedDrafts={},preservedTags={}){
    if(reviewLayer?.isConnected||active||invalid||!plan||!chosen.size)return;
    if(plan.publicationsComplete===false){
      const original=plan,context=currentScanContext()?.key;let ready=false;
      await run(async()=>{
        const next=await engine.prepareReview(original.token);
        if(plan!==original||currentScanContext()?.key!==context){invalid=true;return;}
        plan=next;for(const key of chosen)if(!plan.clips.some(clip=>clip.key===key&&!clip.blocked))chosen.delete(key);render();ready=true;
        message(chosen.size?'完整去重和编号已核对，请确认最终标题与片段。':'所选片段已在完整核对中拦下，请查看对应投稿。');
      },'准备确认窗口：完整核对已有投稿和最终编号。');
      if(ready&&chosen.size)return review(preservedDrafts,preservedTags);return;
    }
    const snapshot=plan,selected=[...chosen].map(k=>plan.clips.find(c=>c.key===k));
    if(selected.some(c=>!c)){message('所选片段已失效，请重新扫描。',true);return;}
    const replays=reviewGroups(selected.sort((a,b)=>a.broadcastStart-b.broadcastStart||a.liveKey.localeCompare(b.liveKey)||Number(!!b.manual)-Number(!!a.manual)||a.start-b.start));
    const clips=[...replays.values()].flatMap(groups=>[...groups.values()].flatMap(g=>g.clips)),keys=clips.map(c=>c.key);
    if(clips.some(c=>!c||c.blocked)){message('所选片段已被拦下，请重新扫描。',true);return;}
    let closed=false,running=false,started=false,stopRequested=false,session;try{session=engine.beginReview(snapshot.token,keys);}catch(error){message(error.message,true);return;}const entries=[],dialog=el('dialog'),body=el('div',undefined,'review'),disposeZoom=installFrameZoom(dialog);
    body.append(el('h3',`确认投稿 ${clips.length} 段`),el('p',`使用当前账号 ${snapshot.uid} 向B站投稿。可逐段修改标题、补充主题，请核对标题、时间和封面；将按窗口顺序逐段发布，失败先跳过，成功后视频可能公开可见。`),el('p','手改标题自动保存 14 天，恢复后请核对日期和序号。封面时间自动保存；临时图片在确认后先上传为稳定地址，再投稿。随机取帧不会投稿，标题首尾空格会去除。','note'));
    const tools=el('div',undefined,'cover-tools'),progress=el('span','','cover-progress');button('全部使用默认封面',()=>{for(const entry of entries)useDefault(entry);},tools);tools.append(progress);body.append(tools);
    const timingButtons=[];
    function editGroup(liveKey,id){
      if(started||running)return;
      timingEditor(snapshot,liveKey,keys,result=>{
        const keep=entries.filter(e=>result.plan.clips.some(c=>c.key===e.clip.key&&c.topic===e.clip.topic&&!!c.highlightPrefix===!!e.clip.highlightPrefix));
        const drafts=Object.fromEntries(keep.map(e=>[e.clip.key,e.titleInput.value]));
        const tags=Object.fromEntries(keep.filter(e=>!e.clip.imported).map(e=>[e.clip.key,e.tagsUI.snapshot()]));
        close();plan=result.plan;
        if(result.plan.clips.some(c=>result.keys.includes(c.key)&&c.imported))chosen.clear();
        else for(const c of clips.filter(c=>c.liveKey===liveKey))chosen.delete(c.key);
        for(const key of result.keys)chosen.add(key);
        render();review(drafts,tags);
      },id);
    }
    const list=el('div',undefined,'review-list');body.append(list);
    const close=()=>{if(running){stopRequested=true;engine.stop();manuscriptEditor.stop();queueMessage.textContent='正在停止后续片段；当前请求结束后可关闭，已发出的请求不能撤销。';return;}closed=true;disposeZoom();for(const reader of readers.values())reader.close();engine.endReview(session);reviewRefresh=null;reviewRequests=null;reviewRefreshedCover=null;for(const e of entries)e.generation++;reviewLayer?.remove();reviewLayer=null;cancelReview=null;renderBusy();};cancelReview=()=>{if(started){stopRequested=true;engine.stop();manuscriptEditor.stop();queueMessage.textContent='已离开回放页，停止后续提交；本窗口保留标题和封面，请返回回放页后继续。';return;}close();};
    const queueMessage=el('p','已在打开本窗口前完成投稿去重和编号核对；提交复用录像范围与核对结果，不重复扫描，失败不自动重试。','queue-message');queueMessage.setAttribute('role','status');body.append(queueMessage);
    const requestDetails=el('details'),requestSummary=el('summary','请求记录（HTTP；不含Cookie/CSRF）'),requestLog=el('pre');requestLog.className='request-log';requestDetails.append(requestSummary,requestLog);body.append(requestDetails);
    reviewRequests=()=>{requestLog.textContent=[...new Set([...engine.events.filter(e=>e.route==='publish').slice(-24),...engine.events.slice(-16)])].sort((a,b)=>engine.events.indexOf(a)-engine.events.indexOf(b)).map(e=>`${new Date(e.at).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})} ${e.method||''} ${e.route||''} [${e.transport||env.transport()}] ${e.phase==='start'?'开始请求':e.http!==undefined?'HTTP '+e.http+(e.code!==undefined?' / code '+e.code:'')+(Number.isFinite(e.elapsedMs)?' / '+e.elapsedMs+'ms':''):''}${e.message?' · '+e.message:''}${e.error?' · '+e.error:''}${e.traceId?' · trace '+e.traceId:''}`).join('\n');};reviewRequests();
    const actions=el('div',undefined,'dialog-actions');const closeButton=button('取消',close,actions);
    const stopButton=button('停止后续',()=>{stopRequested=true;engine.stop();manuscriptEditor.stop();queueMessage.textContent='已请求停止后续片段，正在发出的请求不能撤销。';},actions);stopButton.hidden=true;
    const checkButton=button('刷新投稿状态',()=>execute([],true),actions);
    const tagsButton=button('补写已确认标签',async()=>{
      if(running||active||closed)return;running=true;stopRequested=false;active=true;update();renderBusy();
      try{const results=await manuscriptEditor.applyPublicationTags(entries.map(e=>e.clip.key),{shouldStop:()=>stopRequested||closed||!inRoute()});queueMessage.textContent=`标签处理：${results.filter(r=>r.state==='verified').length} 份已回读确认。无稿件ID的先刷新投稿状态；失败项可手动再次核对。`;}
      catch(error){queueMessage.textContent=error.message;}finally{running=false;active=false;render();renderBusy();update();}
    },actions);
    const submit=button('确认并开始投稿',()=>execute(entries.filter(e=>e.queueState==='pending')),actions,'primary danger');submit.disabled=true;body.append(actions);
    function taskState(entry){return ledger.tasks[entry.clip.key]?.state;}
    function status(entry){
      const t=ledger.tasks[entry.clip.key],state=t?.state;if(state==='sending'){entry.result.textContent='正在提交…';entry.result.className='queue-result tone-blue';}
      if(['accepted','processing','posted','duplicate','unknown','remote_failed','rejected'].includes(state)){
        entry.queueState=['rejected','remote_failed'].includes(state)?'failed':state==='unknown'?'unknown':'done';
        entry.result.textContent=(LABEL[state]||state)+(t.message?' · '+t.message:'');entry.result.className='queue-result '+(['rejected','remote_failed','unknown','duplicate'].includes(state)?'tone-red':state==='posted'?'tone-green':'tone-blue');
      }
      const locked=running||entry.queueState==='done'||entry.queueState==='unknown';
      entry.titleInput.disabled=locked;entry.restore.disabled=locked;if(entry.first)entry.first.disabled=locked||entry.pending;entry.random.disabled=locked||entry.pending;entry.defaultButton.disabled=locked;entry.refresh.disabled=locked||entry.pending||!['random','video'].includes(entry.choice.source)||!Number.isInteger(entry.choice.ts);
      entry.edit.hidden=!t?.avid;entry.edit.disabled=running;
      entry.tagsUI?.disable(locked);if(entry.tagResult)entry.tagResult.textContent=tagUpdateText(t);
      entry.retry.hidden=!['failed','unknown'].includes(entry.queueState);
      entry.retry.textContent=entry.queueState==='unknown'?'核对投稿结果':'发布此段';entry.retry.disabled=running||(entry.queueState!=='unknown'&&(entry.tagsUI?.pending()||entry.pending||entry.savePending||entry.saveError||entry.needsChoice||!entry.imageLoaded||entry.titleInput.getAttribute('aria-invalid')==='true'));
    }
    async function execute(targets,checkOnly=false){
      if(closed||running||active||invalid||plan!==snapshot||!inRoute())return;
      if(targets.some(e=>e.tagsUI.pending()))return;
      const checked=update();if(!checkOnly&&(!targets.length||targets.some(e=>e.pending||e.savePending||e.saveError||e.needsChoice||!e.imageLoaded||checked.errors[e.clip.key])))return;
      const frozen=targets.map(entry=>({entry,title:checked.titles[entry.clip.key],cover:{...entry.choice},tags:entry.tagsUI.values()}));
      running=true;stopRequested=false;started=started||!checkOnly;batchActive=!checkOnly;active=true;renderBusy();update();
      try{
        if(checkOnly){await engine.reconcile();for(const e of entries)status(e);queueMessage.textContent='已核对最新状态；结果不明的片段仍禁止重发。';return;}
        for(const {entry,title,cover,tags}of frozen){
          if(stopRequested||closed)break;
          entry.result.textContent='等待提交…';entry.result.className='queue-result tone-blue';queueMessage.textContent=`正在处理第 ${entries.indexOf(entry)+1}/${entries.length} 段：${title}`;
          try{
            if(['rejected','remote_failed'].includes(taskState(entry)))await engine.allowRetry([entry.clip.key]);
            if(stopRequested||closed||!inRoute())break;
            await engine.publish([entry.clip.key],snapshot.token,{[entry.clip.key]:cover},{[entry.clip.key]:title},{[entry.clip.key]:tags});
            if(engine.stopped)stopRequested=true;status(entry);
            if(!stopRequested&&entry.queueState==='pending'){entry.queueState='failed';entry.result.className='queue-result tone-red';entry.result.textContent='本段未提交，请单独点击发布。';}
          }catch(error){
            status(entry);
            if(!['done','unknown','failed'].includes(entry.queueState))entry.queueState='failed';
            entry.result.textContent=error.message+(taskState(entry)==='unknown'?' · 先核对结果，禁止直接重发':' · 已跳过，请手动点击发布此段');entry.result.className='queue-result tone-red';addLog(entry.titleInput.value+'：'+error.message,'error');
          }
        }
        const failed=entries.filter(e=>['failed','unknown'].includes(e.queueState)).length,pending=entries.filter(e=>e.queueState==='pending').length;
        queueMessage.textContent=stopRequested?`队列已停止；还有 ${pending} 段未处理。标题和封面已保留。`:`本轮处理结束：${failed} 段失败或待核对，${pending} 段待发布。失败项请逐段点击，窗口将保持打开。`;
        const outstanding=entries.filter(e=>{const t=ledger.tasks[e.clip.key];return t?.approvedTags?.length&&t.tagUpdate?.state!=='verified'&&['accepted','processing','posted'].includes(t.state);});
        if(outstanding.length)queueMessage.textContent+=' 本页会在稿件进入审核后自动补写标签，可关闭此窗口。';
      }catch(error){queueMessage.textContent=error.message;addLog(error.message,'error');}
      finally{running=false;active=false;batchActive=false;render();renderBusy();update();}
    }
    function update(){
      if(closed)return;const drafts=Object.fromEntries(entries.map(e=>[e.clip.key,e.titleInput.value])),checked=validateTitleDrafts(clips,drafts,(snapshot.published||[]).filter(p=>!entries.some(e=>e.queueState==='done'&&ledger.tasks[e.clip.key]?.sliceId===p.sliceId)));
      for(const e of entries){const error=checked.errors[e.clip.key]||'';e.titleError.textContent=error;e.titleInput.setAttribute('aria-invalid',String(!!error));e.titleCount.textContent=`${e.titleInput.value.trim().length}/80`;const img=e.imageBox.querySelector('img');if(img)img.alt=(checked.titles[e.clip.key]||e.clip.title)+' 投稿封面';}
      const ready=entries.filter(e=>!e.pending&&!e.savePending&&!e.saveError&&!e.needsChoice&&e.imageLoaded).length,invalidTitles=Object.keys(checked.errors).length;progress.textContent=`封面已就绪 ${ready}/${clips.length}${invalidTitles?' · '+invalidTitles+' 个标题待修改':''}`;
      const pending=entries.filter(e=>e.queueState==='pending');submit.textContent=started?'继续发布未处理片段':'确认并开始投稿';submit.disabled=!pending.length||pending.some(e=>e.tagsUI?.pending()||e.pending||e.savePending||e.saveError||e.needsChoice||!e.imageLoaded||checked.errors[e.clip.key])||running||active||invalid||plan!==snapshot;for(const b of timingButtons)b.disabled=running||started;checkButton.disabled=running||tagRunning;tagsButton.disabled=running||tagRunning||!entries.some(e=>ledger.tasks[e.clip.key]?.approvedTags?.length&&ledger.tasks[e.clip.key]?.tagUpdate?.state!=='verified');closeButton.textContent=running?'停止后再关闭':started?'关闭窗口':'取消';stopButton.hidden=!running;for(const e of entries)status(e);return checked;
    }
    function showImage(entry){
      const version=++entry.imageVersion;entry.imageLoaded=false;const img=el('img');img.className='cover-preview';img.tabIndex=0;img.title='悬停或聚焦放大查看封面';img.alt=entry.clip.title+' 投稿封面';img.referrerPolicy='no-referrer';
      img.onload=()=>{if(closed||version!==entry.imageVersion)return;entry.imageLoaded=true;update();};
      img.onerror=()=>{if(closed||version!==entry.imageVersion)return;entry.imageLoaded=false;entry.needsChoice=true;entry.status.textContent='封面无法加载，请重新随机或选择默认封面。';entry.status.classList.add('error');update();if(!running&&entry.choice.source==='random'&&!['done','unknown'].includes(entry.queueState)){const video=entry.previewRecoveryAttempted;entry.previewRecoveryAttempted=true;queueMicrotask(()=>{if(!closed&&!running&&version===entry.imageVersion)void randomize(entry,true,entry.choice.ts,true,video);});}};
      entry.imageBox.replaceChildren(img);img.src=entry.choice.url;update();
    }
    function persist(entry){
      const version=++entry.saveVersion;entry.savePending=true;entry.saveError=false;update();
      void engine.saveCoverChoice(entry.clip.key,{...entry.choice}).then(()=>{
        if(closed||version!==entry.saveVersion)return;entry.saveError=false;
      }).catch(error=>{
        if(closed||version!==entry.saveVersion)return;entry.saveError=true;entry.status.textContent='封面选择保存失败：'+error.message+'。请重新选择封面。';entry.status.classList.add('error');
      }).finally(()=>{if(!closed&&version===entry.saveVersion){entry.savePending=false;update();}});
    }
    const readers=new Map(),failedSources=new Set();
    let frameQueue=Promise.resolve();
    function captureVideo(clip,manual,current,ts){
      const work=frameQueue.then(async()=>{
        if(!current())return;
        const source=snapshot.sessions.find(s=>s.liveKey===clip.liveKey);
        if(ts===undefined&&failedSources.has(source)){
          assert(manual,'本场录像读取失败，请手动重试');
          engine.previewStreams.delete(source);failedSources.delete(source);
        }
        let reader=readers.get(source);
        if(!reader){
          reader=replayPreview(()=>engine.replaySources(snapshot,source),readReplayMedia,(files,offset,signal)=>decodeReplayFrame(files,offset,signal,true));
          readers.set(source,reader);
        }
        try{return await (ts===undefined?engine.firstCover(clip.key,reader):engine.videoCover(clip.key,reader,ts));}
        catch(error){reader.close();readers.delete(source);if(!closed&&ts===undefined)failedSources.add(source);throw error;}
      });
      frameQueue=work.catch(()=>{});
      return work;
    }
    async function firstFrame(entry,manual){
      if(closed||running||entry.pending||['done','unknown'].includes(entry.queueState))return;
      if(manual)entry.manual=true;
      const generation=++entry.generation,{clip}=entry;
      entry.pending=true;entry.needsChoice=true;entry.status.classList.remove('error');
      entry.status.textContent='正在读取切片首帧…';update();
      const current=()=>!closed&&generation===entry.generation;
      const work=captureVideo(clip,manual,current);
      try{
        const choice=await work;if(!current())return;
        entry.choice=choice;entry.needsChoice=false;entry.status.textContent='切片首帧 · '+stamp(clip.start);
        showImage(entry);persist(entry);
      }catch(error){
        if(current()){entry.status.textContent=error.message+'，或手动选择其他封面。';entry.status.classList.add('error');}
      }finally{if(current()){entry.pending=false;update();}}
    }
    function useDefault(entry){
      if(running||['done','unknown'].includes(entry.queueState))return;entry.manual=true;entry.generation++;entry.pending=false;entry.needsChoice=false;entry.choice={source:'default',url:entry.clip.defaultCover||entry.clip.cover,ts:null};
      entry.random.disabled=false;entry.status.textContent='使用本场默认封面';entry.status.classList.remove('error');showImage(entry);persist(entry);
    }
    async function randomize(entry,manual,restoreTimestamp,recovering=false,video=false){
      if(closed||running||['done','unknown'].includes(entry.queueState)||entry.pending&&manual||!manual&&entry.manual)return;
      if(manual)entry.manual=true;entry.previewRecoveryAttempted=recovering;const generation=++entry.generation;entry.pending=true;entry.needsChoice=false;entry.random.disabled=true;entry.status.classList.remove('error');entry.status.textContent=restoreTimestamp===undefined?'正在随机读取本片段关键帧…':'正在复用上次封面时间 '+stamp(restoreTimestamp)+'…';update();
      try{
        const current=()=>!closed&&generation===entry.generation;
        const capture=ts=>{
          if(!current())return;
          entry.status.textContent='正在从录像截取视频帧 · '+stamp(ts);
          return captureVideo(entry.clip,manual,current,ts);
        };
        const choice=await (restoreTimestamp!==undefined&&(video||entry.choice.source==='video')?capture(restoreTimestamp):
          engine.randomCover(entry.clip.key,entry.lastTimestamp,restoreTimestamp,capture));
        if(!current())return;if(recovering&&choice.ts!==restoreTimestamp)throw new Error('重新取图返回了不同时间点，请手动选择并确认');
        entry.choice=choice;entry.needsChoice=false;entry.lastTimestamp=choice.ts;entry.status.textContent=choice.source==='video'?'录像截图 · '+stamp(choice.ts):`${restoreTimestamp===undefined?'随机关键帧':'复用上次关键帧'} · ${stamp(choice.ts)} 附近`;entry.random.textContent='重新随机';showImage(entry);persist(entry);
      }catch(error){
        if(closed||generation!==entry.generation)return;
        entry.needsChoice=true;entry.status.textContent=`${restoreTimestamp===undefined?'随机帧未取得':'按原时间取图失败'}：${error.message}。请重试或选择默认封面。`;entry.status.classList.add('error');
      }finally{if(!closed&&generation===entry.generation){entry.pending=false;entry.random.disabled=false;update();}}
    }
    const sections=new Map();
    for(const [liveKey,groups] of replays){
      const source=snapshot.sessions.find(s=>s.liveKey===liveKey),block=el('section',undefined,'review-replay');
      block.append(el('strong','回放 · '+(source?.topic||liveKey)),el('small',' · '+stamp(source?.start??groups.values().next().value.clips[0].broadcastStart)+' · '+groups.size+' 组'));
      list.append(block);
      for(const g of groups.values()){
        const section=el('section',undefined,'review-group'),head=el('div',undefined,'group-head');
        head.append(el('h4',g.name+' · '+g.clips.length+' 段'));
        timingButtons.push(button('弹幕与切片',()=>editGroup(liveKey,g.id),head));
        section.append(head);block.append(section);
        for(const c of g.clips)sections.set(c.key,section);
      }
    }
    for(const clip of clips){
      const section=sections.get(clip.key);
      const item=el('div',undefined,'cover-row'),imageBox=el('div'),info=el('div',undefined,'cover-info'),titleLine=el('div',undefined,'review-title-line'),label=el('label','标题'),titleCount=el('span','','review-title-count'),titleInput=el('input'),titleError=el('div','','review-title-error');
      titleInput.type='text';titleInput.className='title-input';titleInput.id='bcr-review-title-'+entries.length;titleInput.value=preservedDrafts[clip.key]??readDraft(snapshot.uid,clip.liveKey)?.titles?.[clip.key]??clip.title;titleInput.placeholder='补充本段主题';titleInput.setAttribute('aria-label','片段标题 '+clip.title);titleInput.setAttribute('aria-describedby',titleInput.id+'-error');label.htmlFor=titleInput.id;titleError.id=titleInput.id+'-error';titleError.setAttribute('role','alert');
      titleLine.append(label,titleCount);const restore=button('恢复自动标题',()=>{titleInput.value=clip.automaticTitle||clip.title;saveTitle();},titleLine,'restore-title');
      function saveTitle(event){
        if(!event?.isComposing)entry.tagsUI.refreshTitle();
        try{cutDrafts.title(snapshot.uid,clip,titleInput.value===(clip.automaticTitle||clip.title)?null:titleInput.value);}
        catch{queueMessage.textContent='标题草稿保存失败，请先复制标题再刷新';}
        update();
      }
      titleInput.oninput=titleInput.oncompositionend=saveTitle;titleInput.onblur=()=>{titleInput.value=titleInput.value.trim();saveTitle();};
      info.append(titleLine,titleInput,titleError,el('small',`${stamp(clip.start)} → ${stamp(clip.end)} · ${duration(clip.end-clip.start)}${clip.gapSeconds?"（含录像缺口 "+cutClock(clip.gapSeconds)+"）":""}`));
      const buttons=el('div',undefined,'cover-actions'),status=el('div',clip.manual?'等待读取切片首帧':'等待随机读取关键帧','cover-message');
      const entry={clip:{...clip},previewRecoveryAttempted:false,saveVersion:0,savePending:false,saveError:false,queueState:'pending',restore,imageBox,status,titleInput,titleError,titleCount,choice:{source:'default',url:clip.defaultCover||clip.cover,ts:null},pending:false,needsChoice:true,imageLoaded:false,imageVersion:0,generation:0,manual:false,lastTimestamp:undefined};
      if(clip.manual)entry.first=button('使用首帧',()=>firstFrame(entry,true),buttons);
      entry.random=button('随机一帧',()=>randomize(entry,true),buttons);entry.refresh=button('按原时间取图',()=>randomize(entry,true,entry.choice.ts),buttons);entry.defaultButton=button('默认封面',()=>useDefault(entry),buttons);entry.retry=button('发布此段',()=>execute(entry.queueState==='unknown'?[]:[entry],entry.queueState==='unknown'),buttons,'retry-publish');entry.retry.hidden=true;entry.edit=button('继续编辑稿件',()=>{const t=ledger.tasks[clip.key];if(!t?.avid)return;close();openManuscriptEditor([{avid:t.avid,title:t.clip.title,state:LABEL[t.state]}]);},buttons);entry.edit.hidden=true;entry.result=el('div','待确认发布','queue-result idle');entry.tagResult=el('div','','note');info.append(buttons,status,entry.result,entry.tagResult);entry.tagsUI=tagChooser(info,{uid:snapshot.uid,label:clip.title,title:()=>titleInput.value,explicit:clip.imported?.tags,saved:preservedTags[clip.key]},()=>{if(clip.imported){try{cutDrafts.tags(snapshot.uid,clip,entry.tagsUI.values());}catch(e){queueMessage.textContent=e.message;}}update();});item.append(imageBox,info);section.append(item);entries.push(entry);showImage(entry);
    }
    body.append(el('p','已选标签会随任务保存。请保持回放页打开，进入审核后自动补写。关闭窗口不影响等待，离开页面后下次返回继续。','note'));
    compactReview(body,queueMessage);dialog.className='compact';
    dialog.append(body);dialog.oncancel=event=>{event.preventDefault();close();};reviewLayer=el('div');reviewLayer.id='bcr-review';const modalRoot=reviewLayer.attachShadow({mode:'open'}),tagStyle=el('style');tagStyle.textContent='.review-replay{padding:14px 0}.review-replay>strong{font-size:15px;color:#12668b}.review-group{background:#fff;border:1px solid #dce6ef;border-radius:10px;margin:10px 0;padding:0 12px}.group-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:1px solid #dce6ef}.group-head h4{margin:0;overflow-wrap:anywhere}.review-group .cover-row{padding:12px 0}.tag-suggestions{background:#edf5fa;border-radius:6px;padding:8px;margin-top:8px}.tag-suggestions label{display:inline-flex;gap:4px;margin:4px 10px 4px 0}.tag-suggestions input[type=checkbox]{width:auto;margin:0}.tag-suggestions small{display:block}.tag-suggestions button{font-size:11px;padding:4px 6px}';tagStyle.textContent+=COMPACT_REVIEW;modalRoot.append(root.querySelector('style').cloneNode(true),tagStyle,dialog);document.body.append(reviewLayer);dialog.showModal();
    reviewRefreshedCover=(key,choice)=>{const entry=entries.find(e=>e.clip.key===key);if(closed||!entry)return;entry.generation++;entry.choice={...choice};entry.lastTimestamp=choice.ts;entry.previewRecoveryAttempted=true;entry.needsChoice=false;entry.status.classList.remove('error');entry.status.textContent='已按原时间重新取图 · '+stamp(choice.ts)+' 附近';showImage(entry);};
    reviewRefresh=()=>{if(!closed)update();};
    // Restore the saved timestamp with a fresh API read; never trust an expired image URL.
    const savedChoices=engine.savedCoverChoices(keys);savedChoices.catch(()=>{});
    let next=0;async function worker(){
      let saved;try{saved=await savedChoices;}catch(error){if(!closed){for(const e of entries)if(!e.manual){e.status.textContent='无法读取封面选择：'+error.message+'；可手动重新随机或选择默认封面。';e.status.classList.add('error');}update();}return;}
      while(!closed&&next<entries.length){const entry=entries[next++];if(entry.manual)continue;const old=saved[entry.clip.key];
        const imported=entry.clip.imported;
        if(!old&&imported?.mode==='at')await randomize(entry,false,imported.ts,false,true);
        else if(!old&&imported?.mode==='random')await randomize(entry,false);
        else if(old?.source==='default'||!old&&imported?.mode==='default')useDefault(entry);
        else if(old?.source==='video')await randomize(entry,false,old.ts,false,true);
        else if(entry.clip.manual&&old?.source!=='random')await firstFrame(entry,false);
        else await randomize(entry,false,old?.source==='random'?old.ts:undefined);
      }
    }
    void worker();void worker();update();
  }
  async function resetFailed(keys){
    if(!plan||invalid){message('请先扫描回放。');return;}
    const next=await engine.allowRetry(keys);syncLedger(uid,next);render();
    message(`已重置 ${keys.length} 段为待投稿，原序号已保留。可直接重新选择并确认；本次操作没有投稿。`);addLog('已按初始检查及本地记录重置明确失败的片段，保留编号与封面选择。');
  }
  async function retry(){
    if(!plan||invalid){message('请先扫描回放。');return;}
    const l=await engine.load(uid),keys=Object.keys(l.tasks).filter(k=>['rejected','remote_failed','duplicate'].includes(l.tasks[k].state)&&Number(l.tasks[k].attempts)>0&&plan.clips.some(c=>c.key===k));
    if(!keys.length){message('没有可重置的明确失败任务。结果不明的任务不会重发。');return;}
    await resetFailed(keys);
  }
  function mount(){
    if(host)return;host=el('div');host.id='bili-cloud-replay-helper';host.style.cssText='position:fixed;z-index:2147483646;overflow:hidden;min-width:280px;min-height:56px';document.body.append(host);root=host.attachShadow({mode:'open'});
    const style=el('style');style.textContent=`:host{font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;color:#263445}*{box-sizing:border-box}button,input,select{font:inherit}button,a,input,select{outline-offset:3px}button{cursor:pointer;white-space:nowrap;background:#fff;color:#344559;border:1px solid #d9e1e9;border-radius:7px;padding:7px 11px}button:hover{background:#f0f7fc}button:disabled{opacity:.45;cursor:not-allowed}button.primary{background:#00a1d6;color:white;border-color:#00a1d6}button.danger{background:#ec5277;border-color:#ec5277}button.stop{color:#ba334d;border-color:#edbfca}a{color:#008dbb;text-decoration:none;margin-right:12px}input[type=text],input:not([type]),select{border:1px solid #dbe3ec;border-radius:6px;padding:7px 9px;background:#fff;color:#263445}input[type=checkbox]{accent-color:#00a1d6;flex-shrink:0;width:15px;height:15px}small{display:block;color:#6a7b8b;font-size:11px}.panel{height:100%;display:flex;flex-direction:column;background:#fff;border:1px solid #dbe3ec;border-radius:13px;box-shadow:0 12px 36px #18344d2b;overflow:hidden}.head{min-height:55px;display:flex;align-items:center;gap:10px;padding:10px 14px;background:#f5fbfe;cursor:move;touch-action:none;border-bottom:1px solid #e8eef3}.head:focus-visible{outline:2px solid #00a1d6;outline-offset:-2px}.head-title{font-size:14px;flex:1}.phase{font-size:11px;color:#0088b4;background:#e3f7ff;border-radius:20px;padding:3px 7px}.toggle,.inline-mode{padding:4px 8px;font-size:11px}.body{min-height:0;display:flex;flex-direction:column;flex:1}.intro{padding:9px 14px 0;font-size:11px;color:#677b8c}.metrics{display:grid;grid-template-columns:repeat(4,1fr);padding:8px 14px;gap:7px}.metric{background:#f7f9fc;border:1px solid #edf1f5;border-radius:8px;padding:6px 10px;color:#687c8d;font-size:11px}.metric b{display:block;color:#233d52;font-size:20px;line-height:1.25}.tools{display:flex;gap:7px;flex-wrap:wrap;padding:2px 14px 8px}.options{padding:0 14px 7px;display:flex;gap:16px;flex-wrap:wrap;font-size:11px;color:#697a8b}.options label,.session-actions label{display:flex;align-items:center;gap:5px}.progress-box{padding:0 14px 6px}.progress-label{font-size:11px;color:#0087b3;margin-bottom:3px}.progress-box.idle progress{opacity:.35}progress{width:100%;height:5px;accent-color:#00a1d6;display:block}.message{margin:0 14px 7px;padding:6px 9px;border-radius:6px;background:#f2f8fc;color:#49677d;font-size:11px;white-space:pre-wrap}.message.error{background:#fff0f2;color:#a92d48}.settings-view{overflow:auto;padding:0 14px 16px;min-height:0}.settings-view fieldset{margin:0;border:0;padding:0;min-width:0}.settings-view strong{display:block;padding:12px 0 5px;color:#087ca8;border-bottom:1px solid #e4ebf2}.settings-view label{display:flex;align-items:center;justify-content:space-between;gap:5px;margin:8px 0}.settings-view input[type=number]{width:90px}.settings-view small{display:block;color:#64758b}.settings-view button{margin:12px 6px 0 0}.tabs{display:flex;flex-wrap:wrap;gap:0 14px;border-bottom:1px solid #e4ebf2;margin:0 14px}.tabs button{border:none;border-bottom:2px solid transparent;border-radius:0;padding:7px 0;background:none}.tabs button[aria-selected=true]{color:#0092c6;border-bottom-color:#00a1d6;font-weight:650}.workspace{flex:1;min-height:0;display:flex;flex-direction:column}.plan-view{flex:1;min-height:0;display:flex;flex-direction:column}.filters{display:flex;gap:7px;padding:8px 14px}.search{width:100%;min-width:60px}.filter-state{width:112px}.list,.tasks-view,.logs-view{min-height:0;overflow:auto;flex:1;padding:0 14px 10px;scrollbar-width:thin}.session{border:1px solid #e2e9f0;border-radius:9px;margin-bottom:9px;overflow:hidden}.session summary{display:flex;justify-content:space-between;align-items:center;gap:12px;cursor:pointer;background:#fafcfe;padding:9px 11px;list-style:none}.session summary:before{content:'▸';color:#86a0b3}.session[open] summary:before{content:'▾'}.session summary>div{flex:1}.badge{font-size:10px;color:#7e8a96;white-space:nowrap}.badge.good{color:#008d6f}.session-body{padding:0 10px 8px}.session-body>input{width:100%;margin:6px 0}.session-actions{display:flex;justify-content:space-between;align-items:center;font-size:11px;padding-top:7px}.clip{border-top:1px solid #edf1f5;padding:8px 0}.clip label{display:flex;align-items:flex-start;gap:7px}.clip input{margin-top:3px}.clip-content{min-width:0;display:flex;flex-direction:column;gap:2px;overflow-wrap:anywhere}.clip b{font-size:12px;font-weight:600}.state{display:inline-block;font-size:11px;color:#008d6b;margin:0}.state.blocked{color:#8a7682}.muted{color:#8a98a6;font-size:11px}.note{font-size:11px;color:#8b98a7;margin:4px 0}.error{color:#bf3656}.foot{border-top:1px solid #e4ebf2;padding:9px 14px;display:flex;align-items:center;gap:12px;background:#fff}.foot .selection{flex:1;color:#576e82;font-size:12px}.foot button{padding:8px 16px}.empty{padding:30px 10px;text-align:center;color:#8c9baa}.task{border-bottom:1px solid #e7edf3;padding:12px 0}.task p{margin:4px 0}.task a{font-size:11px}.logs-view{padding-top:8px}.log{padding:5px 0;border-bottom:1px solid #f1f4f7;font-size:11px;overflow-wrap:anywhere}.log.error{color:#bf3656}.account{color:#8a98a7;font-size:10px}.collapsed .body{display:none}.collapsed .head{border:none;height:55px}.collapsed .head-title{font-size:12px}.collapsed .account{display:none}[hidden]{display:none!important}dialog{border:1px solid #d9e3ed;border-radius:12px;width:min(590px,90vw);padding:20px;color:#263445}dialog::backdrop{background:#12243588}.review h3{margin-top:0}.review p{font-size:12px}.review-list{max-height:36vh;overflow:auto;background:#f7f9fc;border-radius:8px;padding:0 12px}.review-list>div{padding:9px 0;border-bottom:1px solid #e7edf4}.review input{width:100%;margin-top:12px}.dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}@media(max-width:540px){.tools button{padding:6px 8px}.metric{padding:5px}.metric b{font-size:18px}.metrics{gap:4px}.head{padding:8px}.phase{display:none}.tools{gap:4px}.session-actions>.muted{display:none}}`;
    style.textContent+=DETAIL_CSS+TITLE_CSS;root.append(style);
    const panel=el('div',undefined,'panel'),head=el('div',undefined,'head');head.tabIndex=0;head.setAttribute('aria-label','回放助手标题栏，可拖动或使用方向键移动');
    const title=el('div',undefined,'head-title');title.append(el('strong','云端回放助手'),el('small','尚未读取账号','account'));head.append(title,el('span','只读预览','phase'));button('页面模式',()=>{floating=false;host.style.display='none';queueInline();},head,'inline-mode');button('收起',()=>{layout.collapsed=!layout.collapsed;applyLayout();saveLayout();},head,'toggle');panel.append(head);
    const body=el('div',undefined,'body');body.append(el('div','同日同主题跨场次连续编号。每段最多1:59:50，预留10秒转码余量。','intro'));
    const metrics=el('div',undefined,'metrics');for(const [key,label]of [['scenes','回放场次'],['ready','待确认片段'],['blocked','已拦下片段'],['processing','云端处理中']]){const m=el('div',undefined,'metric'),b=el('b',key==='scenes'?'—':'0');b.dataset.stat=key;m.append(b,document.createTextNode(label));metrics.append(m);}body.append(metrics);
    const tools=el('div',undefined,'tools');body.append(tools);
    const work=(label,fn,cls)=>{const b=button(label,()=>run(fn,label),tools,cls);b.dataset.work='1';return b;};
    work('刷新当前页',()=>scan(true),'primary');work('刷新任务',refresh);work('选最早未投稿场次',selectOldest);work('清空选择',async()=>{chosen.clear();renderPlan();renderStats();});
    const progress=el('div',undefined,'progress-box idle');progress.append(el('div','等待扫描','progress-label'),el('progress'));progress.querySelector('progress').value=0;body.append(progress,el('div','扫描与预览不会投稿。','message'));
    const tabs=el('div',undefined,'tabs');tabs.setAttribute('role','tablist');for(const [key,text]of [['plan','回放计划'],['tasks','任务记录'],['logs','运行日志'],['settings','设置']]){const b=button(text,()=>setTab(key),tabs);b.dataset.tab=key;b.setAttribute('role','tab');b.setAttribute('aria-selected',String(key===tab));}body.append(tabs);
    const workspace=el('div',undefined,'workspace'),planView=el('div',undefined,'plan-view'),filters=el('div',undefined,'filters');const search=el('input');search.type='text';search.className='search';search.placeholder='搜索直播主题或开播日期';search.setAttribute('aria-label','搜索回放');search.oninput=()=>{filterText=search.value;renderPlan();};filters.append(search);
    const select=el('select');select.className='filter-state';select.setAttribute('aria-label','筛选片段状态');for(const [value,text]of [['all','全部场次'],['ready','可确认场次'],['blocked','已拦下场次']]){const o=el('option',text);o.value=value;select.append(o);}select.onchange=()=>{filterState=select.value;renderPlan();};filters.append(select);planView.append(filters,el('div',undefined,'list'));workspace.append(planView,el('div',undefined,'tasks-view'));const logsView=el('div',undefined,'logs-view');const logActions=el('div');button('导出诊断',()=>run(async()=>{const account=engine.scannedAccount();download('bili-replay-diagnostics.json',{version:'0.9.1',exportedAt:new Date().toISOString(),plan,ledger:await env.read(account),requests:engine.events,logs});message('诊断已导出，不包含Cookie、CSRF或视频流签名。');}),logActions);logsView.append(logActions,el('div',undefined,'log-lines'));workspace.append(logsView,settingsPage());body.append(workspace);
    const foot=el('div',undefined,'foot');foot.append(el('span','已选 0 段','selection'));button('复核失败',()=>run(retry,'复核失败任务'),foot).dataset.work='1';button('停止队列',()=>{engine.stop();message('已请求停止。已发出的请求仍由B站继续处理。');addLog('用户请求停止队列。');},foot,'stop');button('确认投稿…',review,foot,'primary publish-main');body.append(foot);panel.append(body);root.append(panel);
    let drag=null;
    head.onpointerdown=e=>{if(e.button!==0||e.target.closest('button'))return;const r=host.getBoundingClientRect();drag={x:e.clientX,y:e.clientY,left:r.left,top:r.top};head.setPointerCapture(e.pointerId);e.preventDefault();};
    head.onpointermove=e=>{if(!drag)return;layout.x=drag.left+e.clientX-drag.x;layout.y=drag.top+e.clientY-drag.y;applyLayout();};
    head.onpointerup=e=>{if(!drag)return;drag=null;const r=host.getBoundingClientRect();layout.x=r.left;layout.y=r.top;saveLayout();if(head.hasPointerCapture(e.pointerId))head.releasePointerCapture(e.pointerId);};head.onpointercancel=()=>{drag=null;};
    head.onkeydown=e=>{const dirs={ArrowLeft:[-10,0],ArrowRight:[10,0],ArrowUp:[0,-10],ArrowDown:[0,10]},d=dirs[e.key];if(!d||e.target!==head)return;e.preventDefault();const r=host.getBoundingClientRect();layout.x=r.left+d[0];layout.y=r.top+d[1];applyLayout();saveLayout();};
    let resizeTimer;new ResizeObserver(()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{if(layout.collapsed||host.style.display==='none'||host.offsetWidth<280||host.offsetHeight<56)return;layout.width=host.offsetWidth;layout.height=host.offsetHeight;saveLayout();},250);}).observe(host);
    function rememberSize(){if(!layout.collapsed&&host.style.display!=='none'&&host.offsetWidth>=280&&host.offsetHeight>=56){layout.width=host.offsetWidth;layout.height=host.offsetHeight;}saveLayout();}
    window.addEventListener('pointerup',rememberSize);window.addEventListener('pagehide',rememberSize);
    window.addEventListener('resize',applyLayout);applyLayout();render();renderBusy();
    resetScanTimer();
  }
  let inlineBar,inlineRoot,fallback,inlineTimer,observer,resourceObserver,pageScanTimer,lastPageAttempt='',booted=false,lastMessage='',floating=false;
  const cardBindings=new WeakMap();
  const inRoute=()=>location.hash.startsWith('#/my-room/live-record');
  const INLINE_CSS=`:host{display:block;color:#344559;font:12px/1.6 system-ui,"Microsoft YaHei",sans-serif}*{box-sizing:border-box}button{font:inherit;border:1px solid #d8e5ed;border-radius:6px;background:#fff;color:#277085;padding:5px 9px;cursor:pointer}button.primary{background:#00a1d6;color:#fff;border-color:#00a1d6}button:disabled,input:disabled{opacity:.45;cursor:not-allowed}button:focus-visible,input:focus-visible{outline:2px solid #00a1d6;outline-offset:2px}input{accent-color:#00a1d6}label{display:inline-flex;align-items:center;gap:4px}.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#f1faff;border:1px solid #cdeaf6;border-radius:8px;margin:12px 0;padding:10px 12px}.bar strong{color:#007a9f}.hint{width:100%;color:#75889a;font-size:11px;overflow-wrap:anywhere}.card{border:1px solid #dcecf3;border-radius:6px;background:#f6fbfe;padding:7px 9px;margin-top:6px}.line{display:flex;gap:7px;align-items:center;justify-content:space-between;flex-wrap:wrap}.state{color:#007a9f;font-weight:600}.error{color:#b53855}.detail{font-size:11px;color:#708497}[hidden]{display:none!important}`+DETAIL_CSS;
  function queueInline(){if(inlineTimer)return;inlineTimer=setTimeout(()=>{inlineTimer=null;paintInline();},80);}
  function openDetails(){floating=true;host.style.display='block';layout.collapsed=false;applyLayout();queueInline();}
  function selectSession(s,on){for(const c of plan.clips.filter(c=>c.liveKey===s.liveKey&&!c.manual&&!c.blocked))on?chosen.add(c.key):chosen.delete(c.key);renderPlan();renderStats();}
  function styleShadow(shadow){const style=el('style');style.textContent=INLINE_CSS;shadow.append(style);}
  function currentListMode(list){
    const scope=list.closest('.replay')||document,selected=[...scope.querySelectorAll('.replay-tab .replay-btn.active,.replay-tab [aria-selected="true"],.replay-tab [aria-pressed="true"]')].filter(n=>n.getClientRects().length);
    const labels=new Set(selected.map(n=>n.textContent.trim()));
    if(labels.size===1){const label=[...labels][0];return label==='直播场次'?'replays':label==='已发布片段'?'published':label==='回放剪辑草稿'?'draft':'unknown';}
    if(list.closest('.draft-content'))return 'draft';
    if(!selected.length&&list.querySelector('.replay-edit .publish-section'))return 'replays';
    return 'unknown';
  }
  function currentScanContext(){
    if(!inRoute())return null;
    const list=[...document.querySelectorAll('.replay-list')].find(node=>node.getClientRects().length);if(!list)return null;
    const mode=currentListMode(list);if(!['replays','published'].includes(mode))return null;
    const scope=list.closest('.replay')||list.parentElement,visible=node=>node.getClientRects().length;
    const numbers=[...scope.querySelectorAll('[aria-current="page"],.el-pager .active,.be-pager-item-active,.pagination .active,.bui-pagination .active,.bl-pagination .active')].filter(visible).map(node=>Number(node.textContent.trim())).filter(n=>Number.isInteger(n)&&n>0);
    if(new Set(numbers).size>1)return null;
    const controls=[...scope.querySelectorAll('[data-page-size],.el-pagination__sizes input,.el-pagination__sizes select,.page-size select')].filter(visible);
    const sizes=controls.map(node=>Number((node.getAttribute('data-page-size')||node.value||'').match(/\d+/)?.[0])).filter(n=>Number.isInteger(n)&&n>0&&n<=100);
    if(new Set(sizes).size>1)return null;
    const native=pageTracker.native[mode],page=numbers[0]??native?.page,pageSize=sizes[0]??native?.pageSize;
    if(!page||!pageSize||native&&numbers.length&&native.page!==page)return null;
    const cards=[...list.querySelectorAll('.replay-item')].map(publicationCardIdentity),key=JSON.stringify([mode,page,pageSize,cards]);
    return {mode,page,pageSize,cards,key};
  }
  function queuePageScan(context){
    if(!booted||!context||context.key===lastPageAttempt||active||reviewLayer?.isConnected||editLayer?.isConnected||collectionLayer?.isConnected||timingLayer?.isConnected)return;
    invalid=true;
    clearTimeout(pageScanTimer);pageScanTimer=setTimeout(()=>{
      pageScanTimer=null;const latest=currentScanContext();
      if(latest?.key!==context.key||active||reviewLayer?.isConnected||editLayer?.isConnected||collectionLayer?.isConnected||timingLayer?.isConnected)return;
      run(()=>scan(),'切换分页，扫描当前页。');
    },180);
  }
  function publicationCardIdentity(card){
    const title=card.querySelector('.info .title'),created=card.querySelector('.info .date')?.textContent.trim(),duration=card.querySelector('.cover .duration')?.textContent.trim();
    // Official cards expose no ID currently; use exact title + ctime + encoded duration.
    return {title:title?.getAttribute('title')||title?.textContent.trim()||'',created,duration};
  }
  function openOrigin(liveKey){
    if(!plan?.sessions.some(s=>s.liveKey===liveKey)){message('来源场次已不在当前计划中，请刷新扫描。',true);return;}
    filterText='';filterState='all';tab='plan';root.querySelector('.search').value='';root.querySelector('.filter-state').value='all';openDetails();render();
    const details=[...root.querySelectorAll('.session')].find(n=>n.dataset.key===liveKey);if(details){details.open=true;details.scrollIntoView({block:'nearest'});}
  }
  function publishedCard(binding,pub){
    const sig=JSON.stringify(['published',pub,active,invalid]);if(sig===binding.signature)return;binding.signature=sig;
    binding.shadow.querySelector('.card')?.remove();const box=el('div',undefined,'card'),line=el('div',undefined,'line');
    if(!pub){line.append(el('span',invalid||active?'正在核对投稿记录':'投稿记录未能唯一识别','state tone-blue'));box.append(line,el('div','按投稿标题、投稿时间和成片时长识别，请刷新扫描；不会套用直播场次的匹配规则。','detail'));binding.shadow.append(box);return;}
    line.append(publicationBadge(pub.state,[pub],statusTone(pub.state)));link(pub.direct?'查看视频':'创作中心',publicationInfo({avid:pub.avid,bvid:pub.bvid}).href,line);
    button('编辑稿件',()=>openManuscriptEditor([pub]),line).disabled=active||!pub.direct;button('随机封面 / 标签…',()=>openManuscriptEditor([pub]),line).disabled=active||!pub.direct;box.append(line);
    if(Number.isFinite(pub.start)&&Number.isFinite(pub.end))box.append(el('div',`切片 ${stamp(pub.start)} → ${stamp(pub.end)}`,'detail'));
    const origin=pub.origin||reversePublication(pub,plan?.sessions||[]);
    if(origin.kind==='matched'){
      const s=origin.session;box.append(el('div',`来源直播：${s.topic||s.originalTopic||'未命名直播'}`,'detail'),el('div',`开播 ${stamp(s.start)} · 归属日期 ${date(s.start)}`,'detail'));
      button('查看来源场次',()=>openOrigin(s.liveKey),box);
      addTimingButton(box,s);
    }else{
      box.append(el('div',origin.reason||'来源场次待核对','detail tone-amber'));
      if(origin.kind==='missing')addTimingButton(box,null,pub);
      if(origin.candidates?.length)box.append(el('div',`候选：${origin.candidates.map(s=>`${s.topic||s.originalTopic} ${stamp(s.start)}`).join('；')}`,'detail'));
    }
    binding.shadow.append(box);
  }
  function paintInline(){
    if(!host)return;
    const context=currentScanContext();
    if(!active&&!reviewLayer?.isConnected&&!editLayer?.isConnected&&!collectionLayer?.isConnected&&!timingLayer?.isConnected&&(!context||context.key!==lastPageAttempt))invalid=true;
    queuePageScan(context);
    const list=inRoute()?[...document.querySelectorAll('.replay-list')].find(n=>n.getClientRects().length):null,mode=list?currentListMode(list):'unknown';
    if(!list||!['replays','published'].includes(mode)){
      if(inlineBar){inlineBar.hidden=true;if(inlineBar.style.display!=='none')inlineBar.style.display='none';}
      for(const n of document.querySelectorAll('[data-bcr-card]')){n.hidden=true;if(n.style.display!=='none')n.style.display='none';const c=n.parentElement,b=cardBindings.get(c);if(b&&c.style.height!==b.originalHeight)c.style.height=b.originalHeight;}
      if(fallback)fallback.hidden=!inRoute()||mode==='draft';return;
    }
    if(fallback)fallback.hidden=true;
    if(!inlineBar){inlineBar=el('div');inlineBar.dataset.bcrToolbar='1';inlineRoot=inlineBar.attachShadow({mode:'open'});styleShadow(inlineRoot);}
    inlineBar.hidden=false;if(inlineBar.style.display==='none')inlineBar.style.display='block';if(inlineBar.nextSibling!==list)list.before(inlineBar);inlineBar.dataset.mode=mode;
    const cards=[...list.querySelectorAll('.replay-item')],currentCards=new Set(cards);let matched=0,origins=0;
    for(const n of document.querySelectorAll('[data-bcr-card]'))if(!currentCards.has(n.parentElement)){n.hidden=true;if(n.style.display!=='none')n.style.display='none';}
    for(const card of cards){
      let binding=cardBindings.get(card);
      if(!binding||binding.node.parentElement!==card){const node=el('div');node.dataset.bcrCard='1';node.style.cssText='display:block;clear:both;position:relative;width:100%;padding-bottom:6px';node.onclick=e=>e.stopPropagation();card.append(node);const shadow=node.attachShadow({mode:'open'});styleShadow(shadow);binding={node,shadow,signature:'',originalHeight:card.style.height};cardBindings.set(card,binding);}
      if(card.style.height!=='auto')card.style.height='auto';binding.node.hidden=false;binding.node.dataset.mode=mode;if(binding.node.style.display==='none')binding.node.style.display='block';
      if(mode==='published'){
        const pub=matchPublishedCard(plan?.published||[],publicationCardIdentity(card));if(pub)matched++;if(pub?.origin?.kind==='matched')origins++;
        publishedCard(binding,pub);continue;
      }
      const originalTitle=card.querySelector('.info .title'),minute=card.querySelector('.info .date')?.textContent.trim();
      const s=plan&&matchSession(plan.sessions,originalTitle?.getAttribute('title')||originalTitle?.textContent||'',minute);if(s)matched++;
      const clips=s?plan.clips.filter(c=>c.liveKey===s.liveKey&&!c.manual):[],available=clips.filter(c=>!c.blocked),all=available.length>0&&available.every(c=>chosen.has(c.key));
      const records=s?sessionPublications(s):[];
      const status=!s?(plan?'本页待扫描':'等待当前页扫描'):replayStatus(s,clips,records);
      const sig=JSON.stringify(['replays',s?.liveKey,status,available.map(c=>c.title),all,active,invalid,plan?.created,clips.map(c=>[c.state,chosen.has(c.key)]),s?sessionPublications(s):[]]);
      if(sig===binding.signature)continue;binding.signature=sig;
      binding.shadow.querySelector('.card')?.remove();const box=el('div',undefined,'card'),line=el('div',undefined,'line');
      line.append(publicationBadge(status,s?sessionPublications(s):[],s?.error?'tone-red':statusTone(status)));
      const label=el('label'),check=checkedInput('选择本场回放',on=>{if(currentListMode(list)==='replays')selectSession(s,on);},!s||!available.length||invalid,all);label.append(check,document.createTextNode('选择本场'));line.append(label);
      if(available.length||!clips.some(c=>['posted','duplicate'].includes(c.state)))button('投稿本场',()=>{if(currentListMode(list)!=='replays'||active||invalid||!s)return;chosen.clear();selectSession(s,true);review();},line,'primary').disabled=active||invalid||!available.length;
      if(s)addTimingButton(line,s);
      box.append(line,el('div',s?`${clips.length} 段 · ${available.length} 段可直接投稿${clips.some(c=>c.state==='duplicate')?(clips.some(c=>c.state==='duplicate'&&c.message==='服务器已有同名标题')?' · 同名标题已拦下，请在详细面板核对':' · 重叠或同名已拦下，请在详细面板核对'):''}`:plan?'请用“详细面板”核对本场，暂不提供快捷投稿。':'缓存和扫描结果将自动显示。','detail'));
      if(s?.error)box.append(el('div',s.error,'detail error'));binding.shadow.append(box);
    }
    const signature=JSON.stringify([mode,chosen.size,active,invalid,phase.text,lastMessage,plan?.created,context?.key,cards.map(publicationCardIdentity),matched,origins,floating]);
    if(inlineBar.dataset.signature===signature)return;inlineBar.dataset.signature=signature;inlineRoot.querySelector('.bar')?.remove();
    const bar=el('div',undefined,'bar');bar.append(el('strong','云端回放助手'));
    if(mode==='replays'){
      bar.append(el('span',`已选 ${chosen.size} 段`));button('批量投稿…',()=>{if(currentListMode(list)==='replays')review();},bar,'primary').disabled=active||invalid||!chosen.size;
      button('选择本页可投稿',()=>{if(currentListMode(list)!=='replays')return;for(const card of cards){const s=plan&&matchSession(plan.sessions,card.querySelector('.info .title')?.getAttribute('title')||card.querySelector('.info .title')?.textContent||'',card.querySelector('.info .date')?.textContent.trim());if(s)for(const c of plan.clips.filter(c=>c.liveKey===s.liveKey&&!c.manual&&!c.blocked))chosen.add(c.key);}render();},bar).disabled=active||invalid||!plan;
      button('清空选择',()=>{chosen.clear();render();},bar).disabled=active||!chosen.size;
    }else {bar.append(el('span','历史投稿'));button('批量编辑稿件…',()=>openManuscriptEditor(plan?.published||[]),bar).disabled=active||invalid||!plan?.published?.length;button('批量生成标签…',()=>openManuscriptEditor(plan?.published||[]),bar).disabled=active||invalid||!plan?.published?.length;}
    button('投稿合集管理…',openCollectionManager,bar).disabled=active;
    button(active?'正在核对…':'刷新当前页',()=>run(()=>scan(true),'强制刷新当前页。'),bar).disabled=active;button('详细面板',openDetails,bar);if(batchActive)button('停止队列',()=>engine.stop(),bar);
    const freshness=plan?`当前页扫描 ${stamp(plan.created)} · 投稿检查 ${stamp(plan.publicationCheckedAt||plan.created)}${invalid?' · 正在核对 / 暂不可提交':''}`:'等待当前页列表加载';
    const counts=mode==='replays'?`本页匹配 ${matched}/${cards.length} 场`:`已识别 ${matched}/${cards.length} 条 · 已关联 ${origins}/${cards.length} 条来源`;
    bar.append(el('div',`${freshness} · ${counts} · ${active?phase.text:mode==='published'?'按切片起止时间反查开播场次，不使用投稿时间作为开播日期。':lastMessage||'勾选回放后，点击批量投稿并确认明细。'}`,'hint'));inlineRoot.append(bar);
  }
  async function initialize(){
    const ticket=await engine.prepareScan(),account=ticket.uid;uid=account;
    let cached;try{cached=await env.cacheRead(uid);}catch(_){}
    if(cached?.policy===CACHE_POLICY&&cached.uid===uid&&cached.plan?.uid===uid&&Number.isFinite(cached.plan.created)&&env.now()-cached.plan.created>=0&&env.now()-cached.plan.created<86400&&Array.isArray(cached.plan.clips)&&Array.isArray(cached.plan.sessions)){
      try{
        plan=cached.plan;engine.snapshot=plan;invalid=true;
        ledger=await engine.load(uid);syncLedger(uid,ledger);render();message('已载入缓存，后台正在核对最新投稿；核对完成后可提交。');
      }catch(_){plan=null;engine.snapshot=null;chosen.clear();addLog('无法显示旧扫描缓存，改为重新扫描。');}
    }
    if(currentScanContext())await scan(false,ticket);else message('等待B站当前页列表加载；只扫描当前页。');
  }
  function setupInline(){
    fallback=el('button','云端回放助手');fallback.type='button';fallback.id='bcr-fallback';fallback.style.cssText='position:fixed;right:20px;bottom:20px;z-index:2147483645;background:#fff;border:1px solid #00a1d6;border-radius:8px;padding:10px;color:#008bb5;cursor:pointer';fallback.onclick=openDetails;document.body.append(fallback);
    pageTracker.observe(performance.getEntriesByType('resource'));
    if(typeof PerformanceObserver==='function'){resourceObserver=new PerformanceObserver(list=>{if(pageTracker.observe(list.getEntries()))queueInline();});resourceObserver.observe({type:'resource',buffered:true});}
    observer=new MutationObserver(queueInline);observer.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','style','title','aria-selected','aria-pressed','aria-current','data-page-size']});queueInline();
  }
  GM_registerMenuCommand('打开云端回放助手',()=>{mount();openDetails();});
  let tagTimer=null,tagRunning=false,tagDelay=env.timing('tags')*1000;
  function scheduleTags(){
    if(tagTimer||tagRunning||!inRoute())return;
    if(!Object.values(ledger.tasks).some(autoTagTask)){tagDelay=env.timing('tags')*1000;return;}
    tagTimer=setTimeout(async()=>{
      tagTimer=null;
      if(!inRoute())return;
      if(active||editLayer?.isConnected||collectionLayer?.isConnected||timingLayer?.isConnected||!engine.snapshot||invalid){scheduleTags();return;}
      const account=uid,keys=Object.keys(ledger.tasks).filter(k=>autoTagTask(ledger.tasks[k]));
      if(!keys.length)return;
      tagRunning=true;active=true;
      try{
        renderBusy();reviewRefresh?.();
        await manuscriptEditor.finishPublicationTags(keys,()=>!inRoute()||uid!==account||invalid);
      }catch(error){addLog('标签队列稍后再核对 · '+error.message,'error');}
      finally{
        tagRunning=false;active=false;tagDelay=Math.min(env.timing('ceiling')*1000,tagDelay*2);
        scheduleTags();if(tab==='tasks')renderTasks();renderBusy();reviewRefresh?.();queueInline();
      }
    },tagDelay);
  }
  function route(){
    if(inRoute()){
      mount();scheduleTags();host.style.display=floating?'block':'none';
      if(!observer)setupInline();
      if(!booted){booted=true;run(initialize,'自动载入缓存并后台核对。');}
      else if(currentScanContext()&&!active&&!editLayer?.isConnected&&!collectionLayer?.isConnected&&!timingLayer?.isConnected&&!reviewLayer?.isConnected&&(!plan||env.now()-plan.created>300))run(()=>scan(),'返回页面，后台核对。');
    }else{clearTimeout(tagTimer);tagTimer=null;if(host)host.style.display='none';cancelTiming?.();cancelReview?.();if(editLayer?.isConnected)manuscriptEditor.stop();if(collectionLayer?.isConnected){collectionManager.stop();cancelCollection?.();}}
    queueInline();
  }
  window.addEventListener('hashchange',route);route();
})();
