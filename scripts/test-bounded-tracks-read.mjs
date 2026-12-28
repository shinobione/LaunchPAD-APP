import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildBundles,loadWorker,makeFixture,TrackR2,trackKey,addObject,studioOrigin,token } from './fixtures/studio-tracks.mjs';

const bundles=buildBundles();
const worker=loadWorker(bundles.candidate);
const uiRaw=fs.readFileSync('cloudflare/admin-worker.parts/06-ui-c.part','utf8');
const ui=uiRaw.slice(uiRaw.indexOf('// Bounded collection client.'),uiRaw.indexOf('// End bounded collection client.'));
const feature=fs.readFileSync('cloudflare/admin-worker.parts/17-feature-11-sorting.inject.part','utf8').split('var feature11RenderBeforeSorting')[0].replaceAll('\\\\','\\');
assert.ok(ui.includes('boundedTrackLoad')&&feature.includes('feature11SortTracks'));
const buildClient=new Function('api','state','render','showNotice',`${feature}\n${ui}\nreturn {load,boundedTrackLoad}`);
const statuses=new Set();
let observations=0;
async function read(bucket,query='',options={}){
 const before={...worker.calls};
 const response=await worker.request(bucket,{query,...options});
 const payload=await response.json();
 assert.equal(bucket.calls.puts+bucket.calls.deletes+bucket.calls.heads,0,'Read must not mutate R2');
 return {response,payload,manifestReads:worker.calls.manifestReads-before.manifestReads,quality:worker.calls.quality-before.quality};
}
function makeApi(bucket,options={},modify){
 return async function(url){
  const parsed=new URL(url,'https://worker.example.invalid');
  const result=await read(bucket,parsed.search,{pathname:parsed.pathname,origin:null,...options});
  if(!result.response.ok||!result.payload.ok)throw Error(result.payload.error||'Read failed');
  if(parsed.searchParams.get('view')==='page'){
   assert.ok(result.manifestReads<=4,'At most four manifests per page');
   assert.ok(result.quality<=4,'At most four complete quality inspections per page');
  }else if(parsed.searchParams.get('view')==='inventory'){
   assert.equal(result.manifestReads,0,'Inventory must not read Track manifests');
   assert.equal(result.quality,0,'Inventory must not inspect Track lyrics');
  }
  return modify ? modify(parsed,result.payload) : result.payload;
 };
}
for(const size of [67,250]){
 const objects=makeFixture({tracks:size,albums:7});
 const bucket=new TrackR2(objects);
 const full=(await read(bucket,'',{pathname:'/api/tracks',origin:null})).payload;
 const state={tracks:[{slug:'prior'}],legacyTracks:[]};let rendered,notice;
 const client=buildClient(makeApi(bucket),state,totals=>rendered=totals,message=>notice=message);
 assert.equal(await client.load(),true);
 assert.equal(notice,undefined);assert.deepEqual(state.tracks,full.tracks);assert.deepEqual(state.legacyTracks,full.legacyTracks);assert.deepEqual(rendered,full.totals);
 for(const row of state.tracks)statuses.add(row.quality.lyricsStatus);
 assert.equal(state.tracks.length,size);assert.ok(state.tracks.some(t=>t.status==='draft'));assert.ok(!state.tracks.some(t=>t.slug==='public-decoy'));
 const inv=(await read(bucket,'?view=inventory')).payload;
 assert.deepEqual(inv.albums,full.albums);assert.deepEqual(inv.albumTotals,full.albumTotals);assert.deepEqual(inv.catalogProjection,full.catalogProjection);
 assert.equal(inv.slugs.length,size);assert.match(inv.revision,/^[0-9a-f]{64}$/);
 observations++;
}
assert.deepEqual(statuses,new Set(['synced','unsynced','invalid','missing']));
const common=makeFixture({tracks:67,albums:7});
const secure=new TrackR2(common);
for(const query of ['?view=inventory','?view=page&slug=fixture-track-0000']){
 const allowed=await read(secure,query);
 assert.equal(allowed.response.status,200);assert.equal(allowed.response.headers.get('access-control-allow-origin'),studioOrigin);assert.equal(allowed.response.headers.get('access-control-allow-credentials'),'true');assert.match(allowed.response.headers.get('cache-control'),/no-store/);
 for(const auth of [{jwt:null},{jwt:token({aud:['wrong']})},{origin:'https://other.invalid'}]){
  const denied=await read(secure,query,auth);assert.equal(denied.response.status,403);assert.equal(denied.payload.ok,false);assert.equal(denied.payload.tracks,undefined);assert.equal(denied.payload.slugs,undefined);
 }
}
for(const query of ['?view=page','?view=page&slug=../secret','?view=page&slug=fixture-track-0000&slug=fixture-track-0000','?view=page&slug=a&slug=b&slug=c&slug=d&slug=e']){
 for(const options of [{},{pathname:'/api/tracks',origin:null}]){
  const invalid=await read(secure,query,options);assert.equal(invalid.response.status,400);assert.equal(invalid.payload.ok,false);
 }
}
const adminFailure=await read(new TrackR2(common,{failList:true}),'?view=inventory',{pathname:'/api/tracks',origin:null});
assert.equal(adminFailure.response.status,500);assert.equal(adminFailure.payload.ok,false);
const adminDenied=await read(secure,'?view=inventory',{pathname:'/api/tracks',origin:null,jwt:null});
assert.equal(adminDenied.response.status,403);assert.equal(adminDenied.payload.ok,false);
const htmlResponse=await worker.request(new TrackR2(common),{pathname:'/',origin:null});
assert.equal(htmlResponse.status,200);const blocks=[...(await htmlResponse.text()).matchAll(/<script>([\s\S]*?)<\/script>/g)];
assert.equal(blocks.length,1);new vm.Script(blocks[0][1]);
const bad=makeFixture({tracks:67,albums:7});bad.get(trackKey(0)).body='{broken';
const skipped=await read(new TrackR2(bad),'?view=page&slug=fixture-track-0000');assert.deepEqual(skipped.payload.skippedSlugs,['fixture-track-0000']);assert.deepEqual(skipped.payload.tracks,[]);
const nested=makeFixture({tracks:67,albums:7});addObject(nested,'tracks/fixture-track-0000/nested/manifest.json',{slug:'nested',title:'Nested',assets:{}});
const page=(await read(new TrackR2(nested),'?view=page&slug=fixture-track-0000')).payload;
assert.equal(page.tracks.length,1);assert.equal(page.tracks[0].slug,'fixture-track-0000');
const fullNested=(await read(new TrackR2(nested),'')).payload;assert.equal(page.tracks[0].totalBytes,fullNested.tracks.find(t=>t.slug==='fixture-track-0000').totalBytes);
for(const fault of ['page-failure','skip','duplicate','changed-inventory']){
 const bucket=new TrackR2(makeFixture({tracks:67,albums:7}));const prior={tracks:[{slug:'prior'}],legacyTracks:[{slug:'prior-legacy'}]};let renderCount=0,notice,pageCount=0;
 const client=buildClient(makeApi(bucket,{},(url,payload)=>{
  if(url.searchParams.get('view')==='page'){
   pageCount++;
   if(pageCount===2){
    if(fault==='page-failure')throw Error('HTTP 503');
    if(fault==='skip'){payload.skippedSlugs=[payload.tracks.pop().slug];}
    if(fault==='duplicate'){payload.tracks[1]=payload.tracks[0];}
    if(fault==='changed-inventory'){bucket.objects.get(trackKey(0)).etag='changed-etag';}
   }
  }
  return payload;
 }),prior,()=>renderCount++,message=>notice=message);
 assert.equal(await client.load(),false);assert.deepEqual(prior.tracks,[{slug:'prior'}]);assert.deepEqual(prior.legacyTracks,[{slug:'prior-legacy'}]);assert.equal(renderCount,0);assert.ok(notice);if(fault==='skip')assert.match(notice,/Manifest\(s\).*fixture-track-/);observations++;
}
const empty=new TrackR2(new Map());let emptyState={tracks:[{slug:'old'}]},emptyTotals;
assert.equal(await buildClient(makeApi(empty),emptyState,v=>emptyTotals=v,()=>{}).load(),true);assert.equal(emptyState.tracks.length,0);assert.equal(emptyTotals.total,0);
console.log(`Bounded read: ${observations+1} client scenarios PASS; 67/250 exact collection parity, all quality/lyrics states, draft/private provenance, auth, invalid input, nested scopes, max 4 Track reads per request, zero writes, stale/partial failure preserves prior screen.`);
