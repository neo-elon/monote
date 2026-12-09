const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function photoContext(options = {}) {
    const canvases = [], revoked = [];
    class Image {
        constructor() { this.naturalWidth = 4000; this.naturalHeight = 3000; }
        set src(value) { queueMicrotask(() => options.badImage ? this.onerror() : this.onload()); }
    }
    const context = { Image, URL: { createObjectURL: () => 'blob:test', revokeObjectURL: url => revoked.push(url) },
        document: { createElement: () => { const canvas = { width: 0, height: 0,
            getContext: () => ({ fillRect() {}, drawImage() {} }),
            toDataURL: () => 'data:image/jpeg;base64,' + 'A'.repeat(options.large && canvas.width > 700 ? 300000 : 100000) };
            canvases.push(canvas); return canvas; } } };
    vm.createContext(context); vm.runInContext(fs.readFileSync('chapter-photos.js', 'utf8'), context);
    return { context, canvases, revoked };
}
test('photo compression limits dimensions and bytes; releases temporary URL', async () => {
    const { context, revoked } = photoContext({ large: true });
    const result = await context.compressChapterPhoto({ type: 'image/jpeg', size: 4000000 });
    assert(result.width <= 1280); assert(result.bytes <= 160 * 1024);
    assert.equal(result.originalBytes, 4000000); assert.deepEqual(revoked, ['blob:test']);
});
test('unreadable images release temporary URL; invalid and oversized files reject', async () => {
    const { context, revoked } = photoContext({ badImage: true });
    await assert.rejects(context.compressChapterPhoto({ type: 'image/jpeg', size: 1000 }));
    assert.deepEqual(revoked, ['blob:test']);
    await assert.rejects(context.compressChapterPhoto({ type: 'text/plain', size: 1000 }));
    await assert.rejects(context.compressChapterPhoto({ type: 'image/jpeg', size: 41 * 1024 * 1024 }));
});
test('photo addition survives JSON backup; deleted photo is excluded', () => {
    const { context } = photoContext();
    const restored = JSON.parse(JSON.stringify({ photos: [{id:'a',src:'data:image/jpeg;base64,AAAA'},{id:'b',deletedAt:2}] }));
    assert.equal(context.visibleChapterPhotos(restored).length, 1);
    assert.equal(context.visibleChapterPhotos(restored)[0].id, 'a');
});
test('conflict merge preserves photos from both devices and newer deletion', () => {
    const source = fs.readFileSync('app-cover.js','utf8');
    const context = {}; vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('function mergeText('), source.indexOf('async function processOfflineQueue(')), context);
    const chapter = {id:'ch',title:'title',subtitle:'',content:'original'};
    const local = {title:'test',chapters:[{...chapter,photos:[{id:'a',deletedAt:3,updatedAt:3}]}]};
    const server = {title:'test',chapters:[{...chapter,photos:[{id:'a',src:'old',updatedAt:1},{id:'b',src:'other',updatedAt:2}]}]};
    const merged = context.mergeProjects(local,server);
    assert.equal(merged.chapters[0].content,'original');
    assert.equal(merged.chapters[0].photos.length,2);
    assert.equal(merged.chapters[0].photos.find(p=>p.id==='a').deletedAt,3);
});
for (const quota of [false, true]) test('photo upload handles cloned project and storage ' + (quota ? 'failure' : 'success'), async () => {
    const { context } = photoContext();
    function element() { return { listeners:{}, value:'', files:[], addEventListener(name, fn) {this.listeners[name]=fn;}, click(){}, scrollIntoView(){} }; }
    const button=element(), input=element(), status=element();
    const chapter={id:'ch',content:'keep this text'};
    context.project={id:'p',chapters:[chapter]};
    context.projects=[JSON.parse(JSON.stringify(context.project))]; // App edits a deep copy.
    context.activeChapterId='ch'; let saved, saveCalls=0;
    context.window={localStorage:{setItem(key,value){if(quota)throw Error('quota'); saved=JSON.parse(value);}}};
    context.triggerSave=()=>saveCalls++;
    context.renderChapterPhotos=()=>{};
    context.compressChapterPhoto=async()=>({src:'data:image/jpeg;base64,AAAA',bytes:3,originalBytes:100});
    context.document.getElementById=id=>id==='add-chapter-photo'?button:id==='chapter-photo-input'?input:status;
    context.setupChapterPhotos(); input.files=[{type:'image/jpeg'}]; await input.listeners.change();
    assert.equal(chapter.content,'keep this text'); assert.equal(button.disabled,false);
    if(quota){ assert.equal(saveCalls,0); assert.equal(chapter.photos.length,0); assert.match(status.textContent,/부족/); }
    else {assert.equal(saveCalls,1); assert.equal(saved.chapters,undefined); assert.equal(saved[0].chapters[0].photos.length,1);}
});
