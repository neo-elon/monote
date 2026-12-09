const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
function context(extra={}) {
 const storage=new Map(), elements={};
 for(const id of ['google-photos-button','google-photos-cancel','photo-upload-status']) elements[id]={textContent:'',listeners:{},addEventListener(type,fn){this.listeners[type]=fn;}};
 const ctx={URL,Date,Number,Error,TypeError,setTimeout,clearTimeout,sessionStorage:{getItem:key=>storage.get(key)||null,setItem:(key,val)=>storage.set(key,val),removeItem:key=>storage.delete(key)},document:{getElementById:id=>elements[id]},currentUser:{id:'u',email:'test@example.com'},project:{id:'p'},activeChapterId:'ch',flushPendingSave(){},window:{location:{origin:'https://neo-elon.github.io',pathname:'/monote/'},open:()=>({location:{},closed:false,close(){this.closed=true;}})},...extra};
 vm.createContext(ctx);vm.runInContext(fs.readFileSync('google-photos.js','utf8'),ctx);return {ctx,storage,elements};
}
test('Google Photos OAuth requests only picker scope and stores no token',async()=>{
 let request;
 const {ctx,storage}=context({supabaseClient:{auth:{signInWithOAuth:async args=>{request=args;return {};}}}});
 await ctx.authorizeGooglePhotos();
 assert.equal(request.options.scopes,'https://www.googleapis.com/auth/photospicker.mediaitems.readonly');
 assert.equal(JSON.parse(storage.get('monote-photos-connect')).chapterId,'ch');
 assert(!storage.get('monote-photos-connect').includes('token'));
});
test('disabled API and unauthorized errors are actionable without revealing API payloads',async()=>{
 const {ctx}=context({fetch:async()=>({ok:false,status:403,json:async()=>({error:{message:'secret token',details:[{reason:'SERVICE_DISABLED'}]}})})});
 await assert.rejects(ctx.googlePhotosRequest('sessions','secret'),/활성화/);
 assert(!ctx.googlePhotosError(401).includes('secret'));
});
test('picker imports selected photo through existing compressor and deletes session',async()=>{
 const requests=[];let imported=0;
 const {ctx,storage,elements}=context({supabaseClient:{auth:{getSession:async()=>({data:{session:{provider_token:'test-token'}}})}},importChapterPhotoFiles:async files=>{imported+=files.length;return files.length;},fetch:async(url,options)=>{
 requests.push({url,method:options.method||'GET'});
 if(url.includes('googleusercontent.com'))return {ok:true,blob:async()=>({type:'image/jpeg',size:3})};
 if(options.method==='POST')return {ok:true,status:200,json:async()=>({id:'session1',pickerUri:'https://photos.google.com/picker/test',mediaItemsSet:true})};
 if(options.method==='DELETE')return {ok:true,status:204};
 return {ok:true,status:200,json:async()=>({mediaItems:[{mediaFile:{mimeType:'image/jpeg',baseUrl:'https://lh3.googleusercontent.com/test'}}]})};
 }});
 storage.set('monote-photos-connect',JSON.stringify({userId:'u',projectId:'p',chapterId:'ch',time:Date.now()}));
 ctx.setupGooglePhotos();await elements['google-photos-button'].listeners.click();
 assert.equal(imported,1);assert(requests.some(r=>r.method==='DELETE'));
 assert.match(elements['photo-upload-status'].textContent,/1장 추가 완료/);
});
test('account mismatch never calls Google API or imports into another project',async()=>{
 let requests=0;
 const {ctx,storage,elements}=context({fetch:async()=>{requests++;}});
 storage.set('monote-photos-connect',JSON.stringify({userId:'other',projectId:'p',chapterId:'ch',time:Date.now()}));
 ctx.setupGooglePhotos();await elements['google-photos-button'].listeners.click();
 assert.equal(requests,0);assert.match(elements['photo-upload-status'].textContent,/계정/);
});
