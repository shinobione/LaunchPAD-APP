import assert from 'node:assert/strict';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { buildCandidate,loadWorker,ReadOnlyR2 } from './fixtures/studio-albums.mjs';
import { makeFixture,addObject,trackKey } from './fixtures/studio-tracks.mjs';
const PATH='/api/catalog/album-projection-repair';
const KEY='catalog/index.json';
const ORIGIN='https://worker.example.invalid';
const OP='00000000-0000-4000-8000-000000000123';
const NEW='fixture-album-006';
const DRAFT='fixture-album-007';
const worker=loadWorker(buildCandidate());
const {default:publicWorker}=await import('../cloudflare/public-worker-v28.js');
globalThis.caches={default:{async match(){return null;},async put(){}}};
async function readPublic(objects,path){
 const publicBucket={
  async get(key){const item=objects.get(key);return item?{...item,async text(){return item.body;},writeHttpMetadata(headers){if(item.httpMetadata?.contentType)headers.set('Content-Type',item.httpMetadata.contentType);}}:null;},
  async list({prefix='',cursor=null,limit=1000}={}){assert.equal(cursor,null);return {objects:[...objects.values()].filter(item=>item.key.startsWith(prefix)).slice(0,limit),truncated:false};},
 };
 const response=await publicWorker.fetch(new Request('https://media.test'+path),{MEDIA_BUCKET:publicBucket},{waitUntil(){}});
 assert.equal(response.status,200);return response.json();
}

const clone=x=>JSON.parse(JSON.stringify(x));
function fixture(){
 const objects=makeFixture({tracks:67,albums:8});
 const tracks=[];
 for(let i=0;i<67;i++){
  const key=trackKey(i),t=JSON.parse(objects.get(key).body);t.status='published';delete t.creationOperationId;
  addObject(objects,key,t,'application/json',{customMetadata:{kind:'manifest',slug:t.slug,status:'published',updatedAt:t.updatedAt}});
  // Preserve custom fields, asset shape, order and historical lyrics flags byte-for-byte.
  tracks.push({...t,lyricsAvailable:i%2===0,timestampsAvailable:i%3===0,syntheticExtra:{ordinal:i}});
 }
 tracks.reverse();
 const all=[];
 for(let i=0;i<8;i++){
  const id=`fixture-album-${String(i).padStart(3,'0')}`;const key=`albums/${id}/manifest.json`;
  const album=JSON.parse(objects.get(key).body);album.status=i===7?'draft':'published';album.releaseDate=i===6?'2026-12-12':album.releaseDate;
  if(i===7)album.trackIds=['fixture-track-0066'];else album.trackIds=album.trackIds.filter(id=>id!=='fixture-track-0066');
  if(i===6)album.trackIds=album.trackIds.slice(0,7);
  addObject(objects,key,album,'application/json',{customMetadata:{kind:'album-manifest',albumId:id,status:album.status,updatedAt:album.updatedAt}});
  if(i===1)addObject(objects,`albums/${id}/cover/cover.webp`,'synthetic-cover','image/webp');
  if(i===7)continue;
  const {schemaVersion,id:albumId,title,type,status,year,releaseDate,description,heading,trackIds,accent,accent2,assets,createdAt,updatedAt}=album;
  all.push({schemaVersion,id:albumId,title,type,status,year,releaseDate,description,heading,trackIds,accent,accent2,assets,createdAt,updatedAt});
 }
 all.sort((a,b)=>(Date.parse(b.releaseDate||'')||0)-(Date.parse(a.releaseDate||'')||0)||(b.year||0)-(a.year||0)||a.title.localeCompare(b.title,'fr',{sensitivity:'base'}));
 const index={schemaVersion:1,generatedAt:'2026-12-27T00:00:00Z',count:tracks.length,tracks,albumCount:6,albums:all.filter(a=>a.id!==NEW),generationId:'00000000-0000-4000-8000-000000000111'};
 addObject(objects,KEY,JSON.stringify(index,null,2)+'\n');
 return {objects,index,albums:all};
}
class GuardedR2 extends ReadOnlyR2{
 constructor(objects,options={}){super(objects,options);this.options=options;this.writes=[];this.trackLists=0;}
 async list(options){
  if(options.prefix==='tracks/'&&!options.cursor){this.trackLists++;if(this.options.changeOnThirdList&&this.trackLists===3)this.objects.get(trackKey(0)).etag='changed-during-commit';}
  if(this.options.badCursor&&options.prefix==='tracks/')return {objects:[],truncated:true};
  return super.list(options);
 }
 async put(key,value,options){
  this.calls.puts++;assert.equal(key,KEY,'No Track, Album or media write');assert.equal(typeof value,'string');assert.equal(typeof options.onlyIf.etagMatches,'string');
  if(this.options.race){this.objects.get(KEY).etag='another-writer';return null;}
  if(this.objects.get(key)?.etag!==options.onlyIf.etagMatches)return null;
  const etag=crypto.createHash('sha256').update(value).digest('hex');
  const entry={key,body:value,etag,size:Buffer.byteLength(value),uploaded:new Date(),httpMetadata:clone(options.httpMetadata),customMetadata:clone(options.customMetadata)};
  this.objects.set(key,entry);this.writes.push({key,value,options:clone(options)});return {etag};
 }
 async get(key){
  if(key===KEY&&this.options.loseReread&&this.writes.length)return null;
  return super.get(key);
 }
}
async function call(bucket,{method='GET',body,jwt,origin=method==='POST'?ORIGIN:null}={}){
 const response=await worker.request(bucket,{pathname:PATH,method,body,origin,...(jwt===undefined?{}:{jwt})});return {status:response.status,payload:await response.json()};
}
function commitBody(plan){return {confirm:'REPAIR_ALBUMS',expectedRevision:plan.revision,operationId:OP};}
let scenarios=0;
{
 const {objects,index,albums}=fixture();const original=new Map([...objects].map(([key,obj])=>[key,obj.body]));
 const publicBefore=await readPublic(objects,'/tracks');assert.equal(publicBefore.count,66);assert.ok(!publicBefore.tracks.some(t=>t.slug==='fixture-track-0066'));
 const bucket=new GuardedR2(objects,{pageSize:53});const preview=await call(bucket);
 assert.equal(preview.status,200);assert.equal(preview.payload.changed,true);assert.equal(preview.payload.trackCount,67);assert.equal(preview.payload.canonicalTrackCount,67);assert.equal(preview.payload.previousAlbumCount,6);assert.equal(preview.payload.albumCount,7);assert.equal(preview.payload.canonicalAlbumCount,8);assert.deepEqual(preview.payload.addedAlbums.map(a=>a.id),[NEW]);assert.equal(bucket.calls.puts,0);
 const committed=await call(bucket,{method:'POST',body:commitBody(preview.payload)});assert.equal(committed.status,200);assert.equal(committed.payload.persisted,true);assert.equal(committed.payload.generationId,OP);assert.equal(bucket.writes.length,1);
 const actual=JSON.parse(objects.get(KEY).body);assert.deepEqual(actual.tracks,index.tracks);assert.deepEqual(actual.albums,albums);assert.equal(actual.count,67);assert.equal(actual.albumCount,7);assert.ok(!actual.albums.some(a=>a.id===DRAFT));assert.deepEqual(actual.albums.filter(a=>a.id!==NEW),index.albums);assert.equal(actual.generationId,OP);
 const publicAfter=await readPublic(objects,'/tracks');assert.equal(publicAfter.count,66);assert.deepEqual(publicAfter.tracks.map(t=>t.slug),publicBefore.tracks.map(t=>t.slug));
 const publicAlbums=await readPublic(objects,'/albums');assert.equal(publicAlbums.albums.length,7);assert.ok(publicAlbums.albums.some(a=>a.id===NEW));assert.ok(!publicAlbums.albums.some(a=>a.id===DRAFT));
 assert.equal(bucket.writes[0].options.onlyIf.etagMatches,'fixture-catalog/index.json');
 for(const [key,value] of original)if(key!==KEY)assert.equal(objects.get(key).body,value);
 assert.equal(bucket.calls.deletes+bucket.calls.heads,0);const addedIds=albums.find(a=>a.id===NEW).trackIds;
 assert.ok(bucket.calls.gets.every(key=>key===KEY||key.startsWith('albums/')&&key.endsWith('/manifest.json')||addedIds.some(id=>key===`tracks/${id}/manifest.json`)),'Only newly linked Track manifests; no lyrics/media GET');
 assert.equal(addedIds.length,7);assert.equal(bucket.calls.gets.filter(key=>key.startsWith('tracks/')).length,14);
 const already=await call(bucket);assert.equal(already.payload.changed,false);const noop=await call(bucket,{method:'POST',body:commitBody(already.payload)});assert.equal(noop.payload.persisted,false);assert.equal(bucket.writes.length,1);scenarios++;
}
for(const mutate of [
 (objects)=>{objects.get(trackKey(0)).customMetadata.status='draft';},
 (objects)=>{const entry=objects.get(trackKey(62));const t=JSON.parse(entry.body);t.status='draft';entry.body=JSON.stringify(t);},
 (objects)=>{objects.get(KEY).body='{malformed';},
 (objects)=>{delete objects.get(trackKey(0)).customMetadata.status;},
 (objects)=>{const index=JSON.parse(objects.get(KEY).body);index.tracks[0].status='draft';objects.get(KEY).body=JSON.stringify(index);},
 (objects)=>{const index=JSON.parse(objects.get(KEY).body);index.tracks.pop();objects.get(KEY).body=JSON.stringify(index);},
 (objects)=>{const index=JSON.parse(objects.get(KEY).body);index.albums.reverse();objects.get(KEY).body=JSON.stringify(index);},
 (objects)=>{const key='albums/fixture-album-000/manifest.json';const album=JSON.parse(objects.get(key).body);album.title='Unexpected edit';objects.get(key).body=JSON.stringify(album);},
 (objects)=>{objects.delete(`albums/${NEW}/cover/cover.webp`);},
 (objects)=>{objects.get(`albums/${NEW}/manifest.json`).body='{invalid';},
 (objects)=>{objects.get(`albums/${NEW}/manifest.json`).customMetadata.status='draft';},
 (objects)=>{delete objects.get(`albums/${NEW}/manifest.json`).customMetadata.albumId;},
]){
 const {objects}=fixture();mutate(objects);const bucket=new GuardedR2(objects);const preview=await call(bucket);assert.equal(preview.status,400);assert.equal(preview.payload.ok,false);assert.equal(bucket.calls.puts,0);scenarios++;
}
for(const fault of ['stale','changeOnThirdList','race','loseReread','badCursor']){
 const {objects,index}=fixture();const bucket=new GuardedR2(objects,{[fault]:true});const p=await call(bucket);
 if(fault==='badCursor'){assert.equal(p.status,400);assert.equal(bucket.calls.puts,0);scenarios++;continue;}
 if(fault==='stale')objects.get(trackKey(0)).etag='changed-before-commit';
 const result=await call(bucket,{method:'POST',body:commitBody(p.payload)});assert.equal(result.status,409);assert.equal(result.payload.ok,false);
 if(fault==='stale'||fault==='changeOnThirdList')assert.equal(bucket.calls.puts,0);
 if(fault==='race'){assert.equal(bucket.calls.puts,1);assert.equal(bucket.writes.length,0);}
 if(fault==='loseReread'){assert.equal(bucket.calls.puts,1);assert.equal(JSON.parse(objects.get(KEY).body).albumCount,7);}
 else assert.deepEqual(JSON.parse(objects.get(KEY).body),index);
 scenarios++;
}
{
 const {objects}=fixture();const bucket=new GuardedR2(objects);const p=await call(bucket);
 for(const options of [{jwt:null},{method:'POST',body:commitBody(p.payload),origin:'https://untrusted.invalid'},{method:'POST',body:commitBody(p.payload),origin:null}])assert.equal((await call(bucket,options)).status,403);
 assert.equal((await call(bucket,{method:'POST',body:{...commitBody(p.payload),confirm:'wrong'}})).status,400);assert.equal(bucket.calls.puts,0);
 const html=await worker.request(bucket,{pathname:'/',origin:null});const body=await html.text();assert.ok(body.includes('Réparer les albums publics'));const scripts=[...body.matchAll(/<script>([\s\S]*?)<\/script>/g)];assert.equal(scripts.length,1);new vm.Script(scripts[0][1]);scenarios++;
}
console.log(`Guarded album projection: ${scenarios} scenarios PASS; 67 raw Track entries unchanged, 6→7 published Albums with 1 draft excluded, exact old album order, zero preview writes, one conditional index put, stale/mismatch/auth/failed verification refuse success, bounded newly linked Track body verification; no lyrics/media read or Track/Album/media write.`);
