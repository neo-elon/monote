// Safe localStorage wrapper for environments where localStorage is restricted (e.g., in-app browsers, private modes)
const storage = {
    _data: {},
    getItem(key) {
        try {
            return window.localStorage.getItem(key);
        } catch (e) {
            console.warn(`localStorage.getItem failed for "${key}":`, e);
            return this._data[key] || null;
        }
    },
    setItem(key, value) {
        try {
            window.localStorage.setItem(key, value);
        } catch (e) {
            console.warn(`localStorage.setItem failed for "${key}":`, e);
            this._data[key] = String(value);
        }
    },
    removeItem(key) {
        try {
            window.localStorage.removeItem(key);
        } catch (e) {
            console.warn(`localStorage.removeItem failed for "${key}":`, e);
            delete this._data[key];
        }
    }
};

// State Management
let projects = [];
let activeProjectId = null;
let project = null; // Active project reference
let activeChapterId = null;
let saveTimeout = null;
let pendingSaveProject = null;
let currentUser = null;
let hideManual = false;
let activeRankingTab = 'daily';
let activeBadgeTab = 'cumulative';
let currentLang = 'ko';

function isAdmin() {
    return currentUser && currentUser.email === 'parkyangkyu@gmail.com';
}

// --- Offline-First Sync Configuration & Helpers ---
const OFFLINE_DB_NAME = 'MonoteOfflineDB';
const OFFLINE_DB_VERSION = 1;
const OFFLINE_STORES = {
    OUTBOX: 'outbox'
};
let offlineDb = null;
let isOfflineSyncing = false;
let consecutiveSyncFailures = 0;
let queueRetryTimer = null;
const baseRetryDelay = 1000;
const maxRetryDelay = 30000;
window.pendingSyncCount = 0;

// Initialize IndexedDB Database
function initOfflineDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(OFFLINE_STORES.OUTBOX)) {
                db.createObjectStore(OFFLINE_STORES.OUTBOX, { keyPath: 'queueId', autoIncrement: true });
            }
        };
        request.onsuccess = (event) => {
            offlineDb = event.target.result;
            resolve(offlineDb);
        };
        request.onerror = (event) => {
            console.error('IndexedDB open failed:', event.target.error);
            reject(event.target.error);
        };
    });
}

// Classify actual API failures; navigator.onLine alone cannot prove reachability.
function showSyncFailure(error) {
    const status = Number(error && (error.httpStatus || error.status)) || 0;
    let message = '동기화 실패 · 재시도 대기';
    if (status >= 500) message = '서버 오류 · 재시도 대기';
    else if (status === 401 || status === 403) message = '인증/권한 오류 · 재시도 대기';
    else if (!navigator.onLine) message = '오프라인 · 재시도 대기';
    else if (!status && /fetch|network|timeout|abort|connection/i.test(String(error && error.message))) message = '연결 오류 · 재시도 대기';
    updateSyncStatus('error', message);
}

// Add saving action to IndexedDB outbox queue
function addToOutbox(action, projectId, payload) {
    if (!offlineDb) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const transaction = offlineDb.transaction([OFFLINE_STORES.OUTBOX], 'readwrite');
        const store = transaction.objectStore(OFFLINE_STORES.OUTBOX);
        const item = {
            action,
            projectId,
            payload: JSON.parse(JSON.stringify(payload)), // Deep copy to prevent side effects
            timestamp: payload.updatedAt || new Date().toISOString()
        };
        const request = store.add(item);
        request.onsuccess = () => {
            window.pendingSyncCount = (window.pendingSyncCount || 0) + 1;
            resolve(request.result);
        };
        request.onerror = (e) => reject(e.target.error);
    });
}

// Retrieve oldest item from outbox queue (FIFO)
function getOldestOutboxItem() {
    if (!offlineDb) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
        const transaction = offlineDb.transaction([OFFLINE_STORES.OUTBOX], 'readonly');
        const store = transaction.objectStore(OFFLINE_STORES.OUTBOX);
        const request = store.openCursor();
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            resolve(cursor ? cursor.value : null);
        };
        request.onerror = (e) => reject(e.target.error);
    });
}

// Delete item from outbox queue
function deleteFromOutbox(queueId) {
    if (!offlineDb) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const transaction = offlineDb.transaction([OFFLINE_STORES.OUTBOX], 'readwrite');
        const store = transaction.objectStore(OFFLINE_STORES.OUTBOX);
        const request = store.delete(queueId);
        request.onsuccess = () => {
            window.pendingSyncCount = Math.max(0, (window.pendingSyncCount || 0) - 1);
            resolve();
        };
        request.onerror = (e) => reject(e.target.error);
    });
}

// Get count of pending sync items
function getOutboxCount() {
    if (!offlineDb) return Promise.resolve(0);
    return new Promise((resolve, reject) => {
        const transaction = offlineDb.transaction([OFFLINE_STORES.OUTBOX], 'readonly');
        const store = transaction.objectStore(OFFLINE_STORES.OUTBOX);
        const request = store.count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = (e) => reject(e.target.error);
    });
}

// Git-style line-by-line Diff3 text merger
function mergeText(localText, serverText) {
    const localLines = (localText || '').split('\n');
    const serverLines = (serverText || '').split('\n');
    const merged = [];
    
    let i = 0, j = 0;
    const lookAhead = 5;
    
    while (i < localLines.length || j < serverLines.length) {
        if (i < localLines.length && j < serverLines.length) {
            if (localLines[i] === serverLines[j]) {
                merged.push(localLines[i]);
                i++;
                j++;
            } else {
                let foundMatch = false;
                for (let k = 1; k <= lookAhead; k++) {
                    if (i + k < localLines.length && localLines[i + k] === serverLines[j]) {
                        merged.push(`<<<<<<< 현재 기기 수정본`);
                        for (let m = 0; m < k; m++) {
                            merged.push(localLines[i + m]);
                        }
                        merged.push(`=======`);
                        merged.push(`>>>>>>> 다른 기기 수정본`);
                        i += k;
                        foundMatch = true;
                        break;
                    }
                    if (j + k < serverLines.length && localLines[i] === serverLines[j + k]) {
                        merged.push(`<<<<<<< 현재 기기 수정본`);
                        merged.push(`=======`);
                        for (let m = 0; m < k; m++) {
                            merged.push(serverLines[j + m]);
                        }
                        merged.push(`>>>>>>> 다른 기기 수정본`);
                        j += k;
                        foundMatch = true;
                        break;
                    }
                }
                
                if (!foundMatch) {
                    merged.push(`<<<<<<< 현재 기기 수정본`);
                    merged.push(localLines[i]);
                    merged.push(`=======`);
                    merged.push(serverLines[j]);
                    merged.push(`>>>>>>> 다른 기기 수정본`);
                    i++;
                    j++;
                }
            }
        } else if (i < localLines.length) {
            merged.push(`<<<<<<< 현재 기기 수정본`);
            merged.push(localLines[i]);
            merged.push(`=======`);
            merged.push(`>>>>>>> 다른 기기 수정본`);
            i++;
        } else if (j < serverLines.length) {
            merged.push(`<<<<<<< 현재 기기 수정본`);
            merged.push(`=======`);
            merged.push(serverLines[j]);
            merged.push(`>>>>>>> 다른 기기 수정본`);
            j++;
        }
    }
    return merged.join('\n');
}

// Merge two project objects by merging titles, synopsis, ideas, and chapters
function mergeProjects(localProj, serverProj) {
    const mergedProj = { ...localProj };
    
    // 1. Merge Title
    if (localProj.title !== serverProj.title) {
        mergedProj.title = `[충돌] ${localProj.title} / ${serverProj.title}`;
    }
    
    // 2. Merge Synopsis
    if (localProj.synopsis !== serverProj.synopsis) {
        mergedProj.synopsis = mergeText(localProj.synopsis, serverProj.synopsis);
    }
    
    // 3. Merge Ideas
    if (localProj.ideas !== serverProj.ideas) {
        mergedProj.ideas = mergeText(localProj.ideas, serverProj.ideas);
    }
    
    // 4. Merge Chapters
    const mergedChapters = [];
    const localChapters = localProj.chapters || [];
    const serverChapters = serverProj.chapters || [];
    const serverChMap = new Map();
    
    serverChapters.forEach(c => serverChMap.set(c.id, c));
    
    localChapters.forEach(localCh => {
        const serverCh = serverChMap.get(localCh.id);
        if (serverCh) {
            const mergedCh = { ...localCh };
            if (localCh.title !== serverCh.title) {
                mergedCh.title = `[충돌] ${localCh.title} vs ${serverCh.title}`;
            }
            if (localCh.subtitle !== serverCh.subtitle) {
                mergedCh.subtitle = localCh.subtitle || serverCh.subtitle || '';
            }
            if (localCh.content !== serverCh.content) {
                mergedCh.content = mergeText(localCh.content, serverCh.content);
            }
            const photoMap = new Map();
            [...(serverCh.photos || []), ...(localCh.photos || [])].forEach(photo => {
                const previous = photoMap.get(photo.id);
                if (!previous || (photo.updatedAt || 0) >= (previous.updatedAt || 0)) photoMap.set(photo.id, photo);
            });
            if (photoMap.size) mergedCh.photos = Array.from(photoMap.values());
            mergedChapters.push(mergedCh);
            serverChMap.delete(localCh.id);
        } else {
            // Keep locally-only chapter
            mergedChapters.push(localCh);
        }
    });
    
    // Keep server-only chapters
    serverChMap.forEach(serverCh => {
        mergedChapters.push(serverCh);
    });
    
    mergedProj.chapters = mergedChapters;
    mergedProj.updatedAt = new Date().toISOString();
    return mergedProj;
}

// Sync Queue Processor (FIFO with Exponential Backoff & conflict resolution)
async function processOfflineQueue() {
    if (isOfflineSyncing) return;
    if (queueRetryTimer !== null) clearTimeout(queueRetryTimer);
    queueRetryTimer = null;
    isOfflineSyncing = true;
    let savedAny = false;
    
    try {
        while (true) {
            const item = await getOldestOutboxItem();
            if (!item) {
                consecutiveSyncFailures = 0;
                if (currentUser && savedAny && !pendingSaveProject) {
                    updateSyncStatus('success', '동기화 완료');
                } else if (!currentUser) {
                    updateSyncStatus('error', '로컬 모드');
                }
                break;
            }
            
            // Keep queued work if auth is not ready; never acknowledge an unsent save.
            if (!supabaseClient || !currentUser) {
                updateSyncStatus('error', '로컬 모드');
                break;
            }
            if (!navigator.onLine) {
                showSyncFailure(null);
                scheduleQueueRetry();
                break;
            }
            
            updateSyncStatus('syncing', '동기화 중...');
            
            try {
                if (item.action === 'SAVE') {
                    // Fetch existing cloud metadata to resolve conflict
                    const { data: serverProj, error: fetchError, status: fetchStatus } = await supabaseClient
                        .from('open_projects')
                        .select('updated_at, title, synopsis, ideas, chapters, cover_color')
                        .eq('id', item.projectId)
                        .maybeSingle();
                        
                    if (fetchError) {
                        fetchError.httpStatus = fetchStatus;
                        throw fetchError;
                    }
                    
                    if (serverProj) {
                        const localTime = new Date(item.payload.updatedAt || 0).getTime();
                        const serverTime = new Date(serverProj.updated_at || 0).getTime();
                        
                        if (serverTime > localTime) {
                            console.warn(`Sync conflict detected: Server version of ${item.projectId} is newer. Merging both versions.`);
                            
                            // Merge and overwrite local with merged copy
                            const resolvedProj = mergeProjects(item.payload, serverProj);
                            
                            const idx = projects.findIndex(p => p.id === item.projectId);
                            if (idx !== -1) {
                                projects[idx] = resolvedProj;
                                storage.setItem('monote-projects', JSON.stringify(projects));
                            }
                            
                            // Force push the merged version to Supabase
                            await saveProjectToCloud(resolvedProj);
                            
                            if (activeProjectId === item.projectId) {
                                project = resolvedProj;
                                if (writingScreen && writingScreen.classList.contains('active')) {
                                    renderChapterList();
                                    if (activeChapterId !== null) {
                                        const ch = project.chapters.find(c => c.id === activeChapterId);
                                        if (ch) {
                                            chapterTitleInput.value = ch.title || '';
                                            if (chapterSubtitleInput) chapterSubtitleInput.value = ch.subtitle || '';
                                            chapterContentTextarea.value = ch.content || '';
                                            renderChapterPhotos();
                                            updateEditorCounts();
                                        }
                                    }
                                } else if (overviewScreen && overviewScreen.classList.contains('active')) {
                                    renderOverview();
                                }
                            }
                        } else {
                            // Local version is newer or equal. Save to cloud.
                            await saveProjectToCloud(item.payload);
                        }
                    } else {
                        // No version exists on the server. Save directly.
                        await saveProjectToCloud(item.payload);
                    }
                } else {
                    throw new Error('Unsupported queued action');
                }
                
                await deleteFromOutbox(item.queueId);
                savedAny = true;
                consecutiveSyncFailures = 0;
            } catch (err) {
                console.error('Failed to sync queue item:', err);
                showSyncFailure(err);
                scheduleQueueRetry();
                break;
            }
        }
    } catch (e) {
        console.error('Queue processing failed:', e);
        showSyncFailure(e);
        scheduleQueueRetry();
    } finally {
        isOfflineSyncing = false;
    }
}

function scheduleQueueRetry() {
    if (queueRetryTimer !== null) return;
    consecutiveSyncFailures++;
    const delay = Math.min(baseRetryDelay * Math.pow(2, consecutiveSyncFailures - 1), maxRetryDelay) + Math.random() * 200;
    queueRetryTimer = setTimeout(() => {
        queueRetryTimer = null;
        processOfflineQueue();
    }, delay);
}

// Network Online/Offline Change Event Listeners
window.addEventListener('online', () => {
    // Connectivity events only trigger an attempt; only a completed save is synced.
    processOfflineQueue();
});

window.addEventListener('offline', () => {
    updateSyncStatus('error', '오프라인 모드로 전환되었습니다. 작성하신 내용은 기기에 안전하게 저장됩니다.');
});

// Warn user before closing if sync queue is not empty
window.addEventListener('beforeunload', (event) => {
    flushPendingSave();
    if (window.pendingSyncCount && window.pendingSyncCount > 0) {
        event.preventDefault();
        event.returnValue = '서버에 저장되지 않은 변경사항이 있습니다. 정말 종료하시겠습니까?';
        return event.returnValue;
    }
});
window.addEventListener('pagehide', flushPendingSave);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingSave();
});
// ----------------------------------------------------

// Supabase Config & Initialization
const supabaseUrl = 'https://opucvfqiavvcujtzwzvz.supabase.co';
const supabaseKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9wdWN2ZnFpYXZ2Y3VqdHp3enZ6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODEyODE3NzksImV4cCI6MjA5Njg1Nzc3OX0.-zLSHjeHvaW5eHRTH9eC7CcFWnwlWBKbgzlc-9Fzceg';
let supabaseClient = null;
let authInitializationError = null;

try {
    if (typeof window.supabase === 'undefined') throw new Error('Authentication SDK unavailable');
    supabaseClient = window.supabase.createClient(supabaseUrl, supabaseKey);
} catch (err) {
    authInitializationError = err;
    console.error('Authentication initialization failed:', err);
}

// Sync Status UI helper
function updateSyncStatus(status, message) {
    // A successful unrelated read/profile write cannot acknowledge queued manuscripts.
    if (status === 'success' && (window.pendingSyncCount > 0 || pendingSaveProject)) return;
    const badge = document.getElementById('cloud-sync-status');
    if (!badge) return;
    const text = badge.querySelector('.sync-text');
    if (!text) return;
    
    badge.className = 'sync-status ' + status; // success, syncing, error
    
    let displayMessage = message;
    if (typeof currentLang !== 'undefined' && currentLang === 'en') {
        const translations = {
            '대기 중': 'Pending',
            '불러오는 중...': 'Loading...',
            '동기화 완료': 'Synced',
            '동기화 실패': 'Sync Failed',
            '불러오기 완료': 'Loaded',
            '서버 오류 · 재시도 대기': 'Server error · retry pending',
            '인증/권한 오류 · 재시도 대기': 'Authentication/permission error · retry pending',
            '오프라인 · 재시도 대기': 'Offline · retry pending',
            '연결 오류 · 재시도 대기': 'Connection error · retry pending',
            '동기화 실패 · 재시도 대기': 'Sync failed · retry pending',
            '로컬 모드': 'Local Mode',
            '동기화 중...': 'Syncing...',
            '필명 업데이트 중...': 'Updating pen name...',
            '필명 업데이트 완료': 'Pen name updated',
            '업데이트 실패': 'Update Failed'
        };
        displayMessage = translations[message] || message;
    }
    
    text.textContent = displayMessage;
}

async function saveProjectToCloud(proj) {
    if (!supabaseClient || !currentUser) throw new Error('Authentication required for cloud save');
    if (proj.id === "monote-manual-guide" && !isAdmin()) return; // Protect global user manual from overwrite unless admin
    
    const projectUserId = proj.id === "monote-manual-guide" 
        ? (proj.user_id || currentUser.id) 
        : currentUser.id;

    const { error, status } = await supabaseClient
        .from('open_projects')
        .upsert({
            id: proj.id,
            title: proj.title,
            synopsis: proj.synopsis || '',
            ideas: proj.ideas || '',
            chapters: proj.chapters || [],
            cover_color: `${proj.coverColor || 'charcoal'}:${proj.isPrivate ? 'private' : 'public'}:${proj.coverImage || ''}:${proj.isArchived ? 'archived' : 'active'}:${typeof proj.sortOrder === 'number' ? proj.sortOrder : ''}`,
            updated_at: proj.updatedAt || new Date().toISOString(),
            created_at: proj.createdAt || new Date().toISOString(),
            user_id: projectUserId
        });
    if (error) {
        error.httpStatus = status;
        throw error;
    }
    
    // Update profile statistics in the cloud in real-time
    if (!proj.id.startsWith("user-profile-")) {
        saveProfileToCloud(currentUser).catch(console.error);
    }
}

// DOM Elements
const bookshelfScreen = document.getElementById('bookshelf-screen');
const overviewScreen = document.getElementById('overview-screen');
const writingScreen = document.getElementById('writing-screen');
const themeToggle = document.getElementById('theme-toggle');
const sunIcon = document.querySelector('.sun-icon');
const moonIcon = document.querySelector('.moon-icon');
const exportProjectBtn = document.getElementById('export-project');
const exportProjectTxtBtn = document.getElementById('export-project-txt');
const importProjectTrigger = document.getElementById('import-project-trigger');
const importProjectFile = document.getElementById('import-project-file');
const goToBookshelfBtn = document.getElementById('logo-area');

// Overview Elements
const projectTitleInput = document.getElementById('project-title');
const projectSynopsisTextarea = document.getElementById('project-synopsis');
const synopsisWordCount = document.getElementById('synopsis-word-count');
const projectIdeasTextarea = document.getElementById('project-ideas');
const ideasWordCount = document.getElementById('ideas-word-count');
const addChapterBtn = document.getElementById('add-chapter-btn');
const toggleCollapseAllBtn = document.getElementById('toggle-collapse-all-btn');
const chaptersList = document.getElementById('chapters-list');

// Editor Elements
const backToOverviewBtn = document.getElementById('back-to-overview');
const copyChapterBtn = document.getElementById('copy-chapter-btn');
const spellCheckBtn = document.getElementById('spell-check-btn');
const exportChapterBtn = document.getElementById('export-chapter');
const deleteChapterBtn = document.getElementById('delete-chapter');
const chapterTitleInput = document.getElementById('chapter-title');
const chapterSubtitleInput = document.getElementById('chapter-subtitle');
const chapterNumberBadge = document.getElementById('chapter-number-badge');
const chapterContentTextarea = document.getElementById('chapter-content');
const charCountWithSpaces = document.getElementById('char-count-with-spaces');
const charCountNoSpaces = document.getElementById('char-count-no-spaces');
const wordCountElement = document.getElementById('word-count');
const saveStatus = document.getElementById('save-status');

// Community Elements
const communityScreen = document.getElementById('community-screen');
const communityMenuItem = document.getElementById('community-menu-item');
const tabRankingBtn = document.getElementById('tab-ranking-btn');
const tabLoungeBtn = document.getElementById('tab-lounge-btn');
const rankingTabContent = document.getElementById('ranking-tab-content');
const loungeTabContent = document.getElementById('lounge-tab-content');
const rankingContainer = document.getElementById('ranking-container');
const loungeFeed = document.getElementById('lounge-feed');
const writePostBtn = document.getElementById('write-post-btn');
const newPostDialog = document.getElementById('new-post-dialog');
const previewBookDialog = document.getElementById('preview-book-dialog');
const previewChapterDialog = document.getElementById('preview-chapter-dialog');

// Initialize Application
async function initializeApp() {
    // Register login before any asynchronous storage/network initialization.
    updateAuthUI(null);
    const syncBadge = document.getElementById('cloud-sync-status');
    if (syncBadge) {
        syncBadge.onclick = () => {
            if (!currentUser) handleGoogleLogin();
            else alert(currentLang === 'en' ? 'Google account connected. Check the sync status before switching devices.' : 'Google 계정으로 로그인되어 있습니다. 기기를 옮기기 전 동기화 상태를 확인해 주세요.');
        };
    }
    loadTheme();
    loadFontSize();
    loadLanguage();
    hideManual = storage.getItem('monote-hide-manual') === 'true';
    updateManualToggleUI();
    
    // Initialize Offline IndexedDB Database & fetch initial queue counts
    try {
        await initOfflineDB();
        const initialCount = await getOutboxCount();
        window.pendingSyncCount = initialCount;
    } catch (err) {
        console.error('Could not initialize offline DB on startup:', err);
    }
    
    if (supabaseClient) {
        await checkAuthState();
    }
    await loadProjects();
    initBookDialogController('new-book');
    initBookDialogController('edit-book');
    setupEventListeners();
    setupChapterPhotos();
    setupGooglePhotos();
    setupWritingViewport();
    renderBookshelf();
    
    // Also inspect queued work offline so its state and retry schedule are restored.
    processOfflineQueue();
    
    // Initially in bookshelf mode: show import/export, hide txt export
    if (importProjectTrigger) importProjectTrigger.style.display = '';
    if (exportProjectBtn) exportProjectBtn.style.display = '';
    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = 'none';
    
    // Restore previous active project/chapter state
    restoreActiveState();
    
    // Seed initial history state so browser back is interceptable
    history.replaceState({ screen: storage.getItem('monote-active-screen') || 'bookshelf' }, '');

    // Handle browser back/forward navigation — keep user inside the app
    window.addEventListener('popstate', (e) => {
        const screen = storage.getItem('monote-active-screen') || 'bookshelf';
        if (screen === 'writing') {
            // Back from writing → overview (without pushState to avoid double-stacking)
            showOverviewScreenSilent();
        } else if (screen === 'overview') {
            // Back from overview → bookshelf
            showBookshelfScreenSilent();
        } else {
            // Already at bookshelf — re-push so next back press still stays
            history.pushState({ screen: 'bookshelf' }, '');
        }
    });
    
    // Start Lounge post simulation
    // initLoungeSimulation();
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeApp);
} else {
    // Dynamic loader may finish after DOMContentLoaded; let all constants initialize.
    setTimeout(initializeApp, 0);
}

// Load Theme from LocalStorage
function loadTheme() {
    const savedTheme = storage.getItem('monote-theme') || 'light-mode';
    document.body.className = savedTheme;
    updateThemeIcons(savedTheme);
}

function updateThemeIcons(theme) {
    if (theme === 'dark-mode') {
        sunIcon.style.display = 'none';
        moonIcon.style.display = 'block';
    } else {
        sunIcon.style.display = 'block';
        moonIcon.style.display = 'none';
    }
}

// Load Font Size from LocalStorage
function loadFontSize() {
    const savedScale = storage.getItem('monote-font-scale') || '100';
    document.documentElement.style.setProperty('--font-scale', savedScale + '%');
    updateFontSizeUI(savedScale);
}

// Update the text in the Font Size UI label
function updateFontSizeUI(scale) {
    const label = document.getElementById('font-size-label');
    if (label) {
        label.textContent = scale + '%';
    }
}

// Adjust font size by a positive or negative percentage step
function changeFontSize(amount) {
    let currentScale = parseInt(storage.getItem('monote-font-scale') || '100', 10);
    currentScale += amount;
    // Limit between 80% and 150%
    if (currentScale < 80) currentScale = 80;
    if (currentScale > 150) currentScale = 150;
    
    storage.setItem('monote-font-scale', currentScale.toString());
    document.documentElement.style.setProperty('--font-scale', currentScale + '%');
    updateFontSizeUI(currentScale);
    updateWritingViewport();
}

// Load Projects and handle Migration
async function loadProjects() {
    const savedProjects = storage.getItem('monote-projects');
    let localProjects = [];
    if (savedProjects) {
        try {
            localProjects = JSON.parse(savedProjects).filter(p => !p.id.startsWith("user-profile-"));
        } catch (e) {
            console.error("Failed to parse projects data:", e);
        }
    }

    // Remove duplicates from localProjects first
    const uniqueLocal = [];
    const localSeen = new Set();
    for (const p of localProjects) {
        if (!localSeen.has(p.id)) {
            localSeen.add(p.id);
            uniqueLocal.push(p);
        }
    }
    localProjects = uniqueLocal;

    if (currentUser) {
        if (hideManual) {
            // Logged in & hideManual true: Hide the public user manual!
            projects = localProjects.filter(p => (!p.user_id && p.id !== "monote-manual-guide") || p.user_id === currentUser.id);
        } else {
            // Logged in & hideManual false: Keep the public user manual!
            projects = localProjects.filter(p => !p.user_id || p.user_id === currentUser.id || p.id === "monote-manual-guide");
        }
    } else {
        // Offline mode: keep offline projects (no user_id) AND the public user manual
        projects = localProjects.filter(p => !p.user_id || p.id === "monote-manual-guide");
    }

    // Migration from old single-project structure
    const savedOldProject = storage.getItem('monote-project');
    if (savedOldProject) {
        try {
            const oldProject = JSON.parse(savedOldProject);
            if (oldProject && (oldProject.title || (oldProject.chapters && oldProject.chapters.length > 0))) {
                // Migrate to new structure
                const migrated = {
                    id: Date.now().toString(),
                    title: oldProject.title || '임시 작품',
                    synopsis: oldProject.synopsis || '',
                    ideas: oldProject.ideas || '',
                    chapters: oldProject.chapters || [],
                    coverColor: 'charcoal',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                };
                if (currentUser) {
                    migrated.user_id = currentUser.id;
                }
                projects.push(migrated);
                storage.setItem('monote-projects', JSON.stringify(projects));
            }
        } catch (e) {
            console.error("Failed to migrate old project:", e);
        }
        // Remove old key so we don't migrate again
        storage.removeItem('monote-project');
    }

    // Deduplicate projects after local loading / migration
    const dedupedProjects = [];
    const seenIds = new Set();
    for (const p of projects) {
        if (!seenIds.has(p.id)) {
            seenIds.add(p.id);
            dedupedProjects.push(p);
        }
    }
    projects = dedupedProjects;

    sortProjectsByOrder();
    renderBookshelf();

    // Fetch from Supabase (fetch manual for offline, or user projects only for logged in)
    if (supabaseClient) {
        if (!window.pendingSyncCount && !pendingSaveProject) updateSyncStatus('syncing', '불러오는 중...');
        try {
            let query = supabaseClient.from('open_projects').select('*');
            if (currentUser) {
                if (hideManual) {
                    // Logged in & hideManual true: Fetch only user projects (hiding manual)
                    query = query.eq('user_id', currentUser.id);
                } else {
                    // Logged in & hideManual false: Fetch user projects + manual
                    query = query.or(`user_id.eq.${currentUser.id},id.eq.monote-manual-guide`);
                }
            } else {
                // Offline mode: Fetch only the public manual
                query = query.eq('id', 'monote-manual-guide');
            }
            const { data, error } = await query.order('updated_at', { ascending: false });

            if (error) throw error;

            const dbProjects = data ? data.map(dbProj => {
                const dbColor = dbProj.cover_color || 'charcoal';
                const colorParts = dbColor.split(':');
                const coverColor = colorParts[0];
                const isPrivate = colorParts[1] === 'private';
                
                // cover_color format: "color:private/public:coverImage:active/archived[:sortOrder]"
                // sortOrder is always the last numeric segment (if present)
                let sortOrder = undefined;
                let parseableParts = [...colorParts];
                const lastPart = parseableParts[parseableParts.length - 1];
                if (parseableParts.length >= 5 || (parseableParts.length >= 4 && /^\d+$/.test(lastPart))) {
                    const parsed = parseInt(lastPart, 10);
                    if (!isNaN(parsed)) {
                        sortOrder = parsed;
                        parseableParts = parseableParts.slice(0, -1);
                    }
                }
                
                let coverImage = '';
                let isArchived = false;
                if (parseableParts.length >= 4) {
                    coverImage = parseableParts[2];
                    isArchived = parseableParts[3] === 'archived';
                } else {
                    coverImage = parseableParts.slice(2).join(':') || '';
                }
                
                return {
                    id: dbProj.id,
                    title: dbProj.title,
                    synopsis: dbProj.synopsis || '',
                    ideas: dbProj.ideas || '',
                    chapters: typeof dbProj.chapters === 'string' ? JSON.parse(dbProj.chapters) : (dbProj.chapters || []),
                    coverColor: coverColor,
                    isPrivate: isPrivate,
                    coverImage: coverImage,
                    isArchived: isArchived,
                    sortOrder: sortOrder,
                    createdAt: dbProj.created_at,
                    updatedAt: dbProj.updated_at,
                    user_id: dbProj.user_id
                };
            }) : [];
            
            const filteredDbProjects = dbProjects.filter(p => !p.id.startsWith("user-profile-"));

            // Merge local and server projects by comparing updatedAt timestamps
            const finalProjectsMap = new Map();
            const newerOnServer = []; // Projects where server version is newer than local

            for (const dbProj of filteredDbProjects) {
                finalProjectsMap.set(dbProj.id, dbProj);
            }
            
            for (const localProj of projects) {
                if (localProj.id === "monote-manual-guide") continue;
                
                const serverProj = finalProjectsMap.get(localProj.id);
                if (serverProj) {
                    const localTime = new Date(localProj.updatedAt || 0).getTime();
                    const serverTime = new Date(serverProj.updatedAt || 0).getTime();
                    if (localTime > serverTime) {
                        // Local is newer — keep local, push to cloud
                        finalProjectsMap.set(localProj.id, localProj);
                    } else if (serverTime > localTime + 5000) {
                        // Server is meaningfully newer (>5s) — flag for user prompt
                        newerOnServer.push({ local: localProj, server: serverProj });
                        // For now keep server version in map; user can reject
                    }
                    // else: same time or tiny diff — silently use server
                } else {
                    if (currentUser && !localProj.user_id) {
                        localProj.user_id = currentUser.id;
                    }
                    finalProjectsMap.set(localProj.id, localProj);
                }
            }
            
            const finalProjects = Array.from(finalProjectsMap.values());

            projects = finalProjects;
            sortProjectsByOrder();
            storage.setItem('monote-projects', JSON.stringify(projects));
            renderBookshelf();
            updateSyncStatus('success', '불러오기 완료');

            // Prompt user if server has newer versions
            if (newerOnServer.length > 0) {
                showSyncConflictDialog(newerOnServer);
            }
        } catch (err) {
            console.error('Failed to sync with Supabase:', err);
            if (!window.pendingSyncCount && !pendingSaveProject) updateSyncStatus('error', '동기화 실패');
        }
    } else {
        updateSyncStatus('error', '로컬 모드');
    }
}

// Persist every edit synchronously; only cloud queueing is debounced.
function triggerSave() {
    if (!activeProjectId || !project) return;

    const idx = projects.findIndex(p => p.id === project.id);
    if (idx === -1) return;
    project.updatedAt = new Date().toISOString();
    if (currentUser) project.user_id = currentUser.id;
    projects[idx] = project;
    storage.setItem('monote-projects', JSON.stringify(projects));
    pendingSaveProject = project;
    
    saveStatus.textContent = currentLang === 'en' ? "Saving..." : "저장 중...";
    saveStatus.style.opacity = "1";
    
    if (saveTimeout) clearTimeout(saveTimeout);
    
    saveTimeout = setTimeout(flushPendingSave, 500);
}

function flushPendingSave() {
    if (saveTimeout) clearTimeout(saveTimeout);
    saveTimeout = null;
    const savedProject = pendingSaveProject;
    pendingSaveProject = null;
    if (!savedProject) return;

    saveStatus.textContent = currentLang === 'en' ? "Saved" : "저장 완료";

    // Capture the edited project before navigation can change the active one.
    if (supabaseClient && currentUser) {
        updateSyncStatus('syncing', '동기화 중...');
        addToOutbox('SAVE', savedProject.id, savedProject).then(() => {
            processOfflineQueue();
        }).catch(err => {
            console.error('Failed to enqueue project save:', err);
            updateSyncStatus('error', '동기화 실패');
        });
    }

    setTimeout(() => {
        saveStatus.style.opacity = "0.7";
    }, 1000);
}

// Set up UI Event Listeners
function setupEventListeners() {
    // Menu Dropdown Logic
    const menuBtn = document.getElementById('menu-btn');
    const menuDropdown = document.getElementById('menu-dropdown');
    if (menuBtn && menuDropdown) {
        menuBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            menuDropdown.classList.toggle('show');
        });

        document.addEventListener('click', (e) => {
            if (!e.target.closest('.menu-dropdown-container')) {
                menuDropdown.classList.remove('show');
            }
        });

        menuDropdown.querySelectorAll('.dropdown-item').forEach(item => {
            item.addEventListener('click', () => {
                menuDropdown.classList.remove('show');
            });
        });
    }

    // Archive Box Listeners
    const archiveBtn = document.getElementById('bookshelf-archive-btn');
    if (archiveBtn) {
        archiveBtn.addEventListener('click', showArchiveDialog);
    }
    const closeArchiveBtn = document.getElementById('close-archive-btn');
    if (closeArchiveBtn) {
        closeArchiveBtn.addEventListener('click', hideArchiveDialog);
    }

    // Back to Bookshelf Listener
    const backToBookshelfBtn = document.getElementById('back-to-bookshelf');
    if (backToBookshelfBtn) {
        backToBookshelfBtn.addEventListener('click', showBookshelfScreen);
    }

    // Font Size Adjustments
    const fontDecBtn = document.getElementById('font-size-dec');
    const fontIncBtn = document.getElementById('font-size-inc');
    if (fontDecBtn && fontIncBtn) {
        fontDecBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            changeFontSize(-10);
        });
        fontIncBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            changeFontSize(10);
        });
    }

    // Theme Toggle
    themeToggle.addEventListener('click', () => {
        if (document.body.classList.contains('light-mode')) {
            document.body.classList.replace('light-mode', 'dark-mode');
            storage.setItem('monote-theme', 'dark-mode');
            updateThemeIcons('dark-mode');
        } else {
            document.body.classList.replace('dark-mode', 'light-mode');
            storage.setItem('monote-theme', 'light-mode');
            updateThemeIcons('light-mode');
        }
    });

    // Language Toggle
    const langToggle = document.getElementById('lang-toggle');
    if (langToggle) {
        langToggle.addEventListener('click', () => {
            currentLang = currentLang === 'ko' ? 'en' : 'ko';
            storage.setItem('monote-lang', currentLang);
            updateLanguageUI();
        });
    }

    // Project Info Listeners
    projectTitleInput.addEventListener('input', (e) => {
        project.title = e.target.value;
        const editorProjectTitle = document.getElementById('editor-sidebar-project-title');
        if (editorProjectTitle) {
            editorProjectTitle.textContent = e.target.value || (currentLang === 'en' ? 'Untitled' : '제목 없음');
        }
        triggerSave();
    });

    projectSynopsisTextarea.addEventListener('input', (e) => {
        project.synopsis = e.target.value;
        updateSynopsisCount();
        triggerSave();
    });

    projectIdeasTextarea.addEventListener('input', (e) => {
        project.ideas = e.target.value;
        updateIdeasCount();
        triggerSave();
    });

    // Chapter Management Listeners
    addChapterBtn.addEventListener('click', addNewChapter);
    if (toggleCollapseAllBtn) {
        toggleCollapseAllBtn.addEventListener('click', toggleCollapseAll);
    }
    backToOverviewBtn.addEventListener('click', showOverviewScreen);
    
    // Editor Listeners
    chapterTitleInput.addEventListener('input', (e) => {
        if (activeChapterId !== null) {
            const ch = project.chapters.find(c => c.id === activeChapterId);
            if (ch) {
                ch.title = e.target.value;
                updateEditorCounts();
                triggerSave();
            }
        }
        adjustTitleHeight();
    });

    if (chapterSubtitleInput) {
        chapterSubtitleInput.addEventListener('input', (e) => {
            if (activeChapterId !== null) {
                const ch = project.chapters.find(c => c.id === activeChapterId);
                if (ch) {
                    ch.subtitle = e.target.value;
                    updateEditorCounts();
                    triggerSave();
                }
            }
        });
    }

    chapterContentTextarea.addEventListener('input', (e) => {
        if (activeChapterId !== null) {
            const ch = project.chapters.find(c => c.id === activeChapterId);
            if (ch) {
                const oldContent = ch.content || '';
                const newContent = e.target.value;
                ch.content = newContent;
                updateEditorCounts();
                triggerSave();
                trackWritingProgress(oldContent, newContent);
            }
        }
    });

    exportChapterBtn.addEventListener('click', () => {
        if (activeChapterId !== null) {
            exportChapter(activeChapterId);
        }
    });

    if (copyChapterBtn) {
        copyChapterBtn.addEventListener('click', async () => {
            if (activeChapterId !== null) {
                const ch = project.chapters.find(c => c.id === activeChapterId);
                if (ch) {
                    const titleText = ch.title || '';
                    const subtitleText = ch.subtitle ? ch.subtitle.trim() : '';
                    const contentText = ch.content || '';
                    let headerText = titleText;
                    if (subtitleText) headerText += (headerText ? `\n${subtitleText}` : subtitleText);
                    const fullText = headerText ? `${headerText}\n\n${contentText}` : contentText;
                    try {
                        await navigator.clipboard.writeText(fullText);
                        const labelSpan = copyChapterBtn.querySelector('span');
                        if (labelSpan) {
                            labelSpan.textContent = '복사됨!';
                            setTimeout(() => {
                                labelSpan.textContent = '복사';
                            }, 1500);
                        }
                    } catch (err) {
                        console.error('Failed to copy text: ', err);
                    }
                }
            }
        });
    }

    spellCheckBtn.addEventListener('click', () => {
        if (activeChapterId !== null) {
            const ch = project.chapters.find(c => c.id === activeChapterId);
            if (ch) {
                runSpellCheck(ch.content || '');
            }
        }
    });

    deleteChapterBtn.addEventListener('click', () => {
        if (activeChapterId !== null) {
            const confirmMsg = currentLang === 'en' ? "Are you sure you want to delete this chapter? This cannot be undone." : "이 챕터를 완전히 삭제하시겠습니까? 되돌릴 수 없습니다.";
            if (confirm(confirmMsg)) {
                deleteChapter(activeChapterId);
            }
        }
    });

    // Project Backup & Restore Listeners
    exportProjectBtn.addEventListener('click', exportProject);
    document.getElementById('export-project-txt').addEventListener('click', exportProjectTxt);
    importProjectTrigger.addEventListener('click', () => {
        importProjectFile.click();
    });
    importProjectFile.addEventListener('change', (e) => {
        if (e.target.files.length > 0) {
            importProject(e.target.files[0]);
        }
    });

    // Bookshelf Navigation & Event Listeners
    goToBookshelfBtn.addEventListener('click', showBookshelfScreen);
    
    const createProjBtn = document.getElementById('create-project-btn');
    if (createProjBtn) {
        createProjBtn.addEventListener('click', showNewBookDialog);
    }
    document.getElementById('cancel-new-book').addEventListener('click', hideNewBookDialog);
    document.getElementById('confirm-new-book').addEventListener('click', createNewProject);
    
    // Color picker active state toggle
    document.querySelectorAll('.cover-color-picker input[name="cover-color"]').forEach(radio => {
        radio.addEventListener('change', (e) => {
            document.querySelectorAll('.cover-color-picker .color-option').forEach(opt => {
                opt.classList.remove('active');
            });
            e.target.closest('.color-option').classList.add('active');
        });
    });

    // Edit Project Settings Listeners
    const editProjSettingsBtn = document.getElementById('edit-project-settings-btn');
    if (editProjSettingsBtn) {
        editProjSettingsBtn.addEventListener('click', showEditBookDialog);
    }
    const cancelEditBookBtn = document.getElementById('cancel-edit-book');
    if (cancelEditBookBtn) {
        cancelEditBookBtn.addEventListener('click', hideEditBookDialog);
    }
    const confirmEditBookBtn = document.getElementById('confirm-edit-book');
    if (confirmEditBookBtn) {
        confirmEditBookBtn.addEventListener('click', saveEditBookSettings);
    }

    // Color picker active state toggle for edit dialog
    document.querySelectorAll('.cover-color-picker input[name="edit-cover-color"]').forEach(radio => {
        radio.addEventListener('change', (e) => {
            const picker = e.target.closest('.cover-color-picker');
            picker.querySelectorAll('.color-option').forEach(opt => {
                opt.classList.remove('active');
            });
            e.target.closest('.color-option').classList.add('active');
        });
    });

    // Toggle manual visibility listener
    const toggleManualItem = document.getElementById('toggle-manual-item');
    if (toggleManualItem) {
        toggleManualItem.addEventListener('click', () => {
            hideManual = !hideManual;
            storage.setItem('monote-hide-manual', hideManual ? 'true' : 'false');
            updateManualToggleUI();
            loadProjects(); // Reload and refresh bookshelf
        });
    }

    // Community Event Listeners
    if (communityMenuItem) {
        communityMenuItem.addEventListener('click', showCommunityScreen);
    }
    const bookshelfCommunityBtn = document.getElementById('bookshelf-community-btn');
    if (bookshelfCommunityBtn) {
        bookshelfCommunityBtn.addEventListener('click', showCommunityScreen);
    }
    if (tabRankingBtn) {
        tabRankingBtn.addEventListener('click', () => switchCommunityTab('ranking'));
    }
    if (tabLoungeBtn) {
        tabLoungeBtn.addEventListener('click', () => switchCommunityTab('lounge'));
    }
    if (writePostBtn) {
        writePostBtn.addEventListener('click', showNewPostDialogBox);
    }
    const cancelNewPostBtn = document.getElementById('cancel-new-post');
    if (cancelNewPostBtn) {
        cancelNewPostBtn.addEventListener('click', hideNewPostDialogBox);
    }
    const confirmNewPostBtn = document.getElementById('confirm-new-post');
    if (confirmNewPostBtn) {
        confirmNewPostBtn.addEventListener('click', createNewPost);
    }
    const closePreviewBookBtn = document.getElementById('close-preview-book');
    if (closePreviewBookBtn) {
        closePreviewBookBtn.addEventListener('click', hidePreviewBookDialog);
    }
    const closePreviewChapterBtn = document.getElementById('close-preview-chapter');
    if (closePreviewChapterBtn) {
        closePreviewChapterBtn.addEventListener('click', hidePreviewChapterDialog);
    }
}

// Render Overview View
function renderOverview() {
    projectTitleInput.value = project.title || '';
    projectSynopsisTextarea.value = project.synopsis || '';
    if (project.id === "monote-manual-guide") {
        projectIdeasTextarea.value = (project.ideas || '').replace(/,?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '');
    } else {
        projectIdeasTextarea.value = project.ideas || '';
    }
    updateSynopsisCount();
    updateIdeasCount();
    renderChapterList();
}

// Update Synopsis Character Count
function updateSynopsisCount() {
    const len = project.synopsis ? project.synopsis.length : 0;
    synopsisWordCount.textContent = currentLang === 'en' ? `${len.toLocaleString()} chars` : `${len.toLocaleString()}자`;
}

// Update Ideas Character Count
function updateIdeasCount() {
    let ideasText = project.ideas || '';
    if (project.id === "monote-manual-guide") {
        ideasText = ideasText.replace(/,?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '');
    }
    const len = ideasText.length;
    ideasWordCount.textContent = currentLang === 'en' ? `${len.toLocaleString()} chars` : `${len.toLocaleString()}자`;
}

// Helper to get prefix dynamically for any chapter based on its level
function getChapterPrefix(chapterId) {
    let partCount = 0;
    let chapterCount = 0;
    let sceneCount = 0;
    
    for (let i = 0; i < (project.chapters || []).length; i++) {
        const ch = project.chapters[i];
        const lvl = ch.level || 0;
        
        let prefix = '';
        if (lvl === 0) {
            partCount++;
            chapterCount = 0; sceneCount = 0;
            prefix = `${partCount}`;
        } else if (lvl === 1) {
            chapterCount++;
            sceneCount = 0;
            prefix = `${Math.max(1, partCount)}.${chapterCount}`;
        } else if (lvl === 2) {
            sceneCount++;
            prefix = `${Math.max(1, partCount)}.${Math.max(1, chapterCount)}.${sceneCount}`;
        }
        
        if (ch.id === chapterId) {
            return prefix;
        }
    }
    return '';
}

// Helper to get subchapter info for a chapter at index
function getSubchapterInfo(index) {
    if (!project || !project.chapters) return { hasChildren: false, count: 0 };
    const chapters = project.chapters;
    if (index >= chapters.length) return { hasChildren: false, count: 0 };
    const currentLvl = chapters[index].level || 0;
    let count = 0;
    for (let j = index + 1; j < chapters.length; j++) {
        if ((chapters[j].level || 0) > currentLvl) {
            count++;
        } else {
            break;
        }
    }
    return { hasChildren: count > 0, count };
}

// Helper to determine which chapter IDs are hidden by a collapsed ancestor
function getHiddenChapterIds() {
    const hidden = new Set();
    if (!project || !project.chapters) return hidden;
    const chapters = project.chapters;
    let collapsedLevelLimit = -1;
    
    for (let i = 0; i < chapters.length; i++) {
        const ch = chapters[i];
        const lvl = ch.level || 0;
        
        if (collapsedLevelLimit !== -1) {
            if (lvl > collapsedLevelLimit) {
                hidden.add(ch.id);
                continue;
            } else {
                collapsedLevelLimit = -1;
            }
        }
        
        if (ch.collapsed) {
            if (i + 1 < chapters.length && (chapters[i + 1].level || 0) > lvl) {
                collapsedLevelLimit = lvl;
            }
        }
    }
    return hidden;
}

// Helper to get all elements in a chapter's group (the card itself plus all descendant cards in DOM)
function getChapterGroupElements(cardEl, excludeElements = null) {
    if (!cardEl) return [];
    const elements = [cardEl];
    const lvl = parseInt(cardEl.dataset.level !== undefined ? cardEl.dataset.level : 0, 10);
    let next = cardEl.nextElementSibling;
    while (next && next.classList.contains('chapter-card')) {
        if (excludeElements && excludeElements.includes(next)) {
            next = next.nextElementSibling;
            continue;
        }
        const nextLvl = parseInt(next.dataset.level !== undefined ? next.dataset.level : 0, 10);
        if (nextLvl > lvl) {
            elements.push(next);
            next = next.nextElementSibling;
        } else {
            break;
        }
    }
    return elements;
}

let activeDraggedGroup = null;
let lastDragX = 0;

// Move an entire chapter group atomically relative to targetCard
function moveChapterGroup(sourceCard, targetCard, isAfter) {
    if (!sourceCard || !targetCard || sourceCard === targetCard) return;
    if (!chaptersList.contains(sourceCard) || !chaptersList.contains(targetCard)) return;
    
    // Retrieve the source group being dragged
    const sourceGroup = (activeDraggedGroup && activeDraggedGroup.length > 0 && activeDraggedGroup[0] === sourceCard)
        ? activeDraggedGroup
        : getChapterGroupElements(sourceCard);
        
    if (!sourceGroup || sourceGroup.length === 0) return;
    
    // Disallow dropping into any element within the dragged group itself
    if (sourceGroup.includes(targetCard)) return;
    
    const lastSourceEl = sourceGroup[sourceGroup.length - 1];
    let insertBeforeRef;
    
    if (isAfter) {
        // Find target group excluding the dragged nodes
        const targetGroup = getChapterGroupElements(targetCard, sourceGroup);
        const lastTargetEl = targetGroup[targetGroup.length - 1];
        
        // Already positioned immediately after target's group? Nothing to do!
        if (lastTargetEl.nextElementSibling === sourceGroup[0]) {
            return;
        }
        
        let ref = lastTargetEl.nextElementSibling;
        while (ref && sourceGroup.includes(ref)) {
            ref = ref.nextElementSibling;
        }
        insertBeforeRef = ref;
    } else {
        // Already positioned immediately before targetCard? Nothing to do!
        if (lastSourceEl.nextElementSibling === targetCard) {
            return;
        }
        insertBeforeRef = targetCard;
    }
    
    // Safety check: do not insert before any element inside sourceGroup
    if (sourceGroup.includes(insertBeforeRef)) return;
    
    // Insert all members of sourceGroup in their exact order before insertBeforeRef
    for (let i = 0; i < sourceGroup.length; i++) {
        chaptersList.insertBefore(sourceGroup[i], insertBeforeRef);
    }
}

// Toggle collapse all / expand all for all chapters with subchapters
function toggleCollapseAll() {
    if (!project || !project.chapters) return;
    const chapters = project.chapters;
    const parentIndices = [];
    for (let i = 0; i < chapters.length; i++) {
        const info = getSubchapterInfo(i);
        if (info.hasChildren) {
            parentIndices.push(i);
        }
    }
    if (parentIndices.length === 0) return;
    
    const anyExpanded = parentIndices.some(idx => !chapters[idx].collapsed);
    parentIndices.forEach(idx => {
        chapters[idx].collapsed = anyExpanded;
    });
    
    triggerSave();
    renderChapterList();
}

// Update the state & visibility of the collapse all button in panel header
function updateCollapseAllBtnState() {
    if (!toggleCollapseAllBtn) return;
    if (!project || !project.chapters) {
        toggleCollapseAllBtn.style.display = 'none';
        return;
    }
    const chapters = project.chapters;
    const parentIndices = [];
    for (let i = 0; i < chapters.length; i++) {
        const info = getSubchapterInfo(i);
        if (info.hasChildren) {
            parentIndices.push(i);
        }
    }
    
    if (parentIndices.length === 0) {
        toggleCollapseAllBtn.style.display = 'none';
        return;
    }
    
    toggleCollapseAllBtn.style.display = 'inline-flex';
    const anyExpanded = parentIndices.some(idx => !chapters[idx].collapsed);
    const textSpan = toggleCollapseAllBtn.querySelector('.toggle-collapse-text');
    const icon = toggleCollapseAllBtn.querySelector('.toggle-collapse-icon');
    
    if (anyExpanded) {
        if (textSpan) textSpan.textContent = currentLang === 'en' ? (i18n.en.overviewCollapseAll || 'Collapse All') : (i18n.ko.overviewCollapseAll || '모두 접기');
        toggleCollapseAllBtn.title = currentLang === 'en' ? (i18n.en.overviewCollapseTooltip || 'Collapse all subchapters') : (i18n.ko.overviewCollapseTooltip || '하위 챕터 모두 접기');
        if (icon) {
            icon.innerHTML = `<polyline points="7 13 12 18 17 13"></polyline><polyline points="7 6 12 11 17 6"></polyline>`;
        }
    } else {
        if (textSpan) textSpan.textContent = currentLang === 'en' ? (i18n.en.overviewExpandAll || 'Expand All') : (i18n.ko.overviewExpandAll || '모두 펼치기');
        toggleCollapseAllBtn.title = currentLang === 'en' ? (i18n.en.overviewExpandTooltip || 'Expand all subchapters') : (i18n.ko.overviewExpandTooltip || '하위 챕터 모두 펼치기');
        if (icon) {
            icon.innerHTML = `<polyline points="7 11 12 6 17 11"></polyline><polyline points="7 18 12 13 17 18"></polyline>`;
        }
    }
}

// Render the Chapter List Cards
function renderChapterList() {
    chaptersList.innerHTML = '';
    
    if (!project.chapters || project.chapters.length === 0) {
        chaptersList.innerHTML = `
            <div class="empty-chapters">
                ${i18n[currentLang].overviewEmptyChapters}
            </div>
        `;
        updateCollapseAllBtnState();
        return;
    }

    const hiddenChapterIds = getHiddenChapterIds();

    project.chapters.forEach((chapter, index) => {
        const card = document.createElement('div');
        // Fallback for missing level
        if (chapter.level === undefined) {
            chapter.level = 0;
        }
        // Force clamp to max level 2 (3 steps: 0, 1, 2)
        if (chapter.level > 2) {
            chapter.level = 2;
        }
        
        const subInfo = getSubchapterInfo(index);
        const isHidden = hiddenChapterIds.has(chapter.id);
        const isCollapsed = !!chapter.collapsed;
        
        let cardClasses = `chapter-card level-${chapter.level}`;
        if (isHidden) {
            cardClasses += ' chapter-collapsed-hidden';
        }
        if (activeChapterId === chapter.id) {
            cardClasses += ' active';
        }
        card.className = cardClasses;
        card.dataset.id = chapter.id;
        card.dataset.level = chapter.level !== undefined ? chapter.level : 0;
        card.setAttribute('draggable', 'true');
        
        // Calculate length details
        const charCount = (chapter.title ? chapter.title.length : 0) + (chapter.subtitle ? chapter.subtitle.length : 0) + (chapter.content ? chapter.content.length : 0);
        const prefix = getChapterPrefix(chapter.id);
        const subtitleHtml = (chapter.subtitle && chapter.subtitle.trim()) ? `<div class="chapter-card-subtitle">${chapter.subtitle.trim()}</div>` : '';
        
        // Generate tree dotted guide lines
        let treeLinesHtml = '<div class="tree-lines">';
        for (let l = 1; l <= chapter.level; l++) {
            const isConnector = (l === chapter.level);
            
            // Check if there is another chapter of level >= l below
            let hasSiblingBelow = false;
            for (let j = index + 1; j < project.chapters.length; j++) {
                const nextCh = project.chapters[j];
                if (nextCh.level < l) {
                    break;
                }
                if (nextCh.level >= l) {
                    hasSiblingBelow = true;
                    break;
                }
            }
            
            if (isConnector) {
                const connClass = hasSiblingBelow ? 'tree-line-branch' : 'tree-line-corner';
                treeLinesHtml += `<div class="tree-line ${connClass}"></div>`;
            } else {
                let needLine = false;
                for (let j = index + 1; j < project.chapters.length; j++) {
                    const nextCh = project.chapters[j];
                    if (nextCh.level < l) {
                        break;
                    }
                    if (nextCh.level >= l) {
                        needLine = true;
                        break;
                    }
                }
                if (needLine) {
                    treeLinesHtml += `<div class="tree-line tree-line-vertical"></div>`;
                } else {
                    treeLinesHtml += `<div class="tree-line tree-line-empty"></div>`;
                }
            }
        }
        treeLinesHtml += '</div>';

        // Collapse Button or Spacer
        let collapseControlHtml = '';
        if (subInfo.hasChildren) {
            const collapseTooltip = isCollapsed 
                ? (currentLang === 'en' ? (i18n.en.chapterExpandTooltip || 'Expand subchapters') : (i18n.ko.chapterExpandTooltip || '하위 챕터 펼치기'))
                : (currentLang === 'en' ? (i18n.en.chapterCollapseTooltip || 'Collapse subchapters') : (i18n.ko.chapterCollapseTooltip || '하위 챕터 접기'));
            collapseControlHtml = `
                <button type="button" class="btn-chapter-collapse ${isCollapsed ? 'collapsed' : ''}" title="${collapseTooltip}" aria-label="${collapseTooltip}">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                        <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                </button>
            `;
        } else {
            collapseControlHtml = `<span class="chapter-collapse-spacer"></span>`;
        }

        // Child count badge when collapsed
        const childBadgeHtml = (subInfo.hasChildren && isCollapsed)
            ? `<span class="chapter-child-count-badge" title="${subInfo.count}${currentLang === 'en' ? ' subchapters (click to expand)' : '개 하위 챕터 숨김 (클릭하여 펼치기)'}">+${subInfo.count}</span>`
            : '';
        
        card.innerHTML = `
            <div class="tree-indent-wrapper">
                ${treeLinesHtml}
                ${collapseControlHtml}
                <span class="chapter-num-badge">${prefix}</span>
                <div class="chapter-title-info">
                    <div style="display: flex; align-items: center; min-width: 0;">
                        <span class="chapter-card-title">${chapter.title || (currentLang === 'en' ? 'Untitled' : '제목 없음')}</span>
                        ${childBadgeHtml}
                    </div>
                    ${subtitleHtml}
                </div>
                <div class="tree-controls">
                    <button class="btn-tree-lvl rename-btn" title="${currentLang === 'en' ? 'Rename' : '이름 변경'}">✎</button>
                </div>
            </div>
            <span class="char-counter">${charCount.toLocaleString()}${currentLang === 'en' ? ' chars' : '자'}</span>
        `;
        
        let isDragging = false;
        let touchStartCard = null;
        let touchStartIndex = index;
        let dragStartX = 0;
        let dragStartLevel = chapter.level || 0;
        let lastTouchX = 0;

        // Collapse / Expand toggle event listeners
        const collapseBtn = card.querySelector('.btn-chapter-collapse');
        if (collapseBtn) {
            collapseBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                chapter.collapsed = !chapter.collapsed;
                triggerSave();
                renderChapterList();
            });
        }

        const childBadge = card.querySelector('.chapter-child-count-badge');
        if (childBadge) {
            childBadge.addEventListener('click', (e) => {
                e.stopPropagation();
                chapter.collapsed = false;
                triggerSave();
                renderChapterList();
            });
        }

        // Click to open editor (only if not dragging and not clicking controls)
        card.addEventListener('click', (e) => {
            if (isDragging) return;
            if (e.target.closest('.btn-chapter-collapse') || e.target.closest('.chapter-child-count-badge') || e.target.closest('.tree-controls')) {
                return;
            }
            openChapterEditor(chapter.id);
        });

        // Rename Button Event Listener
        const renameBtn = card.querySelector('.rename-btn');
        renameBtn.addEventListener('click', (e) => {
            e.stopPropagation(); // Prevent card click
            const promptMsg = currentLang === 'en' ? "Do you want to change the chapter title?" : "챕터 제목을 변경하시겠습니까?";
            const newTitle = prompt(promptMsg, chapter.title || '');
            if (newTitle !== null) {
                const trimmed = newTitle.trim();
                chapter.title = trimmed || (currentLang === 'en' ? 'Untitled' : '제목 없음');
                
                // If this chapter is currently active in the editor, update the editor's title input too
                if (activeChapterId === chapter.id) {
                    const chapterTitleInput = document.getElementById('chapter-title');
                    if (chapterTitleInput) {
                        chapterTitleInput.value = chapter.title;
                    }
                }
                
                triggerSave();
                renderChapterList();
            }
        });

        // Drag & Drop event handlers (Mouse / Desktop)
        card.addEventListener('dragstart', (e) => {
            if (e.target.closest('.btn-chapter-collapse') || e.target.closest('.chapter-child-count-badge') || e.target.closest('.tree-controls')) {
                e.preventDefault();
                return;
            }
            isDragging = true;
            dragStartX = e.clientX;
            lastDragX = e.clientX;
            dragStartLevel = chapter.level || 0;
            
            // Mark entire group as dragging
            activeDraggedGroup = getChapterGroupElements(card);
            activeDraggedGroup.forEach((el, i) => {
                el.classList.add('dragging');
                if (i > 0) el.classList.add('dragging-child');
            });
            
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', chapter.id);
        });

        card.addEventListener('drag', (e) => {
            if (e.clientX !== 0) lastDragX = e.clientX;
            const currentX = (e.clientX !== 0) ? e.clientX : lastDragX;
            const deltaX = currentX - dragStartX;
            let levelShift = Math.round(deltaX / 24);
            if (levelShift > 1) levelShift = 1;
            if (levelShift < -1) levelShift = -1;
            
            const groupElements = (activeDraggedGroup && activeDraggedGroup.length > 0) ? activeDraggedGroup : getChapterGroupElements(card);
            let maxLvl = 0;
            groupElements.forEach(el => {
                const l = parseInt(el.dataset.level !== undefined ? el.dataset.level : 0, 10);
                if (l > maxLvl) maxLvl = l;
            });
            const maxShift = Math.max(0, 2 - maxLvl);
            const minShift = -dragStartLevel;
            levelShift = Math.max(minShift, Math.min(maxShift, levelShift));
            
            const tempLevel = dragStartLevel + levelShift;
            card.classList.remove('level-0', 'level-1', 'level-2');
            card.classList.add(`level-${tempLevel}`);
            const tempPrefix = getChapterPrefixForLvl(chapter.id, tempLevel);
            const badge = card.querySelector('.chapter-num-badge');
            if (badge) badge.textContent = tempPrefix;
        });

        card.addEventListener('dragend', (e) => {
            // Save final level shift based on last known coordinate
            const endX = (e.clientX !== 0) ? e.clientX : lastDragX;
            const deltaX = endX - dragStartX;
            let levelShift = Math.round(deltaX / 24);
            if (levelShift > 1) levelShift = 1;
            if (levelShift < -1) levelShift = -1;
            
            const groupElements = (activeDraggedGroup && activeDraggedGroup.length > 0) ? activeDraggedGroup : getChapterGroupElements(card);
            let maxLvl = 0;
            groupElements.forEach(el => {
                const l = parseInt(el.dataset.level !== undefined ? el.dataset.level : 0, 10);
                if (l > maxLvl) maxLvl = l;
            });
            const maxShift = Math.max(0, 2 - maxLvl);
            const minShift = -dragStartLevel;
            levelShift = Math.max(minShift, Math.min(maxShift, levelShift));
            
            if (levelShift !== 0) {
                groupElements.forEach(el => {
                    const chId = el.dataset.id;
                    const ch = (project.chapters || []).find(c => c.id === chId);
                    if (ch) {
                        ch.level = Math.max(0, Math.min(2, (ch.level || 0) + levelShift));
                        el.dataset.level = ch.level;
                    }
                });
            }
            
            chaptersList.querySelectorAll('.dragging, .dragging-child').forEach(el => {
                el.classList.remove('dragging', 'dragging-child');
            });
            activeDraggedGroup = null;
            
            saveAndRefreshOrder();
            
            setTimeout(() => {
                isDragging = false;
            }, 100);
        });

        card.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            const draggingCard = chaptersList.querySelector('.dragging:not(.dragging-child)');
            if (!draggingCard || draggingCard === card) return;
            
            // Determine vertical position
            const rect = card.getBoundingClientRect();
            const isAfter = (e.clientY - rect.top) / (rect.bottom - rect.top) > 0.5;
            
            moveChapterGroup(draggingCard, card, isAfter);
        });

        card.addEventListener('drop', (e) => {
            e.preventDefault();
        });

        let touchStartY = 0;
        let hasMovedThreshold = false;
        let touchTimeout = null;
        let isLongPress = false;

        // Touch Drag & Drop event handlers (Mobile / Finger)
        card.addEventListener('touchstart', (e) => {
            if (e.target.closest('.btn-chapter-collapse') || e.target.closest('.chapter-child-count-badge') || e.target.closest('.tree-controls')) {
                return;
            }
            touchStartCard = card;
            dragStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            lastTouchX = e.touches[0].clientX;
            dragStartLevel = chapter.level || 0;
            touchStartIndex = Array.from(chaptersList.children).indexOf(card);
            hasMovedThreshold = false;
            isDragging = false;
            isLongPress = false;
            
            // Clear text selection
            window.getSelection().removeAllRanges();

            // Start long press timeout (500ms)
            if (touchTimeout) clearTimeout(touchTimeout);
            touchTimeout = setTimeout(() => {
                isLongPress = true;
                isDragging = true;
                activeDraggedGroup = getChapterGroupElements(card);
                activeDraggedGroup.forEach((el, i) => {
                    el.classList.add('dragging');
                    if (i > 0) el.classList.add('dragging-child');
                });
                if (navigator.vibrate) {
                    navigator.vibrate(40); // Subtle haptic feedback
                }
            }, 500);
        }, { passive: true });

        card.addEventListener('touchmove', (e) => {
            if (!touchStartCard) return;
            
            const touch = e.touches[0];
            const currentY = touch.clientY;
            lastTouchX = touch.clientX;
            
            const deltaX = touch.clientX - dragStartX;
            const deltaY = touch.clientY - touchStartY;
            const distance = Math.sqrt(deltaX * deltaX + deltaY * deltaY);
            
            // If user moves finger significantly before long press, cancel it (they are scrolling)
            if (distance > 8) {
                hasMovedThreshold = true;
                if (!isLongPress && touchTimeout) {
                    clearTimeout(touchTimeout);
                    touchTimeout = null;
                }
            }
            
            if (isLongPress && isDragging) {
                // Prevent standard screen scroll while reordering
                if (e.cancelable) e.preventDefault();
                
                // Prevent text selection highlight on move
                window.getSelection().removeAllRanges();
                
                // Horizontal shift calculation for live touch feedback
                let levelShift = Math.round(deltaX / 24);
                if (levelShift > 1) levelShift = 1;
                if (levelShift < -1) levelShift = -1;
                
                const groupElements = (activeDraggedGroup && activeDraggedGroup.length > 0) ? activeDraggedGroup : getChapterGroupElements(card);
                let maxLvl = 0;
                groupElements.forEach(el => {
                    const l = parseInt(el.dataset.level !== undefined ? el.dataset.level : 0, 10);
                    if (l > maxLvl) maxLvl = l;
                });
                const maxShift = Math.max(0, 2 - maxLvl);
                const minShift = -dragStartLevel;
                levelShift = Math.max(minShift, Math.min(maxShift, levelShift));
                
                const tempLevel = dragStartLevel + levelShift;
                card.classList.remove('level-0', 'level-1', 'level-2');
                card.classList.add(`level-${tempLevel}`);
                
                // Find element under current finger position
                const elementUnder = document.elementFromPoint(touch.clientX, touch.clientY);
                if (elementUnder) {
                    const targetCard = elementUnder.closest('.chapter-card');
                    if (targetCard && targetCard !== card) {
                        const rect = targetCard.getBoundingClientRect();
                        const isAfter = (currentY - rect.top) / (rect.bottom - rect.top) > 0.5;
                        moveChapterGroup(card, targetCard, isAfter);
                    }
                }
            }
        }, { passive: false });

        card.addEventListener('touchend', (e) => {
            if (touchTimeout) {
                clearTimeout(touchTimeout);
                touchTimeout = null;
            }
            
            if (!touchStartCard) return;
            
            touchStartCard = null;
            
            // Check if the user tapped inside the card controls
            if (e.target.closest('.tree-controls') || e.target.closest('.btn-chapter-collapse') || e.target.closest('.chapter-child-count-badge')) {
                chaptersList.querySelectorAll('.dragging, .dragging-child').forEach(el => {
                    el.classList.remove('dragging', 'dragging-child');
                });
                activeDraggedGroup = null;
                isDragging = false;
                isLongPress = false;
                return;
            }
            
            if (isLongPress && isDragging) {
                e.preventDefault(); // Prevent synthetic mouse/click events
                
                // Save final touch level shift
                const deltaX = lastTouchX - dragStartX;
                let levelShift = Math.round(deltaX / 24);
                if (levelShift > 1) levelShift = 1;
                if (levelShift < -1) levelShift = -1;
                
                const groupElements = (activeDraggedGroup && activeDraggedGroup.length > 0) ? activeDraggedGroup : getChapterGroupElements(card);
                let maxLvl = 0;
                groupElements.forEach(el => {
                    const l = parseInt(el.dataset.level !== undefined ? el.dataset.level : 0, 10);
                    if (l > maxLvl) maxLvl = l;
                });
                const maxShift = Math.max(0, 2 - maxLvl);
                const minShift = -dragStartLevel;
                levelShift = Math.max(minShift, Math.min(maxShift, levelShift));
                
                if (levelShift !== 0) {
                    groupElements.forEach(el => {
                        const chId = el.dataset.id;
                        const ch = (project.chapters || []).find(c => c.id === chId);
                        if (ch) {
                            ch.level = Math.max(0, Math.min(2, (ch.level || 0) + levelShift));
                            el.dataset.level = ch.level;
                        }
                    });
                }
                
                chaptersList.querySelectorAll('.dragging, .dragging-child').forEach(el => {
                    el.classList.remove('dragging', 'dragging-child');
                });
                activeDraggedGroup = null;
                
                saveAndRefreshOrder();
                
                setTimeout(() => {
                    isDragging = false;
                    isLongPress = false;
                }, 100);
            } else if (!hasMovedThreshold) {
                chaptersList.querySelectorAll('.dragging, .dragging-child').forEach(el => {
                    el.classList.remove('dragging', 'dragging-child');
                });
                activeDraggedGroup = null;
                // It was a simple tap, open the editor immediately
                openChapterEditor(chapter.id);
            }
        });

        card.addEventListener('touchcancel', (e) => {
            chaptersList.querySelectorAll('.dragging, .dragging-child').forEach(el => {
                el.classList.remove('dragging', 'dragging-child');
            });
            if (touchTimeout) {
                clearTimeout(touchTimeout);
                touchTimeout = null;
            }
            touchStartCard = null;
            activeDraggedGroup = null;
            isDragging = false;
            isLongPress = false;
        });
        
        chaptersList.appendChild(card);
    });

    // Calculate total character count (including titles) only if it is public
    const isPublic = !project.isPrivate && project.id !== "monote-manual-guide";
    const rankingChars = isPublic 
        ? project.chapters.reduce((sum, ch) => sum + (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0), 0)
        : 0;
    
    const totalRow = document.createElement('div');
    totalRow.className = 'chapters-total-row';
    totalRow.style.cssText = `
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 0.8rem 0.2rem;
        font-size: 0.8rem;
        color: var(--text-secondary);
        font-weight: 600;
    `;
    const labelText = currentLang === 'en' ? 'Total Chars' : '총 글자수';
    const unitText = currentLang === 'en' ? ' chars' : '자';
    const exclText = currentLang === 'en' ? '(Excl. Private Books)' : '(비공개 작품 제외)';
    
    totalRow.innerHTML = `
        <span>${labelText}</span>
        <span style="font-family: var(--font-sans); color: var(--text-primary); font-weight: 700;">${rankingChars.toLocaleString()}${unitText}${!isPublic ? `<span style="font-size: 0.7rem; font-weight: 400; color: var(--text-secondary); margin-left: 0.25rem;">${exclText}</span>` : ''}</span>
    `;
    chaptersList.appendChild(totalRow);

    // Update panel header collapse all button state
    updateCollapseAllBtnState();
}

// Helper to save order and refresh
function saveAndRefreshOrder() {
    if (!project || !project.chapters) return;
    const newChaptersOrder = [];
    const seenIds = new Set();
    const renderedCards = chaptersList.querySelectorAll('.chapter-card');
    renderedCards.forEach(cardEl => {
        const id = cardEl.dataset.id;
        if (id && !seenIds.has(id)) {
            const ch = project.chapters.find(c => c.id === id);
            if (ch) {
                newChaptersOrder.push(ch);
                seenIds.add(id);
            }
        }
    });
    // Failsafe: keep any chapters not present in rendered cards
    (project.chapters || []).forEach(ch => {
        if (!seenIds.has(ch.id)) {
            newChaptersOrder.push(ch);
            seenIds.add(ch.id);
        }
    });
    project.chapters = newChaptersOrder;
    triggerSave();
    renderChapterList();
}

// Temporary prefix helper for live drag preview
function getChapterPrefixForLvl(chapterId, tempLevel) {
    let partCount = 0;
    let chapterCount = 0;
    let sceneCount = 0;
    
    for (let i = 0; i < (project.chapters || []).length; i++) {
        const ch = project.chapters[i];
        const lvl = ch.id === chapterId ? tempLevel : (ch.level || 0);
        
        let prefix = '';
        if (lvl === 0) {
            partCount++;
            chapterCount = 0; sceneCount = 0;
            prefix = `${partCount}`;
        } else if (lvl === 1) {
            chapterCount++;
            sceneCount = 0;
            prefix = `${Math.max(1, partCount)}.${chapterCount}`;
        } else if (lvl === 2) {
            sceneCount++;
            prefix = `${Math.max(1, partCount)}.${Math.max(1, chapterCount)}.${sceneCount}`;
        }
        
        if (ch.id === chapterId) {
            return prefix;
        }
    }
    return '';
}

// Add New Chapter
function addNewChapter() {
    const promptMsg = currentLang === 'en' ? "Enter the title of the new chapter:" : "새 챕터의 제목을 입력하세요:";
    const title = prompt(promptMsg, "");
    if (title === null) return; // Cancelled
    
    const newId = Date.now().toString();
    const newChapter = {
        id: newId,
        title: title.trim() || (currentLang === 'en' ? 'Untitled' : '제목 없음'),
        subtitle: '',
        content: '',
        level: 0
    };
    
    if (!project.chapters) {
        project.chapters = [];
    }
    
    project.chapters.push(newChapter);
    triggerSave();
    
    // Refresh the list to display the new card
    renderChapterList();
}

// Open Chapter Editor
function openChapterEditor(chapterId) {
    const chapter = project.chapters.find(c => c.id === chapterId);
    if (!chapter) return;
    
    // Auto-expand any collapsed ancestors so this chapter is visible in sidebar
    let needsSave = false;
    const chIndex = (project.chapters || []).findIndex(c => c.id === chapterId);
    if (chIndex !== -1) {
        let currentLvl = chapter.level || 0;
        for (let i = chIndex - 1; i >= 0; i--) {
            const prev = project.chapters[i];
            const prevLvl = prev.level || 0;
            if (prevLvl < currentLvl) {
                if (prev.collapsed) {
                    prev.collapsed = false;
                    needsSave = true;
                }
                currentLvl = prevLvl;
                if (currentLvl === 0) break;
            }
        }
    }
    if (needsSave) {
        triggerSave();
    }
    
    activeChapterId = chapterId;
    storage.setItem('monote-active-chapter-id', chapterId);
    
    // Re-render sidebar chapter list to highlight active chapter and display expanded tree
    renderChapterList();
    
    // Set UI Values
    const editorProjectTitle = document.getElementById('editor-sidebar-project-title');
    if (editorProjectTitle) {
        editorProjectTitle.textContent = project.title || (currentLang === 'en' ? 'Untitled' : '제목 없음');
    }
    chapterNumberBadge.textContent = getChapterPrefix(chapterId);
    chapterTitleInput.value = chapter.title || '';
    if (chapterSubtitleInput) {
        chapterSubtitleInput.value = chapter.subtitle || '';
    }
    chapterContentTextarea.value = chapter.content || '';
    renderChapterPhotos();
    document.getElementById('photo-upload-status').textContent = '';
    
    // Update Character & Word Counts
    updateEditorCounts();
    // Switch Screen View
    showWritingScreen();

    // Adjust title height
    adjustTitleHeight();

    // Focus on the chapter title input so user can type immediately
    setTimeout(() => {
        chapterTitleInput.focus();
    }, 350);
}

// Update Editor Counts (With Space, No Space, Word Count)
function updateEditorCounts() {
    const titleText = chapterTitleInput.value || '';
    const subtitleText = (chapterSubtitleInput && chapterSubtitleInput.value) || '';
    const contentText = chapterContentTextarea.value || '';
    let combinedText = titleText;
    if (subtitleText) combinedText += (combinedText ? '\n' : '') + subtitleText;
    if (contentText) combinedText += (combinedText ? '\n' : '') + contentText;

    const lenWithSpaces = combinedText.length;
    const lenNoSpaces = combinedText.replace(/\s/g, '').length;
    
    // Calculate Word Count (using standard regex matching words/syllables)
    const trimmed = combinedText.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    
    charCountWithSpaces.textContent = currentLang === 'en' ? `${lenWithSpaces.toLocaleString()} chars` : `${lenWithSpaces.toLocaleString()}자`;
    charCountNoSpaces.textContent = currentLang === 'en' ? `${lenNoSpaces.toLocaleString()} chars` : `${lenNoSpaces.toLocaleString()}자`;
    wordCountElement.textContent = words.toLocaleString();
    updateWritingViewport();
}

// Writing-only viewport and shared editor scroll layout.
let writingLayoutFrame = null;
let writingContentMeasurement = '';

function setupWritingViewport() {
    window.addEventListener('resize', updateWritingViewport);
    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', updateWritingViewport);
        window.visualViewport.addEventListener('scroll', updateWritingViewport);
    }
    if (document.fonts) document.fonts.ready.then(updateWritingViewport);
    if (window.ResizeObserver) {
        const editorArea = document.querySelector('.editor-scroll-area');
        if (editorArea) new ResizeObserver(updateWritingViewport).observe(editorArea);
    }
}

function setWritingViewport(enabled) {
    document.body.classList.toggle('writing-viewport', enabled);
    document.documentElement.classList.toggle('writing-viewport-root', enabled);
    writingContentMeasurement = '';
    if (enabled) {
        window.scrollTo(0, 0);
        updateWritingViewport();
    } else {
        document.body.classList.remove('writing-compact');
        if (writingLayoutFrame !== null) cancelAnimationFrame(writingLayoutFrame);
        writingLayoutFrame = null;
    }
}

function updateWritingViewport() {
    if (!document.body.classList.contains('writing-viewport')) return;
    const viewport = window.visualViewport;
    const height = viewport ? viewport.height : window.innerHeight;
    const top = viewport ? viewport.offsetTop : 0;
    document.documentElement.style.setProperty('--writing-viewport-height', height + 'px');
    document.documentElement.style.setProperty('--writing-viewport-top', top + 'px');
    document.body.classList.toggle('writing-compact', height <= 500);
    if (writingLayoutFrame !== null) cancelAnimationFrame(writingLayoutFrame);
    writingLayoutFrame = requestAnimationFrame(() => {
        writingLayoutFrame = null;
        resizeWritingContent();
    });
}

function resizeWritingContent() {
    if (!document.body.classList.contains('writing-viewport') || writingScreen.style.display === 'none') return;
    const scrollArea = document.querySelector('.editor-scroll-area');
    const meta = document.querySelector('.editor-meta');
    const wrapper = chapterContentTextarea.parentElement;
    // iPad visualViewport scroll events must not collapse and regrow the focused
    // textarea: that triggers another native focus pan and can expose blank space.
    const measurement = JSON.stringify([scrollArea.clientWidth, scrollArea.clientHeight,
        chapterContentTextarea.value, chapterTitleInput.value,
        chapterSubtitleInput && chapterSubtitleInput.value,
        getComputedStyle(chapterContentTextarea).fontSize,
        getComputedStyle(chapterContentTextarea).lineHeight]);
    if (measurement === writingContentMeasurement) return;
    writingContentMeasurement = measurement;
    const previousScroll = scrollArea.scrollTop;
    adjustTitleHeight();
    const wrapperStyle = getComputedStyle(wrapper);
    const available = scrollArea.clientHeight - meta.offsetHeight
        - parseFloat(getComputedStyle(scrollArea).rowGap)
        - parseFloat(wrapperStyle.paddingTop) - parseFloat(wrapperStyle.paddingBottom);
    // Grow the textarea to its content so the title, subtitle and body share one scrollbar.
    chapterContentTextarea.style.height = '0px';
    chapterContentTextarea.style.height = Math.max(80, available, chapterContentTextarea.scrollHeight) + 'px';
    const caretAtEnd = document.activeElement === chapterContentTextarea
        && chapterContentTextarea.selectionEnd === chapterContentTextarea.value.length;
    scrollArea.scrollTop = caretAtEnd ? scrollArea.scrollHeight : previousScroll;
}

// Adjust chapter title textarea height dynamically to prevent scrollbars.
function adjustTitleHeight() {
    if (chapterTitleInput) {
        chapterTitleInput.style.height = 'auto';
        // Add 4px buffer to prevent vertical clipping of serif fonts
        chapterTitleInput.style.height = (chapterTitleInput.scrollHeight + 4) + 'px';
    }
}

// View Switches
function showWritingScreen() {
    flushPendingSave();
    setWritingViewport(true);
    storage.setItem('monote-active-screen', 'writing');
    history.pushState({ screen: 'writing' }, '');
    // Hide JSON import/export in project screens, show TXT export
    if (importProjectTrigger) importProjectTrigger.style.display = 'none';
    if (exportProjectBtn) exportProjectBtn.style.display = 'none';
    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = '';

    // Move chapters-panel to editor sidebar
    const chaptersPanel = document.getElementById('chapters-panel');
    const editorSidebar = document.getElementById('editor-sidebar');
    if (chaptersPanel && editorSidebar) {
        editorSidebar.appendChild(chaptersPanel);
    }

    overviewScreen.classList.remove('active');
    bookshelfScreen.classList.remove('active');
    if (communityScreen) communityScreen.classList.remove('active');
    setTimeout(() => {
        overviewScreen.style.display = 'none';
        bookshelfScreen.style.display = 'none';
        if (communityScreen) communityScreen.style.display = 'none';
        writingScreen.style.display = 'block';
        
        // Recalculate title height now that the editor view is visible
        adjustTitleHeight();
        updateWritingViewport();
        
        setTimeout(() => {
            writingScreen.classList.add('active');
        }, 50);
    }, 300);
}

function showOverviewScreen() {
    flushPendingSave();
    setWritingViewport(false);
    storage.setItem('monote-active-screen', 'overview');
    history.pushState({ screen: 'overview' }, '');
    // Hide JSON import/export in project screens, show TXT export
    if (importProjectTrigger) importProjectTrigger.style.display = 'none';
    if (exportProjectBtn) exportProjectBtn.style.display = 'none';
    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = '';

    // Move chapters-panel back to overview grid
    const chaptersPanel = document.getElementById('chapters-panel');
    const overviewGrid = document.querySelector('.overview-grid');
    if (chaptersPanel && overviewGrid) {
        overviewGrid.appendChild(chaptersPanel);
    }

    activeChapterId = null;
    storage.removeItem('monote-active-chapter-id');
    renderOverview();
    
    writingScreen.classList.remove('active');
    bookshelfScreen.classList.remove('active');
    if (communityScreen) communityScreen.classList.remove('active');
    setTimeout(() => {
        writingScreen.style.display = 'none';
        bookshelfScreen.style.display = 'none';
        if (communityScreen) communityScreen.style.display = 'none';
        overviewScreen.style.display = 'block';
        setTimeout(() => {
            overviewScreen.classList.add('active');
        }, 50);
    }, 300);
}

function showBookshelfScreen() {
    flushPendingSave();
    setWritingViewport(false);
    storage.setItem('monote-active-screen', 'bookshelf');
    history.pushState({ screen: 'bookshelf' }, '');
    activeProjectId = null;
    project = null;
    storage.removeItem('monote-active-project-id');
    storage.removeItem('monote-active-chapter-id');
    
    // In bookshelf screen: show JSON import/export, hide txt export
    if (importProjectTrigger) importProjectTrigger.style.display = '';
    if (exportProjectBtn) exportProjectBtn.style.display = '';
    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = 'none';
    
    overviewScreen.classList.remove('active');
    writingScreen.classList.remove('active');
    if (communityScreen) communityScreen.classList.remove('active');
    setTimeout(() => {
        overviewScreen.style.display = 'none';
        writingScreen.style.display = 'none';
        if (communityScreen) communityScreen.style.display = 'none';
        bookshelfScreen.style.display = 'block';
        setTimeout(() => {
            bookshelfScreen.classList.add('active');
            renderBookshelf();
        }, 50);
    }, 300);
}

// Silent versions (called by popstate handler — no pushState to avoid history double-stacking)
function showOverviewScreenSilent() {
    flushPendingSave();
    setWritingViewport(false);
    storage.setItem('monote-active-screen', 'overview');
    if (importProjectTrigger) importProjectTrigger.style.display = 'none';
    if (exportProjectBtn) exportProjectBtn.style.display = 'none';
    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = '';

    const chaptersPanel = document.getElementById('chapters-panel');
    const overviewGrid = document.querySelector('.overview-grid');
    if (chaptersPanel && overviewGrid) overviewGrid.appendChild(chaptersPanel);

    activeChapterId = null;
    storage.removeItem('monote-active-chapter-id');
    renderOverview();

    writingScreen.classList.remove('active');
    bookshelfScreen.classList.remove('active');
    if (communityScreen) communityScreen.classList.remove('active');
    setTimeout(() => {
        writingScreen.style.display = 'none';
        bookshelfScreen.style.display = 'none';
        if (communityScreen) communityScreen.style.display = 'none';
        overviewScreen.style.display = 'block';
        setTimeout(() => { overviewScreen.classList.add('active'); }, 50);
    }, 300);
}

function showBookshelfScreenSilent() {
    flushPendingSave();
    setWritingViewport(false);
    storage.setItem('monote-active-screen', 'bookshelf');
    activeProjectId = null;
    project = null;
    storage.removeItem('monote-active-project-id');
    storage.removeItem('monote-active-chapter-id');

    if (importProjectTrigger) importProjectTrigger.style.display = '';
    if (exportProjectBtn) exportProjectBtn.style.display = '';
    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = 'none';

    overviewScreen.classList.remove('active');
    writingScreen.classList.remove('active');
    if (communityScreen) communityScreen.classList.remove('active');
    setTimeout(() => {
        overviewScreen.style.display = 'none';
        writingScreen.style.display = 'none';
        if (communityScreen) communityScreen.style.display = 'none';
        bookshelfScreen.style.display = 'block';
        setTimeout(() => {
            bookshelfScreen.classList.add('active');
            renderBookshelf();
        }, 50);
    }, 300);
}

// Show a dialog when the server has a newer version of one or more projects
function showSyncConflictDialog(conflicts) {
    const dialog = document.getElementById('sync-conflict-dialog');
    const titleEl = document.getElementById('sync-conflict-title');
    const bodyEl = document.getElementById('sync-conflict-body');
    const listEl = document.getElementById('sync-conflict-list');
    const acceptBtn = document.getElementById('sync-conflict-accept-btn');
    const dismissBtn = document.getElementById('sync-conflict-dismiss-btn');
    if (!dialog || !titleEl || !bodyEl || !listEl || !acceptBtn || !dismissBtn) return;

    const isKo = currentLang !== 'en';

    titleEl.textContent = isKo
        ? '다른 기기에서 작성한 내용이 있어요'
        : 'Changes from another device found';

    bodyEl.textContent = isKo
        ? '다음 작품이 다른 기기에서 더 최근에 수정되었습니다. 최신 버전을 불러올까요?'
        : 'The following projects were updated more recently on another device. Would you like to load the latest version?';

    acceptBtn.textContent = isKo ? '✓ 최신 버전 불러오기' : '✓ Load latest version';
    dismissBtn.textContent = isKo ? '현재 버전 유지' : 'Keep current version';

    // Build conflict list
    listEl.innerHTML = '';
    conflicts.forEach(({ local, server }) => {
        const localDate = local.updatedAt ? new Date(local.updatedAt) : null;
        const serverDate = server.updatedAt ? new Date(server.updatedAt) : null;
        const fmtDate = (d) => d ? d.toLocaleString(isKo ? 'ko-KR' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

        const item = document.createElement('div');
        item.style.cssText = `
            border: 1px solid var(--border-color);
            padding: 0.65rem 0.75rem;
            display: flex;
            flex-direction: column;
            gap: 0.3rem;
            background: var(--bg-secondary);
        `;
        item.innerHTML = `
            <span style="font-family: var(--font-serif); font-weight: 600; font-size: 0.9rem;">
                ${server.title || (isKo ? '제목 없음' : 'Untitled')}
            </span>
            <div style="display: flex; gap: 1rem; font-size: 0.75rem; color: var(--text-secondary);">
                <span>💻 ${isKo ? '이 기기' : 'This device'}: ${fmtDate(localDate)}</span>
                <span>☁️ ${isKo ? '다른 기기' : 'Other device'}: <strong style="color: var(--text-primary);">${fmtDate(serverDate)}</strong></span>
            </div>
        `;
        listEl.appendChild(item);
    });

    dialog.style.display = 'flex';

    // Accept: keep server versions (already in projects map), refresh UI and editor if needed
    const handleAccept = () => {
        dialog.style.display = 'none';
        acceptBtn.removeEventListener('click', handleAccept);
        dismissBtn.removeEventListener('click', handleDismiss);

        // Server versions are already loaded into `projects` — just refresh UI
        storage.setItem('monote-projects', JSON.stringify(projects));
        renderBookshelf();

        // If user is currently editing one of the conflicted projects, reload editor
        const activeConflict = conflicts.find(c => c.server.id === activeProjectId);
        if (activeConflict) {
            project = activeConflict.server;
            const idx = projects.findIndex(p => p.id === project.id);
            if (idx !== -1) projects[idx] = project;

            // Restore the chapter they were editing (or pick first chapter)
            const savedChId = storage.getItem('monote-active-chapter-id');
            const ch = project.chapters.find(c => c.id === savedChId) || project.chapters[0];
            if (ch) {
                activeChapterId = ch.id;
                storage.setItem('monote-active-chapter-id', ch.id);
                chapterNumberBadge.textContent = getChapterPrefix(ch.id);
                chapterTitleInput.value = ch.title || '';
                if (chapterSubtitleInput) chapterSubtitleInput.value = ch.subtitle || '';
                chapterContentTextarea.value = ch.content || '';
                updateEditorCounts(ch.content || '');
                adjustTitleHeight();
            }
            renderChapterList();
            renderOverview();
        }
    };

    // Dismiss: revert to local versions for conflicted projects
    const handleDismiss = () => {
        dialog.style.display = 'none';
        acceptBtn.removeEventListener('click', handleAccept);
        dismissBtn.removeEventListener('click', handleDismiss);

        // Restore local versions in projects array and localStorage
        conflicts.forEach(({ local }) => {
            const idx = projects.findIndex(p => p.id === local.id);
            if (idx !== -1) projects[idx] = local;
        });
        storage.setItem('monote-projects', JSON.stringify(projects));
        renderBookshelf();
    };

    acceptBtn.addEventListener('click', handleAccept);
    dismissBtn.addEventListener('click', handleDismiss);
}

function showCommunityScreen() {
    flushPendingSave();
    setWritingViewport(false);
    storage.setItem('monote-active-screen', 'community');
    activeProjectId = null;
    project = null;
    storage.removeItem('monote-active-project-id');
    storage.removeItem('monote-active-chapter-id');
    
    // In community screen: hide JSON import/export, hide txt export
    if (importProjectTrigger) importProjectTrigger.style.display = 'none';
    if (exportProjectBtn) exportProjectBtn.style.display = 'none';
    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = 'none';
    
    // Move chapters-panel back to overview grid (just in case)
    const chaptersPanel = document.getElementById('chapters-panel');
    const overviewGrid = document.querySelector('.overview-grid');
    if (chaptersPanel && overviewGrid) {
        overviewGrid.appendChild(chaptersPanel);
    }
    
    overviewScreen.classList.remove('active');
    writingScreen.classList.remove('active');
    bookshelfScreen.classList.remove('active');
    
    if (communityScreen) {
        setTimeout(() => {
            overviewScreen.style.display = 'none';
            writingScreen.style.display = 'none';
            bookshelfScreen.style.display = 'none';
            communityScreen.style.display = 'block';
            setTimeout(() => {
                communityScreen.classList.add('active');
                switchCommunityTab('ranking');
            }, 50);
        }, 300);
    }
}

function switchCommunityTab(tab) {
    if (tab === 'ranking') {
        tabRankingBtn.classList.add('active');
        tabLoungeBtn.classList.remove('active');
        tabRankingBtn.style.borderBottomColor = 'var(--text-primary)';
        tabRankingBtn.style.color = 'var(--text-primary)';
        tabLoungeBtn.style.borderBottomColor = 'transparent';
        tabLoungeBtn.style.color = 'var(--text-secondary)';
        
        rankingTabContent.style.display = 'block';
        loungeTabContent.style.display = 'none';
        writePostBtn.style.display = 'none';
        
        renderRanking();
    } else {
        tabRankingBtn.classList.remove('active');
        tabLoungeBtn.classList.add('active');
        tabRankingBtn.style.borderBottomColor = 'transparent';
        tabRankingBtn.style.color = 'var(--text-secondary)';
        tabLoungeBtn.style.borderBottomColor = 'var(--text-primary)';
        tabLoungeBtn.style.color = 'var(--text-primary)';
        
        // Hide badge when switching to lounge tab
        const badge = document.getElementById('lounge-new-badge');
        if (badge) badge.style.display = 'none';
        
        rankingTabContent.style.display = 'none';
        loungeTabContent.style.display = 'block';
        writePostBtn.style.display = 'block';
        
        renderLoungeFeed();
    }
}

function getUserWritingTier(totalChars) {
    const isEn = typeof currentLang !== 'undefined' && currentLang === 'en';
    if (totalChars <= 5000) {
        return { 
            name: isEn ? "Sprout Writer 🌱" : "새싹 작가 🌱", 
            next: 5000, 
            nextName: isEn ? "Neighborhood Writer" : "동네 작가", 
            prev: 0, 
            icon: "🌱" 
        };
    } else if (totalChars <= 15000) {
        return { 
            name: isEn ? "Neighborhood Writer ✒️" : "동네 작가 ✒️", 
            next: 15000, 
            nextName: isEn ? "Professional Writer" : "프로 작가", 
            prev: 5000, 
            icon: "✒️" 
        };
    } else if (totalChars <= 50000) {
        return { 
            name: isEn ? "Professional Writer 🪶" : "프로 작가 🪶", 
            next: 50000, 
            nextName: isEn ? "Master Writer" : "거장 작가", 
            prev: 15000, 
            icon: "🪶" 
        };
    } else {
        return { 
            name: isEn ? "Master Writer 👑" : "거장 작가 👑", 
            next: Infinity, 
            nextName: "", 
            prev: 50000, 
            icon: "👑" 
        };
    }
}

function translateAuthor(name) {
    if (typeof currentLang !== 'undefined' && currentLang === 'en') {
        const mapping = {
            "이상": "Yi Sang",
            "윤동주": "Yun Dong-ju",
            "김유정": "Kim Yu-jeong",
            "백석": "Baek Seok",
            "한용운": "Han Yong-un",
            "정지용": "Jeong Ji-yong",
            "조지 오웰": "George Orwell",
            "버지니아 울프": "Virginia Woolf",
            "어니스트 헤밍웨이": "Ernest Hemingway",
            "나 (작가)": "Me (Writer)"
        };
        return mapping[name] || name;
    }
    return name;
}

const badgeTranslations = {
    // Cumulative
    "원고의 시작": "Start of Manuscript", "누적 1,000자 달성": "Reach 1,000 chars cumulative",
    "글자 채우기": "Filling Words", "누적 3,000자 달성": "Reach 3,000 chars cumulative",
    "첫 묘사": "First Description", "누적 5,000자 달성": "Reach 5,000 chars cumulative",
    "동네 작가": "Neighborhood Writer", "누적 10,000자 달성": "Reach 10,000 chars cumulative",
    "풍부한 서사": "Rich Narrative", "누적 20,000자 달성": "Reach 20,000 chars cumulative",
    "프로 작가": "Professional Writer", "누적 30,000자 달성": "Reach 30,000 chars cumulative",
    "거장 작가": "Master Writer", "누적 50,000자 달성": "Reach 50,000 chars cumulative",
    "대문호": "Great Writer", "누적 100,000자 달성": "Reach 100,000 chars cumulative",
    "불멸의 기록": "Immortal Record", "누적 200,000자 달성": "Reach 200,000 chars cumulative",
    "우주의 서사시": "Cosmic Epic", "누적 500,000자 달성": "Reach 500,000 chars cumulative",

    // Streak
    "시작의 불씨": "Spark of Beginning", "연속 집필 1일 달성": "Write for 1 consecutive day",
    "작은 실천": "Small Action", "연속 집필 2일 달성": "Write for 2 consecutive days",
    "꾸준한 펜 끝": "Steady Pen Tip", "연속 집필 3일 달성": "Write for 3 consecutive days",
    "작가의 일상": "Writer's Routine", "연속 집필 5일 달성": "Write for 5 consecutive days",
    "집필의 습관": "Writing Habit", "연속 집필 7일 달성": "Write for 7 consecutive days",
    "일주일의 너머": "Beyond a Week", "연속 집필 10일 달성": "Write for 10 consecutive days",
    "창작의 궤도": "Orbit of Creation", "연속 집필 14일 달성": "Write for 14 consecutive days",
    "습관의 완성": "Perfect Habit", "연속 집필 21일 달성": "Write for 21 consecutive days",
    "집필의 달인": "Master of Writing", "연속 집필 30일 달성": "Write for 30 consecutive days",
    "집필의 화신": "Incarnation of Writing", "연속 집필 100일 달성": "Write for 100 consecutive days",

    // Daily
    "한 장의 메모": "A Page of Note", "하루 100자 집필": "Write 100 chars in a day",
    "생각의 기록": "Record of Thoughts", "하루 300자 집필": "Write 300 chars in a day",
    "짧은 에세이": "Short Essay", "하루 500자 집필": "Write 500 chars in a day",
    "열정의 시작": "Start of Passion", "하루 1,000자 집필": "Write 1,000 chars in a day",
    "집중의 순간": "Moment of Focus", "하루 2,000자 집필": "Write 2,000 chars in a day",
    "창작의 가속": "Acceleration", "하루 3,000자 집필": "Write 3,000 chars in a day",
    "영감의 현신": "Inspiration", "하루 5,000자 집필": "Write 5,000 chars in a day",
    "무아지경": "Trance State", "하루 8,000자 집필": "Write 8,000 chars in a day",
    "창작의 폭풍": "Storm of Creation", "하루 10,000자 집필": "Write 10,000 chars in a day",
    "신의 서기": "Divine Scribe", "하루 20,000자 집필": "Write 20,000 chars in a day",

    // Projects
    "첫 책장 채우기": "First Book", "작품 1개 등록": "Register 1 project",
    "이야기의 확장": "Story Expansion", "작품 2개 등록": "Register 2 projects",
    "다채로운 세계": "Colorful Worlds", "작품 3개 등록": "Register 3 projects",
    "소설가의 서재": "Writer's Study", "작품 4개 등록": "Register 4 projects",
    "창조의 선물": "Gift of Creation", "작품 5개 등록": "Register 5 projects",
    "풍요로운 상상": "Rich Imagination", "작품 7개 등록": "Register 7 projects",
    "다작 작가": "Prolific Writer", "작품 10개 등록": "Register 10 projects",
    "세계관 창조자": "World Creator", "작품 15개 등록": "Register 15 projects",
    "이야기 보따리": "Bundle of Stories", "작품 20개 등록": "Register 20 projects",
    "창작의 도서관": "Library of Creation", "작품 30개 등록": "Register 30 projects"
};

const badgeShortDescsEn = {
    // Cumulative
    "원고의 시작": "1,000 chars",
    "글자 채우기": "3,000 chars",
    "첫 묘사": "5,000 chars",
    "동네 작가": "10,000 chars",
    "풍부한 서사": "20,000 chars",
    "프로 작가": "30,000 chars",
    "거장 작가": "50,000 chars",
    "대문호": "100,000 chars",
    "불멸의 기록": "200,000 chars",
    "우주의 서사시": "500,000 chars",

    // Streak
    "시작의 불씨": "1 day",
    "작은 실천": "2 days",
    "꾸준한 펜 끝": "3 days",
    "작가의 일상": "5 days",
    "집필의 습관": "7 days",
    "일주일의 너머": "10 days",
    "창작의 궤도": "14 days",
    "습관의 완성": "21 days",
    "집필의 달인": "30 days",
    "집필의 화신": "100 days",

    // Daily
    "한 장의 메모": "100 chars/d",
    "생각의 기록": "300 chars/d",
    "짧은 에세이": "500 chars/d",
    "열정의 시작": "1,000 chars/d",
    "집중의 순간": "2,000 chars/d",
    "창작의 가속": "3,000 chars/d",
    "영감의 현신": "5,000 chars/d",
    "무아지경": "8,000 chars/d",
    "창작의 폭풍": "10,000 chars/d",
    "신의 서기": "20,000 chars/d",

    // Projects
    "첫 책장 채우기": "1 book",
    "이야기의 확장": "2 books",
    "다채로운 세계": "3 books",
    "소설가의 서재": "4 books",
    "창조의 선물": "5 books",
    "풍요로운 상상": "7 books",
    "다작 작가": "10 books",
    "세계관 창조자": "15 books",
    "이야기 보따리": "20 books",
    "창작의 도서관": "30 books"
};

function renderRanking() {
    if (!rankingContainer) return;
    rankingContainer.innerHTML = '';

    // Render active writer count banner at the top
    const banner = document.createElement('div');
    banner.className = 'writer-count-banner';
    banner.style.cssText = `
        background: var(--bg-secondary);
        border: 1px solid var(--border-color);
        padding: 0.8rem 1rem;
        border-radius: 8px;
        text-align: center;
        font-size: 0.85rem;
        color: var(--text-primary);
        font-weight: 500;
        margin-bottom: 1rem;
        font-family: var(--font-sans);
    `;
    banner.innerHTML = currentLang === 'en'
        ? `Currently, <span style="font-weight: 700; color: var(--accent-color); font-size: 0.95rem;" class="live-writer-count">...</span> writers are writing books with Monote.`
        : `현재 <span style="font-weight: 700; color: var(--accent-color); font-size: 0.95rem;" class="live-writer-count">...</span>명의 작가분이 모노트를 통해 책을 쓰고 있습니다.`;
    rankingContainer.appendChild(banner);
    
    // Fetch registered user count asynchronously
    if (supabaseClient) {
        (async () => {
            let resolvedCount = 1;
            try {
                // Fetch user count by parsing registered IDs inside manual guide ideas field
                const { data, error } = await supabaseClient
                    .from('open_projects')
                    .select('ideas')
                    .eq('id', 'monote-manual-guide')
                    .single();

                if (!error && data && data.ideas) {
                    const ids = data.ideas.split(',').filter(Boolean);
                    resolvedCount = Math.max(1, new Set(ids).size);
                } else {
                    throw new Error("No ideas field found in manual guide");
                }
            } catch (e) {
                // Fallback to open_projects query
                try {
                    const { data, error } = await supabaseClient.from('open_projects').select('user_id');
                    if (!error && data) {
                        const uniqueUsers = new Set(data.map(d => d.user_id).filter(Boolean));
                        resolvedCount = Math.max(1, uniqueUsers.size);
                    }
                } catch (e2) {
                    console.error("Failed to query fallback count:", e2);
                }
            }
            const countSpan = banner.querySelector('.live-writer-count');
            if (countSpan) countSpan.textContent = resolvedCount;
        })();
    } else {
        const countSpan = banner.querySelector('.live-writer-count');
        if (countSpan) countSpan.textContent = "1";
    }

    // Calculate user stats
    const userDailyChars = getUserDailyWritingCount();
    const userWeeklyChars = getUserWeeklyWritingCount();
    const userStreak = getUserStreak();
    
    const userTotalCumulative = projects.reduce((total, proj) => {
        if (proj.id === "monote-manual-guide") return total;
        return total + (proj.chapters || []).reduce((sum, ch) => sum + (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0), 0);
    }, 0);

    const tier = getUserWritingTier(userTotalCumulative);

    // 1. Render Writer Tier Card
    const tierCard = document.createElement('div');
    tierCard.style.cssText = `
        background: var(--bg-primary);
        border: 1px solid var(--border-color);
        padding: 1.25rem;
        border-radius: 8px;
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
        box-shadow: var(--shadow-sm);
    `;

    let progressText = "";
    let progressPercent = 100;
    if (tier.next !== Infinity) {
        const nextDiff = tier.next - userTotalCumulative;
        progressText = currentLang === 'en'
            ? `<strong>${nextDiff.toLocaleString()} chars</strong> left until the next level, [${tier.nextName}]`
            : `다음 등급인 [${tier.nextName}]까지 <strong>${nextDiff.toLocaleString()}자</strong> 남음`;
        const totalTierRange = tier.next - tier.prev;
        const currentTierProgress = userTotalCumulative - tier.prev;
        progressPercent = Math.min(100, Math.max(0, (currentTierProgress / totalTierRange) * 100));
    } else {
        progressText = currentLang === 'en' ? "Congratulations! You have reached the highest level." : "축하합니다! 최고 등급에 도달했습니다.";
    }

    tierCard.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center;">
            <div style="display: flex; align-items: center; gap: 0.6rem;">
                <span style="font-size: 1.5rem;">${tier.icon}</span>
                <div>
                    <div style="font-size: 0.7rem; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600;">${currentLang === 'en' ? 'My Writer Level' : '나의 작가 등급'}</div>
                    <div style="font-family: var(--font-serif); font-size: 1rem; font-weight: 700; color: var(--text-primary);">${tier.name}</div>
                </div>
            </div>
            <div style="text-align: right;">
                <div style="font-size: 0.7rem; color: var(--text-secondary);">${currentLang === 'en' ? 'Total Chars' : '총 집필량'}</div>
                <div style="font-size: 1.05rem; font-weight: 600; color: var(--text-primary);">${userTotalCumulative.toLocaleString()}${currentLang === 'en' ? ' chars' : '자'}</div>
            </div>
        </div>
        
        <div>
            <div style="height: 6px; background: var(--bg-secondary); border-radius: 3px; overflow: hidden; margin-bottom: 0.4rem;">
                <div style="height: 100%; width: ${progressPercent}%; background: var(--text-primary); opacity: 0.4; border-radius: 3px; transition: width 0.5s ease;"></div>
            </div>
            <div style="font-size: 0.75rem; color: var(--text-secondary);">${progressText}</div>
        </div>
    `;
    rankingContainer.appendChild(tierCard);

    // 2. Render Mini Stats Dashboard Row
    const statsRow = document.createElement('div');
    statsRow.style.cssText = `
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 0.75rem;
    `;
    statsRow.innerHTML = `
        <div style="background: var(--bg-primary); border: 1px solid var(--border-color); padding: 0.75rem; border-radius: 6px; text-align: center; box-shadow: var(--shadow-sm);">
            <div style="font-size: 0.65rem; color: var(--text-secondary); margin-bottom: 0.2rem; font-weight: 500;">${currentLang === 'en' ? 'Today' : '오늘 집필'}</div>
            <div style="font-size: 0.9rem; font-weight: 600; color: var(--text-primary);">${userDailyChars.toLocaleString()}${currentLang === 'en' ? ' chars' : '자'}</div>
        </div>
        <div style="background: var(--bg-primary); border: 1px solid var(--border-color); padding: 0.75rem; border-radius: 6px; text-align: center; box-shadow: var(--shadow-sm);">
            <div style="font-size: 0.65rem; color: var(--text-secondary); margin-bottom: 0.2rem; font-weight: 500;">${currentLang === 'en' ? 'Weekly' : '주간 누적'}</div>
            <div style="font-size: 0.9rem; font-weight: 600; color: var(--text-primary);">${userWeeklyChars.toLocaleString()}${currentLang === 'en' ? ' chars' : '자'}</div>
        </div>
        <div style="background: var(--bg-primary); border: 1px solid var(--border-color); padding: 0.75rem; border-radius: 6px; text-align: center; box-shadow: var(--shadow-sm);">
            <div style="font-size: 0.65rem; color: var(--text-secondary); margin-bottom: 0.2rem; font-weight: 500;">${currentLang === 'en' ? 'Streak' : '연속 집필'}</div>
            <div style="font-size: 0.9rem; font-weight: 600; color: var(--accent-color);">${userStreak}${currentLang === 'en' ? (userStreak === 1 ? ' day' : ' days') : '일'} 🔥</div>
        </div>
    `;
    rankingContainer.appendChild(statsRow);

    // 2.5. Render Badges Section
    const badgesSection = document.createElement('div');
    badgesSection.style.cssText = `
        background: var(--bg-primary);
        border: 1px solid var(--border-color);
        padding: 1.25rem;
        border-radius: 8px;
        box-shadow: var(--shadow-sm);
        display: flex;
        flex-direction: column;
        gap: 0.8rem;
    `;
    
    // Check achievements
    const activeProjects = projects.filter(p => p.id !== "monote-manual-guide");
    
    const allBadgeCategories = {
        cumulative: {
            title: currentLang === 'en' ? "📚 Cumulative" : "📚 누적 집필량",
            badges: [
                { name: "원고의 시작", icon: "🌱", desc: "누적 1,000자 달성", unlocked: userTotalCumulative >= 1000 },
                { name: "글자 채우기", icon: "🍀", desc: "누적 3,000자 달성", unlocked: userTotalCumulative >= 3000 },
                { name: "첫 묘사", icon: "🌿", desc: "누적 5,000자 달성", unlocked: userTotalCumulative >= 5000 },
                { name: "동네 작가", icon: "✒️", desc: "누적 10,000자 달성", unlocked: userTotalCumulative >= 10000 },
                { name: "풍부한 서사", icon: "🖋️", desc: "누적 20,000자 달성", unlocked: userTotalCumulative >= 20000 },
                { name: "프로 작가", icon: "🪶", desc: "누적 30,000자 달성", unlocked: userTotalCumulative >= 30000 },
                { name: "거장 작가", icon: "👑", desc: "누적 50,000자 달성", unlocked: userTotalCumulative >= 50000 },
                { name: "대문호", icon: "📚", desc: "누적 100,000자 달성", unlocked: userTotalCumulative >= 100000 },
                { name: "불멸의 기록", icon: "✨", desc: "누적 200,000자 달성", unlocked: userTotalCumulative >= 200000 },
                { name: "우주의 서사시", icon: "🌌", desc: "누적 500,000자 달성", unlocked: userTotalCumulative >= 500000 }
            ]
        },
        streak: {
            title: currentLang === 'en' ? "🔥 Streak" : "🔥 연속 집필 스트릭",
            badges: [
                { name: "시작의 불씨", icon: "🪵", desc: "연속 집필 1일 달성", unlocked: userStreak >= 1 },
                { name: "작은 실천", icon: "🕯️", desc: "연속 집필 2일 달성", unlocked: userStreak >= 2 },
                { name: "꾸준한 펜 끝", icon: "🔥", desc: "연속 집필 3일 달성", unlocked: userStreak >= 3 },
                { name: "작가의 일상", icon: "☕", desc: "연속 집필 5일 달성", unlocked: userStreak >= 5 },
                { name: "집필의 습관", icon: "📆", desc: "연속 집필 7일 달성", unlocked: userStreak >= 7 },
                { name: "일주일의 너머", icon: "🎯", desc: "연속 집필 10일 달성", unlocked: userStreak >= 10 },
                { name: "창작의 궤도", icon: "🚀", desc: "연속 집필 14일 달성", unlocked: userStreak >= 14 },
                { name: "습관의 완성", icon: "💎", desc: "연속 집필 21일 달성", unlocked: userStreak >= 21 },
                { name: "집필의 달인", icon: "🏆", desc: "연속 집필 30일 달성", unlocked: userStreak >= 30 },
                { name: "집필의 화신", icon: "☄️", desc: "연속 집필 100일 달성", unlocked: userStreak >= 100 }
            ]
        },
        daily: {
            title: currentLang === 'en' ? "⚡ Daily" : "⚡ 일일 집필 한계 돌파",
            badges: [
                { name: "한 장의 메모", icon: "📝", desc: "하루 100자 집필", unlocked: userDailyChars >= 100 },
                { name: "생각의 기록", icon: "✏️", desc: "하루 300자 집필", unlocked: userDailyChars >= 300 },
                { name: "짧은 에세이", icon: "📄", desc: "하루 500자 집필", unlocked: userDailyChars >= 500 },
                { name: "열정의 시작", icon: "⚡", desc: "하루 1,000자 집필", unlocked: userDailyChars >= 1000 },
                { name: "집중의 순간", icon: "🧠", desc: "하루 2,000자 집필", unlocked: userDailyChars >= 2000 },
                { name: "창작의 가속", icon: "🏃", desc: "하루 3,000자 집필", unlocked: userDailyChars >= 3000 },
                { name: "영감의 현신", icon: "💥", desc: "하루 5,000자 집필", unlocked: userDailyChars >= 5000 },
                { name: "무아지경", icon: "🌀", desc: "하루 8,000자 집필", unlocked: userDailyChars >= 8000 },
                { name: "창작의 폭풍", icon: "🌪️", desc: "하루 10,000자 집필", unlocked: userDailyChars >= 10000 },
                { name: "신의 서기", icon: "✨", desc: "하루 20,000자 집필", unlocked: userDailyChars >= 20000 }
            ]
        },
        projects: {
            title: currentLang === 'en' ? "🏛️ Creation" : "🏛️ 창작 작품 수",
            badges: [
                { name: "첫 책장 채우기", icon: "📖", desc: "작품 1개 등록", unlocked: activeProjects.length >= 1 },
                { name: "이야기의 확장", icon: "📕", desc: "작품 2개 등록", unlocked: activeProjects.length >= 2 },
                { name: "다채로운 세계", icon: "📘", desc: "작품 3개 등록", unlocked: activeProjects.length >= 3 },
                { name: "소설가의 서재", icon: "📙", desc: "작품 4개 등록", unlocked: activeProjects.length >= 4 },
                { name: "창조의 선물", icon: "🎁", desc: "작품 5개 등록", unlocked: activeProjects.length >= 5 },
                { name: "풍요로운 상상", icon: "🌈", desc: "작품 7개 등록", unlocked: activeProjects.length >= 7 },
                { name: "다작 작가", icon: "🎓", desc: "작품 10개 등록", unlocked: activeProjects.length >= 10 },
                { name: "세계관 창조자", icon: "🌍", desc: "작품 15개 등록", unlocked: activeProjects.length >= 15 },
                { name: "이야기 보따리", icon: "🎒", desc: "작품 20개 등록", unlocked: activeProjects.length >= 20 },
                { name: "창작의 도서관", icon: "🏛️", desc: "작품 30개 등록", unlocked: activeProjects.length >= 30 }
            ]
        }
    };

    // Calculate total achievements stats
    let totalBadgesCount = 0;
    let unlockedBadgesCount = 0;
    Object.values(allBadgeCategories).forEach(cat => {
        totalBadgesCount += cat.badges.length;
        unlockedBadgesCount += cat.badges.filter(b => b.unlocked).length;
    });

    const currentCategory = allBadgeCategories[activeBadgeTab];
    const categoryUnlockedCount = currentCategory.badges.filter(b => b.unlocked).length;
    
    // Render Badge tabs
    let badgeTabsHtml = '<div style="display: flex; gap: 0.3rem; margin-bottom: 0.4rem; overflow-x: auto; padding-bottom: 0.25rem; -webkit-overflow-scrolling: touch;">';
    Object.keys(allBadgeCategories).forEach(tabKey => {
        const isActive = activeBadgeTab === tabKey;
        const catUnlocked = allBadgeCategories[tabKey].badges.filter(b => b.unlocked).length;
        let tabTitle = allBadgeCategories[tabKey].title.split(" ")[1];
        badgeTabsHtml += `
            <button class="badge-tab-btn" data-tab="${tabKey}" style="
                background: ${isActive ? 'var(--text-primary)' : 'var(--bg-secondary)'};
                color: ${isActive ? 'var(--bg-primary)' : 'var(--text-secondary)'};
                border: none;
                padding: 0.3rem 0.6rem;
                border-radius: 12px;
                font-size: 0.7rem;
                font-weight: ${isActive ? '600' : '400'};
                cursor: pointer;
                white-space: nowrap;
                transition: all var(--transition-speed);
            ">${tabTitle} (${catUnlocked}/10)</button>
        `;
    });
    badgeTabsHtml += '</div>';

    let badgesHtml = `
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px dashed var(--border-color); padding-bottom: 0.6rem; margin-bottom: 0.4rem;">
            <div style="font-family: var(--font-serif); font-size: 0.95rem; font-weight: 700; color: var(--text-primary);">${currentLang === 'en' ? `My Writing Badges (${unlockedBadgesCount}/${totalBadgesCount})` : `나의 집필 뱃지 (${unlockedBadgesCount}/${totalBadgesCount})`}</div>
            <div style="font-size: 0.75rem; color: var(--text-secondary); font-weight: 500;">${currentLang === 'en' ? `Overall Unlock Rate ${Math.round((unlockedBadgesCount/totalBadgesCount)*100)}%` : `전체 획득률 ${Math.round((unlockedBadgesCount/totalBadgesCount)*100)}%`}</div>
        </div>
        ${badgeTabsHtml}
        <div style="display: grid; grid-template-columns: repeat(5, 1fr); gap: 0.5rem; margin-top: 0.2rem;">
    `;

    const firstLockedIdx = currentCategory.badges.findIndex(b => !b.unlocked);

    currentCategory.badges.forEach((b, idx) => {
        const isSecret = !b.unlocked && (firstLockedIdx === -1 || idx > firstLockedIdx);
        const isNextTarget = !b.unlocked && idx === firstLockedIdx;
        
        const opacity = b.unlocked ? '1' : (isNextTarget ? '0.45' : '0.2');
        const filter = b.unlocked ? 'none' : 'grayscale(100%)';
        const border = b.unlocked ? '1px solid var(--text-primary)' : '1px solid var(--border-color)';
        const bg = b.unlocked ? 'var(--bg-secondary)' : 'transparent';
        
        const displayIcon = isSecret ? '❓' : b.icon;
        let displayName = isSecret ? '???' : b.name;
        let displayDesc = isSecret ? (currentLang === 'en' ? 'Secret Badge' : '비공개 뱃지') : (b.desc.includes(" ") ? b.desc.split(" ")[1] : b.desc);
        let titleText = isSecret ? (currentLang === 'en' ? 'Unlocked after obtaining the previous tier badge.' : '이전 단계 뱃지를 획득하면 공개됩니다.') : b.desc;
        
        if (currentLang === 'en' && !isSecret) {
            displayName = badgeTranslations[b.name] || b.name;
            const translatedDesc = badgeTranslations[b.desc];
            if (translatedDesc) {
                titleText = translatedDesc;
                displayDesc = badgeShortDescsEn[b.name] || displayDesc;
            }
        }
        
        badgesHtml += `
            <div title="${titleText}" style="
                background: ${bg};
                border: ${border};
                opacity: ${opacity};
                filter: ${filter};
                border-radius: 6px;
                padding: 0.5rem 0.25rem;
                display: flex;
                flex-direction: column;
                align-items: center;
                text-align: center;
                gap: 0.25rem;
                transition: all 0.3s ease;
                position: relative;
                min-width: 0;
            ">
                <span style="font-size: 1.4rem; line-height: 1;">${displayIcon}</span>
                <span style="font-size: 0.65rem; font-weight: 600; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; width: 100%;" title="${displayName}">${displayName}</span>
                <span style="font-size: 0.55rem; color: var(--text-secondary); line-height: 1.1; display: block; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${displayDesc}</span>
                <span style="position: absolute; top: 2px; left: 4px; font-size: 0.5rem; font-weight: 700; color: var(--text-secondary); opacity: 0.5;">L${idx+1}</span>
                ${!b.unlocked ? `<span style="position: absolute; top: 2px; right: 4px; font-size: 0.55rem; opacity: 0.7;">${isSecret ? '🔒' : '🔓'}</span>` : ''}
            </div>
        `;
    });

    badgesHtml += `</div>`;
    badgesSection.innerHTML = badgesHtml;
    
    // Add Click listeners for badge tabs
    badgesSection.querySelectorAll('.badge-tab-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            activeBadgeTab = btn.getAttribute('data-tab');
            renderRanking();
        });
    });

    rankingContainer.appendChild(badgesSection);

    // 3. Render Sub-tabs
    const subTabsEl = document.createElement('div');
    subTabsEl.style.cssText = `
        display: flex;
        justify-content: center;
        gap: 0.35rem;
        background: var(--bg-secondary);
        padding: 0.25rem;
        border-radius: 20px;
        border: 1px solid var(--border-color);
    `;

    const subTabConfigs = [
        { key: 'daily', label: currentLang === 'en' ? 'Daily Volume' : '일간 집필량' },
        { key: 'weekly', label: currentLang === 'en' ? 'Weekly' : '주간' },
        { key: 'cumulative', label: currentLang === 'en' ? 'Cumulative' : '누적' },
        { key: 'streak', label: currentLang === 'en' ? 'Streak Days' : '연속 집필일' }
    ];

    subTabConfigs.forEach(config => {
        const btn = document.createElement('button');
        const isActive = activeRankingTab === config.key;
        btn.style.cssText = `
            flex: 1;
            background: ${isActive ? 'var(--bg-primary)' : 'transparent'};
            color: ${isActive ? 'var(--text-primary)' : 'var(--text-secondary)'};
            border: none;
            padding: 0.4rem 0.5rem;
            border-radius: 15px;
            font-size: 0.75rem;
            font-weight: ${isActive ? '600' : '400'};
            cursor: pointer;
            transition: all var(--transition-speed);
            box-shadow: ${isActive ? '0 1px 3px rgba(0,0,0,0.05)' : 'none'};
            white-space: nowrap;
        `;
        btn.textContent = config.label;
        btn.onclick = () => {
            activeRankingTab = config.key;
            renderRanking();
        };
        subTabsEl.appendChild(btn);
    });
    rankingContainer.appendChild(subTabsEl);

    // 4. Leaderboard Container
    const leaderboardEl = document.createElement('div');
    leaderboardEl.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
    `;
    rankingContainer.appendChild(leaderboardEl);

    const userAuthorName = currentUser?.user_metadata?.pen_name || (currentLang === 'en' ? "Me (Writer)" : "나 (작가)");

    // Show initial loading state
    leaderboardEl.innerHTML = `
        <div style="text-align: center; padding: 2rem; color: var(--text-secondary); font-style: italic; font-size: 0.85rem;">
            ${currentLang === 'en' ? 'Loading community ranking...' : '커뮤니티 랭킹을 불러오는 중입니다...'}
        </div>
    `;

    (async () => {
        let profiles = [];
        let publicBooks = [];
        if (supabaseClient) {
            try {
                // Fetch profiles (open_projects matching 'user-profile-%')
                const { data: profileData, error: profileErr } = await supabaseClient
                    .from('open_projects')
                    .select('id, title, synopsis, user_id')
                    .like('id', 'user-profile-%');
                
                if (!profileErr && profileData) {
                    profiles = profileData;
                }

                // Fetch public books for cumulative tab
                if (activeRankingTab === 'cumulative') {
                    const { data: bookData, error: bookErr } = await supabaseClient
                        .from('open_projects')
                        .select('id, title, chapters, user_id, cover_color')
                        .order('updated_at', { ascending: false });

                    if (!bookErr && bookData) {
                        publicBooks = bookData.filter(p => {
                            if (p.id === 'monote-manual-guide' || p.id.startsWith('user-profile-')) return false;
                            const coverColor = p.cover_color || 'charcoal';
                            const parts = coverColor.split(':');
                            const isPrivate = parts[1] === 'private';
                            const isArchived = parts[3] === 'archived';
                            return !isPrivate && !isArchived;
                        });
                    }
                }
            } catch (err) {
                console.error("Failed to load ranking data:", err);
            }
        }

        // Process profiles stats
        const rankingMap = new Map();
        profiles.forEach(p => {
            try {
                const stats = JSON.parse(p.synopsis || '{}');
                rankingMap.set(p.user_id, {
                    author: p.title || (currentLang === 'en' ? "Anonymous Writer" : "익명의 작가"),
                    daily: stats.daily || 0,
                    weekly: stats.weekly || 0,
                    streak: stats.streak || 0,
                    cumulative: stats.cumulative || 0,
                    user_id: p.user_id,
                    isMe: currentUser && p.user_id === currentUser.id
                });
            } catch (e) {
                console.error("Error parsing profile stats JSON:", e);
            }
        });

        // Always ensure current user's local stats are merged/overwritten correctly
        const myUserId = currentUser?.id || 'local-user';
        const myStats = {
            author: userAuthorName,
            daily: userDailyChars,
            weekly: userWeeklyChars,
            streak: userStreak,
            cumulative: userTotalCumulative,
            user_id: myUserId,
            isMe: true
        };
        rankingMap.set(myUserId, myStats);

        leaderboardEl.innerHTML = '';

        if (activeRankingTab === 'daily') {
            const dailyRankingList = Array.from(rankingMap.values())
                .filter(item => item.daily > 0 || item.isMe)
                .sort((a, b) => b.daily - a.daily)
                .map(item => ({ author: item.author, value: item.daily, isMe: item.isMe }));

            renderEnhancedLeaderboard(leaderboardEl, currentLang === 'en' ? "✍️ Today's Writing Volume Ranking" : "✍️ 오늘 하루 집필량 랭킹", dailyRankingList, currentLang === 'en' ? " chars" : "자", true);
            
        } else if (activeRankingTab === 'weekly') {
            const weeklyRankingList = Array.from(rankingMap.values())
                .filter(item => item.weekly > 0 || item.isMe)
                .sort((a, b) => b.weekly - a.weekly)
                .map(item => ({ author: item.author, value: item.weekly, isMe: item.isMe }));

            renderEnhancedLeaderboard(leaderboardEl, currentLang === 'en' ? "📅 Weekly Writing Volume Ranking (7 Days Total)" : "📅 이번 주 집필량 랭킹 (7일 합산)", weeklyRankingList, currentLang === 'en' ? " chars" : "자", true);
            
        } else if (activeRankingTab === 'cumulative') {
            const bookList = [];
            const processedBookIds = new Set();

            // 1. Process public books from database
            publicBooks.forEach(b => {
                if (processedBookIds.has(b.id)) return;
                processedBookIds.add(b.id);

                const chapters = typeof b.chapters === 'string' ? JSON.parse(b.chapters) : (b.chapters || []);
                const charCount = chapters.reduce((sum, ch) => sum + (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0), 0);
                
                if (charCount > 0) {
                    const isMe = currentUser && b.user_id === currentUser.id;
                    const authorProfile = rankingMap.get(b.user_id);
                    const authorName = isMe ? userAuthorName : (authorProfile ? authorProfile.author : (currentLang === 'en' ? "Unknown Writer" : "작가 미상"));

                    bookList.push({
                        id: b.id,
                        title: b.title || (currentLang === 'en' ? 'Untitled' : '제목 없음'),
                        author: authorName,
                        value: charCount,
                        isMe: isMe
                    });
                }
            });

            // 2. Process local unsynced books
            projects
                .filter(proj => !proj.isPrivate && proj.id !== "monote-manual-guide" && !proj.id.startsWith("user-profile-"))
                .forEach(proj => {
                    const charCount = (proj.chapters || []).reduce((sum, ch) => sum + (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0), 0);
                    if (charCount > 0) {
                        const existingIdx = bookList.findIndex(b => b.id === proj.id);
                        const bookItem = {
                            id: proj.id,
                            title: proj.title || (currentLang === 'en' ? 'Untitled' : '제목 없음'),
                            author: userAuthorName,
                            value: charCount,
                            isMe: true
                        };
                        if (existingIdx !== -1) {
                            bookList[existingIdx] = bookItem;
                        } else {
                            bookList.push(bookItem);
                        }
                    }
                });

            const allBooks = bookList
                .sort((a, b) => b.value - a.value);

            renderBookLeaderboardSection(leaderboardEl, currentLang === 'en' ? "🏆 Hall of Fame (Cumulative Character Count Ranking)" : "🏆 명예의 전당 (누적 글자수 랭킹)", allBooks);
            
        } else if (activeRankingTab === 'streak') {
            const streakRankingList = Array.from(rankingMap.values())
                .filter(item => item.streak > 0 || item.isMe)
                .sort((a, b) => b.streak - a.streak)
                .map(item => ({ author: item.author, value: item.streak, isMe: item.isMe }));

            renderEnhancedLeaderboard(leaderboardEl, currentLang === 'en' ? "🔥 Writing Streak Ranking" : "🔥 연속 집필 스트릭 랭킹", streakRankingList, currentLang === 'en' ? " days streak" : "일 연속", false);
        }
    })();
}

function renderEnhancedLeaderboard(container, title, list, unit, showBar) {
    const section = document.createElement('div');
    section.style.cssText = `
        background: var(--bg-primary);
        border: 1px solid var(--border-color);
        padding: 1.5rem;
        border-radius: 6px;
        box-shadow: var(--shadow-sm);
    `;

    // 1. Render Top 3 Podium
    let podiumHtml = '';
    if (list.length >= 3) {
        const gold = list[0];
        const silver = list[1];
        const bronze = list[2];

        podiumHtml = `
            <div style="display: flex; justify-content: center; align-items: flex-end; gap: 0.5rem; margin-bottom: 2rem; padding: 1rem 0; border-bottom: 1px dashed var(--border-color);">
                <!-- 2nd Place (Silver) -->
                <div style="flex: 1; display: flex; flex-direction: column; align-items: center; gap: 0.25rem;">
                    <span style="font-size: 1.3rem;">🥈</span>
                    <span style="font-size: 0.8rem; font-weight: ${silver.isMe ? '700' : '500'}; color: var(--text-primary); text-align: center; max-width: 80px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${translateAuthor(silver.author)}</span>
                    <span style="font-size: 0.75rem; color: var(--text-secondary); font-weight: 500;">${silver.value.toLocaleString()}${unit}</span>
                    <div style="width: 100%; height: 45px; background: var(--bg-secondary); border-radius: 4px 4px 0 0; border: 1px solid var(--border-color); border-bottom: none; display: flex; align-items: center; justify-content: center; font-size: 0.8rem; font-weight: 700; color: var(--text-secondary);">2</div>
                </div>
                
                <!-- 1st Place (Gold) -->
                <div style="flex: 1.2; display: flex; flex-direction: column; align-items: center; gap: 0.25rem; transform: translateY(-8px);">
                    <span style="font-size: 1.8rem; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.1));">👑</span>
                    <span style="font-size: 0.85rem; font-weight: ${gold.isMe ? '700' : '600'}; color: var(--text-primary); text-align: center; max-width: 100px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${translateAuthor(gold.author)}</span>
                    <span style="font-size: 0.8rem; color: var(--accent-color); font-weight: 600;">${gold.value.toLocaleString()}${unit}</span>
                    <div style="width: 100%; height: 65px; background: var(--text-primary); opacity: 0.9; border-radius: 4px 4px 0 0; display: flex; align-items: center; justify-content: center; font-size: 1rem; font-weight: 800; color: var(--bg-primary);">1</div>
                </div>
                
                <!-- 3rd Place (Bronze) -->
                <div style="flex: 1; display: flex; flex-direction: column; align-items: center; gap: 0.25rem;">
                    <span style="font-size: 1.3rem;">🥉</span>
                    <span style="font-size: 0.8rem; font-weight: ${bronze.isMe ? '700' : '500'}; color: var(--text-primary); text-align: center; max-width: 80px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${translateAuthor(bronze.author)}</span>
                    <span style="font-size: 0.75rem; color: var(--text-secondary); font-weight: 500;">${bronze.value.toLocaleString()}${unit}</span>
                    <div style="width: 100%; height: 35px; background: var(--bg-secondary); border-radius: 4px 4px 0 0; border: 1px solid var(--border-color); border-bottom: none; display: flex; align-items: center; justify-content: center; font-size: 0.8rem; font-weight: 700; color: var(--text-secondary);">3</div>
                </div>
            </div>
        `;
    }

    let listHtml = '';
    const startIdx = list.length >= 3 ? 3 : 0;
    const maxValue = list.length > 0 ? list[0].value : 0;

    for (let i = startIdx; i < list.length; i++) {
        const item = list[i];
        const itemBg = item.isMe ? 'rgba(0,0,0,0.02)' : 'transparent';
        const borderStyle = item.isMe ? '1px dashed var(--border-color)' : 'none';
        const paddingStyle = item.isMe ? '0.4rem 0.5rem' : '0';
        const borderRadiusStyle = item.isMe ? '4px' : '0';

        let itemBarHtml = '';
        if (showBar && maxValue > 0) {
            const percentage = (item.value / maxValue) * 100;
            itemBarHtml = `
                <div style="height: 5px; background: var(--bg-secondary); border-radius: 2.5px; overflow: hidden; margin-left: 30px;">
                    <div style="height: 100%; width: ${percentage}%; background: var(--text-primary); opacity: 0.25; border-radius: 2.5px;"></div>
                </div>
            `;
        }

        listHtml += `
            <div style="display: flex; flex-direction: column; gap: 0.35rem; background: ${itemBg}; border: ${borderStyle}; padding: ${paddingStyle}; border-radius: ${borderRadiusStyle};">
                <div style="display: flex; align-items: center; gap: 0.75rem; justify-content: space-between;">
                    <div style="display: flex; align-items: center; gap: 0.6rem;">
                        <span style="font-weight: 700; width: 24px; text-align: center; color: var(--text-secondary); font-size: 0.85rem;">${i + 1}</span>
                        <span style="font-size: 0.9rem; font-weight: ${item.isMe ? '700' : '600'}; color: var(--text-primary);">${translateAuthor(item.author)} ${item.isMe ? `<span style="font-size: 0.7rem; font-weight:normal; color:var(--text-secondary);">${currentLang === 'en' ? '(You)' : '(나)'}</span>` : ''}</span>
                    </div>
                    <div style="font-size: 0.85rem; font-weight: 600; color: var(--text-primary);">
                        ${item.value.toLocaleString()}${unit}
                    </div>
                </div>
                ${itemBarHtml}
            </div>
        `;
    }

    section.innerHTML = `
        <h3 style="font-family: var(--font-serif); font-size: 1rem; font-weight: 700; margin: 0 0 1.2rem 0; color: var(--text-primary);">
            ${title}
        </h3>
        ${podiumHtml}
        <div style="display: flex; flex-direction: column; gap: 0.9rem;">
            ${listHtml || `<div style="text-align: center; font-size: 0.8rem; color: var(--text-secondary); font-style: italic; padding: 0.5rem 0;">${currentLang === 'en' ? 'No rankings below 4th place.' : '4위 이하 순위가 없습니다.'}</div>`}
        </div>
    `;
    container.appendChild(section);
}

function renderLeaderboardSection(container, title, list, unit, showBar) {
    const section = document.createElement('div');
    section.style.cssText = `
        background: var(--bg-primary);
        border: 1px solid var(--border-color);
        padding: 1.5rem;
        border-radius: 6px;
        box-shadow: var(--shadow-sm);
    `;

    let html = `
        <h3 style="font-family: var(--font-serif); font-size: 1rem; font-weight: 700; margin: 0 0 1.2rem 0; color: var(--text-primary);">
            ${title}
        </h3>
        <div style="display: flex; flex-direction: column; gap: 0.9rem;">
    `;

    const maxValue = list.length > 0 ? list[0].value : 0;

    list.forEach((item, index) => {
        let badge = `<span style="font-weight: 700; width: 24px; text-align: center; color: var(--text-secondary); font-size: 0.85rem;">${index + 1}</span>`;
        if (index === 0) badge = `<span style="font-size: 1.15rem; width: 24px; text-align: center;">🥇</span>`;
        else if (index === 1) badge = `<span style="font-size: 1.15rem; width: 24px; text-align: center;">🥈</span>`;
        else if (index === 2) badge = `<span style="font-size: 1.15rem; width: 24px; text-align: center;">🥉</span>`;

        const itemBg = item.isMe ? 'rgba(0,0,0,0.02)' : 'transparent';
        const borderStyle = item.isMe ? '1px dashed var(--border-color)' : 'none';
        const paddingStyle = item.isMe ? '0.4rem 0.5rem' : '0';
        const borderRadiusStyle = item.isMe ? '4px' : '0';

        html += `
            <div style="display: flex; flex-direction: column; gap: 0.35rem; background: ${itemBg}; border: ${borderStyle}; padding: ${paddingStyle}; border-radius: ${borderRadiusStyle};">
                <div style="display: flex; align-items: center; gap: 0.75rem; justify-content: space-between;">
                    <div style="display: flex; align-items: center; gap: 0.6rem;">
                        ${badge}
                        <span style="font-size: 0.9rem; font-weight: ${item.isMe ? '700' : '600'}; color: var(--text-primary);">${translateAuthor(item.author)} ${item.isMe ? `<span style="font-size: 0.7rem; font-weight:normal; color:var(--text-secondary);">${currentLang === 'en' ? '(You)' : '(나)'}</span>` : ''}</span>
                    </div>
                    <div style="font-size: 0.85rem; font-weight: 600; color: var(--text-primary);">
                        ${item.value.toLocaleString()}${unit}
                    </div>
                </div>
        `;

        if (showBar && maxValue > 0) {
            const percentage = (item.value / maxValue) * 100;
            html += `
                <div style="height: 5px; background: var(--bg-secondary); border-radius: 2.5px; overflow: hidden; margin-left: 30px;">
                    <div style="height: 100%; width: ${percentage}%; background: var(--text-primary); opacity: 0.25; border-radius: 2.5px;"></div>
                </div>
            `;
        }

        html += `</div>`;
    });

    html += `</div>`;
    section.innerHTML = html;
    container.appendChild(section);
}

function renderBookLeaderboardSection(container, title, list) {
    const section = document.createElement('div');
    section.style.cssText = `
        background: var(--bg-primary);
        border: 1px solid var(--border-color);
        padding: 1.5rem;
        border-radius: 6px;
        box-shadow: var(--shadow-sm);
    `;

    let html = `
        <h3 style="font-family: var(--font-serif); font-size: 1rem; font-weight: 700; margin: 0 0 1.2rem 0; color: var(--text-primary);">
            ${title}
        </h3>
        <div style="display: flex; flex-direction: column; gap: 1.2rem;">
    `;

    const maxValue = list.length > 0 ? list[0].value : 0;

    list.forEach((book, index) => {
        let badge = `<span style="font-weight: 700; width: 24px; text-align: center; color: var(--text-secondary); font-size: 0.85rem;">${index + 1}</span>`;
        if (index === 0) badge = `<span style="font-size: 1.15rem; width: 24px; text-align: center;">🥇</span>`;
        else if (index === 1) badge = `<span style="font-size: 1.15rem; width: 24px; text-align: center;">🥈</span>`;
        else if (index === 2) badge = `<span style="font-size: 1.15rem; width: 24px; text-align: center;">🥉</span>`;

        const percentage = maxValue > 0 ? (book.value / maxValue) * 100 : 0;
        const itemBg = book.isMe ? 'rgba(0,0,0,0.02)' : 'transparent';
        const borderStyle = book.isMe ? '1px dashed var(--border-color)' : 'none';
        const paddingStyle = book.isMe ? '0.4rem 0.5rem' : '0';
        const borderRadiusStyle = book.isMe ? '4px' : '0';

        html += `
            <div style="display: flex; flex-direction: column; gap: 0.4rem; background: ${itemBg}; border: ${borderStyle}; padding: ${paddingStyle}; border-radius: ${borderRadiusStyle};">
                <div style="display: flex; align-items: center; gap: 0.75rem; justify-content: space-between;">
                    <div style="display: flex; align-items: center; gap: 0.6rem; min-width: 0; flex: 1;">
                        ${badge}
                        <div style="min-width: 0; flex: 1;">
                            <div style="font-family: var(--font-serif); font-size: 0.9rem; font-weight: ${book.isMe ? '700' : '600'}; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${book.title}</div>
                            <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.05rem;">${translateAuthor(book.author)} ${book.isMe ? `<span style="font-size: 0.7rem; color:var(--text-secondary); font-weight:normal;">${currentLang === 'en' ? '(You)' : '(나)'}</span>` : ''}</div>
                        </div>
                    </div>
                    <div style="font-size: 0.85rem; font-weight: 600; color: var(--text-primary); white-space: nowrap;">
                        ${book.value.toLocaleString()}${currentLang === 'en' ? ' chars' : '자'}
                    </div>
                </div>
                <div style="height: 6px; background: var(--bg-secondary); border-radius: 3px; overflow: hidden; margin-left: 30px;">
                    <div style="height: 100%; width: ${percentage}%; background: var(--text-primary); opacity: 0.25; border-radius: 3px;"></div>
                </div>
            </div>
        `;
    });

    html += `</div>`;
    section.innerHTML = html;
    container.appendChild(section);
}

function trackWritingProgress(oldVal, newVal) {
    const oldLen = oldVal ? oldVal.length : 0;
    const newLen = newVal ? newVal.length : 0;
    if (newLen <= oldLen) return;

    const addedChars = newLen - oldLen;
    const todayStr = new Date().toISOString().split('T')[0];
    
    let stats = {
        dailyLogs: {},
        lastWrittenDate: "",
        currentStreak: 0
    };
    
    const saved = storage.getItem('monote-writing-stats');
    if (saved) {
        try {
            stats = JSON.parse(saved);
        } catch (e) {
            console.error("Failed to parse writing stats:", e);
        }
    }
    if (!stats.dailyLogs) stats.dailyLogs = {};
    
    stats.dailyLogs[todayStr] = (stats.dailyLogs[todayStr] || 0) + addedChars;
    
    const yesterdayStr = new Date(Date.now() - 86400000).toISOString().split('T')[0];
    
    if (stats.lastWrittenDate !== todayStr) {
        if (stats.lastWrittenDate === yesterdayStr) {
            stats.currentStreak = (stats.currentStreak || 0) + 1;
        } else {
            stats.currentStreak = 1;
        }
        stats.lastWrittenDate = todayStr;
    }
    
    storage.setItem('monote-writing-stats', JSON.stringify(stats));
}

function adjustDailyStats(amount) {
    if (!amount) return;
    const todayStr = new Date().toISOString().split('T')[0];
    let stats = {
        dailyLogs: {},
        lastWrittenDate: "",
        currentStreak: 0
    };
    
    const saved = storage.getItem('monote-writing-stats');
    if (saved) {
        try {
            stats = JSON.parse(saved);
        } catch (e) {
            console.error("Failed to parse writing stats:", e);
        }
    }
    if (!stats.dailyLogs) stats.dailyLogs = {};
    
    stats.dailyLogs[todayStr] = Math.max(0, (stats.dailyLogs[todayStr] || 0) + amount);
    storage.setItem('monote-writing-stats', JSON.stringify(stats));
}

function getUserDailyWritingCount() {
    const todayStr = new Date().toISOString().split('T')[0];
    const saved = storage.getItem('monote-writing-stats');
    if (!saved) return 0;
    try {
        const stats = JSON.parse(saved);
        return (stats.dailyLogs || {})[todayStr] || 0;
    } catch (e) {
        return 0;
    }
}

function getUserWeeklyWritingCount() {
    const saved = storage.getItem('monote-writing-stats');
    if (!saved) return 0;
    try {
        const stats = JSON.parse(saved);
        const dailyLogs = stats.dailyLogs || {};
        let weeklySum = 0;
        
        for (let i = 0; i < 7; i++) {
            const dateStr = new Date(Date.now() - i * 86400000).toISOString().split('T')[0];
            weeklySum += (dailyLogs[dateStr] || 0);
        }
        return weeklySum;
    } catch (e) {
        return 0;
    }
}

function getUserStreak() {
    const saved = storage.getItem('monote-writing-stats');
    if (!saved) return 0;
    try {
        const stats = JSON.parse(saved);
        const todayStr = new Date().toISOString().split('T')[0];
        const yesterdayStr = new Date(Date.now() - 86400000).toISOString().split('T')[0];
        
        if (stats.lastWrittenDate !== todayStr && stats.lastWrittenDate !== yesterdayStr) {
            stats.currentStreak = 0;
            storage.setItem('monote-writing-stats', JSON.stringify(stats));
        }
        return stats.currentStreak || 0;
    } catch (e) {
        return 0;
    }
}

const defaultLoungePosts = [
    {
        id: "post-1",
        author: "이상",
        content: "박제가 되어버린 천재를 아시오? 나는 유쾌하오. 이런 때 연애까지가 유쾌하오.",
        timestamp: Date.now() - 1000 * 60 * 45,
        likes: 12,
        likedByMe: false,
        comments: [
            { author: "김유정", content: "표현이 깊이 남네요.", timestamp: Date.now() - 1000 * 60 * 30 }
        ]
    },
    {
        id: "post-2",
        author: "윤동주",
        content: "계절이 지나가는 하늘에는 가을로 가득 차 있습니다. 나는 아무 걱정도 없이 가을 속의 별들을 다 헤일 듯합니다...",
        timestamp: Date.now() - 1000 * 60 * 180,
        likes: 24,
        likedByMe: true,
        comments: []
    }
];

function getLoungePosts() {
    const saved = storage.getItem('monote-lounge-posts');
    if (!saved) {
        storage.setItem('monote-lounge-posts', JSON.stringify(defaultLoungePosts));
        return defaultLoungePosts;
    }
    try {
        return JSON.parse(saved);
    } catch (e) {
        return defaultLoungePosts;
    }
}

function saveLoungePosts(posts) {
    storage.setItem('monote-lounge-posts', JSON.stringify(posts));
}

const simulatedLoungePosts = [
    { author: "윤동주", content: "오늘 밤에도 별이 바람에 스치웁니다. 마음이 차분해지는 저녁이네요. 다들 집필은 잘 되시나요?" },
    { author: "이상", content: "박제가 되어버린 천재를 아시오? 나는 유쾌하오. 새로운 이상의 깊이를 더하고 있소." },
    { author: "김유정", content: "점순이가 오늘도 닭을 데리고 우리 집 마당으로 들어왔습니다. 참 얄밉기도 하지만 글의 재미있는 소재가 되네요." },
    { author: "백석", content: "눈이 가득 내리는 밤, 따뜻한 화로 옆에서 나타샤를 생각하며 시를 씁니다. 겨울은 참 아름다운 계절입니다." },
    { author: "한용운", content: "아아, 사랑하는 나의 님은 갔지마는 나는 님을 보내지 아니하였습니다. 이 밤, 님의 침묵을 깨는 글을 씁니다." },
    { author: "정지용", content: "넓은 벌 동쪽 끝으로 옛이야기 지줄대는 실개천이 휘돌아 나가고, 얼룩백이 황소가 해설피 금빛 게으른 울음을 우는 곳이 그립습니다." }
];

function initLoungeSimulation() {
    let nextPostIndex = 0;
    
    // Simulate first post after 20 seconds, then randomized intervals between 45 and 90 seconds
    setTimeout(simulateNewPost, 20000);
    
    function simulateNewPost() {
        const postData = simulatedLoungePosts[nextPostIndex];
        nextPostIndex = (nextPostIndex + 1) % simulatedLoungePosts.length;
        
        const posts = getLoungePosts();
        const newPost = {
            id: "post-sim-" + Date.now(),
            author: postData.author,
            content: postData.content,
            timestamp: Date.now(),
            likes: 0,
            likedByMe: false,
            comments: []
        };
        posts.unshift(newPost);
        saveLoungePosts(posts);
        
        const currentTabActive = tabLoungeBtn && tabLoungeBtn.classList.contains('active');
        const communityScreenActive = communityScreen && communityScreen.style.display !== 'none';
        
        if (currentTabActive && communityScreenActive) {
            renderLoungeFeed();
        } else {
            const badge = document.getElementById('lounge-new-badge');
            if (badge) badge.style.display = 'block';
        }
        
        const nextInterval = 45000 + Math.random() * 45000;
        setTimeout(simulateNewPost, nextInterval);
    }
}

function formatTimeElapsed(timestamp) {
    const diff = Date.now() - timestamp;
    if (diff < 0) return currentLang === 'en' ? 'Just now' : '방금 전';
    const minutes = Math.floor(diff / (1000 * 60));
    if (minutes < 1) return currentLang === 'en' ? 'Just now' : '방금 전';
    if (minutes < 60) return currentLang === 'en' ? `${minutes}m ago` : `${minutes}분 전`;
    const hours = Math.floor(diff / (1000 * 60 * 60));
    if (hours < 24) return currentLang === 'en' ? `${hours}h ago` : `${hours}시간 전`;
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    return currentLang === 'en' ? `${days}d ago` : `${days}일 전`;
}

function renderLoungeFeed() {
    if (!loungeFeed) return;
    const posts = getLoungePosts();
    loungeFeed.innerHTML = '';
    
    if (posts.length === 0) {
        loungeFeed.innerHTML = `<div style="text-align: center; padding: 2rem; color: var(--text-secondary); font-style: italic;">${currentLang === 'en' ? 'Write the first post in the lounge.' : '라운지에 첫 글을 작성해 보세요.'}</div>`;
        return;
    }
    
    posts.forEach(post => {
        const postEl = document.createElement('div');
        postEl.className = 'lounge-post-card';
        postEl.style.cssText = `
            background: var(--bg-primary);
            border: 1px solid var(--border-color);
            padding: 1.2rem;
            border-radius: 6px;
            display: flex;
            flex-direction: column;
            gap: 0.75rem;
            box-shadow: 0 2px 8px rgba(0,0,0,0.02);
            transition: all var(--transition-speed);
        `;
        
        const timeString = formatTimeElapsed(post.timestamp);
        const likeIconColor = post.likedByMe ? 'var(--accent-color)' : 'currentColor';
        const likeIconFill = post.likedByMe ? 'var(--accent-color)' : 'none';
        
        const canDeletePost = isAdmin() || (currentUser && post.email === currentUser.email);
        const postDeleteBtnHtml = canDeletePost 
            ? `<button class="delete-post-btn" style="background: none; border: none; color: var(--danger-color); font-size: 0.75rem; cursor: pointer; padding: 0;">${currentLang === 'en' ? 'Delete' : '삭제'}</button>` 
            : '';

        let commentsHtml = '';
        if (post.comments && post.comments.length > 0) {
            commentsHtml = `
                <div class="comments-section" style="border-top: 1px dashed var(--border-color); padding-top: 0.75rem; margin-top: 0.25rem; display: flex; flex-direction: column; gap: 0.5rem;">
                    ${post.comments.map(c => `
                        <div style="font-size: 0.8rem; line-height: 1.4;">
                            <strong style="color: var(--text-primary); font-weight: 600; margin-right: 0.4rem;">${translateAuthor(c.author)}</strong>
                            <span style="color: var(--text-secondary); font-weight: 300;">${c.content}</span>
                        </div>
                    `).join('')}
                </div>
            `;
        }
        
        postEl.innerHTML = `
            <div style="display: flex; justify-content: space-between; align-items: center;">
                <span style="font-family: var(--font-serif); font-weight: 700; font-size: 0.9rem; color: var(--text-primary);">${translateAuthor(post.author)}</span>
                <div style="display: flex; align-items: center; gap: 0.5rem;">
                    <span style="font-size: 0.75rem; color: var(--text-secondary); font-weight: 300;">${timeString}</span>
                    ${postDeleteBtnHtml}
                </div>
            </div>
            <div style="font-size: 0.85rem; line-height: 1.6; color: var(--text-primary); white-space: pre-wrap; word-break: break-all;">${post.content}</div>
            
            <div style="display: flex; align-items: center; gap: 1.2rem; font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.25rem;">
                <button class="like-btn" style="background: none; border: none; cursor: pointer; display: flex; align-items: center; gap: 0.3rem; color: ${likeIconColor}; padding: 0;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="${likeIconFill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
                    </svg>
                    <span>${currentLang === 'en' ? 'Like' : '좋아요'} ${post.likes || 0}</span>
                </button>
                <button class="comment-trigger-btn" style="background: none; border: none; cursor: pointer; display: flex; align-items: center; gap: 0.3rem; color: var(--text-secondary); padding: 0;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
                    </svg>
                    <span>${currentLang === 'en' ? 'Comment' : '댓글 달기'}</span>
                </button>
            </div>
            
            <div class="comment-input-area" style="display: none; align-items: center; gap: 0.5rem; margin-top: 0.5rem;">
                <input type="text" class="comment-input" placeholder="${currentLang === 'en' ? 'Enter a comment...' : '댓글을 입력하세요...'}" style="flex: 1; font-size: 0.8rem; padding: 0.4rem 0.6rem; border: 1px solid var(--border-color); background: var(--bg-secondary); color: var(--text-primary); border-radius: 4px;" />
                <button class="btn-flat btn-sm submit-comment-btn" style="padding: 0.35rem 0.6rem; font-size: 0.75rem;">${currentLang === 'en' ? 'Post' : '등록'}</button>
            </div>
            
            ${commentsHtml}
        `;
        
        if (canDeletePost) {
            const delBtn = postEl.querySelector('.delete-post-btn');
            if (delBtn) {
                delBtn.onclick = () => {
                    const confirmMsg = currentLang === 'en' ? "Are you sure you want to delete this lounge post?" : "이 라운지 글을 삭제하시겠습니까?";
                    if (confirm(confirmMsg)) {
                        let currentPosts = getLoungePosts();
                        currentPosts = currentPosts.filter(p => p.id !== post.id);
                        saveLoungePosts(currentPosts);
                        renderLoungeFeed();
                    }
                };
            }
        }

        postEl.querySelector('.like-btn').onclick = () => {
            post.likedByMe = !post.likedByMe;
            post.likes = post.likedByMe ? (post.likes || 0) + 1 : Math.max(0, (post.likes || 1) - 1);
            saveLoungePosts(posts);
            renderLoungeFeed();
        };
        
        const commentArea = postEl.querySelector('.comment-input-area');
        postEl.querySelector('.comment-trigger-btn').onclick = () => {
            commentArea.style.display = commentArea.style.display === 'none' ? 'flex' : 'none';
            if (commentArea.style.display === 'flex') {
                commentArea.querySelector('.comment-input').focus();
            }
        };
        
        const submitComment = () => {
            const input = commentArea.querySelector('.comment-input');
            const val = input.value.trim();
            if (!val) return;
            
            const author = currentUser?.user_metadata?.pen_name || currentUser?.email?.split('@')[0] || (currentLang === 'en' ? "Anonymous Writer" : "익명의 작가");
            if (!post.comments) post.comments = [];
            post.comments.push({
                author: author,
                content: val,
                timestamp: Date.now()
            });
            saveLoungePosts(posts);
            renderLoungeFeed();
        };
        
        commentArea.querySelector('.submit-comment-btn').onclick = submitComment;
        commentArea.querySelector('.comment-input').onkeydown = (e) => {
            if (e.key === 'Enter') submitComment();
        };
        
        loungeFeed.appendChild(postEl);
    });
}

function showNewPostDialogBox() {
    if (newPostDialog) {
        const contentArea = document.getElementById('new-post-content');
        if (contentArea) contentArea.value = '';
        newPostDialog.style.display = 'flex';
        setTimeout(() => {
            contentArea.focus();
        }, 100);
    }
}

function hideNewPostDialogBox() {
    if (newPostDialog) newPostDialog.style.display = 'none';
}

function createNewPost() {
    const contentArea = document.getElementById('new-post-content');
    if (!contentArea) return;
    const content = contentArea.value.trim();
    if (!content) {
        alert(currentLang === 'en' ? "Please enter post content." : "글 내용을 입력해 주세요.");
        contentArea.focus();
        return;
    }
    
    const author = currentUser?.user_metadata?.pen_name || currentUser?.email?.split('@')[0] || (currentLang === 'en' ? "Anonymous Writer" : "익명의 작가");
    const posts = getLoungePosts();
    posts.unshift({
        id: "post-" + Date.now(),
        author: author,
        email: currentUser?.email || "",
        content: content,
        timestamp: Date.now(),
        likes: 0,
        likedByMe: false,
        comments: []
    });
    
    saveLoungePosts(posts);
    hideNewPostDialogBox();
    renderLoungeFeed();
}

function showPreviewBookDialog(book) {
    if (!previewBookDialog) return;
    
    const titleEl = document.getElementById('preview-book-title');
    const authorEl = document.getElementById('preview-book-author');
    const synopsisEl = document.getElementById('preview-book-synopsis');
    const chaptersEl = document.getElementById('preview-book-chapters');
    
    if (titleEl) titleEl.textContent = book.title || (currentLang === 'en' ? 'Untitled' : '제목 없음');
    if (authorEl) authorEl.textContent = currentLang === 'en' ? `By ${translateAuthor(book.authorName) || 'Unknown Writer'}` : `${book.authorName || '작가 미상'} 작가`;
    if (synopsisEl) synopsisEl.textContent = book.synopsis || (currentLang === 'en' ? 'No synopsis registered.' : '등록된 시놉시스가 없습니다.');
    
    if (chaptersEl) {
        chaptersEl.innerHTML = '';
        if (!book.chapters || book.chapters.length === 0) {
            chaptersEl.innerHTML = `<div style="font-size: 0.8rem; color: var(--text-secondary); font-style: italic; padding: 0.5rem 0;">${currentLang === 'en' ? 'No chapters registered.' : '등록된 챕터가 없습니다.'}</div>`;
        } else {
            book.chapters.forEach((ch) => {
                const item = document.createElement('div');
                item.style.cssText = `
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    padding: 0.5rem 0.75rem;
                    border: 1px solid var(--border-color);
                    border-radius: 4px;
                    background: var(--bg-secondary);
                    cursor: pointer;
                    transition: all var(--transition-speed);
                `;
                const chSub = (ch.subtitle && ch.subtitle.trim()) ? `<span style="font-size: 0.8rem; font-weight: normal; color: var(--text-secondary); margin-left: 0.35rem;">: ${ch.subtitle.trim()}</span>` : '';
                const chLen = ((ch.title || '').length + (ch.subtitle || '').length + (ch.content || '').length);
                item.innerHTML = `
                    <span style="font-size: 0.85rem; font-family: var(--font-serif); color: var(--text-primary); font-weight: 500;">${ch.title || (currentLang === 'en' ? 'Untitled' : '제목 없음')}${chSub}</span>
                    <span style="font-size: 0.75rem; color: var(--text-secondary);">${chLen.toLocaleString()}${currentLang === 'en' ? ' chars' : '자'}</span>
                `;
                item.addEventListener('click', () => {
                    showPreviewChapterDialog(ch);
                });
                
                item.onmouseenter = () => {
                    item.style.borderColor = 'var(--text-primary)';
                };
                item.onmouseleave = () => {
                    item.style.borderColor = 'var(--border-color)';
                };
                
                chaptersEl.appendChild(item);
            });
        }
    }
    
    previewBookDialog.style.display = 'flex';
}

function hidePreviewBookDialog() {
    if (previewBookDialog) previewBookDialog.style.display = 'none';
}

function showPreviewChapterDialog(chapter) {
    if (!previewChapterDialog) return;
    
    const titleEl = document.getElementById('preview-chapter-title');
    const contentEl = document.getElementById('preview-chapter-content');
    
    if (titleEl) {
        const mainTitle = chapter.title || (currentLang === 'en' ? 'Untitled' : '제목 없음');
        if (chapter.subtitle && chapter.subtitle.trim()) {
            titleEl.innerHTML = `${mainTitle} <span style="font-size: 0.9rem; font-weight: normal; color: var(--text-secondary); margin-left: 0.5rem;">: ${chapter.subtitle.trim()}</span>`;
        } else {
            titleEl.textContent = mainTitle;
        }
    }
    if (contentEl) contentEl.textContent = chapter.content || (currentLang === 'en' ? 'No content.' : '내용이 없습니다.');
    
    previewChapterDialog.style.display = 'flex';
}

function hidePreviewChapterDialog() {
    if (previewChapterDialog) previewChapterDialog.style.display = 'none';
}

// Render the Bookshelf View
function renderBookshelf() {
    const booksGrid = document.getElementById('books-grid');
    if (!booksGrid) return;
    
    booksGrid.innerHTML = '';
    
    // Update bookshelf title dynamically with user's pen name
    const bookshelfTitleEl = document.getElementById('bookshelf-title');
    if (bookshelfTitleEl) {
        const authorName = currentUser?.user_metadata?.pen_name || currentUser?.user_metadata?.full_name || currentUser?.email || '';
        if (authorName) {
            if (currentLang === 'en') {
                bookshelfTitleEl.innerHTML = `${authorName}'s Bookshelf`;
            } else {
                bookshelfTitleEl.innerHTML = `작가 ${authorName}<span class="bookshelf-title-sub">님의 책장</span>`;
            }
        } else {
            bookshelfTitleEl.textContent = currentLang === 'en' ? 'My Bookshelf' : '내 책장';
        }
    }
    
    // Add new project card
    const addCard = document.createElement('div');
    addCard.className = 'book-card';
    addCard.innerHTML = `
        <div class="book-cover cover-add">
            <div style="font-size: 2rem; font-weight: 300; line-height: 1;">+</div>
            <div style="font-size: 0.8rem; margin-top: 0.25rem;">${currentLang === 'en' ? 'Add New Book' : '새 작품 추가'}</div>
        </div>
        <div class="book-card-title-under" style="color: var(--text-secondary);">${currentLang === 'en' ? 'Add New Book' : '새 작품 추가'}</div>
        <div class="book-card-date-under" style="font-size: 0.75rem; color: transparent; margin-top: 0.15rem; font-weight: 300; user-select: none;">&nbsp;</div>
    `;
    addCard.addEventListener('click', () => {
        showNewBookDialog();
    });
    booksGrid.appendChild(addCard);
    
    // Make the add card accept drops (so items can be dropped back to the first spot)
    addCard.addEventListener('dragover', (e) => {
        e.preventDefault();
        const draggingCard = document.querySelector('.book-card.dragging');
        if (!draggingCard) return;
        // Keep the addCard as the first element
        booksGrid.insertBefore(draggingCard, addCard.nextSibling);
    });
    
    const authorName = currentUser?.user_metadata?.pen_name || 'Monote';
    
    projects.filter(p => !p.isArchived).forEach((proj) => {
        const bookCard = document.createElement('div');
        bookCard.className = 'book-card';
        bookCard.dataset.id = proj.id;
        bookCard.setAttribute('draggable', 'true');
        
        const coverColor = proj.coverColor || 'charcoal';
        
        const menuBtnHtml = (proj.id === "monote-manual-guide" && !isAdmin())
            ? ""
            : `
            <div class="book-menu-container">
                <button class="book-menu-trigger" title="${currentLang === 'en' ? 'Menu' : '메뉴'}">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="1"></circle>
                        <circle cx="12" cy="5" r="1"></circle>
                        <circle cx="12" cy="19" r="1"></circle>
                    </svg>
                </button>
                <div class="book-card-dropdown">
                    <button class="dropdown-item edit-book-card-btn">
                        <span class="dropdown-icon">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                            </svg>
                        </span>
                        ${currentLang === 'en' ? 'Edit' : '수정'}
                    </button>
                    <button class="dropdown-item archive-book-card-btn" style="color: #ff4d4d;">
                        <span class="dropdown-icon">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="21 8 21 21 3 21 3 8"></polyline>
                                <rect x="1" y="3" width="22" height="5"></rect>
                                <line x1="10" y1="12" x2="14" y2="12"></line>
                            </svg>
                        </span>
                        ${currentLang === 'en' ? 'Archive' : '보관'}
                    </button>
                </div>
            </div>`;

        const visibilityIconHtml = proj.id === "monote-manual-guide"
            ? ""
            : (proj.isPrivate 
                ? `<div class="book-visibility-icon private" title="비공개 (로컬 저장)">🔒</div>`
                : "");

        const totalCharCount = (proj.chapters || []).reduce((sum, ch) => sum + (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0), 0);
        const dateObj = new Date(proj.updatedAt || proj.createdAt || Date.now());
        const formattedDate = `${dateObj.getFullYear()}.${String(dateObj.getMonth() + 1).padStart(2, '0')}.${String(dateObj.getDate()).padStart(2, '0')}`;

        let coverStyle = '';
        let coverClass = `cover-${coverColor}`;
        let textColorStyle = '';
        
        if (coverColor.startsWith('#')) {
            coverStyle = `background-color: ${coverColor};`;
            coverClass = ''; // Preset class not applied for hex colors
            const contrastColor = getContrastColor(coverColor);
            textColorStyle = `color: ${contrastColor} !important;`;
        }

        bookCard.innerHTML = `
            ${menuBtnHtml}
            <div class="book-cover ${coverClass}" style="${coverStyle}">
                ${visibilityIconHtml}
                <div class="book-cover-title" style="z-index: 2; ${textColorStyle}">${proj.title || (currentLang === 'en' ? 'Untitled' : '제목 없음')}</div>
                <div class="book-cover-footer-group" style="z-index: 2;">
                    <div class="book-cover-charcount" style="z-index: 2; ${textColorStyle}">${totalCharCount.toLocaleString()}${currentLang === 'en' ? ' chars' : '자'}</div>
                    <div class="book-cover-author" style="z-index: 2; ${textColorStyle}">${authorName}</div>
                </div>
            </div>
            <div class="book-card-title-under">${proj.title || (currentLang === 'en' ? 'Untitled' : '제목 없음')}</div>
            <div class="book-card-date-under" style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.15rem; font-weight: 300;">${currentLang === 'en' ? 'Last Edit' : '마지막 집필'}: ${formattedDate}</div>
        `;
        
        let isDragging = false;

        // Open project or menu dropdown on click
        bookCard.addEventListener('click', (e) => {
            if (isDragging) return;
            
            // Handle menu trigger click
            const menuTrigger = e.target.closest('.book-menu-trigger');
            if (menuTrigger) {
                e.stopPropagation();
                const dropdown = bookCard.querySelector('.book-card-dropdown');
                if (dropdown) {
                    // Close all other open card dropdowns first
                    document.querySelectorAll('.book-card-dropdown.show').forEach(d => {
                        if (d !== dropdown) d.classList.remove('show');
                    });
                    dropdown.classList.toggle('show');
                }
                return;
            }

            // Handle edit button click inside dropdown
            const editBtn = e.target.closest('.edit-book-card-btn');
            if (editBtn) {
                e.stopPropagation();
                const dropdown = bookCard.querySelector('.book-card-dropdown');
                if (dropdown) dropdown.classList.remove('show');
                showEditBookDialogForProject(proj.id);
                return;
            }

            // Handle archive button click inside dropdown
            const archiveBtn = e.target.closest('.archive-book-card-btn');
            if (archiveBtn) {
                e.stopPropagation();
                const dropdown = bookCard.querySelector('.book-card-dropdown');
                if (dropdown) dropdown.classList.remove('show');
                const confirmMsg = currentLang === 'en'
                    ? `Are you sure you want to archive "${proj.title || 'Untitled'}"?`
                    : `"${proj.title || '제목 없음'}" 작품을 보관함으로 이동하시겠습니까?`;
                if (confirm(confirmMsg)) {
                    archiveProject(proj.id);
                }
                return;
            }

            // Close dropdown if clicking elsewhere inside bookCard
            const dropdown = bookCard.querySelector('.book-card-dropdown');
            if (dropdown && dropdown.classList.contains('show')) {
                dropdown.classList.remove('show');
                return;
            }

            openProject(proj.id);
        });

        // Desktop Drag & Drop Events
        bookCard.addEventListener('dragstart', (e) => {
            isDragging = true;
            bookCard.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', proj.id);
        });

        bookCard.addEventListener('dragend', (e) => {
            bookCard.classList.remove('dragging');
            saveAndRefreshBooksOrder();
            setTimeout(() => {
                isDragging = false;
            }, 100);
        });

        bookCard.addEventListener('dragover', (e) => {
            e.preventDefault();
            const draggingCard = document.querySelector('.book-card.dragging');
            if (!draggingCard || draggingCard === bookCard) return;

            const rect = bookCard.getBoundingClientRect();
            // Determine drop placement based on center coordinates of target
            const isAfter = (e.clientX - rect.left) / (rect.right - rect.left) > 0.5 || 
                            (e.clientY - rect.top) / (rect.bottom - rect.top) > 0.5;

            booksGrid.insertBefore(draggingCard, isAfter ? bookCard.nextSibling : bookCard);
        });

        // Mobile Touch Drag & Drop Events
        let touchStartCard = null;
        let dragStartX = 0;
        let dragStartY = 0;
        let hasMovedThreshold = false;
        let touchTimeout = null;
        let isLongPress = false;

        bookCard.addEventListener('touchstart', (e) => {
            touchStartCard = bookCard;
            dragStartX = e.touches[0].clientX;
            dragStartY = e.touches[0].clientY;
            hasMovedThreshold = false;
            isDragging = false;
            isLongPress = false;

            window.getSelection().removeAllRanges();

            if (touchTimeout) clearTimeout(touchTimeout);
            touchTimeout = setTimeout(() => {
                isLongPress = true;
                isDragging = true;
                bookCard.classList.add('dragging');
                if (navigator.vibrate) {
                    navigator.vibrate(40);
                }
            }, 500);
        }, { passive: true });

        bookCard.addEventListener('touchmove', (e) => {
            if (!touchStartCard) return;

            const touch = e.touches[0];
            const deltaX = touch.clientX - dragStartX;
            const deltaY = touch.clientY - dragStartY;
            const distance = Math.sqrt(deltaX * deltaX + deltaY * deltaY);

            if (distance > 8) {
                hasMovedThreshold = true;
                if (!isLongPress && touchTimeout) {
                    clearTimeout(touchTimeout);
                    touchTimeout = null;
                }
            }

            if (isLongPress && isDragging) {
                if (e.cancelable) e.preventDefault();
                window.getSelection().removeAllRanges();

                const elementUnder = document.elementFromPoint(touch.clientX, touch.clientY);
                if (elementUnder) {
                    const targetCard = elementUnder.closest('.book-card');
                    if (targetCard && targetCard !== bookCard) {
                        if (targetCard === addCard) {
                            booksGrid.insertBefore(bookCard, addCard.nextSibling);
                        } else {
                            const rect = targetCard.getBoundingClientRect();
                            const isAfter = (touch.clientX - rect.left) / (rect.right - rect.left) > 0.5 || 
                                            (touch.clientY - rect.top) / (rect.bottom - rect.top) > 0.5;
                            booksGrid.insertBefore(bookCard, isAfter ? targetCard.nextSibling : targetCard);
                        }
                    }
                }
            }
        }, { passive: false });

        bookCard.addEventListener('touchend', (e) => {
            if (touchTimeout) {
                clearTimeout(touchTimeout);
                touchTimeout = null;
            }

            if (!touchStartCard) return;

            bookCard.classList.remove('dragging');
            touchStartCard = null;

            if (isLongPress && isDragging) {
                e.preventDefault();
                saveAndRefreshBooksOrder();
                setTimeout(() => {
                    isDragging = false;
                    isLongPress = false;
                }, 100);
            }
        });

        bookCard.addEventListener('touchcancel', () => {
            if (touchTimeout) {
                clearTimeout(touchTimeout);
                touchTimeout = null;
            }
            bookCard.classList.remove('dragging');
            touchStartCard = null;
            isDragging = false;
            isLongPress = false;
        });
        
        booksGrid.appendChild(bookCard);
    });
}

// Save order of books — persists to each project's sortOrder field and syncs to cloud
function saveAndRefreshBooksOrder() {
    const booksGrid = document.getElementById('books-grid');
    if (!booksGrid) return;

    const newProjectsOrder = [];
    const seenIds = new Set();
    const renderedCards = booksGrid.querySelectorAll('.book-card');
    renderedCards.forEach(cardEl => {
        const id = cardEl.dataset.id;
        if (id && !seenIds.has(id)) {
            const proj = projects.find(p => p.id === id);
            if (proj) {
                newProjectsOrder.push(proj);
                seenIds.add(id);
            }
        }
    });

    projects = newProjectsOrder;

    // Assign sortOrder index to each project
    projects.forEach((proj, idx) => {
        proj.sortOrder = idx;
    });

    storage.setItem('monote-projects', JSON.stringify(projects));

    // Save order IDs list locally
    const orderList = projects.map(p => p.id);
    storage.setItem('monote-books-order', JSON.stringify(orderList));

    // Sync sortOrder to cloud for all reordered projects
    if (supabaseClient && currentUser) {
        projects.forEach(proj => {
            if (!proj.isPrivate && proj.id !== 'monote-manual-guide') {
                saveProjectToCloud(proj).catch(console.error);
            }
        });
    }
}

// Sort projects globally using custom order list
function sortProjectsByOrder() {
    // Primary: sort by sortOrder field (synced to cloud across devices)
    const hasSortOrder = projects.some(p => typeof p.sortOrder === 'number');
    if (hasSortOrder) {
        projects.sort((a, b) => {
            const oA = typeof a.sortOrder === 'number' ? a.sortOrder : 9999;
            const oB = typeof b.sortOrder === 'number' ? b.sortOrder : 9999;
            return oA - oB;
        });
        return;
    }

    // Fallback: sort by localStorage order list (local-only devices)
    const orderList = JSON.parse(storage.getItem('monote-books-order') || '[]');
    if (orderList.length > 0) {
        projects.sort((a, b) => {
            const idxA = orderList.indexOf(a.id);
            const idxB = orderList.indexOf(b.id);
            if (idxA === -1 && idxB === -1) return 0;
            if (idxA === -1) return 1;
            if (idxB === -1) return -1;
            return idxA - idxB;
        });
    }
}

// Helper to determine contrast text color (light vs dark) based on hex brightness
function getContrastColor(hexColor) {
    if (!hexColor || !hexColor.startsWith('#')) return '#f4f4f0'; // Default light color for presets
    const r = parseInt(hexColor.slice(1, 3), 16);
    const g = parseInt(hexColor.slice(3, 5), 16);
    const b = parseInt(hexColor.slice(5, 7), 16);
    const brightness = (r * 299 + g * 587 + b * 114) / 1000;
    return brightness > 128 ? '#2b2b2a' : '#f4f4f0'; // Dark text on light color, light text on dark color
}

// Map of dialog states
const dialogStates = {
    'new-book': { color: 'charcoal' },
    'edit-book': { color: 'charcoal' }
};

function updateDialogPreview(prefix) {
    const state = dialogStates[prefix];
    const previewCover = document.getElementById(`${prefix}-preview-cover`);
    const previewTitle = document.getElementById(`${prefix}-preview-title`);
    const previewAuthor = document.getElementById(`${prefix}-preview-author`);
    const titleInput = document.getElementById(`${prefix}-title`);
    
    if (!previewCover) return;
    
    // Update title and author
    const defaultTitle = prefix === 'new-book' 
        ? (currentLang === 'en' ? 'New Book' : '새 작품')
        : (currentLang === 'en' ? 'Untitled' : '제목 없음');
    previewTitle.textContent = titleInput.value.trim() || defaultTitle;
    previewAuthor.textContent = currentUser?.user_metadata?.pen_name || 'Monote';
    
    // Reset styles
    previewCover.className = 'book-cover';
    previewCover.style.backgroundColor = '';
    previewCover.style.color = '';
    previewTitle.style.color = '';
    previewAuthor.style.color = '';
    
    const elementsToStyle = [previewTitle, previewAuthor, previewCover.querySelector('.book-cover-charcount')];
    
    if (state.color.startsWith('#')) {
        previewCover.style.backgroundColor = state.color;
        const contrastColor = getContrastColor(state.color);
        previewCover.style.color = contrastColor;
        elementsToStyle.forEach(el => {
            if (el) el.style.color = contrastColor;
        });
    } else {
        previewCover.classList.add(`cover-${state.color}`);
    }
}

function initBookDialogController(prefix) {
    const titleInput = document.getElementById(`${prefix}-title`);
    
    // Title Input Event
    if (titleInput) {
        titleInput.addEventListener('input', () => {
            updateDialogPreview(prefix);
        });
    }
    
    // Color radios event listeners
    const colorRadios = document.querySelectorAll(`input[name="${prefix === 'new-book' ? 'cover-color' : 'edit-cover-color'}"]`);
    colorRadios.forEach(radio => {
        const label = radio.closest('.color-option');
        if (label) {
            radio.addEventListener('change', (e) => {
                // Update active class
                document.querySelectorAll(`#${prefix}-dialog .cover-color-picker .color-option`).forEach(opt => {
                    opt.classList.remove('active');
                });
                label.classList.add('active');
                
                dialogStates[prefix].color = e.target.value;
                updateDialogPreview(prefix);
            });
        }
    });
}

// Dialog elements references helper
const newBookDialog = document.getElementById('new-book-dialog');
const newBookTitleInput = document.getElementById('new-book-title');
const editBookDialog = document.getElementById('edit-book-dialog');
const editBookTitleInput = document.getElementById('edit-book-title');

function showNewBookDialog() {
    newBookTitleInput.value = '';
    
    dialogStates['new-book'].color = 'charcoal';
    
    // Reset color option active class
    document.querySelectorAll('#new-book-dialog .cover-color-picker .color-option').forEach(opt => {
        opt.classList.remove('active');
    });
    const charcoalOpt = document.querySelector('#new-book-dialog .cover-color-picker .color-option.charcoal');
    if (charcoalOpt) charcoalOpt.classList.add('active');

    const defaultRadio = document.querySelector('#new-book-dialog input[name="cover-color"][value="charcoal"]');
    if (defaultRadio) defaultRadio.checked = true;

    const defaultVisibilityRadio = document.querySelector('#new-book-dialog input[name="book-visibility"][value="public"]');
    if (defaultVisibilityRadio) defaultVisibilityRadio.checked = true;

    updateDialogPreview('new-book');

    newBookDialog.style.display = 'flex';
    setTimeout(() => {
        newBookTitleInput.focus();
    }, 100);
}

// Hide dialog
function hideNewBookDialog() {
    newBookDialog.style.display = 'none';
}

// Create new project
async function createNewProject() {
    const title = newBookTitleInput.value.trim();
    if (!title) {
        alert("작품 제목을 입력해 주세요.");
        newBookTitleInput.focus();
        return;
    }
    
    const state = dialogStates['new-book'];
    const coverColor = state.color;
    
    const visibilityRadio = document.querySelector('input[name="book-visibility"]:checked');
    const isPrivate = visibilityRadio ? (visibilityRadio.value === 'private') : false;
    
    const newProj = {
        id: Date.now().toString(),
        title: title,
        synopsis: '',
        ideas: '',
        chapters: [],
        coverColor: coverColor,
        isPrivate: isPrivate,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    if (currentUser) {
        newProj.user_id = currentUser.id;
    }
    
    projects.push(newProj);
    storage.setItem('monote-projects', JSON.stringify(projects));
    hideNewBookDialog();
    renderBookshelf();
    
    // Open immediately
    openProject(newProj.id);

    // Sync to Supabase
    if (supabaseClient && currentUser) {
        updateSyncStatus('syncing', '동기화 중...');
        try {
            await saveProjectToCloud(newProj);
            updateSyncStatus('success', '동기화 완료');
        } catch (err) {
            console.error('Failed to sync new project to cloud:', err);
            updateSyncStatus('error', '동기화 실패');
        }
    }
}

// Open selected project
function openProject(projectId) {
    flushPendingSave();
    const proj = projects.find(p => p.id === projectId);
    if (!proj) return;
    
    activeProjectId = projectId;
    storage.setItem('monote-active-project-id', projectId);
    project = JSON.parse(JSON.stringify(proj)); // Deep copy to edit
    activeChapterId = null;
    storage.removeItem('monote-active-chapter-id');
    
    
    
    // Render and switch to Overview
    renderOverview();
    showOverviewScreen();
}

// Delete project
async function deleteProject(projectId) {
    const proj = projects.find(p => p.id === projectId);
    if (proj && !proj.isPrivate && proj.id !== "monote-manual-guide") {
        const totalChars = (proj.chapters || []).reduce((sum, ch) => sum + (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0), 0);
        adjustDailyStats(-totalChars);
    }
    projects = projects.filter(p => p.id !== projectId);
    storage.setItem('monote-projects', JSON.stringify(projects));
    
    if (activeProjectId === projectId) {
        activeProjectId = null;
        project = null;
        
        showBookshelfScreen();
    } else {
        renderBookshelf();
    }

    // Delete from Supabase
    if (supabaseClient && currentUser) {
        updateSyncStatus('syncing', '동기화 중...');
        try {
            const { error } = await supabaseClient
                .from('open_projects')
                .delete()
                .eq('id', projectId)
                .eq('user_id', currentUser.id);
            if (error) throw error;
            updateSyncStatus('success', '동기화 완료');
            saveProfileToCloud(currentUser).catch(console.error);
        } catch (err) {
            console.error('Failed to delete project from cloud:', err);
            updateSyncStatus('error', '동기화 실패');
        }
    }
}

async function archiveProject(projectId) {
    const proj = projects.find(p => p.id === projectId);
    if (!proj) return;

    proj.isArchived = true;
    proj.updatedAt = new Date().toISOString();
    
    storage.setItem('monote-projects', JSON.stringify(projects));

    if (activeProjectId === projectId) {
        activeProjectId = null;
        project = null;
        showBookshelfScreen();
    } else {
        renderBookshelf();
    }

    // Sync to Supabase
    if (supabaseClient && currentUser) {
        updateSyncStatus('syncing', '동기화 중...');
        try {
            await saveProjectToCloud(proj);
            updateSyncStatus('success', '동기화 완료');
        } catch (err) {
            console.error('Failed to sync archived status to cloud:', err);
            updateSyncStatus('error', '동기화 실패');
        }
    }
}

async function restoreProject(projectId) {
    const proj = projects.find(p => p.id === projectId);
    if (!proj) return;

    proj.isArchived = false;
    proj.updatedAt = new Date().toISOString();
    
    storage.setItem('monote-projects', JSON.stringify(projects));
    
    renderBookshelf();
    renderArchiveList();

    // Sync to Supabase
    if (supabaseClient && currentUser) {
        updateSyncStatus('syncing', '동기화 중...');
        try {
            await saveProjectToCloud(proj);
            updateSyncStatus('success', '동기화 완료');
        } catch (err) {
            console.error('Failed to sync restored status to cloud:', err);
            updateSyncStatus('error', '동기화 실패');
        }
    }
}

function showArchiveDialog() {
    const dialog = document.getElementById('archive-dialog');
    if (dialog) {
        renderArchiveList();
        dialog.style.display = 'flex';
    }
}

function hideArchiveDialog() {
    const dialog = document.getElementById('archive-dialog');
    if (dialog) {
        dialog.style.display = 'none';
    }
}

function renderArchiveList() {
    const container = document.getElementById('archive-list-container');
    if (!container) return;

    container.innerHTML = '';
    const archivedProjects = projects.filter(p => p.isArchived);

    if (archivedProjects.length === 0) {
        container.innerHTML = `<div class="empty-archive-msg">${currentLang === 'en' ? 'No archived books.' : '보관된 작품이 없습니다.'}</div>`;
        return;
    }

    archivedProjects.forEach(proj => {
        const item = document.createElement('div');
        item.className = 'archive-item';
        
        const title = proj.title || (currentLang === 'en' ? 'Untitled' : '제목 없음');
        
        item.innerHTML = `
            <div class="archive-item-title" title="${title}">${title}</div>
            <div style="display: flex; gap: 0.5rem; flex-shrink: 0;">
                <button class="btn-flat btn-sm restore-btn" style="font-size: 0.75rem; padding: 0.2rem 0.5rem;">${currentLang === 'en' ? 'Restore' : '되살리기'}</button>
                <button class="btn-flat btn-sm btn-danger delete-permanent-btn" style="font-size: 0.75rem; padding: 0.2rem 0.5rem;">${currentLang === 'en' ? 'Delete Permanently' : '영구 삭제'}</button>
            </div>
        `;

        item.querySelector('.restore-btn').addEventListener('click', () => {
            restoreProject(proj.id);
        });

        item.querySelector('.delete-permanent-btn').addEventListener('click', () => {
            const confirmMsg = currentLang === 'en'
                ? `Are you sure you want to permanently delete "${title}"?\nThis action cannot be undone.`
                : `"${title}" 작품을 영구 삭제하시겠습니까?\n모든 원고가 사라지며 되돌릴 수 없습니다.`;
            if (confirm(confirmMsg)) {
                deleteProject(proj.id);
                // Refresh list
                setTimeout(renderArchiveList, 100);
            }
        });

        container.appendChild(item);
    });
}

// Export Chapter to text file
function exportChapter(chapterId) {
    const chapter = project.chapters.find(c => c.id === chapterId);
    if (!chapter) return;
    
    const titleText = chapter.title || '제목 없음';
    const subtitleText = chapter.subtitle ? chapter.subtitle.trim() : '';
    const headerText = subtitleText ? `${titleText}\n${subtitleText}` : titleText;
    const fileContent = `${headerText}\n\n${chapter.content || ''}`;
    const blob = new Blob([fileContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    
    const link = document.createElement('a');
    link.href = url;
    const safeFilename = subtitleText ? `${titleText} - ${subtitleText}` : titleText;
    link.download = `${safeFilename || 'untitled-chapter'}.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

// Delete Chapter
function deleteChapter(chapterId) {
    const isPublic = project && !project.isPrivate && project.id !== "monote-manual-guide";
    if (isPublic) {
        const ch = project.chapters.find(c => c.id === chapterId);
        if (ch) {
            const charCount = (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0);
            adjustDailyStats(-charCount);
        }
    }
    project.chapters = project.chapters.filter(c => c.id !== chapterId);
    triggerSave();
    showOverviewScreen();
}

// Export entire project or all projects to JSON backup file
function exportProject() {
    const isSingleProject = project !== null;
    const filename = isSingleProject 
        ? `${project.title || 'monote-backup'}-${new Date().toISOString().slice(0,10)}.json`
        : `monote-all-projects-${new Date().toISOString().slice(0,10)}.json`;
        
    const dataToExport = isSingleProject ? project : projects;
    const jsonStr = JSON.stringify(dataToExport, null, 4);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

// Export entire project to single TXT file (all chapters compiled)
function exportProjectTxt() {
    if (!project || !project.chapters || project.chapters.length === 0) {
        alert("내보낼 챕터가 없습니다.");
        return;
    }
    
    let fullText = '';
    
    // Add Project Title & Synopsis at the top
    fullText += `${project.title || '제목 없음'}\n\n`;
    if (project.synopsis) {
        fullText += `시놉시스:\n${project.synopsis}\n\n`;
    }
    fullText += `\n`;
    
    // Iterate through chapters in order
    project.chapters.forEach((chapter) => {
        const prefix = getChapterPrefix(chapter.id);
        const titleText = chapter.title || '제목 없음';
        const subtitleText = chapter.subtitle ? chapter.subtitle.trim() : '';
        const chapterHeader = subtitleText ? `${prefix} ${titleText} : ${subtitleText}` : `${prefix} ${titleText}`;
        
        // Add chapter header without decorators
        fullText += `${chapterHeader}\n\n`;
        fullText += `${chapter.content || ''}\n\n\n`;
    });
    
    const filename = `${project.title || 'untitled-story'}-${new Date().toISOString().slice(0,10)}.txt`;
    const blob = new Blob([fullText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

// Import project or all projects from JSON backup file
function importProject(file) {
    const reader = new FileReader();
    reader.onload = function(e) {
        try {
            const importedData = JSON.parse(e.target.result);
            if (Array.isArray(importedData)) {
                // It's all projects backup
                if (confirm("모든 작품 백업 파일을 불러오시겠습니까? 현재 책장의 모든 작품이 백업 파일의 내용으로 대체됩니다. (기존 작품은 덮어써집니다)")) {
                    projects = importedData;
                    storage.setItem('monote-projects', JSON.stringify(projects));
                    renderBookshelf();
                    
                    // Sync all to Supabase if client is initialized
                    if (supabaseClient) {
                        updateSyncStatus('syncing', '동기화 중...');
                        (async () => {
                            try {
                                for (const proj of projects) {
                                    await saveProjectToCloud(proj);
                                }
                                updateSyncStatus('success', '동기화 완료');
                            } catch (err) {
                                console.error('Failed to sync imported projects to cloud:', err);
                                updateSyncStatus('error', '동기화 실패');
                            }
                        })();
                    }
                    alert("성공적으로 모든 작품 데이터를 불러왔습니다.");
                }
            } else if (importedData && typeof importedData === 'object' && ('title' in importedData || 'chapters' in importedData)) {
                // It's a single project backup
                if (confirm("작품 백업 파일을 책장에 추가하시겠습니까?")) {
                    const idx = projects.findIndex(p => p.id === importedData.id);
                    if (idx !== -1) {
                        if (confirm(`"${importedData.title || '제목 없음'}" 작품이 이미 책장에 존재합니다. 덮어쓰시겠습니까?`)) {
                            projects[idx] = importedData;
                        }
                    } else {
                        projects.push(importedData);
                    }
                    storage.setItem('monote-projects', JSON.stringify(projects));
                    renderBookshelf();
                    if (supabaseClient) {
                        saveProjectToCloud(importedData).catch(console.error);
                    }
                    alert("성공적으로 작품을 불러왔습니다.");
                }
            } else {
                alert("올바른 Monote 백업 파일(.json)이 아닙니다.");
            }
        } catch (err) {
            console.error("Failed to parse imported file:", err);
            alert("파일 읽기에 실패했습니다. 올바른 형식의 백업 파일인지 확인해 주세요.");
        }
        // Reset input file value
        importProjectFile.value = '';
    };
    reader.readAsText(file);
}

// Copy content to clipboard and open external spellchecker (Daum Grammar Checker)
function runSpellCheck(text) {
    if (!text.trim()) {
        alert("검사할 본문 내용이 없습니다.");
        return;
    }
    
    navigator.clipboard.writeText(text).then(() => {
        alert("본문 내용이 클립보드에 복사되었습니다!\n\n확인 버튼을 누르면 맞춤법 검사기 페이지로 이동합니다. 입력창에 붙여넣기(Ctrl + V)하여 검사해 보세요.");
        window.open('https://dic.daum.net/grammar_checker.do', '_blank');
    }).catch(err => {
        console.error("Failed to copy text: ", err);
        // Fallback if clipboard API fails
        alert("맞춤법 검사기 페이지로 이동합니다. 본문을 직접 복사(Ctrl + C)하여 검사기 창에 붙여넣기(Ctrl + V) 하세요.");
        window.open('https://dic.daum.net/grammar_checker.do', '_blank');
    });
}

// Restore state from localStorage on page load/refresh
function restoreActiveState() {
    const savedScreen = storage.getItem('monote-active-screen');
    const savedProjectId = storage.getItem('monote-active-project-id');
    const savedChapterId = storage.getItem('monote-active-chapter-id');
    
    if (savedScreen === 'community') {
        bookshelfScreen.classList.remove('active');
        overviewScreen.classList.remove('active');
        writingScreen.classList.remove('active');
        
        bookshelfScreen.style.display = 'none';
        overviewScreen.style.display = 'none';
        writingScreen.style.display = 'none';
        
        if (communityScreen) {
            communityScreen.style.display = 'block';
            communityScreen.classList.add('active');
            switchCommunityTab('ranking');
        }
        
        if (importProjectTrigger) importProjectTrigger.style.display = 'none';
        if (exportProjectBtn) exportProjectBtn.style.display = 'none';
        if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = 'none';
        return;
    }
    
    if (savedProjectId) {
        const proj = projects.find(p => p.id === savedProjectId);
        if (proj) {
            activeProjectId = savedProjectId;
            project = JSON.parse(JSON.stringify(proj));
            
            renderOverview();
            
            if (savedChapterId) {
                const chapter = project.chapters.find(c => c.id === savedChapterId);
                if (chapter) {
                    activeChapterId = savedChapterId;
                    
                    // Directly load values
                    const editorProjectTitle = document.getElementById('editor-sidebar-project-title');
                    if (editorProjectTitle) {
                        editorProjectTitle.textContent = project.title || (currentLang === 'en' ? 'Untitled' : '제목 없음');
                    }
                    chapterNumberBadge.textContent = getChapterPrefix(savedChapterId);
                    chapterTitleInput.value = chapter.title || '';
                    if (chapterSubtitleInput) chapterSubtitleInput.value = chapter.subtitle || '';
                    chapterContentTextarea.value = chapter.content || '';
                    updateEditorCounts(chapter.content || '');
                    
                    // Instant screen switch (avoiding sliding animation flicker on refresh)
                    overviewScreen.style.display = 'none';
                    bookshelfScreen.style.display = 'none';
                    writingScreen.style.display = 'block';
                    writingScreen.classList.add('active');
                    setWritingViewport(true);
                    
                    // Adjust title height
                    adjustTitleHeight();
                    
                    // Move chapters-panel to editor sidebar
                    const chaptersPanel = document.getElementById('chapters-panel');
                    const editorSidebar = document.getElementById('editor-sidebar');
                    if (chaptersPanel && editorSidebar) {
                        editorSidebar.appendChild(chaptersPanel);
                    }
                    
                    // Set menu actions
                    if (importProjectTrigger) importProjectTrigger.style.display = 'none';
                    if (exportProjectBtn) exportProjectBtn.style.display = 'none';
                    if (exportProjectTxtBtn) exportProjectTxtBtn.style.display = '';
                } else {
                    showOverviewScreen();
                }
            } else {
                showOverviewScreen();
            }
        }
    }
}

// Google Auth State Management
async function checkAuthState() {
    if (!supabaseClient) return;

    // Never call Supabase APIs inside its auth lock, including indirectly via UI.
    supabaseClient.auth.onAuthStateChange((event, session) => {
        setTimeout(() => {
            const user = session ? session.user : null;
            updateAuthUI(user);
            if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') {
                loadProjects().catch(err => console.error('Auth project reload failed:', err));
            }
        }, 0);
    });
    try {
        // Get initial session
        const { data: { session }, error } = await authWithTimeout(supabaseClient.auth.getSession());
        if (error) throw error;
        
        updateAuthUI(session ? session.user : null);
        showOAuthReturnError();
    } catch (err) {
        console.error('Error checking auth state:', err);
        showAuthError(err);
    }
}

function authWithTimeout(promise) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('auth_timeout')), 15000);
        promise.then(value => { clearTimeout(timer); resolve(value); }, err => { clearTimeout(timer); reject(err); });
    });
}

function showAuthError(err) {
    const reason = String((err && (err.code || err.message)) || err || '');
    const en = currentLang === 'en';
    let message;
    if (/disallowed_useragent|unsupported.*browser|insecure.*browser/i.test(reason)) {
        message = en ? 'Google does not allow sign-in in this browser. Open monote in an updated Chrome or another supported browser on this device. Signing in on another device does not sign this browser in.' : 'Google이 이 브라우저의 로그인을 허용하지 않습니다. 이 기기의 최신 Chrome 등 지원 브라우저에서 monote를 열어 주세요. 다른 기기에서 로그인해도 돌핀에 로그인 상태가 전달되지는 않습니다.';
    } else if (/access_denied|cancel/i.test(reason)) {
        message = en ? 'Google sign-in was cancelled or permission was denied. You can continue writing locally or try again.' : 'Google 로그인이 취소되었거나 권한이 허용되지 않았습니다. 로컬로 계속 집필하거나 다시 로그인해 주세요.';
    } else {
        message = en ? 'Could not connect to Google sign-in. Check your connection and reload. If this continues in Dolphin, use an updated supported browser. Local manuscripts are kept.' : 'Google 로그인에 연결하지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요. 돌핀에서 계속 실패하면 최신 지원 브라우저를 이용해 주세요. 로컬 원고는 유지됩니다.';
    }
    alert(message);
}

function showOAuthReturnError() {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const query = new URLSearchParams(window.location.search);
    const reason = hash.get('error_code') || query.get('error_code') || hash.get('error') || query.get('error');
    if (!reason) return;
    showAuthError({ code: reason });
    // Remove only error fields; never log OAuth tokens or raw return URLs.
    ['error', 'error_code', 'error_description'].forEach(key => { hash.delete(key); query.delete(key); });
    history.replaceState(history.state, '', window.location.pathname + (query.toString() ? '?' + query : '') + (hash.toString() ? '#' + hash : ''));
}

async function saveProfileToCloud(user) {
    if (!supabaseClient || !user) return;
    try {
        // Fetch the global user manual guide project to append our login record
        const { data, error } = await supabaseClient
            .from('open_projects')
            .select('*')
            .eq('id', 'monote-manual-guide')
            .single();

        if (!error && data) {
            let currentUsers = data.ideas || '';
            const userId = user.id;
            
            if (!currentUsers.includes(userId)) {
                const updatedUsers = currentUsers ? `${currentUsers},${userId}` : userId;
                
                // Update ideas field on the manual guide project
                await supabaseClient
                    .from('open_projects')
                    .update({ ideas: updatedUsers })
                    .eq('id', 'monote-manual-guide');
            }
        }

        // Upsert the user-profile-${user.id} project with writing statistics
        const penName = user.user_metadata?.pen_name || user.email?.split('@')[0] || (currentLang === 'en' ? "Anonymous Writer" : "익명의 작가");
        
        // Compute user stats
        const userDailyChars = getUserDailyWritingCount();
        const userWeeklyChars = getUserWeeklyWritingCount();
        const userStreak = getUserStreak();
        const userTotalCumulative = projects.reduce((total, proj) => {
            if (proj.id === "monote-manual-guide" || proj.id.startsWith("user-profile-")) return total;
            return total + (proj.chapters || []).reduce((sum, ch) => sum + (ch.title ? ch.title.length : 0) + (ch.subtitle ? ch.subtitle.length : 0) + (ch.content ? ch.content.length : 0), 0);
        }, 0);

        const stats = {
            daily: userDailyChars,
            weekly: userWeeklyChars,
            streak: userStreak,
            cumulative: userTotalCumulative
        };

        const profileId = `user-profile-${user.id}`;
        const { error: profileError } = await supabaseClient
            .from('open_projects')
            .upsert({
                id: profileId,
                title: penName,
                synopsis: JSON.stringify(stats),
                ideas: '',
                chapters: [],
                cover_color: 'charcoal:public',
                updated_at: new Date().toISOString(),
                created_at: new Date().toISOString(),
                user_id: user.id
            });
        
        if (profileError) {
            console.error("Failed to upsert profile project:", profileError);
        }
    } catch (e) {
        console.error("Failed to save profile via manual guide project:", e);
    }
}

function updateAuthUI(user) {
    currentUser = user;
    const authContainer = document.getElementById('auth-container');
    if (!authContainer) return;

    const logoutMenuItem = document.getElementById('logout-menu-item');
    const toggleManualItem = document.getElementById('toggle-manual-item');
    const editPennameItem = document.getElementById('edit-penname-item');
    const googleLoginMenuItem = document.getElementById('google-login-menu-item');

    if (user) {
        // Run check to prompt for pen name if not set
        checkPenName(user);
        
        // Sync profile to cloud database
        saveProfileToCloud(user);

        authContainer.innerHTML = '<span title="Google 계정 로그인됨" aria-label="Google 계정 로그인됨">G</span>';
        authContainer.style.display = '';

        if (googleLoginMenuItem) {
            googleLoginMenuItem.style.display = 'none';
            googleLoginMenuItem.onclick = null;
        }

        if (editPennameItem) {
            editPennameItem.style.display = 'flex';
            editPennameItem.onclick = () => {
                const currentPenName = user.user_metadata?.pen_name || '';
                const newPenName = prompt("작가 필명을 수정하시겠습니까?", currentPenName);
                if (newPenName === null) return; // Cancelled
                const trimmed = newPenName.trim();
                if (!trimmed) {
                    alert("사용할 필명을 입력해 주세요.");
                    return;
                }
                updateUserPenName(trimmed);
            };
        }

        if (toggleManualItem) {
            toggleManualItem.style.display = 'flex';
        }

        if (logoutMenuItem) {
            logoutMenuItem.style.display = 'flex';
            logoutMenuItem.onclick = (e) => {
                e.preventDefault();
                if (confirm("로그아웃 하시겠습니까?")) {
                    handleLogout();
                }
            };
        }
    } else {
        // User logged out
        authContainer.style.display = '';
        authContainer.innerHTML = `
            <button id="google-login-btn" class="google-login-btn" title="구글 로그인">
                <svg class="google-icon" viewBox="0 0 24 24" width="16" height="16">
                    <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
                    <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
                    <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/>
                    <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/>
                </svg>
            </button>
        `;

        if (googleLoginMenuItem) {
            googleLoginMenuItem.style.display = 'flex';
            googleLoginMenuItem.onclick = (e) => {
                e.preventDefault();
                handleGoogleLogin();
            };
        }

        if (editPennameItem) {
            editPennameItem.style.display = 'none';
            editPennameItem.onclick = null;
        }

        if (toggleManualItem) {
            toggleManualItem.style.display = 'none';
        }

        if (logoutMenuItem) {
            logoutMenuItem.style.display = 'none';
            logoutMenuItem.onclick = null;
        }

        const loginBtn = document.getElementById('google-login-btn');
        if (loginBtn) {
            loginBtn.addEventListener('click', handleGoogleLogin);
        }
    }
}

// Prompt user to enter their Pen name if not set in metadata
function checkPenName(user) {
    if (!user) return;
    const penName = user.user_metadata?.pen_name;
    if (!penName) {
        const dialog = document.getElementById('penname-dialog');
        const input = document.getElementById('new-penname');
        const confirmBtn = document.getElementById('confirm-penname');

        if (dialog && input && confirmBtn) {
            dialog.style.display = 'flex';
            input.value = '';
            input.focus();

            confirmBtn.onclick = async () => {
                const value = input.value.trim();
                if (!value) {
                    alert("사용할 필명을 입력해 주세요.");
                    return;
                }

                try {
                    confirmBtn.disabled = true;
                    confirmBtn.textContent = "설정 중...";

                    const { data, error } = await supabaseClient.auth.updateUser({
                        data: { pen_name: value }
                    });

                    if (error) throw error;

                    dialog.style.display = 'none';
                    updateAuthUI(data.user);
                    renderBookshelf(); // Refresh book covers with the new pen name
                } catch (err) {
                    console.error("Failed to update pen name:", err);
                    alert(`필명 등록에 실패했습니다: ${err.message || err}`);
                } finally {
                    confirmBtn.disabled = false;
                    confirmBtn.textContent = "설정 완료";
                }
            };
        }
    }
}

async function handleGoogleLogin() {
    if (!supabaseClient) {
        showAuthError(authInitializationError);
        return;
    }
    try {
        // Persist the last edits before leaving this tab for OAuth.
        flushPendingSave();
        const { error } = await authWithTimeout(supabaseClient.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: window.location.origin + window.location.pathname
            }
        }));
        if (error) throw error;
    } catch (err) {
        console.error("Login failed:", err);
        showAuthError(err);
    }
}

async function handleLogout() {
    flushPendingSave();
    if (!supabaseClient) return;
    try {
        // Try calling signOut. Even if it fails (e.g. 403 Forbidden due to session expiration), we proceed.
        const { error } = await supabaseClient.auth.signOut();
        if (error) {
            console.warn("Supabase auth.signOut returned an error (likely already expired/invalid session):", error);
        }
    } catch (err) {
        console.warn("Supabase auth.signOut exception occurred:", err);
    }

    // Always perform local logout cleanup
    try {
        // Filter out logged-in user's projects and keep only offline local projects (no user_id)
        const savedProjects = storage.getItem('monote-projects');
        let offlineProjects = [];
        if (savedProjects) {
            try {
                offlineProjects = JSON.parse(savedProjects).filter(p => !p.user_id || p.id === "monote-manual-guide");
            } catch (e) {
                console.error("Failed to parse projects during logout:", e);
            }
        }
        
        // Save only offline projects back to local storage
        storage.setItem('monote-projects', JSON.stringify(offlineProjects));
        storage.removeItem('monote-active-project-id');
        storage.removeItem('monote-active-chapter-id');
        
        projects = offlineProjects;
        activeProjectId = null;
        activeChapterId = null;
        project = null;
        
        // Ensure UI is updated to logged-out state
        updateAuthUI(null);
        
        showBookshelfScreen();
        renderBookshelf();
    } catch (err) {
        console.error("Local logout cleanup failed:", err);
    }
}

async function updateUserPenName(newVal) {
    if (!supabaseClient) return;
    try {
        updateSyncStatus('syncing', '필명 업데이트 중...');
        const { data, error } = await supabaseClient.auth.updateUser({
            data: { pen_name: newVal }
        });
        if (error) throw error;
        
        updateAuthUI(data.user);
        renderBookshelf(); // Refresh book covers with the new pen name
        updateSyncStatus('success', '필명 업데이트 완료');
        alert(`필명이 "${newVal}"(으)로 변경되었습니다.`);
    } catch (err) {
        console.error("Failed to update pen name:", err);
        alert(`필명 변경에 실패했습니다: ${err.message || err}`);
        updateSyncStatus('error', '업데이트 실패');
    }
}

function updateManualToggleUI() {
    const textSpan = document.getElementById('toggle-manual-text');
    if (textSpan) {
        if (currentLang === 'en') {
            textSpan.textContent = hideManual ? 'Show Guide' : 'Hide Guide';
        } else {
            textSpan.textContent = hideManual ? '설명서 보이기' : '설명서 숨기기';
        }
    }
}

function updateLanguageUI() {
    const langText = document.getElementById('lang-toggle-text');
    if (langText) {
        langText.textContent = currentLang === 'en' ? '한국어로 변경' : 'Switch to English';
    }

    const t = i18n[currentLang];

    // Menu
    const themeToggleText = document.getElementById('theme-toggle-text');
    if (themeToggleText) {
        themeToggleText.textContent = currentLang === 'en' ? 'Change Theme' : '테마 변경';
    }
    const themeToggle = document.getElementById('theme-toggle');
    if (themeToggle) {
        themeToggle.setAttribute('title', currentLang === 'en' ? 'Change Theme' : '테마 변경');
    }
    const langToggle = document.getElementById('lang-toggle');
    if (langToggle) {
        langToggle.setAttribute('title', currentLang === 'en' ? 'Change Language' : '언어 변경');
    }
    const decBtn = document.getElementById('font-size-dec');
    if (decBtn) {
        decBtn.setAttribute('title', currentLang === 'en' ? 'Decrease' : '작게');
    }
    const incBtn = document.getElementById('font-size-inc');
    if (incBtn) {
        incBtn.setAttribute('title', currentLang === 'en' ? 'Increase' : '크게');
    }
    const googleLogin = document.getElementById('google-login-menu-item');
    if (googleLogin) {
        googleLogin.setAttribute('title', currentLang === 'en' ? 'Sign In' : '구글 로그인');
        const childText = googleLogin.childNodes[googleLogin.childNodes.length - 1];
        if (childText && childText.nodeType === Node.TEXT_NODE) {
            childText.textContent = currentLang === 'en' ? ' Sign In' : ' 구글 로그인';
        }
    }
    const toggleManualItem = document.getElementById('toggle-manual-item');
    if (toggleManualItem) {
        toggleManualItem.setAttribute('title', currentLang === 'en' ? 'Show/Hide Guide' : '설명서 보이기/숨기기');
    }
    updateManualToggleUI();
    const importTrigger = document.getElementById('import-project-trigger');
    if (importTrigger) {
        importTrigger.setAttribute('title', currentLang === 'en' ? 'Import backup file' : '백업 파일 불러오기');
        const childText = importTrigger.childNodes[importTrigger.childNodes.length - 1];
        if (childText && childText.nodeType === Node.TEXT_NODE) {
            childText.textContent = currentLang === 'en' ? ' Import Backup (.json)' : ' 백업 불러오기 (.json)';
        }
    }
    const exportProject = document.getElementById('export-project');
    if (exportProject) {
        exportProject.setAttribute('title', currentLang === 'en' ? 'Download full backup (.json)' : '전체 백업 다운로드 (.json)');
        const childText = exportProject.childNodes[exportProject.childNodes.length - 1];
        if (childText && childText.nodeType === Node.TEXT_NODE) {
            childText.textContent = currentLang === 'en' ? ' Download Backup (.json)' : ' 백업 다운로드 (.json)';
        }
    }
    const exportProjectTxt = document.getElementById('export-project-txt');
    if (exportProjectTxt) {
        exportProjectTxt.setAttribute('title', currentLang === 'en' ? 'Download all manuscripts (.txt)' : '전체 원고 다운로드 (.txt)');
        const childText = exportProjectTxt.childNodes[exportProjectTxt.childNodes.length - 1];
        if (childText && childText.nodeType === Node.TEXT_NODE) {
            childText.textContent = currentLang === 'en' ? ' Download Manuscript (.txt)' : ' 전체 원고 다운로드 (.txt)';
        }
    }
    const communityMenuItem = document.getElementById('community-menu-item');
    if (communityMenuItem) {
        communityMenuItem.setAttribute('title', currentLang === 'en' ? 'Go to Community' : '커뮤니티 이동');
        const childText = communityMenuItem.childNodes[communityMenuItem.childNodes.length - 1];
        if (childText && childText.nodeType === Node.TEXT_NODE) {
            childText.textContent = currentLang === 'en' ? ' Community' : ' 커뮤니티';
        }
    }
    const editPenname = document.getElementById('edit-penname-item');
    if (editPenname) {
        editPenname.setAttribute('title', currentLang === 'en' ? 'Edit Pen Name' : '필명 수정');
        const childText = editPenname.childNodes[editPenname.childNodes.length - 1];
        if (childText && childText.nodeType === Node.TEXT_NODE) {
            childText.textContent = currentLang === 'en' ? ' Edit Pen Name' : ' 필명 수정';
        }
    }
    const logoutMenu = document.getElementById('logout-menu-item');
    if (logoutMenu) {
        logoutMenu.setAttribute('title', currentLang === 'en' ? 'Sign Out' : '로그아웃');
        const childText = logoutMenu.childNodes[logoutMenu.childNodes.length - 1];
        if (childText && childText.nodeType === Node.TEXT_NODE) {
            childText.textContent = currentLang === 'en' ? ' Sign Out' : ' 로그아웃';
        }
    }

    // Bookshelf Screen
    const bookshelfTitleEl = document.getElementById('bookshelf-title');
    if (bookshelfTitleEl) {
        const authorName = currentUser?.user_metadata?.pen_name || currentUser?.user_metadata?.full_name || currentUser?.email || '';
        if (authorName) {
            if (currentLang === 'en') {
                bookshelfTitleEl.innerHTML = `${authorName}'s Bookshelf`;
            } else {
                bookshelfTitleEl.innerHTML = `작가 ${authorName}<span class="bookshelf-title-sub">님의 책장</span>`;
            }
        } else {
            bookshelfTitleEl.textContent = t.bookshelfTitle;
        }
    }
    const bookshelfCommunityBtn = document.getElementById('bookshelf-community-btn');
    if (bookshelfCommunityBtn) {
        bookshelfCommunityBtn.setAttribute('title', t.bookshelfCommunityTitle);
        const textNode = Array.from(bookshelfCommunityBtn.childNodes).find(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0);
        if (textNode) textNode.textContent = ' ' + t.bookshelfCommunity;
    }

    const bookshelfArchiveBtn = document.getElementById('bookshelf-archive-btn');
    if (bookshelfArchiveBtn) {
        bookshelfArchiveBtn.setAttribute('title', currentLang === 'en' ? 'Open Archive' : '보관함 열기');
        const textNode = Array.from(bookshelfArchiveBtn.childNodes).find(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0);
        if (textNode) textNode.textContent = ' ' + t.bookshelfArchive;
    }

    const archiveDialogTitle = document.getElementById('archive-dialog-title');
    if (archiveDialogTitle) archiveDialogTitle.textContent = t.archiveDialogTitle;

    const closeArchiveBtn = document.getElementById('close-archive-btn');
    if (closeArchiveBtn) closeArchiveBtn.textContent = t.archiveClose;

    // Add Book Modal
    const addDialog = document.getElementById('new-book-dialog');
    if (addDialog) {
        const h3 = addDialog.querySelector('h3');
        if (h3) h3.textContent = t.newBookDialogTitle;
        const labels = addDialog.querySelectorAll('.dialog-field > label');
        if (labels[0]) labels[0].textContent = t.newBookTitleLabel;
        if (labels[1]) labels[1].textContent = t.newBookCoverColorLabel;
        if (labels[2]) labels[2].textContent = t.newBookVisibilityLabel;
        const titleInput = document.getElementById('new-book-title');
        if (titleInput) titleInput.setAttribute('placeholder', t.newBookTitlePlaceholder);
        const pubSpan = addDialog.querySelector('input[value="public"] ~ span');
        if (pubSpan) pubSpan.textContent = t.newBookVisPublic;
        const privSpan = addDialog.querySelector('input[value="private"] ~ span');
        if (privSpan) privSpan.textContent = t.newBookVisPrivate;
        const cancelBtn = document.getElementById('cancel-new-book');
        if (cancelBtn) cancelBtn.textContent = t.newBookCancel;
        const confirmBtn = document.getElementById('confirm-new-book');
        if (confirmBtn) confirmBtn.textContent = t.newBookConfirm;
    }

    // Edit Book Modal
    const editDialog = document.getElementById('edit-book-dialog');
    if (editDialog) {
        const h3 = editDialog.querySelector('h3');
        if (h3) h3.textContent = t.editBookDialogTitle;
        const labels = editDialog.querySelectorAll('.dialog-field > label');
        if (labels[0]) labels[0].textContent = t.newBookTitleLabel;
        if (labels[1]) labels[1].textContent = t.newBookCoverColorLabel;
        if (labels[2]) labels[2].textContent = t.newBookVisibilityLabel;
        const titleInput = document.getElementById('edit-book-title');
        if (titleInput) titleInput.setAttribute('placeholder', t.newBookTitlePlaceholder);
        const pubSpan = editDialog.querySelector('input[value="public"] ~ span');
        if (pubSpan) pubSpan.textContent = t.newBookVisPublic;
        const privSpan = editDialog.querySelector('input[value="private"] ~ span');
        if (privSpan) privSpan.textContent = t.newBookVisPrivate;
        const cancelBtn = document.getElementById('cancel-edit-book');
        if (cancelBtn) cancelBtn.textContent = t.newBookCancel;
        const confirmBtn = document.getElementById('confirm-edit-book');
        if (confirmBtn) confirmBtn.textContent = t.editBookConfirm;
    }

    // Pen Name Modal
    const pennameDialog = document.getElementById('penname-dialog');
    if (pennameDialog) {
        const h3 = pennameDialog.querySelector('h3');
        if (h3) h3.textContent = t.pennameDialogTitle;
        const desc = pennameDialog.querySelector('p');
        if (desc) desc.textContent = t.pennameDialogDesc;
        const label = pennameDialog.querySelector('.dialog-field label');
        if (label) label.textContent = t.pennameLabel;
        const input = document.getElementById('new-penname');
        if (input) input.setAttribute('placeholder', t.pennamePlaceholder);
        const confirmBtn = document.getElementById('confirm-penname');
        if (confirmBtn) confirmBtn.textContent = t.pennameConfirm;
    }

    // Preview Book Modal
    const previewBook = document.getElementById('preview-book-dialog');
    if (previewBook) {
        const closeBtn = document.getElementById('close-preview-book');
        if (closeBtn) closeBtn.textContent = t.previewBookClose;
        const h4s = previewBook.querySelectorAll('h4');
        if (h4s[0]) h4s[0].textContent = t.previewBookSynopsis;
        if (h4s[1]) h4s[1].textContent = t.previewBookChapters;
        const syn = document.getElementById('preview-book-synopsis');
        if (syn && (syn.textContent === '시놉시스가 없습니다.' || syn.textContent === 'No synopsis available.')) {
            syn.textContent = t.previewBookNoSynopsis;
        }
    }

    // Read Chapter Modal
    const previewChapter = document.getElementById('preview-chapter-dialog');
    if (previewChapter) {
        const closeBtn = document.getElementById('close-preview-chapter');
        if (closeBtn) closeBtn.textContent = t.previewChapterClose;
    }

    // Lounge Post Modal
    const postDialog = document.getElementById('new-post-dialog');
    if (postDialog) {
        const h3 = postDialog.querySelector('h3');
        if (h3) h3.textContent = t.newLoungePostTitle;
        const label = postDialog.querySelector('.dialog-field label');
        if (label) label.textContent = t.newLoungePostLabel;
        const textarea = document.getElementById('new-post-content');
        if (textarea) textarea.setAttribute('placeholder', t.newLoungePostPlaceholder);
        const cancelBtn = document.getElementById('cancel-new-post');
        if (cancelBtn) cancelBtn.textContent = t.newLoungePostCancel;
        const confirmBtn = document.getElementById('confirm-new-post');
        if (confirmBtn) confirmBtn.textContent = t.newLoungePostConfirm;
    }

    // Overview Screen
    const projectTitleLabel = document.querySelector('label[for="project-title"]');
    if (projectTitleLabel) projectTitleLabel.textContent = t.overviewTitleLabel;
    if (projectTitleInput) projectTitleInput.setAttribute('placeholder', t.overviewTitlePlaceholder);
    const editProjSettingsBtn = document.getElementById('edit-project-settings-btn');
    if (editProjSettingsBtn) {
        editProjSettingsBtn.textContent = t.overviewEditSettings;
        editProjSettingsBtn.setAttribute('title', t.overviewEditSettingsTitle);
    }
    const projectSynopsisLabel = document.querySelector('label[for="project-synopsis"]');
    if (projectSynopsisLabel) projectSynopsisLabel.textContent = t.overviewSynopsisLabel;
    if (projectSynopsisTextarea) projectSynopsisTextarea.setAttribute('placeholder', t.overviewSynopsisPlaceholder);
    const projectIdeasLabel = document.querySelector('label[for="project-ideas"]');
    if (projectIdeasLabel) projectIdeasLabel.textContent = t.overviewIdeasLabel;
    if (projectIdeasTextarea) projectIdeasTextarea.setAttribute('placeholder', t.overviewIdeasPlaceholder);
    const chaptersPanelTitle = document.querySelector('#chapters-panel .panel-title');
    if (chaptersPanelTitle) chaptersPanelTitle.textContent = t.overviewChaptersTitle;
    const addChapterBtn = document.getElementById('add-chapter-btn');
    if (addChapterBtn) {
        addChapterBtn.innerHTML = `<span class="plus-icon">+</span>${t.overviewAddChapter}`;
    }
    updateCollapseAllBtnState();

    const backToBookshelfBtn = document.getElementById('back-to-bookshelf');
    if (backToBookshelfBtn) {
        backToBookshelfBtn.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                stroke-linecap="round" stroke-linejoin="round" style="width: 14px; height: 14px;">
                <line x1="19" y1="12" x2="5" y2="12"></line>
                <polyline points="12 19 5 12 12 5"></polyline>
            </svg>
            <span>${t.overviewBackToBookshelf}</span>
        `;
    }

    // Writing Screen
    const backBtn = document.getElementById('back-to-overview');
    if (backBtn) {
        backBtn.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                stroke-linecap="round" stroke-linejoin="round" class="arrow-icon">
                <line x1="19" y1="12" x2="5" y2="12"></line>
                <polyline points="12 19 5 12 12 5"></polyline>
            </svg>
            ${t.editorBack}
        `;
    }
    const copyBtn = document.getElementById('copy-chapter-btn');
    if (copyBtn) {
        copyBtn.setAttribute('title', t.editorCopyTitle);
        copyBtn.querySelector('span').textContent = t.editorCopy.trim();
    }
    const spellBtn = document.getElementById('spell-check-btn');
    if (spellBtn) {
        spellBtn.textContent = t.editorSpell;
        spellBtn.setAttribute('title', t.editorSpellTitle);
    }
    const exportBtn = document.getElementById('export-chapter');
    if (exportBtn) {
        exportBtn.textContent = t.editorExport;
        exportBtn.setAttribute('title', t.editorExportTitle);
    }
    const deleteBtn = document.getElementById('delete-chapter');
    if (deleteBtn) {
        deleteBtn.textContent = t.editorDelete;
        deleteBtn.setAttribute('title', t.editorDeleteTitle);
    }
    if (chapterTitleInput) chapterTitleInput.setAttribute('placeholder', t.editorTitlePlaceholder);
    if (chapterSubtitleInput) chapterSubtitleInput.setAttribute('placeholder', t.editorSubtitlePlaceholder);
    if (chapterContentTextarea) chapterContentTextarea.setAttribute('placeholder', t.editorContentPlaceholder);

    const saveStatusEl = document.getElementById('save-status');
    if (saveStatusEl) {
        if (saveStatusEl.textContent.trim() === "저장 완료" || saveStatusEl.textContent.trim() === "Saved") {
            saveStatusEl.textContent = currentLang === 'en' ? "Saved" : "저장 완료";
        } else if (saveStatusEl.textContent.trim() === "저장 중..." || saveStatusEl.textContent.trim() === "Saving...") {
            saveStatusEl.textContent = currentLang === 'en' ? "Saving..." : "저장 중...";
        }
    }

    const statLabels = document.querySelectorAll('.stat-group .stat-label');
    if (statLabels[0]) statLabels[0].textContent = t.editorStatIncl;
    if (statLabels[1]) statLabels[1].textContent = t.editorStatExcl;
    if (statLabels[2]) statLabels[2].textContent = t.editorStatWords;

    // Community Screen
    const communityTitleEl = document.querySelector('.community-title');
    if (communityTitleEl) communityTitleEl.textContent = t.communityTitle;
    const communitySubtitleEl = document.querySelector('.community-subtitle');
    if (communitySubtitleEl) communitySubtitleEl.textContent = t.communitySubtitle;
    const tabRankingBtn = document.getElementById('tab-ranking-btn');
    if (tabRankingBtn) tabRankingBtn.textContent = t.communityTabRanking;
    const tabLoungeBtn = document.getElementById('tab-lounge-btn');
    if (tabLoungeBtn) {
        const badge = tabLoungeBtn.querySelector('#lounge-new-badge');
        tabLoungeBtn.childNodes[0].textContent = t.communityTabLounge;
    }
    const writePostBtn = document.getElementById('write-post-btn');
    if (writePostBtn) {
        writePostBtn.innerHTML = `<span class="plus-icon">+</span>${t.communityLoungeWrite}`;
    }

    // Translate currently displayed sync status text
    const badgeText = document.querySelector('#cloud-sync-status .sync-text');
    if (badgeText) {
        const text = badgeText.textContent.trim();
        const syncTranslations = {
            ko: {
                'Pending': '대기 중',
                'Loading...': '불러오는 중...',
                'Synced': '동기화 완료',
                'Sync Failed': '동기화 실패',
                'Local Mode': '로컬 모드',
                'Syncing...': '동기화 중...',
                'Updating pen name...': '필명 업데이트 중...',
                'Pen name updated': '필명 업데이트 완료',
                'Update Failed': '업데이트 실패'
            },
            en: {
                '대기 중': 'Pending',
                '불러오는 중...': 'Loading...',
                '동기화 완료': 'Synced',
                '동기화 실패': 'Sync Failed',
                '로컬 모드': 'Local Mode',
                '동기화 중...': 'Syncing...',
                '필명 업데이트 중...': 'Updating pen name...',
                '필명 업데이트 완료': 'Pen name updated',
                '업데이트 실패': 'Update Failed'
            }
        };
        const reverseEn = {
            'Pending': 'Pending', 'Loading...': 'Loading...', 'Synced': 'Synced', 'Sync Failed': 'Sync Failed',
            'Local Mode': 'Local Mode', 'Syncing...': 'Syncing...', 'Updating pen name...': 'Updating pen name...',
            'Pen name updated': 'Pen name updated', 'Update Failed': 'Update Failed'
        };
        const reverseKo = {
            '대기 중': '대기 중', '불러오는 중...': '불러오는 중...', '동기화 완료': '동기화 완료', '동기화 실패': '동기화 실패',
            '로컬 모드': '로컬 모드', '동기화 중...': '동기화 중...', '필명 업데이트 중...': '필명 업데이트 중...',
            '필명 업데이트 완료': '필명 업데이트 완료', '업데이트 실패': '업데이트 실패'
        };
        
        let mapped = text;
        if (currentLang === 'en') {
            mapped = syncTranslations.en[text] || reverseEn[text] || text;
        } else {
            mapped = syncTranslations.ko[text] || reverseKo[text] || text;
        }
        badgeText.textContent = mapped;
    }

    // Refresh dynamic lists to apply new language string fallbacks
    if (bookshelfScreen && bookshelfScreen.classList.contains('active')) {
        renderBookshelf();
    }
    if (overviewScreen && overviewScreen.classList.contains('active')) {
        renderChapterList();
        updateSynopsisCount();
        updateIdeasCount();
    }
    if (writingScreen && writingScreen.classList.contains('active')) {
        updateEditorCounts();
    }
}

function loadLanguage() {
    currentLang = storage.getItem('monote-lang') || 'ko';
    updateLanguageUI();
}

const i18n = {
    ko: {
        bookshelfTitle: "내 책장",
        bookshelfCommunity: "커뮤니티",
        bookshelfCommunityTitle: "커뮤니티 이동",
        newBookDialogTitle: "새 작품 추가",
        newBookTitleLabel: "작품 제목",
        newBookTitlePlaceholder: "제목을 입력하세요...",
        newBookCoverColorLabel: "표지 색상",
        newBookVisibilityLabel: "공개 설정",
        newBookVisPublic: "공개",
        newBookVisPrivate: "비공개",
        newBookCancel: "취소",
        newBookConfirm: "생성",
        editBookDialogTitle: "작품 설정 수정",
        editBookConfirm: "저장",
        pennameDialogTitle: "작가 필명 설정",
        pennameDialogDesc: "Monote에서 작품 표지와 헤더에 구글 계정이름 대신 표시될 필명을 설정해 주세요. 언제든지 재설정할 수 있습니다.",
        pennameLabel: "필명",
        pennamePlaceholder: "필명을 입력하세요...",
        pennameConfirm: "설정 완료",
        previewBookClose: "닫기",
        previewBookSynopsis: "전체 시놉시스",
        previewBookChapters: "목차 및 원고 보기",
        previewBookNoSynopsis: "시놉시스가 없습니다.",
        previewChapterClose: "닫기",
        newLoungePostTitle: "라운지 글쓰기",
        newLoungePostLabel: "글 내용",
        newLoungePostPlaceholder: "소설에 대한 피드백 요청, 글쓰기 꿀팁 등 작가들과 나누고 싶은 이야기를 적어주세요...",
        newLoungePostCancel: "취소",
        newLoungePostConfirm: "작성 완료",
        overviewTitleLabel: "작품 제목",
        overviewTitlePlaceholder: "작품의 이름을 지어주세요...",
        overviewEditSettings: "✎ 설정",
        overviewEditSettingsTitle: "작품 설정 수정",
        overviewSynopsisLabel: "전체 시놉시스 / 개요",
        overviewSynopsisPlaceholder: "여기에 이야기의 시작과 끝, 핵심 줄거리를 기록하세요...",
        overviewIdeasLabel: "아이디어 노트",
        overviewIdeasPlaceholder: "떠오르는 아이디어, 인물 설정, 배경 지식 등을 자유롭게 메모하세요...",
        overviewChaptersTitle: "목차 및 챕터",
        overviewAddChapter: " 챕터 추가",
        overviewCollapseAll: "모두 접기",
        overviewExpandAll: "모두 펼치기",
        overviewCollapseTooltip: "하위 챕터 모두 접기",
        overviewExpandTooltip: "하위 챕터 모두 펼치기",
        chapterCollapseTooltip: "하위 챕터 접기",
        chapterExpandTooltip: "하위 챕터 펼치기",
        overviewEmptyChapters: "아직 생성된 챕터가 없습니다. 오른쪽 상단의 '+ 챕터 추가' 버튼을 눌러 첫 글을 시작해 보세요.",
        overviewBackToBookshelf: " 책장으로 돌아가기",
        editorBack: " 개요",
        editorCopy: " 복사",
        editorCopyTitle: "제목과 본문 복사",
        editorSpell: "맞춤법 검사",
        editorSpellTitle: "맞춤법 검사기 열기 (본문 자동 복사)",
        editorExport: "내보내기 (.txt)",
        editorExportTitle: "텍스트 파일로 내보내기",
        editorDelete: "삭제",
        editorDeleteTitle: "챕터 삭제",
        editorTitlePlaceholder: "챕터 제목을 입력하세요...",
        editorSubtitlePlaceholder: "부제를 입력하세요 (선택 사항)...",
        editorContentPlaceholder: "이곳에 이야기를 펼쳐나가세요...",
        editorStatIncl: "공백 포함:",
        editorStatExcl: "공백 제외:",
        editorStatWords: "단어 수:",
        communityTitle: "Monote 커뮤니티",
        communitySubtitle: "작가들의 교류와 작품 공유를 위한 아늑한 광장",
        communityTabRanking: "명예의 전당 (랭킹)",
        communityTabLounge: "작가 라운지",
        communityLoungeWrite: " 라운지 글쓰기",
        syncPending: "대기 중",
        syncSynced: "동기화 완료",
        syncSyncing: "동기화 중...",
        syncLoading: "불러오는 중...",
        syncLocalMode: "로컬 모드",
        syncUpdated: "동기화 완료",
        bookshelfArchive: "보관함",
        archiveDialogTitle: "작품 보관함",
        archiveEmpty: "보관된 작품이 없습니다.",
        archiveRestore: "되살리기",
        archiveDeletePermanent: "영구 삭제",
        archiveClose: "닫기"
    },
    en: {
        bookshelfTitle: "My Bookshelf",
        bookshelfCommunity: "Community",
        bookshelfCommunityTitle: "Go to Community",
        newBookDialogTitle: "Add New Book",
        newBookTitleLabel: "Book Title",
        newBookTitlePlaceholder: "Enter title...",
        newBookCoverColorLabel: "Cover Color",
        newBookVisibilityLabel: "Visibility Settings",
        newBookVisPublic: "Public",
        newBookVisPrivate: "Private",
        newBookCancel: "Cancel",
        newBookConfirm: "Create",
        editBookDialogTitle: "Edit Book Settings",
        editBookConfirm: "Save",
        pennameDialogTitle: "Set Pen Name",
        pennameDialogDesc: "Please set a pen name to display on book covers and the header in Monote instead of your Google account name. You can change it anytime.",
        pennameLabel: "Pen Name",
        pennamePlaceholder: "Enter pen name...",
        pennameConfirm: "Save",
        previewBookClose: "Close",
        previewBookSynopsis: "Synopsis",
        previewBookChapters: "Table of Contents",
        previewBookNoSynopsis: "No synopsis available.",
        previewChapterClose: "Close",
        newLoungePostTitle: "Lounge Post",
        newLoungePostLabel: "Post Content",
        newLoungePostPlaceholder: "Share feedback requests, writing tips, or anything else you'd like to share with fellow writers...",
        newLoungePostCancel: "Cancel",
        newLoungePostConfirm: "Post",
        overviewTitleLabel: "Book Title",
        overviewTitlePlaceholder: "Give your work a title...",
        overviewEditSettings: "✎ Settings",
        overviewEditSettingsTitle: "Edit Book Settings",
        overviewSynopsisLabel: "Synopsis / Outline",
        overviewSynopsisPlaceholder: "Record the beginning, end, and core plot of your story here...",
        overviewIdeasLabel: "Idea Note",
        overviewIdeasPlaceholder: "Jot down rising ideas, character settings, background lore, etc. freely...",
        overviewChaptersTitle: "Table of Contents",
        overviewAddChapter: " Add Chapter",
        overviewCollapseAll: "Collapse All",
        overviewExpandAll: "Expand All",
        overviewCollapseTooltip: "Collapse all subchapters",
        overviewExpandTooltip: "Expand all subchapters",
        chapterCollapseTooltip: "Collapse subchapters",
        chapterExpandTooltip: "Expand subchapters",
        overviewEmptyChapters: "No chapters created yet. Click '+ Add Chapter' in the top right to start your first writing.",
        overviewBackToBookshelf: " Back to Bookshelf",
        editorBack: " Overview",
        editorCopy: " Copy",
        editorCopyTitle: "Copy Title and Content",
        editorSpell: "Spell Check",
        editorSpellTitle: "Open Spell Checker (auto-copies text)",
        editorExport: "Export (.txt)",
        editorExportTitle: "Export as Text File",
        editorDelete: "Delete",
        editorDeleteTitle: "Delete Chapter",
        editorTitlePlaceholder: "Enter chapter title...",
        editorSubtitlePlaceholder: "Enter subtitle (optional)...",
        editorContentPlaceholder: "Unfold your story here...",
        editorStatIncl: "Chars (incl. spaces):",
        editorStatExcl: "Chars (excl. spaces):",
        editorStatWords: "Words:",
        communityTitle: "Monote Community",
        communitySubtitle: "A cozy square for writers to connect and share works",
        communityTabRanking: "Hall of Fame (Ranking)",
        communityTabLounge: "Writers' Lounge",
        communityLoungeWrite: " Write Lounge Post",
        syncPending: "Pending",
        syncSynced: "Synced",
        syncSyncing: "Syncing...",
        syncLoading: "Loading...",
        syncLocalMode: "Local Mode",
        syncUpdated: "Synced",
        bookshelfArchive: "Archive",
        archiveDialogTitle: "Archived Books",
        archiveEmpty: "No archived books.",
        archiveRestore: "Restore",
        archiveDeletePermanent: "Delete Permanently",
        archiveClose: "Close"
    }
};

let editingTargetProjectId = null;

function showEditBookDialogForProject(projectId) {
    const targetProj = projects.find(p => p.id === projectId);
    if (!targetProj) return;

    editingTargetProjectId = projectId;
    editBookTitleInput.value = targetProj.title || '';

    let activeColor = targetProj.coverColor || 'charcoal';
    if (activeColor.startsWith('#')) {
        activeColor = 'charcoal';
    }

    dialogStates['edit-book'].color = activeColor;

    // Reset color option active class in edit color picker
    document.querySelectorAll('#edit-book-dialog .cover-color-picker .color-option').forEach(opt => {
        opt.classList.remove('active');
    });

    const targetOpt = document.querySelector(`#edit-book-dialog .cover-color-picker .color-option.${activeColor}`);
    if (targetOpt) targetOpt.classList.add('active');

    const colorRadio = document.querySelector(`#edit-book-dialog input[name="edit-cover-color"][value="${activeColor}"]`);
    if (colorRadio) colorRadio.checked = true;

    const activeVisibility = targetProj.isPrivate ? 'private' : 'public';
    const visibilityRadio = document.querySelector(`#edit-book-dialog input[name="edit-book-visibility"][value="${activeVisibility}"]`);
    if (visibilityRadio) visibilityRadio.checked = true;

    updateDialogPreview('edit-book');

    editBookDialog.style.display = 'flex';
    setTimeout(() => {
        editBookTitleInput.focus();
    }, 100);
}

function showEditBookDialog() {
    if (!project) return;
    showEditBookDialogForProject(project.id);
}

// Hide edit book dialog
function hideEditBookDialog() {
    editBookDialog.style.display = 'none';
    editingTargetProjectId = null;
}

// Save edited project settings
async function saveEditBookSettings() {
    const title = editBookTitleInput.value.trim();
    if (!title) {
        alert("작품 제목을 입력해 주세요.");
        editBookTitleInput.focus();
        return;
    }

    const targetId = editingTargetProjectId || activeProjectId;
    const targetProj = projects.find(p => p.id === targetId);

    const state = dialogStates['edit-book'];
    const coverColor = state.color;

    const visibilityRadio = document.querySelector('#edit-book-dialog input[name="edit-book-visibility"]:checked');
    const isPrivate = visibilityRadio ? (visibilityRadio.value === 'private') : false;

    // Update target project copy
    if (targetProj) {
        targetProj.title = title;
        targetProj.coverColor = coverColor;
        targetProj.isPrivate = isPrivate;
        targetProj.updatedAt = new Date().toISOString();
        if (currentUser) {
            targetProj.user_id = currentUser.id;
        }
    }

    if (project && project.id === targetId) {
        project.title = title;
        project.coverColor = coverColor;
        project.isPrivate = isPrivate;
        project.updatedAt = targetProj ? targetProj.updatedAt : new Date().toISOString();
    }

    storage.setItem('monote-projects', JSON.stringify(projects));

    // Update Overview screen inputs if editing current active project
    if (project && project.id === targetId) {
        projectTitleInput.value = title;
        const editorProjectTitle = document.getElementById('editor-sidebar-project-title');
        if (editorProjectTitle) {
            editorProjectTitle.textContent = title || (currentLang === 'en' ? 'Untitled' : '제목 없음');
        }
    }

    hideEditBookDialog();

    if (bookshelfScreen && bookshelfScreen.classList.contains('active')) {
        renderBookshelf();
    } else if (overviewScreen && overviewScreen.classList.contains('active')) {
        renderOverview();
        renderBookshelf();
    }

    // Sync to Supabase
    if (supabaseClient && currentUser && targetProj) {
        updateSyncStatus('syncing', '동기화 중...');
        try {
            await saveProjectToCloud(targetProj);
            updateSyncStatus('success', '동기화 완료');
        } catch (err) {
            console.error('Failed to sync project settings to cloud:', err);
            updateSyncStatus('error', '동기화 실패');
        }
    }
}
