const GOOGLE_PHOTOS_SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
const GOOGLE_PHOTOS_API = 'https://photospicker.googleapis.com/v1/';
let googlePhotosOperation = null;
function googlePhotosError(status, reason) {
    if (reason === 'SERVICE_DISABLED' || reason === 'accessNotConfigured') return 'Google Cloud에서 Photos Picker API를 활성화해야 합니다. monote 로그인에 사용하는 프로젝트에서 설정해 주세요.';
    if (status === 401 || status === 403) return 'Google 포토 접근 권한을 확인해 주세요. Google 포토 버튼을 다시 눌러 같은 계정으로 접근을 허용해 주세요.';
    return 'Google 포토 요청을 완료하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
async function googlePhotosRequest(path, token, options = {}) {
    const response = await fetch(GOOGLE_PHOTOS_API + path, Object.assign({}, options, {
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    }));
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const error = body.error || {};
        const reason = (error.details || []).map(detail => detail.reason).filter(Boolean)[0]
            || ((error.errors || [])[0] || {}).reason;
        throw new Error(googlePhotosError(response.status, reason));
    }
    return response.status === 204 ? {} : response.json();
}
function googlePhotosDuration(value, fallback) {
    const duration = parseFloat(value);
    return Number.isFinite(duration) && duration >= 0 ? duration * 1000 : fallback;
}
async function authorizeGooglePhotos() {
    if (!supabaseClient || !currentUser || !project || activeChapterId === null) {
        throw new Error('먼저 Google 계정으로 로그인하고 사진을 넣을 챕터를 열어 주세요.');
    }
    flushPendingSave();
    // Store only a navigation marker; never copy OAuth tokens into storage.
    sessionStorage.setItem('monote-photos-connect', JSON.stringify({
        userId: currentUser.id, projectId: project.id, chapterId: activeChapterId, time: Date.now()
    }));
    const { error } = await supabaseClient.auth.signInWithOAuth({ provider: 'google', options: {
        scopes: GOOGLE_PHOTOS_SCOPE,
        redirectTo: window.location.origin + window.location.pathname,
        queryParams: { prompt: 'consent', include_granted_scopes: 'true', login_hint: currentUser.email || '' }
    }});
    if (error) { sessionStorage.removeItem('monote-photos-connect'); throw new Error('Google 포토 연결을 시작하지 못했습니다. 다시 시도해 주세요.'); }
}
function setupGooglePhotos() {
    const button = document.getElementById('google-photos-button');
    const cancel = document.getElementById('google-photos-cancel');
    const status = document.getElementById('photo-upload-status');
    let connection = null;
    try { connection = JSON.parse(sessionStorage.getItem('monote-photos-connect') || 'null'); } catch (_) {}
    if (connection && Date.now() - connection.time < 10 * 60 * 1000) {
        button.textContent = 'Google 포토에서 선택';
    } else { sessionStorage.removeItem('monote-photos-connect'); connection = null; }
    cancel.addEventListener('click', () => {
        if (googlePhotosOperation) googlePhotosOperation.cancelled = true;
        status.textContent = '사진 선택을 취소했습니다.';
    });
    button.addEventListener('click', async () => {
        if (googlePhotosOperation) return;
        // Reserve a tab during the user gesture so iPad popup blocking cannot lose the picker.
        let pickerWindow = null;
        const operation = { cancelled: false }; googlePhotosOperation = operation;
        button.disabled = true;
        let token, session;
        try {
            if (!connection) { await authorizeGooglePhotos(); return; }
            if (!currentUser || connection.userId !== currentUser.id) throw new Error('연결을 시작한 Google 계정으로 다시 로그인해 주세요.');
            if (!project || connection.projectId !== project.id || connection.chapterId !== activeChapterId) throw new Error('연결을 시작했던 챕터로 돌아가 Google 포토를 눌러 주세요.');
            pickerWindow = window.open('about:blank', '_blank');
            if (!pickerWindow) throw new Error('Google 포토 선택창을 열 수 없습니다. 이 사이트의 팝업을 허용해 주세요.');
            const result = await supabaseClient.auth.getSession();
            token = result.data && result.data.session && result.data.session.provider_token;
            if (!token) { connection = null; throw new Error('Google 포토 연결이 만료되었습니다. 버튼을 다시 눌러 연결해 주세요.'); }
            status.textContent = 'Google 포토 선택창을 여는 중…';
            session = await googlePhotosRequest('sessions', token, { method: 'POST', body: '{}' });
            const pickerUrl = new URL(session.pickerUri);
            if (pickerUrl.protocol !== 'https:' || pickerUrl.hostname !== 'photos.google.com') throw new Error('Google 포토 선택창 주소를 확인할 수 없습니다.');
            pickerWindow.location.href = session.pickerUri.replace(/\/$/, '') + '/autoclose';
            cancel.hidden = false; status.textContent = 'Google 포토에서 사진을 고른 뒤 완료를 눌러 주세요.';
            const originalProject = project, chapterId = activeChapterId;
            const deadline = Date.now() + Math.min(300000, googlePhotosDuration(session.pollingConfig && session.pollingConfig.timeoutIn, 300000));
            while (!session.mediaItemsSet) {
                if (operation.cancelled) throw new Error('사진 선택을 취소했습니다.');
                if (project !== originalProject || activeChapterId !== chapterId) throw new Error('챕터가 바뀌어 사진 가져오기를 중단했습니다.');
                if (Date.now() >= deadline) throw new Error('사진 선택 시간이 지났습니다. 다시 시도해 주세요.');
                await new Promise(resolve => setTimeout(resolve, Math.max(1000, googlePhotosDuration(session.pollingConfig && session.pollingConfig.pollInterval, 3000))));
                session = await googlePhotosRequest('sessions/' + encodeURIComponent(session.id), token);
            }
            let nextPageToken = '', imported = 0;
            do {
                const page = await googlePhotosRequest('mediaItems?sessionId=' + encodeURIComponent(session.id) + (nextPageToken ? '&pageToken=' + encodeURIComponent(nextPageToken) : ''), token);
                for (const item of page.mediaItems || []) {
                    if (operation.cancelled || project !== originalProject || activeChapterId !== chapterId) throw new Error('사진 가져오기가 중단되었습니다.');
                    if (!item.mediaFile || !/^image\//.test(item.mediaFile.mimeType)) continue;
                    const url = new URL(item.mediaFile.baseUrl);
                    if (url.protocol !== 'https:' || !url.hostname.endsWith('.googleusercontent.com')) throw new Error('사진 주소를 확인할 수 없습니다.');
                    status.textContent = '선택한 사진을 가져오는 중…';
                    const response = await fetch(url.href + '=w1280-h1280', { headers: { Authorization: 'Bearer ' + token } });
                    if (!response.ok) throw new Error(googlePhotosError(response.status));
                    const blob = await response.blob();
                    if (operation.cancelled || project !== originalProject || activeChapterId !== chapterId) throw new Error('챕터가 바뀌어 사진 가져오기를 중단했습니다.');
                    const count = await importChapterPhotoFiles([blob]);
                    if (!count) throw new Error(status.textContent || '사진 저장에 실패했습니다.');
                    imported += count;
                }
                nextPageToken = page.nextPageToken || '';
            } while (nextPageToken);
            status.textContent = imported ? 'Google 포토 사진 ' + imported + '장 추가 완료' : '선택한 항목에 가져올 사진이 없습니다. 동영상은 지원하지 않습니다.';
        } catch (error) {
            status.textContent = error instanceof TypeError ? 'Google 포토 연결 또는 사진 다운로드가 브라우저에서 차단되었습니다. 기기에 저장한 뒤 사진 추가를 이용해 주세요.' : error.message;
            if (/접근 권한|만료/.test(status.textContent)) { connection = null; sessionStorage.removeItem('monote-photos-connect'); }
        } finally {
            if (session && token) googlePhotosRequest('sessions/' + encodeURIComponent(session.id), token, { method: 'DELETE' }).catch(() => {});
            if (pickerWindow && !pickerWindow.closed) pickerWindow.close();
            token = null; googlePhotosOperation = null; cancel.hidden = true; button.disabled = false;
        }
    });
}
