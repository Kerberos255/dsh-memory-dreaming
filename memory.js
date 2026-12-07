import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { completeWorkspaceMemory } from './memory-batches.js';
import { digest,readBounded,safePath,ownedDirectory,scopeId,absent } from './workspace-io.js';
import { VectorIndex,bounded } from './vector.js';
import { MemoryCommits,MemoryRunLeases } from './commit.js';
import { rankMemoryMatches } from './recall-context.js';
import { initLifecycle,publishVersion,forgetVersion,versionOf,reviewStatus,memoryTopics } from './lifecycle.js';
import { channelSessionIds,publicMemorySourceAllowed,ownerChannelAuthorized } from './source-boundary.js';
import { WeeklyArchives } from './weekly-archive.js';
import { runWeeklyArchive } from './weekly-run.js';
import {runDreamDelta} from './dream-run.js';
import {archiveDreamBlocks} from './dream-archive.js';
import {initDreamDiaries,finishDreamDiaries} from './dream-delta.js';
import { TaskLedger } from './task-ledger.js';

const normalize=value=>value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/[\s\p{P}\p{S}]+/gu,'');
export function redact(text){return String(text).replace(/\b(?:sk-[a-zA-Z0-9_-]{16,}|[MN][A-Za-z0-9_-]{22,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,})\b/g,'[凭证已隐藏]').replace(/((?:api[_ -]?key|secret|password|access[_ -]?token|bot[_ -]?token|密码|密钥)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,'$1[凭证已隐藏]');}
export function localDay(time,timeZone){return new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(time));}
const textOf=event=>(event.data?.content??[]).filter(block=>block.type==='text').map(block=>block.text).join('\n');
/** Include registered-workspace descendants, never siblings or symlink escapes. */
export function withinMemoryWorkspace(root,candidate){
 try{
  const base=fs.realpathSync(root),target=fs.realpathSync(candidate);
  const normalize=p=>process.platform==='win32'?p.toLowerCase():p;
  return normalize(base)===normalize(target)||normalize(target).startsWith(normalize(base+path.sep));
 }catch{return false;}
}
export function eligibleMessage(event,inherited=0){return event.seq>=inherited&&event.type==='user/message'&&event.surfaceOp==='append'&&!['compact-checkpoint','compaction','schedule','system','plugin','subagent','tool','recalled'].includes(event.data?.source?.kind)&&!event.sourceEventSeqs?.length;}
function replaceBlock(content,id,body){const start='<!-- dsh-memory:'+id+' -->',end='<!-- /dsh-memory:'+id+' -->',block=start+'\n'+body.trim()+'\n'+end;
 const at=content.indexOf(start);if(at<0)return (content.trimEnd()?content.trimEnd()+'\n\n':'')+block+'\n';const stop=content.indexOf(end,at+start.length);if(stop<0)throw new Error('受管记忆区块已被编辑，请先修复结束标记');return content.slice(0,at)+block+content.slice(stop+end.length);
}
function removeBlock(content,id,expected){const start='<!-- dsh-memory:'+id+' -->',end='<!-- /dsh-memory:'+id+' -->',at=content.indexOf(start);if(at<0)throw new Error('既有记忆条目已被人工删除，请先重新确认');const stop=content.indexOf(end,at);if(stop<0)throw new Error('既有记忆区块已被人工编辑');if(content.slice(at+start.length,stop).trim()!==expected.trim())throw new Error('既有记忆条目已被人工修改，请先重新审阅');return content.slice(0,at)+content.slice(stop+end.length).replace(/^\r?\n/,'');}

export class Memory {
 constructor(filename,ctx,getConfig,options={}){
  fs.mkdirSync(path.dirname(filename),{recursive:true});this.ctx=ctx;this.getConfig=getConfig;this.running=new Map();this.closed=false;this.vectors=new Map();this.vectorPurges=new Map();this.vectorAbort=new AbortController();this.db=new DatabaseSync(filename);
  this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS candidates(id TEXT PRIMARY KEY,scope TEXT NOT NULL,topic TEXT NOT NULL,text TEXT NOT NULL,category TEXT NOT NULL,confidence REAL NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,confirmed INTEGER NOT NULL,tags TEXT NOT NULL,published TEXT);
   CREATE INDEX IF NOT EXISTS candidate_scope ON candidates(scope,confirmed);
   CREATE TABLE IF NOT EXISTS sources(candidate TEXT NOT NULL,identity TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(candidate,identity));
   CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,scope TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,started INTEGER NOT NULL,ended INTEGER,result TEXT);
   CREATE TABLE IF NOT EXISTS artifacts(id INTEGER PRIMARY KEY,scope TEXT NOT NULL,path TEXT NOT NULL,created INTEGER NOT NULL,before TEXT,afterHash TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS forgotten(scope TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(scope,session));
   CREATE TABLE IF NOT EXISTS memory_vector_purge(scope TEXT NOT NULL,id TEXT NOT NULL,store TEXT NOT NULL,error TEXT,PRIMARY KEY(scope,id,store));
   CREATE TABLE IF NOT EXISTS memory_vector_stores(name TEXT PRIMARY KEY);`);
  this.db.exec(`CREATE TABLE IF NOT EXISTS memory_processed_sources(
    scope TEXT NOT NULL, kind TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL,
    processed_at INTEGER NOT NULL,
    PRIMARY KEY(scope,kind,session,seq)
  );`);
  initLifecycle(this.db);
  initDreamDiaries(this.db);
  this.taskLedger=new TaskLedger(this.db);
  this.sourceQuery=this.db.prepare('SELECT payload FROM sources WHERE candidate=? ORDER BY identity');
  if(!this.db.prepare('PRAGMA table_info(artifacts)').all().some(row=>row.name==='run'))this.db.exec('ALTER TABLE artifacts ADD COLUMN run TEXT');
  this.runLeases=new MemoryRunLeases(filename,this.db);this.runLeases.recover();
  this.vectorIndex=new VectorIndex(this.db,{current:(scope,fact)=>!this.closed&&!!this.db.prepare("SELECT 1 FROM candidates WHERE scope=? AND id=? AND state='promoted' AND text=? AND published=?").get(scope,fact.id,fact.text,fact.published),stale:(scope,id,store)=>{if(!this.closed&&store!=='sqlite'){this.db.prepare('INSERT OR REPLACE INTO memory_vector_purge VALUES(?,?,?,NULL)').run(scope,id,store);this.flushVectorPurges();}}});
  this.commits=new MemoryCommits(this.db,filename+'.commit-lock.sqlite',{validate:spec=>this.validateCommit(spec),commit:spec=>this.commitRecord(spec),after:spec=>{try{ctx.emit?.('fs/observed',{displayPath:safePath(spec.cwd,spec.relative)},{},{name:'write'});}catch{}this.flushVectorPurges();}},options.checkpoint);this.commits.recover();
  this.weeklyArchives=new WeeklyArchives(this.db,options.checkpoint);this.weeklyArchives.recoverAll(this.runLeases);
 }
 scope(cwd){return scopeId(cwd,this.getConfig().agentPreset);}
 sources(id){return this.sourceQuery.all(id).map(row=>JSON.parse(row.payload));}
 candidates(cwd){
  const config=this.getConfig(),scope=this.scope(cwd),now=Date.now();
  const rows=this.db.prepare("SELECT * FROM candidates WHERE scope=? ORDER BY CASE state WHEN 'pending' THEN 0 WHEN 'promoted' THEN 1 ELSE 2 END,confirmed DESC LIMIT ?").all(scope,config.maxCandidates);
  const observationCount=this.db.prepare('SELECT COUNT(*) AS count FROM sources WHERE candidate=?');
  const conflictQuery=this.db.prepare("SELECT id FROM candidates WHERE scope=? AND topic=? AND id<>? AND state IN ('pending','promoted')");
  return rows.map(row=>({...row,...(row.state==='promoted'?reviewStatus(versionOf(this.db,scope,row),config.memoryReviewDays):{}),
    tags:JSON.parse(row.tags),sources:this.sources(row.id),observations:observationCount.get(row.id).count,
    expired:row.state==='pending'&&row.confirmed<now-config.candidateDays*86400000,
    conflict:!!conflictQuery.get(scope,row.topic,row.id)}));
 }
 status(cwd){const scope=this.scope(cwd);return {workspace:cwd,candidates:this.candidates(cwd),topics:this.topicIndex(cwd).topics,processedEvents:this.db.prepare('SELECT COUNT(*) AS n FROM memory_processed_sources WHERE scope=?').get(scope).n,runs:this.db.prepare('SELECT * FROM runs WHERE scope=? ORDER BY started DESC LIMIT 30').all(scope).map(row=>({...row,result:row.result?JSON.parse(row.result):null})),busy:this.running.has(scope),recovery:this.commits.rows(cwd),vectorCleanup:this.db.prepare('SELECT COUNT(*) AS count FROM memory_vector_purge WHERE scope=?').get(scope).count,files:['MEMORY.md','DREAMS.md'],weeklyArchives:this.db.prepare('SELECT week_start AS start,week_end AS end,state,note FROM memory_weekly_archives WHERE scope=? ORDER BY week_start DESC LIMIT 8').all(scope),vectorProviders:[...this.vectors.keys(),...this.vectorIndex.providers.keys()],vectorStores:[...this.vectorIndex.stores.keys()]};}
 candidateFingerprint(row){return digest(JSON.stringify(row));}
 sourceFingerprint(id){return digest(JSON.stringify(this.db.prepare('SELECT identity,payload FROM sources WHERE candidate=? ORDER BY identity').all(id)));}
 target(row){return{id:row.id,rowHash:this.candidateFingerprint(row),sourceHash:this.sourceFingerprint(row.id)};}
 validateCommit(spec){
  if(!['report','promote','forget'].includes(spec.meta.kind))throw new Error('记忆操作无效');
  for(const target of spec.meta.targets??[]){const row=this.db.prepare('SELECT * FROM candidates WHERE id=? AND scope=?').get(target.id,spec.scope);if(!row||this.candidateFingerprint(row)!==target.rowHash||this.sourceFingerprint(row.id)!==target.sourceHash)throw new Error('候选已变化，请重新审阅');}
  if(spec.meta.kind==='promote')for(const source of this.sources(spec.meta.id))if(this.db.prepare('SELECT 1 FROM forgotten WHERE scope=? AND session=?').get(spec.scope,source.sessionId))throw new Error('来源会话已排除');
 }
 commitRecord(spec){
  const meta=spec.meta;
  if(meta.kind==='forget')this.forgetRecord(spec.scope,meta.id,meta.stores);
  else{
   this.db.prepare('INSERT INTO artifacts(scope,path,created,before,afterHash,run) VALUES(?,?,?,?,?,?)').run(spec.scope,spec.relative,Date.now(),spec.before,spec.afterHash,meta.runId??null);
   if(meta.kind==='promote'){
     const newRow=this.db.prepare('SELECT * FROM candidates WHERE id=? AND scope=?').get(meta.id,spec.scope);
     const oldRows=meta.conflicts.map(id=>this.db.prepare('SELECT * FROM candidates WHERE id=? AND scope=?').get(id,spec.scope)).filter(Boolean);
     publishVersion(this.db,spec.scope,newRow,oldRows);
     for(const id of meta.conflicts)this.db.prepare("UPDATE candidates SET state='superseded' WHERE id=? AND scope=?").run(id,spec.scope);
     this.db.prepare("UPDATE candidates SET state='promoted',published=? WHERE id=? AND scope=?").run(meta.body,meta.id,spec.scope);
    }
   if(meta.runId){const run=this.db.prepare('SELECT result,state FROM runs WHERE id=? AND scope=?').get(meta.runId,spec.scope);if(run){const result=JSON.parse(run.result??'{}');result.artifacts=this.runArtifacts(meta.runId);if(run.state==='interrupted'){result.state='interrupted';result.message='整理进程已中断；已提交产物保留，未自动重跑模型。';}this.db.prepare('UPDATE runs SET result=? WHERE id=?').run(JSON.stringify(result),meta.runId);}}
   this.db.prepare('DELETE FROM artifacts WHERE scope=? AND id NOT IN (SELECT id FROM artifacts WHERE scope=? ORDER BY id DESC LIMIT 30)').run(spec.scope,spec.scope);
  }
 }
 runArtifacts(id){return [...new Map(this.db.prepare('SELECT path,afterHash AS hash FROM artifacts WHERE run=? ORDER BY id').all(id).map(row=>[row.path,{...row}])).values()];}
 knownVectorStores(){return [...new Set([...this.vectorIndex.stores.keys(),...this.db.prepare('SELECT name FROM memory_vector_stores').all().map(row=>row.name)])];}
 forgetRecord(scope,id,stores=this.knownVectorStores()){
  forgetVersion(this.db,scope,id);
  this.db.prepare("UPDATE candidates SET state='forgotten',published=NULL,text='',topic='forgotten',tags='[]' WHERE id=? AND scope=?").run(id,scope);this.db.prepare('DELETE FROM sources WHERE candidate=?').run(id);this.db.prepare("DELETE FROM artifacts WHERE scope=? AND path='MEMORY.md'").run(scope);this.vectorIndex.stores.get('sqlite').remove(scope,id);
  for(const store of stores)if(store!=='sqlite')this.db.prepare('INSERT OR IGNORE INTO memory_vector_purge VALUES(?,?,?,NULL)').run(scope,id,store);
 }
 flushVectorPurges(){
  if(this.closed||this.vectorPurges.size>=4)return;const names=[...this.vectorIndex.stores.keys()].filter(name=>name!=='sqlite');if(!names.length)return;
  const rows=this.db.prepare('SELECT * FROM memory_vector_purge WHERE error IS NULL AND store IN ('+names.map(()=>'?').join(',')+') LIMIT 8').all(...names);for(const row of rows){
   if(this.vectorPurges.size>=4)break;
   const store=this.vectorIndex.stores.get(row.store),key=JSON.stringify([row.scope,row.id,row.store]);if(!store||this.vectorPurges.has(key))continue;
   const task=bounded(signal=>store.remove(row.scope,row.id,signal),this.vectorAbort.signal).then(()=>{if(!this.closed)this.db.prepare('DELETE FROM memory_vector_purge WHERE scope=? AND id=? AND store=?').run(row.scope,row.id,row.store);},()=>{if(!this.closed)this.db.prepare('UPDATE memory_vector_purge SET error=? WHERE scope=? AND id=? AND store=?').run('向量清理未完成；提供方恢复后重新核对。',row.scope,row.id,row.store);}).finally(()=>{this.vectorPurges.delete(key);this.flushVectorPurges();});this.vectorPurges.set(key,task);
  }
 }
 retryVectorPurges(cwd){this.db.prepare('UPDATE memory_vector_purge SET error=NULL WHERE scope=?').run(this.scope(cwd));this.flushVectorPurges();return{queued:true};}
 stage(cwd,fact,sources){
  const config=this.getConfig();if(!fact||typeof fact.text!=='string'||fact.text.trim().length<4||fact.text.length>2000||typeof fact.topic!=='string'||fact.topic.length<1||fact.topic.length>128||!['preference','decision','project','lesson','pending'].includes(fact.category)||!Number.isFinite(fact.confidence)||fact.confidence<0||fact.confidence>1)throw new Error('候选事实格式无效');
  if(!Array.isArray(fact.sources)||!fact.sources.length||fact.sources.length>10)throw new Error('候选事实缺少可核验来源');
  const evidence=fact.sources.map(item=>{const source=sources.find(source=>source.sessionId===item.sessionId&&source.seq===item.seq);if(!source||typeof item.quote!=='string'||item.quote.trim().length<4||item.quote.length>1000||!source.text.includes(item.quote)||item.quote.includes('[凭证已隐藏]'))throw new Error('候选来源无法与当前原文匹配');return {...source,text:undefined,quote:item.quote};});
  const clean=redact(fact.text.trim());if(clean!==fact.text.trim())throw new Error('候选事实含凭证信息');const scope=this.scope(cwd),id=digest(scope+'\0'+normalize(clean)),now=Date.now(),tags=Array.isArray(fact.tags)?fact.tags.filter(tag=>typeof tag==='string'&&tag.length<=40).slice(0,8):[];
  this.db.exec('BEGIN IMMEDIATE');try{
   if(this.db.prepare("SELECT COUNT(*) AS count FROM candidates WHERE scope=? AND state IN ('pending','promoted')").get(scope).count>=config.maxCandidates&&!this.db.prepare('SELECT id FROM candidates WHERE id=?').get(id)){this.db.exec('ROLLBACK');return {skipped:'候选池已满'};}
   if(this.db.prepare('SELECT 1 FROM memory_commit_targets WHERE target=?').get(id)){this.db.exec('ROLLBACK');return {skipped:'候选存在待核对的写入'};}
   if(this.db.prepare("SELECT 1 FROM candidates WHERE id=? AND state='forgotten'").get(id)){this.db.exec('ROLLBACK');return {skipped:'候选已遗忘'};}
   this.db.prepare("INSERT INTO candidates VALUES(?,?,?,?,?,?,'pending',?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET confirmed=MAX(confirmed,excluded.confirmed),confidence=MAX(confidence,excluded.confidence)").run(id,scope,fact.topic.trim(),clean,fact.category,fact.confidence,now,Math.max(...evidence.map(source=>source.time)),JSON.stringify(tags));
   for(const source of evidence){const identity=digest(JSON.stringify([source.sessionId,source.seq]));this.db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?)').run(id,identity,JSON.stringify(source));}this.db.exec('COMMIT');
  }catch(error){this.db.exec('ROLLBACK');throw error;}return {id};
 }
 async collect(cwd,signal,{kind='dream',day,weekly=false,sessionId,timeZone=this.getConfig().timeZone,diagnostics,includeProcessed=false}={}){
  if(diagnostics)Object.assign(diagnostics,{sessions:0,workspaceSessions:0,untrustedChannels:0,otherWorkspace:0,dateExcluded:0,previouslyProcessed:0,otherMessage:0,noText:0});
  const config=this.getConfig(),records=await this.ctx.sessionQuery.listSessions(signal),scope=this.scope(cwd),sources=[],seenSessions=new Set(),channelIds=channelSessionIds(this.ctx),weekStart=weekly&&day?new Date(Date.parse(day+'T00:00:00.000Z')-6*86400000).toISOString().slice(0,10):null,cutoff=weekStart?Date.parse(weekStart+'T00:00:00.000Z')-14*3600000:Date.now()-(weekly?7:config.candidateDays)*86400000;
  const forgottenQuery=this.db.prepare('SELECT 1 FROM forgotten WHERE scope=? AND session=?');
  const processedQuery=config.incremental&&!includeProcessed?this.db.prepare('SELECT 1 FROM memory_processed_sources WHERE scope=? AND kind=? AND session=? AND seq=?'):null;
  for(const record of records){signal?.throwIfAborted();const header=record.header;if(sessionId&&header.id!==sessionId)continue;
   if(diagnostics)diagnostics.sessions++;
   if(!header.cwd||header.parentSession||header.origin==='subagent'||header.id.startsWith('session-dsh-memory-')||forgottenQuery.get(scope,header.id))continue;
   let real;try{real=fs.realpathSync(header.cwd);}catch{continue;}if(!withinMemoryWorkspace(cwd,real)){if(diagnostics)diagnostics.otherWorkspace++;continue;}
   if(diagnostics)diagnostics.workspaceSessions++;
   // Only count rejected private-channel sessions within this workspace.
   if(!publicMemorySourceAllowed(header.id,channelIds,header)&&!ownerChannelAuthorized(this.ctx,header.id,config)){if(diagnostics)diagnostics.untrustedChannels++;continue;}
   const observation=await this.ctx.sessionQuery.observeSession(header.id,{signal});
   try{
    // Memory scope is the workspace and verified identity, not the conversational Agent preset.
    // Keep config.agentPreset only as the native maintenance Agent and durable legacy scope key.
    const eligible=observation.events.filter(event=>{
      if(event.type!=='user/message')return false;
      if(!eligibleMessage(event,observation.inheritedEventCount??0)){if(diagnostics)diagnostics.otherMessage++;return false;}
      if(!Number.isFinite(event.time)||event.time<cutoff){if(diagnostics)diagnostics.dateExcluded++;return false;}
      if(processedQuery?.get(scope,kind,header.id,event.seq)){if(diagnostics)diagnostics.previouslyProcessed++;return false;}
      if(!day)return true;
      const date=localDay(event.time,timeZone),matches=weekStart?date>=weekStart&&date<=day:date===day;
      if(!matches&&diagnostics)diagnostics.dateExcluded++;
      return matches;});
    for(const event of eligible){const text=redact(textOf(event)).slice(0,6000);if(text.trim()){sources.push({sessionId:header.id,seq:event.seq,time:event.time,text,channel:!publicMemorySourceAllowed(header.id,channelIds,header)});seenSessions.add(header.id);}else if(diagnostics)diagnostics.noText++;}
   }finally{observation[Symbol.dispose]?.();}
  }return sources;
 }
 taskCandidates(cwd){
  if(!this.getConfig().taskTracking)return [];
  const scope=this.scope(cwd),channels=channelSessionIds(this.ctx),config=this.getConfig();
  const forgotten=new Set(this.db.prepare('SELECT session FROM forgotten WHERE scope=?').all(scope).map(x=>x.session));
  return this.taskLedger.suggest(scope,80).filter(task=>{
   const sessions=this.db.prepare('SELECT DISTINCT session,owner_required FROM memory_task_events WHERE scope=? AND task=?').all(scope,task.id);
   return sessions.length>0&&sessions.every(row=>!forgotten.has(row.session)&&
    (!row.owner_required&&!channels.has(row.session)||ownerChannelAuthorized(this.ctx,row.session,config)));
  }).slice(0,24);
 }
 async completion(cwd,kind,sources,signal,agent){return completeWorkspaceMemory({ctx:this.ctx,config:this.getConfig(),cwd,kind,sources,signal,agent,redact,knownTasks:this.taskCandidates(cwd)});}
 artifact(cwd,relative,blockId,body,maxBytes=1048576,runId=null){
  if(!body?.trim())return null;const parts=relative.split('/');if(parts.length>1)ownedDirectory(cwd,parts.slice(0,-1).join('/'));const filename=safePath(cwd,relative),before=readBounded(filename,maxBytes),after=replaceBlock(before??'',blockId,body);
  const committed=this.commits.write({cwd,relative,preset:this.getConfig().agentPreset,scope:this.scope(cwd),before,after,maxBytes,meta:{kind:'report',runId,targets:[]}});
  if(committed&&relative==='DREAMS.md'){
   // Keep DREAMS.md bounded: blocks older than the retention window move to
   // memory/history/dreams/<month>.md. Pruning must never lose the Dream that
   // was just committed, so failures are swallowed on purpose.
   try{archiveDreamBlocks({cwd,today:blockId.replace(/^dream-/,''),retentionDays:this.getConfig().dreamRetentionDays});}catch{}
  }
  return committed;
 }
 async run(cwd,kind='dream',{signal,agent,sourceSessionId,draftOnly=false,onStart,timeZone=this.getConfig().timeZone,day=localDay(Date.now(),timeZone)}={}){
  if(!['daily','dream','weekly'].includes(kind)||!/^\d{4}-\d{2}-\d{2}$/.test(day))throw new Error('记忆任务类型或日期无效');if(this.closed||!this.getConfig().enabled)throw new Error('记忆整理已停用');
  const scope=this.scope(cwd);if(this.running.has(scope))throw new Error('该工作区正在整理记忆');const release=this.runLeases.acquire(scope),abort=new AbortController(),combined=signal?AbortSignal.any([signal,abort.signal]):abort.signal;this.running.set(scope,abort);
  const id=randomUUID();let started=false;
  try{
   this.commits.transaction(()=>{this.db.prepare("INSERT INTO runs VALUES(?,?,?,'running',?,NULL,NULL)").run(id,scope,kind,Date.now());onStart?.(id);});started=true;
   this.weeklyArchives.clean(cwd,scope);
   if(kind==='weekly'&&!draftOnly){
    const weekly=await runWeeklyArchive(this,cwd,{day,signal:combined,agent,id,scope,timeZone,redact});
    this.finish(id,weekly.result,this.getConfig().incremental&&weekly.result.rejected===0?weekly.sources:[],'weekly');
    return weekly.result;
   }
   if(kind==='dream'&&!draftOnly){
    const dream=await runDreamDelta(this,cwd,{day,signal:combined,agent,id,scope,redact});
    this.finish(id,dream.result,[],'dream',dream.entries);
    return dream.result;
   }
   const diagnostics={};
   const sources=await this.collect(cwd,combined,{day:['daily','weekly'].includes(kind)?day:undefined,weekly:kind==='weekly',sessionId:sourceSessionId,kind,timeZone,diagnostics});
   if(!sources.length){
    const reason=diagnostics.untrustedChannels>0?'channel-untrusted'
     :diagnostics.workspaceSessions===0?'workspace-scope'
     :diagnostics.previouslyProcessed>0?'already-processed':diagnostics.dateExcluded>0?'outside-day'
     :diagnostics.otherMessage>0?'not-user-input':'no-usable-text';
    const explanations={
     'channel-untrusted':'发现渠道会话，但未通过 Channel Core 的群聊来源或主人身份核验，因此未读取其内容。',
     'workspace-scope':'未找到当前记忆工作区内可访问的会话；请核对 Discord 会话所属工作区。',
     'outside-day':'会话中有用户消息，但不在本次日期范围内（'+day+'，时区 '+timeZone+'）。',
     'already-processed':'本次范围内的消息已经整理过，增量模式不会重复整理。',
     'not-user-input':'当前范围内只有不允许作为长期记忆来源的事件或消息。',
     'no-usable-text':'当前范围内没有符合条件的非空用户文本消息。'
    };
    // Keep one managed daily file per day even when there is nothing to
    // summarize, so weekly archival never has to treat a quiet day as a
    // missing report.
    const artifacts=[];
    if(!draftOnly&&kind==='daily'){
     const placeholder='## '+day+'\n\n（当天没有符合条件的记忆材料：'+explanations[reason]+'）';
     const artifact=this.artifact(cwd,'memory/'+day+'.md','daily-'+day,placeholder,1048576,id);
     if(artifact)artifacts.push(artifact);
    }
    const result={id,state:'completed',empty:true,emptyReason:reason,sourceDiagnostics:diagnostics,artifacts,message:'没有符合范围的新会话材料：'+explanations[reason]};this.finish(id,result);return result;
   }
   const inputKey=digest(JSON.stringify([scope,kind,day,sourceSessionId??null,draftOnly,sources.map(source=>[source.sessionId,source.seq,digest(source.text)]).sort(),digest(readBounded(safePath(cwd,'MEMORY.md'),65536)??'')]));
   const previous=this.db.prepare("SELECT result FROM runs WHERE scope=? AND kind=? AND state='completed' ORDER BY started DESC LIMIT 30").all(scope,kind).map(row=>JSON.parse(row.result??'{}')).find(result=>result.inputKey===inputKey);
   if(previous){const result={...previous,id,deduplicated:true};this.finish(id,result);return result;}
   const generated=await this.completion(cwd,kind,sources,combined,agent);combined.throwIfAborted();let staged=0,rejected=0;
   for(const fact of generated.facts){try{const result=this.stage(cwd,fact,generated.sources);if(result.id)staged++;else rejected++;}catch{rejected++;}}
   const artifacts=[];
   if(!draftOnly&&kind==='daily'){
    const dailyBody=generated.daily?.trim()?'## '+day+'\n\n'+redact(generated.daily):'## '+day+'\n\n（当天没有产生可归档的实质内容。）';
    const artifact=this.artifact(cwd,'memory/'+day+'.md','daily-'+day,dailyBody,1048576,id);if(artifact)artifacts.push(artifact);
   }
   if(!draftOnly&&kind==='weekly'){const artifact=this.artifact(cwd,'memory/reviews/'+day+'.md','weekly-'+day,redact(generated.weekly??''),1048576,id);if(artifact)artifacts.push(artifact);}
   if(!draftOnly&&kind==='dream'){const artifact=this.artifact(cwd,'DREAMS.md','dream-'+day,generated.dream?.trim()?'## '+day+' · 梦境整理\n\n'+redact(generated.dream):'',1048576,id);if(artifact)artifacts.push(artifact);}
   let taskResults={accepted:0,skipped:0,linked:0};
   if(!draftOnly&&this.getConfig().taskTracking&&kind!=='weekly'){
    const channels=channelSessionIds(this.ctx),config=this.getConfig();
    const forgotten=new Set(this.db.prepare('SELECT session FROM forgotten WHERE scope=?').all(scope).map(row=>row.session));
    const permitted=generated.sources.filter(src=>!forgotten.has(src.sessionId)&&
      (!src.channel&&!channels.has(src.sessionId)||ownerChannelAuthorized(this.ctx,src.sessionId,config)));
    taskResults=this.taskLedger.ingest(scope,generated.taskEvents??[],permitted,{knownIds:this.taskCandidates(cwd).map(item=>item.id)});
   }
   let promoted=0;if(!draftOnly&&this.getConfig().autoPromote)for(const candidate of this.candidates(cwd)){if(candidate.state!=='pending'||candidate.conflict||candidate.expired||candidate.confidence<this.getConfig().minConfidence||candidate.observations<this.getConfig().minObservations)continue;try{await this.approve(cwd,candidate.id,candidate.id,combined,id);promoted++;}catch{combined.throwIfAborted();rejected++;}}
   const result={id,state:'completed',inputKey,staged,rejected,promoted,taskResults,draftOnly,artifacts,...draftOnly?{message:'已从当前会话生成待审候选；请在记忆设置页审阅，未写入共享记忆文件。'}:{},usage:generated.usage??null,model:generated.model??null,batchCount:generated.batchCount,sourceCount:generated.sourceCount,sessionCount:generated.sessionCount};this.finish(id,result,!draftOnly&&this.getConfig().incremental?generated.sources:[],kind);return result;
  }catch(error){const result={id,state:combined.aborted?'cancelled':'failed',error:error.message,artifacts:[]};if(started)this.finish(id,result);throw error;}finally{this.running.delete(scope);release();}
 }
 finish(id,result,processed=[],kind='dream',dreamEntries=[]){
  const committed=this.runArtifacts(id);
  if(committed.length)result.artifacts=[...new Map([...(result.artifacts??[]),...committed].map(row=>[row.path,row])).values()];
  this.db.exec('BEGIN IMMEDIATE');
  try{
   this.db.prepare('UPDATE runs SET state=?,ended=?,result=? WHERE id=?').run(result.state,Date.now(),JSON.stringify(result),id);
   if(result.state==='completed'&&dreamEntries.length){
    const scope=this.db.prepare('SELECT scope FROM runs WHERE id=?').get(id).scope;
    finishDreamDiaries(this.db,scope,dreamEntries);
   }
   if(result.state==='completed'&&processed.length){
    const scope=this.db.prepare('SELECT scope FROM runs WHERE id=?').get(id).scope;
    const insert=this.db.prepare('INSERT OR IGNORE INTO memory_processed_sources VALUES(?,?,?,?,?)');
    const processedAt=Date.now();
    for(const source of processed)insert.run(scope,kind,source.sessionId,source.seq,processedAt);
   }
   this.db.exec('COMMIT');
  }catch(error){this.db.exec('ROLLBACK');throw error;}
 }
 promote(cwd,id,confirmation,runId=null){
  if(confirmation!==id)throw new Error('请明确确认要晋升的候选');const candidate=this.candidates(cwd).find(item=>item.id===id);if(!candidate||candidate.state!=='pending'||candidate.expired)throw new Error('候选不存在、已处理或已过期');
  // Rehydrate every source from the native retained transcript at the caller's
  // review boundary; synchronous publication is preceded by verify() below.
  const config=this.getConfig(),filename=safePath(cwd,'MEMORY.md'),before=readBounded(filename,65536);let content=before??'';
  const conflicts=this.db.prepare("SELECT * FROM candidates WHERE scope=? AND topic=? AND state='promoted' AND id<>?").all(this.scope(cwd),candidate.topic,id);
  for(const prior of conflicts)content=removeBlock(content,prior.id,prior.published);
  const source=candidate.sources.slice(0,3).map(item=>`${item.sessionId}#${item.seq}`).join(', '),body='- '+candidate.text+'\n  来源：'+source+(candidate.tags.length?'\n  <!-- trigger: '+candidate.tags.map(tag=>tag.replace(/[<>]/g,'')).join(', ')+' -->':'');
  content=replaceBlock(content,id,body);const row=this.db.prepare('SELECT * FROM candidates WHERE id=? AND scope=?').get(id,this.scope(cwd));
  const result=this.commits.write({cwd,relative:'MEMORY.md',preset:config.agentPreset,scope:this.scope(cwd),before,after:content,maxBytes:65536,meta:{kind:'promote',id,body,runId,conflicts:conflicts.map(row=>row.id),targets:[row,...conflicts].map(row=>this.target(row))}});return{id,...result};
 }
 async verify(cwd,id,signal){
  const candidate=this.candidates(cwd).find(item=>item.id===id);if(!candidate)throw new Error('候选不存在');for(const source of candidate.sources){signal?.throwIfAborted();if(this.db.prepare('SELECT 1 FROM forgotten WHERE scope=? AND session=?').get(this.scope(cwd),source.sessionId))throw new Error('来源会话已排除');
   if(channelSessionIds(this.ctx).has(source.sessionId)&&!ownerChannelAuthorized(this.ctx,source.sessionId,this.getConfig()))throw new Error('渠道来源未通过共享记忆授权核验，不能发布到共享记忆');
   const observation=await this.ctx.sessionQuery.observeSession(source.sessionId,{signal});try{if(!observation.header.cwd||!withinMemoryWorkspace(cwd,observation.header.cwd))throw new Error('候选来源不属于当前记忆工作区');if(!publicMemorySourceAllowed(source.sessionId,channelSessionIds(this.ctx),observation.header)&&!ownerChannelAuthorized(this.ctx,source.sessionId,this.getConfig()))throw new Error('渠道来源未通过共享记忆授权核验，不能发布');const event=observation.events.find(event=>event.seq===source.seq);if(!event||!eligibleMessage(event,observation.inheritedEventCount??0)||!redact(textOf(event)).includes(source.quote))throw new Error('候选来源已变化或删除，请重新整理');}finally{observation[Symbol.dispose]?.();}
  }return candidate;
 }
 async approve(cwd,id,confirmation,signal,runId=null){await this.verify(cwd,id,signal);signal?.throwIfAborted();return this.promote(cwd,id,confirmation,runId);}
 async reaffirm(cwd,id,confirmation,signal){
  if(id!==confirmation)throw new Error('必须明确确认当前事实仍然有效');
  const candidate=await this.verify(cwd,id,signal);
  if(candidate.state!=='promoted')throw new Error('只能重新确认已发布的长期记忆');
  const scope=this.scope(cwd),row=this.db.prepare('SELECT * FROM candidates WHERE id=? AND scope=?').get(id,scope);
  if(!row)throw new Error('记忆不存在');
  const record=versionOf(this.db,scope,row);
  if(record.validUntil!==null)throw new Error('记忆已经失效或被替换');
  this.db.prepare(`INSERT INTO memory_fact_versions(scope,id,topic,valid_from,valid_until,reviewed_at,supersedes,superseded_by,reason)
   VALUES(?,?,?,?,NULL,?,?,NULL,NULL)
   ON CONFLICT(scope,id) DO UPDATE SET reviewed_at=excluded.reviewed_at`)
   .run(scope,id,row.topic,record.validFrom,Date.now(),JSON.stringify(record.supersedes));
  return {id,reviewed:true};
 }
 forget(cwd,id){const candidate=this.candidates(cwd).find(item=>item.id===id);if(!candidate)throw new Error('候选不存在');const row=this.db.prepare('SELECT * FROM candidates WHERE id=? AND scope=?').get(id,this.scope(cwd)),stores=this.knownVectorStores();
  if(candidate.state==='promoted'){const filename=safePath(cwd,'MEMORY.md'),before=readBounded(filename,65536);if(before===null)throw new Error('记忆文件已被人工删除');this.commits.write({cwd,relative:'MEMORY.md',preset:this.getConfig().agentPreset,scope:this.scope(cwd),before,after:removeBlock(before,id,candidate.published),maxBytes:65536,meta:{kind:'forget',id,stores,targets:[this.target(row)]}});}
  else this.commits.leaseOperation(()=>this.commits.transaction(()=>{if(this.db.prepare('SELECT 1 FROM memory_commit_targets WHERE target=?').get(id))throw new Error('该记忆存在待恢复写入，请先审阅恢复记录');const current=this.db.prepare('SELECT * FROM candidates WHERE id=? AND scope=?').get(id,this.scope(cwd));if(this.candidateFingerprint(current)!==this.candidateFingerprint(row))throw new Error('候选已变化，请重新审阅');this.forgetRecord(this.scope(cwd),id,stores);}));this.flushVectorPurges();return{id,state:'forgotten'};}
 forgetSession(cwd,sessionId){if(typeof sessionId!=='string'||sessionId.length>200)throw new Error('会话 ID 无效');const scope=this.scope(cwd);this.db.prepare('INSERT OR IGNORE INTO forgotten VALUES(?,?)').run(scope,sessionId);this.taskLedger.forgetSession(scope,sessionId);return {excluded:true};}
 registerVectorProvider(name,provider){if(typeof name!=='string'||!name||this.vectors.has(name)||typeof provider.search!=='function')throw new Error('向量提供方无效');this.vectors.set(name,provider);return()=>this.vectors.delete(name);}
 registerEmbeddingProvider(name,provider){return this.vectorIndex.registerEmbeddingProvider(name,provider);}
 registerVectorStore(name,store){const remove=this.vectorIndex.registerVectorStore(name,store);this.db.prepare('INSERT OR IGNORE INTO memory_vector_stores VALUES(?)').run(name);this.db.prepare('UPDATE memory_vector_purge SET error=NULL WHERE store=?').run(name);this.flushVectorPurges();return remove;}
 recalledCandidates(cwd){
  const content=readBounded(safePath(cwd,'MEMORY.md'),65536)??'';
  if(!content)return [];
  const scope=this.scope(cwd),config=this.getConfig();
  // Check the actual published blocks before doing source/version DB lookups.
  const published=this.db.prepare("SELECT * FROM candidates WHERE scope=? AND state='promoted' ORDER BY confirmed DESC LIMIT ?").all(scope,config.maxCandidates)
    .filter(row=>row.published&&content.includes('<!-- dsh-memory:'+row.id+' -->\n'+row.published.trim()+'\n<!-- /dsh-memory:'+row.id+' -->'));
  if(!published.length)return [];
  const channelIds=channelSessionIds(this.ctx);
  const forgotten=new Set(this.db.prepare('SELECT session FROM forgotten WHERE scope=?').all(scope).map(row=>row.session));
  // Only reuse authorization results within this one synchronous call. Every new
  // recall reads current identity bindings, so owner changes take effect at once.
  const ownerChecks=new Map();
  const authorized=sessionId=>{
    if(!channelIds.has(sessionId))return true;
    if(!ownerChecks.has(sessionId))ownerChecks.set(sessionId,ownerChannelAuthorized(this.ctx,sessionId,config));
    return ownerChecks.get(sessionId);
  };
  return published.map(row=>({...row,tags:JSON.parse(row.tags),sources:this.sources(row.id),
    ...reviewStatus(versionOf(this.db,scope,row),config.memoryReviewDays)}))
    .filter(item=>item.sources.length>0&&!item.sources.some(source=>forgotten.has(source.sessionId)||!authorized(source.sessionId)));
 }
 topicIndex(cwd){return {topics:memoryTopics(this.recalledCandidates(cwd)),source:'MEMORY.md',detailsTool:'memory_search'};}
 rebuildVectors(cwd,signal){return this.vectorIndex.rebuild(this.scope(cwd),this.recalledCandidates(cwd),this.getConfig(),signal?AbortSignal.any([signal,this.vectorAbort.signal]):this.vectorAbort.signal);}
 taskSearch(cwd,query,limit=4){
  if(!this.getConfig().taskTracking)return [];
  const scope=this.scope(cwd),config=this.getConfig(),channels=channelSessionIds(this.ctx);
  const forgotten=new Set(this.db.prepare('SELECT session FROM forgotten WHERE scope=?').all(scope).map(x=>x.session));
  return this.taskLedger.search(scope,query,{limit,authorized:(session,requiresOwner)=>{
   if(forgotten.has(session))return false;
   return !requiresOwner&&!channels.has(session)||ownerChannelAuthorized(this.ctx,session,config);
  }});
 }
 async search(cwd,query,limit=8,signal){
  if(typeof query!=='string'||!query.trim()||query.length>1000||!Number.isSafeInteger(limit)||limit<1||limit>20)throw new Error('检索词或数量无效');const candidates=this.recalledCandidates(cwd);
  // Both retrieval legs enter the same ranking pass below.
  if(!candidates.length)return {mode:'lexical',matches:[]};const providers=[...this.vectors.values()];if(this.getConfig().embeddingProvider)providers.unshift({search:request=>this.vectorIndex.search(request.scope,query,candidates,this.getConfig(),limit,request.signal)});
  let mode='lexical',semantic=[];
  for(const provider of providers)try{
   semantic=await bounded(current=>provider.search({scope:this.scope(cwd),query,limit,signal:current}),signal)??[];
   mode='hybrid';break;
  }catch{signal?.throwIfAborted();}
  return {mode,matches:rankMemoryMatches(query,candidates,semantic,limit).map(({item,score})=>({id:item.id,text:item.text,tags:item.tags,sources:item.sources.map(source=>({sessionId:source.sessionId,seq:source.seq})),confirmed:item.confirmed,validFrom:item.validFrom,reviewDue:item.reviewDue,score:Math.round(score*1000)/1000}))};
 }
 cancel(cwd){this.running.get(this.scope(cwd))?.abort();return {cancelled:true};}
 async close(){this.closed=true;this.vectorAbort.abort();for(const abort of this.running.values())abort.abort();await Promise.allSettled([...this.vectorPurges.values(),...this.vectorIndex.pending.values()]);while(this.running.size)await new Promise(resolve=>setTimeout(resolve,10));this.commits.close();this.db.close();}
}
