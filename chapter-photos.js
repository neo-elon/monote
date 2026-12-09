// Photo data stays in the chapter JSON so backup and the existing sync queue include it.
function visibleChapterPhotos(chapter) {
    return (chapter.photos || []).filter(photo => !photo.deletedAt);
}
function photoSize(bytes) { return Math.max(1, Math.round(bytes / 1024)) + ' KB'; }
function renderChapterPhotos() {
    const gallery = document.getElementById('chapter-photos');
    if (!gallery) return;
    gallery.textContent = '';
    const chapter = project && project.chapters.find(ch => ch.id === activeChapterId);
    if (!chapter) return;
    visibleChapterPhotos(chapter).forEach(photo => {
        // Only locally encoded raster formats may become image sources.
        if (!/^data:image\/(jpeg|png|webp);base64,/.test(photo.src || '')) return;
        const figure = document.createElement('figure');
        figure.className = 'chapter-photo';
        const img = document.createElement('img');
        img.src = photo.src; if (photo.width && photo.height) { img.width = photo.width; img.height = photo.height; } img.alt = photo.caption || '챕터 사진'; img.loading = 'lazy';
        const caption = document.createElement('input');
        caption.type = 'text'; caption.maxLength = 500; caption.className = 'input-flat';
        caption.placeholder = '사진 설명 (선택)'; caption.value = photo.caption || '';
        caption.setAttribute('aria-label', '사진 설명');
        caption.addEventListener('input', () => {
            photo.caption = caption.value; photo.updatedAt = Date.now(); img.alt = photo.caption || '챕터 사진';
            triggerSave();
        });
        const info = document.createElement('div'); info.className = 'photo-info';
        const size = document.createElement('span');
        size.textContent = '원본 ' + photoSize(photo.originalBytes || photo.bytes) + ' → ' + photoSize(photo.bytes);
        const remove = document.createElement('button');
        remove.type = 'button'; remove.className = 'btn-flat btn-sm'; remove.textContent = '사진 삭제';
        remove.addEventListener('click', () => {
            if (!confirm('이 사진을 삭제할까요?')) return;
            // Keep a small tombstone so a stale device cannot restore deleted photos on merge.
            photo.deletedAt = Date.now(); photo.updatedAt = photo.deletedAt; delete photo.src;
            triggerSave(); renderChapterPhotos();
        });
        info.append(size, remove); figure.append(img, caption, info); gallery.appendChild(figure);
    });
}
async function compressChapterPhoto(file) {
    if (!/^image\//.test(file.type) || file.size > 40 * 1024 * 1024) {
        throw new Error('40MB 이하의 사진 파일을 선택해 주세요.');
    }
    const url = URL.createObjectURL(file);
    try {
        const image = await new Promise((resolve, reject) => {
            const img = new Image(); img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('사진을 열지 못했습니다. JPG·PNG·WebP로 다시 선택해 주세요.'));
            img.src = url;
        });
        const canvas = document.createElement('canvas');
        let scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
        for (let attempt = 0; attempt < 12; attempt++) {
            canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('이 브라우저에서 사진 압축을 사용할 수 없습니다.');
            ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
            const src = canvas.toDataURL('image/jpeg', Math.max(0.45, 0.8 - attempt * 0.07));
            const bytes = Math.floor((src.length - src.indexOf(',') - 1) * 3 / 4);
            if (bytes <= 160 * 1024) return { src, bytes, width: canvas.width, height: canvas.height, originalBytes: file.size };
            scale *= 0.84;
        }
        throw new Error('사진 용량을 충분히 줄이지 못했습니다. 다른 사진을 선택해 주세요.');
    } finally { URL.revokeObjectURL(url); }
}
function setupChapterPhotos() {
    const button = document.getElementById('add-chapter-photo');
    const input = document.getElementById('chapter-photo-input');
    const status = document.getElementById('photo-upload-status');
    button.addEventListener('click', () => input.click());
    input.addEventListener('change', async () => {
        const files = Array.from(input.files || []); input.value = '';
        await importChapterPhotoFiles(files);
    });
}
async function importChapterPhotoFiles(files) {
    const button = document.getElementById('add-chapter-photo');
    const status = document.getElementById('photo-upload-status');
    const originalProject = project;
        const chapter = project && project.chapters.find(ch => ch.id === activeChapterId);
        if (!chapter || !files.length) return;
        button.disabled = true; status.textContent = '사진 압축 중…';
        let added = 0;
        try {
            for (const file of files) {
                const encoded = await compressChapterPhoto(file);
                // Navigation during compression must not attach images to a different chapter.
                if (project !== originalProject || activeChapterId !== chapter.id) throw new Error('화면이 바뀌어 사진 추가를 중단했습니다. 원래 챕터에서 다시 선택해 주세요.');
                const photos = chapter.photos || [];
                const photo = Object.assign(encoded, { id: 'photo-' + Date.now() + '-' + Math.random().toString(36).slice(2), caption: '', updatedAt: Date.now() });
                chapter.photos = photos.concat(photo);
                const serialized = JSON.stringify(projects.map(item => item.id === originalProject.id ? originalProject : item));
                try {
                    // Leave room for future typing rather than filling the browser's storage.
                    if (serialized.length > 1800000) throw new Error('capacity');
                    window.localStorage.setItem('monote-projects', serialized);
                } catch (_) {
                    chapter.photos = photos;
                    throw new Error('사진을 저장할 공간이 부족합니다. JSON 백업 후 불필요한 사진을 정리해 주세요. 원고는 유지됩니다.');
                }
                triggerSave(); added++; renderChapterPhotos();
            }
            status.textContent = added + '장 추가 완료';
            document.getElementById('chapter-photos').scrollIntoView({ block: 'nearest' });
            return added;
        } catch (error) { status.textContent = error.message; }
        finally { button.disabled = false; }
}
