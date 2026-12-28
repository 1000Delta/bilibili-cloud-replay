const {test}=require('node:test'),assert=require('node:assert/strict');
const {matchTagRule,matchTagLibrary,TAG_EXAMPLE:r,templateSuggestions}=require('../bilibili-cloud-replay.user.js');
test('full title with optional groups and date suffix',()=>{
  assert.deepEqual(matchTagRule(r,['【节奏光剑】Blue Sky 96.7% FC [!bsr abc] 2026-01-01 01','【节奏光剑】Blue Sky 93%','【节奏光剑】Blue Sky FC','其他【节奏光剑】Song 90%']),[
    ['节奏光剑','Blue Sky','96.7%','FC','!bsr abc'],['节奏光剑','Blue Sky','93%'],null,null]);
});
test('invalid rules rejected even on unrelated sample',()=>{
  for(const change of [{pattern:'('},{flags:'g'},{pattern:'(?<song>.*)'},{mapping:'{missing}'},{mapping:'fixed'}])
    assert.throws(()=>matchTagRule({...r,...change},['sample']));
});
test('priority, conflicts, disabled rules and timeout isolation',async()=>{
  const override={...r,name:'other',priority:200,mapping:'{song}'};
  const {hits,errors}=await matchTagLibrary([r,override,{...r,enabled:false,mapping:'{score}'},r,{...r,name:'bad'}],['【节奏光剑】Song 96%','Other'],(rule,titles)=>{
    if(rule.name==='bad')throw Error('timeout');
    return matchTagRule(rule,titles);
  });
  assert.deepEqual(hits.map(list=>list.map(x=>x.name)),[['other',r.name],[]]);
  assert.deepEqual(errors,['bad · timeout']);
});
test('exact dictionary terms, preferences, long names and fallback alternatives',()=>{
  const rows=templateSuggestions({name:'test',values:['A Song','FC','x'.repeat(21),'existing']},[{value:'extra'},{value:'alias'}],[['a song',['alias','part']]],['existing'],key=>key==='fc'?false:null);
  assert.deepEqual(rows.map(r=>[r.value,r.selected]),[['alias',true],['part',true],['FC',false],['x'.repeat(21),false],['extra',false]]);
  assert.ok(rows[3].invalid);
});

test('explicit default picks reserve the last slot before automatic tags',()=>{
  const rows=templateSuggestions({name:'test',values:['auto']},[{value:'kept'}],[],Array.from({length:9},(_,i)=>String(i)),key=>key==='kept'?true:null);
  assert.deepEqual(rows.filter(r=>r.selected).map(r=>r.value),['kept']);
});
