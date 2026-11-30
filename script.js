// =====================================================
// 羈絆場次工具：畫面、存檔、雲端同步
// 計算邏輯都在 bond.js (window.BondLogic)
// =====================================================
document.addEventListener('DOMContentLoaded', () => {
    'use strict';
    const L = window.BondLogic;
    const S = window.BondTabSync;
    // 瀏覽器快取到不同版本的檔案：不啟動，避免用錯的邏輯存檔
    if (!L || !S || !L.mergeAfterCloudSave) {
        document.getElementById('cloudStatusText').textContent = '網頁已更新，請重新整理';
        return;
    }
    const { hasAnyData } = S;

    // ---------------- 常數 ----------------
    const THIS_TOOL_ID = 'bond';
    const CLOUD_COLLECTION = 'bond_data';
    const CLOUD_DOC = 'bond_tracker';
    const CURRENT_ACCOUNT_KEY = 'bond_current_account_v1'; // localStorage：目前選的帳號
    const USER_CACHE_KEY = 'bond_user_cache_v1';           // sessionStorage：登入者資訊 (避免按鈕閃爍)
    const CLOUD_SAVE_DELAY_MS = 1000;
    const CLOUD_LOCK_WAIT_MS = 15000;
    const TOAST_DURATION_MS = 3500;
    const TOAST_ACTION_DURATION_MS = 8000;
    const TOAST_COLORS = { error: '#dc3545', info: '#0d6efd', success: '#28a745', reward: '#c2185b' };
    const PLATFORM_ICONS = { LINE: 'bi-line', Discord: 'bi-discord', Facebook: 'bi-facebook', Instagram: 'bi-instagram', 其他: 'bi-person-badge' };

    // ---------------- 狀態 ----------------
    let data = L.emptyData();
    let currentAccountId = null;
    let currentUser = null;
    let isCloudMode = false;
    let isCloudLoading = false;
    let saveTimer = null;
    let hasPendingCloudSave = false;
    let lastRenderedDate = L.getGameDate();
    let cloudLoadFailed = false;      // 雲端載入失敗：網路恢復 (online) 時自動重試
    let lastDirtyRetrySig = null;
    let authRevision = 0;
    let wipeBackup = null;

    const $ = (id) => document.getElementById(id);
    const today = () => L.getGameDate();

    // ---------------- 儲存空間 (可能被封鎖，一律包 try/catch) ----------------
    let warnedStorageWrite = false;
    function storageWriteFailed() {
        if (!warnedStorageWrite) {
            warnedStorageWrite = true;
            syncNotice('本機儲存空間寫入失敗，修改可能沒存到這台電腦，請先下載備份。', 'error');
        }
        return false;
    }
    const store = {
        get(k, session = false) { try { return (session ? sessionStorage : localStorage).getItem(k); } catch (e) { return null; } },
        set(k, v, session = false) {
            try { (session ? sessionStorage : localStorage).setItem(k, v); return true; }
            catch (e) { return session ? false : storageWriteFailed(); }
        },
        del(k, session = false) {
            try { (session ? sessionStorage : localStorage).removeItem(k); return true; }
            catch (e) { return session ? false : storageWriteFailed(); }
        },
    };
    const tabState = S.createTabState({ store, today });

    // ---------------- DOM 工具：一律用 textContent，不拼 innerHTML ----------------
    function h(tag, attrs = {}, ...children) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v === null || v === undefined || v === false) continue;
            if (k === 'class') el.className = v;
            else if (k === 'text') el.textContent = v;
            else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
            else if (k === 'style') el.style.cssText = v;
            else el.setAttribute(k, v === true ? '' : v);
        }
        for (const c of children.flat()) {
            if (c === null || c === undefined || c === false) continue;
            el.append(c instanceof Node ? c : document.createTextNode(String(c)));
        }
        return el;
    }
    const icon = (name) => h('i', { class: 'bi ' + name, 'aria-hidden': 'true' });

    // ---------------- Toast ----------------
    let toastTimer = null;
    function showToast(message, type = 'success', action = null) {
        const toast = $('toast');
        $('toastText').textContent = message;
        toast.style.backgroundColor = TOAST_COLORS[type] || TOAST_COLORS.success;
        const btn = $('toastAction');
        btn.hidden = !action;
        btn.onclick = null;
        if (action) {
            btn.textContent = action.label;
            btn.onclick = () => { hideToast(); action.run(); };
        }
        toast.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(hideToast, action ? TOAST_ACTION_DURATION_MS : TOAST_DURATION_MS);
    }
    function hideToast() { $('toast').classList.remove('show'); }

    // 同一次操作的同步提示等表單的操作訊息顯示後再一起送出。
    let syncNotices = [];
    function syncNotice(message, type = 'info') {
        if (syncNotices.length === 0) queueMicrotask(() => {
            const notices = syncNotices;
            syncNotices = [];
            const error = notices.some((notice) => notice.type === 'error');
            showToast(notices.map((notice) => notice.message).join(' '), error ? 'error' : notices[0].type);
        });
        syncNotices.push({ message, type });
    }

    // 沒被接住的非同步錯誤：提示使用者（10 秒內只提示一次，避免洗版）
    let lastErrorToast = 0;
    window.addEventListener('unhandledrejection', (e) => {
        console.error('未處理的錯誤', e.reason);
        if (Date.now() - lastErrorToast < 10000) return;
        lastErrorToast = Date.now();
        showToast('發生未預期的錯誤，剛才的操作可能沒完成，請重新整理後確認資料。', 'error');
    });

    function downloadJson(obj, fileName) {
        const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    // ---------------- 資料存取 ----------------
    const clone = (x) => JSON.parse(JSON.stringify(x));
    const currentAccount = () => data.accounts.find((a) => a.id === currentAccountId) || null;
    const findBond = (acc, bondId) => acc.bonds.find((b) => b.id === bondId);

    function loadLocal() {
        data = tabState.open();
        const saved = store.get(CURRENT_ACCOUNT_KEY);
        currentAccountId = data.accounts.some((a) => a.id === saved) ? saved : (data.accounts[0] || {}).id || null;
    }

    const canSaveToCloud = () => currentUser && isCloudMode && !isCloudLoading && !cloudLoadFailed;
    function scheduleCloudSave() {
        if (!canSaveToCloud()) return;
        updateCloudStatus('saving', '儲存中...');
        hasPendingCloudSave = true;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(saveToCloud, CLOUD_SAVE_DELAY_MS);
    }

    // 修改資料的唯一入口：改完存檔、重畫
    // 改完後統一整理：自己帳號隊友的名稱 / 等級跟著更新、失效的修正場數清掉 (bond.js normalizeData)
    function commit(mutate) {
        const before = clone(data);
        mutate();
        // 自己兩個帳號之間的羈絆是同一段：這次改了哪一邊，就複製到另一邊
        data = L.mirrorOwnPairs(before, data, today());
        const n = L.normalizeData(data, today());
        const saved = tabState.write(n.data, { before, userUid: currentUser && currentUser.uid });
        data = saved.data;
        const loss = downloadMergeLoss(saved);
        if (loss) syncNotice(loss);
        if (saved.localOnlyWipe) syncNotice('沒有登入這份資料的帳號，只刪除這台電腦上的資料，雲端資料不受影響。');
        lastDirtyRetrySig = null;
        scheduleCloudSave();
        // 別的分頁已換帳號、登出或登入，這分頁又沒連上雲端：修改只在記憶體，要講明白
        if (!tabState.attached() && !canSaveToCloud() && !isCloudLoading) {
            updateCloudStatus('offline', '修改沒有存到這台電腦，請下載備份後重新整理');
            syncNotice('這個工具的登入狀態在別的分頁變了，這個分頁的修改沒有存到這台電腦，請先下載備份，再重新整理。', 'error');
        }
        fixCurrentAccount();
        render();
        if (n.cleared > 0) showToast(`等級差或每場體力變了，${n.cleared} 段羈絆的場數已重新估算`, 'info');
    }

    // ---------------- 雲端 ----------------
    function updateCloudStatus(status, text) {
        $('cloudStatusText').textContent = text;
        $('statusDot').className = 'status-dot status-' + status;
    }

    function renderAuthUI(user) {
        $('google-login-btn').style.display = user ? 'none' : 'inline-flex';
        $('user-info').style.display = user ? 'flex' : 'none';
        $('user-display-name').textContent = user ? (user.displayName || '使用者') : '';
        const avatar = $('user-avatar');
        if (user && user.photoURL) avatar.src = user.photoURL; else avatar.removeAttribute('src');
    }

    function checkAuthCache() {
        const cached = store.get(USER_CACHE_KEY, true);
        if (!cached) return;
        try { renderAuthUI(JSON.parse(cached)); } catch (e) { store.del(USER_CACHE_KEY, true); }
    }

    // 雲端文件路徑：有共用檔就用 PATHS.bondTracker，否則退回自己拼（結果相同）
    const bondTrackerPath = (uid) => window.MSShared
        ? window.MSShared.PATHS.bondTracker(window.envAppId, uid)
        : ['artifacts', window.envAppId || 'default-app-id', 'users', uid, CLOUD_COLLECTION, CLOUD_DOC];
    const cloudRef = (uid) => window.doc(window.db, ...bondTrackerPath(uid));
    const localBackupName = () => `bond_local_backup_${today()}.json`;
    const cloudBackupName = () => `bond_cloud_backup_${today()}.json`;
    const WIPE_BACKUP_NOTE = '「刪除全部帳號」還沒上傳，重新登入後雲端資料會再出現；已下載備份檔，登入後載入它就會再刪一次。';

    function downloadMergeLoss({ merge, local, remote }, remoteName = localBackupName, remoteBackedUp = false) {
        if (!merge) return '';
        if (merge.lostLocal) downloadJson(local, localBackupName());
        if (merge.lostRemote && !remoteBackedUp) downloadJson(remote, remoteName());
        const count = merge.lostLocal + merge.lostRemote;
        return count ? `${count} 筆修改所屬的帳號已被刪除，已下載備份` : '';
    }

    function backupCloudWipe(uid, cloud) {
        if (!hasAnyData(cloud)) return false;
        if (!wipeBackup || wipeBackup.uid !== uid || !L.sameData(wipeBackup.cloud, cloud)) {
            downloadJson(cloud, cloudBackupName());
            wipeBackup = { uid, cloud };
            syncNotice('刪除前的雲端資料已下載備份。');
        }
        return true;
    }

    function pullFromOtherTabs() {
        const result = tabState.pull(data);
        data = result.data;
        const loss = downloadMergeLoss(result);
        if (loss) syncNotice(loss);
        if (result.changed) {
            fixCurrentAccount();
            render();
        }
    }

    function canUploadLocalEdits(uid) {
        const base = tabState.baseFor(uid);
        return tabState.getOwner() === uid && tabState.hasLocalEdits(data)
            && (!S.isWiped(base, data) || tabState.isPendingWipe(data))
            && (base || hasAnyData(data));
    }

    function schedulePulledChanges() {
        if (canSaveToCloud() && !hasPendingCloudSave && canUploadLocalEdits(currentUser.uid)
            && JSON.stringify(data) !== lastDirtyRetrySig) scheduleCloudSave();
    }

    // 同一台電腦的分頁輪流存取雲端；逾時或不支援時由交易的版本比對保護資料。
    async function withCloudLock(task) {
        if (!navigator.locks) return task();
        let started = false;
        try {
            return await navigator.locks.request('ms.bond.cloud', { signal: AbortSignal.timeout(CLOUD_LOCK_WAIT_MS) }, () => {
                started = true;
                return task();
            });
        } catch (error) {
            if (started) throw error;
            return task();
        }
    }

    function saveToCloud() {
        const revision = authRevision;
        hasPendingCloudSave = false;
        return withCloudLock(() => saveToCloudLocked(revision));
    }

    async function saveToCloudLocked(revision) {
        if (revision !== authRevision || !canSaveToCloud()) return;
        const uid = currentUser.uid;
        pullFromOtherTabs();
        if (!canUploadLocalEdits(uid)) {
            if (!tabState.isDirty(data)) updateCloudStatus('online', '雲端就緒 (已同步)');
            else updateCloudStatus('offline', '未上傳 (修改先存在本機)');
            return;
        }
        const snapshot = clone(data);
        const base = tabState.baseFor(uid);
        const knownStamp = tabState.getStamp();
        const wiped = tabState.isPendingWipe(data);
        try {
            const ref = cloudRef(uid);
            const updatedAt = Date.now();
            const result = await window.runTransaction(window.db, async (tx) => {
                const snap = await tx.get(ref);
                if (revision !== authRevision) throw new Error('登入狀態已變更');
                const raw = snap.exists() ? snap.data() : null;
                const resolved = S.resolveCloudWrite({ data: raw, knownStamp, base, snapshot, today: today() });
                const { written, version } = resolved;
                // 交易重跑時，同一份資料只下載一次。備份完成才送出刪除。
                const backedUp = wiped && resolved.merge && backupCloudWipe(uid, resolved.remote);
                tx.set(ref, { settings: written.settings, roster: written.roster, accounts: written.accounts,
                    version, lastUpdated: new Date(updatedAt) }, { merge: true });
                return { ...resolved, backedUp };
            });
            if (revision !== authRevision) return;

            const synced = tabState.commitCloudSave({ uid, snapshot, written: result.written,
                stamp: { version: result.version, updatedAt }, data });
            const changed = !L.sameData(data, synced.data);
            data = synced.data;
            if (changed || result.merge) {
                fixCurrentAccount();
                render();
            }
            const writeLoss = downloadMergeLoss({ ...result, local: snapshot }, cloudBackupName, result.backedUp);
            const pullLoss = downloadMergeLoss(synced.pulled);
            const saveLoss = downloadMergeLoss(synced, cloudBackupName);
            if (result.merge) syncNotice('雲端資料已被其他裝置更新，已自動合併兩邊的修改。' + L.conflictNote(result.merge.conflicts));
            [writeLoss, pullLoss, saveLoss].filter(Boolean).forEach((note) => syncNotice(note));

            if (synced.dirty) {
                const sig = JSON.stringify(data);
                if (sig !== lastDirtyRetrySig && canUploadLocalEdits(uid)) {
                    lastDirtyRetrySig = sig;
                    scheduleCloudSave();
                }
            } else {
                lastDirtyRetrySig = null;
                wipeBackup = null;
                updateCloudStatus('online', '雲端就緒 (已同步)');
            }
        } catch (error) {
            if (revision !== authRevision) return;
            console.error('[CLOUD] 存檔失敗', error);
            if (tabState.attached()) updateCloudStatus('offline', '儲存失敗 (修改先存在本機)');
            else {
                // 別的分頁已換帳號或登出：這分頁的修改只在記憶體，關掉就會不見
                updateCloudStatus('offline', '儲存失敗 (這台電腦也沒存到)');
                backupLocalIfNeeded('這個分頁的修改沒有存到雲端，也沒有存到這台電腦，已下載備份，請重新整理。');
            }
        }
    }

    function backupLocalIfNeeded(message) {
        if (!tabState.needsBackup(data) || tabState.alreadyExported(data)) return false;
        downloadJson(data, localBackupName());
        tabState.markExported(data);
        syncNotice(tabState.isPendingWipe(data) ? WIPE_BACKUP_NOTE : message);
        return true;
    }

    function reattachLocal() {
        backupLocalIfNeeded('這個分頁還有修改沒上傳到雲端，已下載備份，並重新讀取本機資料。');
        data = tabState.open();
    }

    function loadFromCloud() {
        const revision = authRevision;
        return withCloudLock(() => loadFromCloudLocked(revision));
    }

    async function loadFromCloudLocked(revision) {
        if (revision !== authRevision || !currentUser) return;
        const uid = currentUser.uid;
        const stampKey = S.keys.stamp + uid;
        try {
            let snap;
            for (let attempt = 0; attempt < 5; attempt++) {
                const before = store.get(stampKey);
                snap = await window.getDoc(cloudRef(uid));
                if (revision !== authRevision) return;
                if (store.get(stampKey) === before) break;
                // 一直有別的分頁在存：拿舊快照套用會把版本倒退，當作載入失敗，之後再試
                if (attempt === 4) throw new Error('讀取期間雲端資料一直被其他分頁更新');
            }
            if (!tabState.attached()) reattachLocal();
            else pullFromOtherTabs();

            const raw = snap.exists() ? snap.data() : null;
            const cloud = L.sanitizeData(raw);
            const base = tabState.baseFor(uid);
            let next;
            let wiped = false;
            // 本機是別的帳號的「刪光待同步」：換帳號後就不會再套用，先備份並說明
            if (tabState.getOwner() !== uid && tabState.isPendingWipe(data)) backupLocalIfNeeded('');
            // 雲端沒有文件時不能當成「雲端是空的」，否則本機資料會被清掉
            if (raw) {
                const loaded = S.resolveCloudLoad({ local: data, base, cloud, hasEdits: tabState.hasLocalEdits(data),
                    pendingWipe: tabState.isPendingWipe(data), today: today() });
                const backedUp = loaded.wiped && backupCloudWipe(uid, cloud);
                const loss = downloadMergeLoss({ ...loaded, local: data, remote: cloud }, cloudBackupName, backedUp);
                if (loaded.unsyncedLocal && !tabState.alreadyExported(loaded.unsyncedLocal) && !L.sameData(loaded.unsyncedLocal, cloud)) {
                    downloadJson(loaded.unsyncedLocal, localBackupName());
                    syncNotice('本機有還沒上傳的資料，已下載備份，並改用雲端資料。');
                } else if (loaded.changes > 0 && !backedUp) {
                    syncNotice(`已載入雲端資料，並合併 ${loaded.changes} 筆離線時的修改`
                        + L.conflictNote(loaded.merge.conflicts), loaded.merge.conflicts > 0 ? 'info' : 'success');
                } else if (backedUp) syncNotice('已套用離線時刪除全部帳號的修改。');
                else syncNotice('已載入雲端資料', 'success');
                if (loss) syncNotice(loss);
                next = loaded.data;
                wiped = loaded.wiped;
            } else {
                const otherOwner = tabState.getOrigin();
                const foreign = otherOwner && otherOwner !== uid;
                // 還沒有帳號、只改過設定也要上傳；別的帳號的設定不帶過去
                let upload = hasAnyData(data) || (!foreign && !L.sameData(data, L.emptyData()));
                if (upload && foreign) {
                    const before = store.get(stampKey);
                    upload = confirm('本機還留著另一個帳號的資料，而目前登入的帳號在雲端還沒有資料。\n\n' +
                        '按「確定」：上傳到目前登入的帳號。\n按「取消」：不上傳，並清空本機資料。');
                    if (revision !== authRevision) return;
                    if (!tabState.attached() || store.get(stampKey) !== before) return loadFromCloudLocked(revision);
                    pullFromOtherTabs();
                    if (!upload) backupLocalIfNeeded('本機還有修改沒上傳到雲端，已下載備份。');
                }
                next = upload ? data : cloud;
                if (upload && hasAnyData(data)) syncNotice('將本機資料同步到雲端。');
            }

            const dirty = !L.sameData(next, cloud);
            tabState.replaceForCloud(uid, next, cloud, L.cloudStampOf(raw), dirty, wiped);
            data = next;
            fixCurrentAccount();
            render();
            isCloudLoading = false;
            cloudLoadFailed = false;
            if (dirty) scheduleCloudSave();
            else updateCloudStatus('online', raw ? '雲端就緒 (已載入)' : '雲端就緒 (尚無資料)');
        } catch (error) {
            if (revision !== authRevision) return;
            isCloudLoading = false;
            isCloudMode = false;
            cloudLoadFailed = true;
            // 脫鉤的分頁先接回本機資料，之後的修改才真的會存在這台電腦
            if (!tabState.attached()) {
                reattachLocal();
                fixCurrentAccount();
                render();
            }
            console.error('[CLOUD] 載入失敗', error);
            updateCloudStatus('offline', '雲端載入失敗 (修改先存在本機)');
            showToast('無法載入雲端資料，修改會先存在本機。網路恢復時會自動重試，也可以重新整理重新連線。', 'error',
                { label: '重新整理', run: () => location.reload() });
        }
    }

    // 網路恢復後重試載入，或補送未上傳的修改。
    window.addEventListener('online', () => {
        if (!currentUser) return;
        if (cloudLoadFailed && !isCloudLoading) {
            isCloudMode = true;
            isCloudLoading = true;
            updateCloudStatus('saving', '網路已恢復，重新從雲端載入...');
            loadFromCloud();
        } else {
            pullFromOtherTabs();
            lastDirtyRetrySig = null;
            schedulePulledChanges();
        }
    });

    window.addEventListener('storage', (e) => {
        try { if (e.storageArea && e.storageArea !== localStorage) return; } catch (error) { return; }
        if (store.get(S.keys.lastUid) !== tabState.getOwner() || e.newValue === null) return;
        if (e.key !== S.keys.data && e.key !== S.keys.stamp + tabState.getOwner()
            && e.key !== S.keys.unsynced && e.key !== S.keys.emptied) return;
        pullFromOtherTabs();
        schedulePulledChanges();
    });

    function clearLocalCopy(uid) {
        clearTimeout(saveTimer);
        hasPendingCloudSave = false;
        pullFromOtherTabs();
        backupLocalIfNeeded('清除本機資料時還有修改沒上傳到雲端，已自動下載備份。');
        data = tabState.clear(uid);
        fixCurrentAccount();
        render();
    }

    // 等 Firebase module 掛好全域（最多 5 秒，每 100ms 一次）；shared.js 沒載入時退回簡單輪詢
    const waitForFirebase = (check) => window.MSShared && window.MSShared.waitFor
        ? window.MSShared.waitFor(check, { interval: 100, timeout: 5000 })
        : new Promise((resolve) => {
            let tries = 0;
            const tick = () => check() ? resolve(true) : (++tries > 50 ? resolve(false) : setTimeout(tick, 100));
            tick();
        });

    async function initFirebaseAuth() {
        const ready = await waitForFirebase(() => window.firebaseAuth && window.onAuthStateChanged);
        if (!ready) {
            updateCloudStatus('offline', 'SDK 載入失敗 (離線模式)');
            renderAuthUI(null);
            return;
        }
        window.onAuthStateChanged(window.firebaseAuth, async (user) => {
            const previous = currentUser;
            authRevision++;
            clearTimeout(saveTimer);
            hasPendingCloudSave = false;
            lastDirtyRetrySig = null;
            wipeBackup = null;
            if (previous && (!user || previous.uid !== user.uid)) clearLocalCopy(previous.uid);
            currentUser = user;
            if (user) {
                const u = { uid: user.uid, displayName: user.displayName, photoURL: user.photoURL };
                store.set(USER_CACHE_KEY, JSON.stringify(u), true);
                renderAuthUI(u);
                isCloudMode = true;
                isCloudLoading = true;
                updateCloudStatus('saving', '正在從雲端載入...');
                await loadFromCloud();
            } else {
                store.del(USER_CACHE_KEY, true);
                renderAuthUI(null);
                isCloudMode = false;
                isCloudLoading = false;
                updateCloudStatus('offline', '未登入 (離線模式，資料存在本機)');
            }
        });

        $('logout-btn').addEventListener('click', async () => {
            try {
                const revision = authRevision;
                pullFromOtherTabs();
                if (canSaveToCloud() && canUploadLocalEdits(currentUser.uid)) {
                    clearTimeout(saveTimer);
                    await saveToCloud();
                }
                if (revision !== authRevision) return;
                pullFromOtherTabs();
                let backedUp = false;
                if (tabState.needsBackup(data) && !tabState.alreadyExported(data)) {
                    if (!confirm('有修改還沒存到雲端，登出後會從這台電腦清除。\n\n按「確定」：先下載備份再登出。\n按「取消」：不登出。')) return;
                    pullFromOtherTabs();
                    backedUp = backupLocalIfNeeded('登出時還有修改沒上傳到雲端，已下載備份。');
                }
                await window.signOut(window.firebaseAuth);
                if (!backedUp) showToast('已登出，本機上的雲端資料已清除', 'info');
            } catch (e) { console.error(e); }
        });

        $('google-login-btn').addEventListener('click', async () => {
            try { await window.signInWithPopup(window.firebaseAuth, new window.GoogleAuthProvider()); }
            catch (e) { console.error('登入失敗', e); showToast('登入失敗', 'error'); }
        });
    }

    // ---------------- 畫面 ----------------
    function fixCurrentAccount() {
        if (!data.accounts.some((a) => a.id === currentAccountId)) currentAccountId = (data.accounts[0] || {}).id || null;
    }

    function selectAccount(id) {
        currentAccountId = id;
        store.set(CURRENT_ACCOUNT_KEY, id);
        render();
    }

    function socialLabel(social) {
        const name = social.platform === '其他' ? (social.customPlatform || '其他') : social.platform;
        return social.handle ? `${name}：${social.handle}` : name;
    }

    const partnerLabel = (b) => (b.partnerAccountId ? '👤 ' : '') + b.partnerGameName;

    function render() {
        lastRenderedDate = today();
        $('todayLabel').textContent = lastRenderedDate;
        $('globalStaminaPerGame').value = data.settings.staminaPerGame;
        renderRoster();
        renderPlay();
        renderTabs();
        renderAccount();
    }

    // 某位隊友 (自己的帳號 / 名單玩家) 和我各帳號的羈絆狀態：隊伍中的，加上今天已羈完而退出的
    //   acc = 對方是哪個帳號 (點了會切過去)；ownSide = 自己的帳號那一列也算進「它自己去羈絆其他自己帳號」的部分
    function partnerBonds(ref, { ownSide = false } = {}) {
        const t = today();
        const out = [];
        const doneToday = (acc) => acc.history.filter((e) => e.lastCompletedDate === t);
        data.accounts.forEach((acc) => [...acc.bonds, ...doneToday(acc)].forEach((b) => {
            if (L.sameRef(b, ref)) out.push({ acc, b, s: L.todayStatus(b, acc.level, data.settings, t) });
        }));
        // 自己的帳號那一列：再加上它自己的隊伍 (自己的其他帳號、其他玩家都算)
        if (ownSide && ref.type === 'account') {
            const self = data.accounts.find((a) => a.id === ref.id);
            if (self) [...self.bonds, ...doneToday(self)].forEach((b) => {
                // 和自己其他帳號的那段，上面已經從對方那邊列過 (同一段羈絆)
                if (b.partnerAccountId && out.some((x) => x.acc && x.acc.id === b.partnerAccountId)) return;
                out.push({ label: b.partnerGameName, b, s: L.todayStatus(b, self.level, data.settings, t), from: self });
            });
        }
        return out;
    }

    // 名單哪幾列是展開的 (只記在這台瀏覽器)
    const ROSTER_OPEN_KEY = 'bond_roster_open_v1';
    const rosterOpen = (() => {
        try { return new Set(JSON.parse(store.get(ROSTER_OPEN_KEY) || '[]')); } catch (e) { return new Set(); }
    })();
    const saveRosterOpen = () => store.set(ROSTER_OPEN_KEY, JSON.stringify([...rosterOpen]));
    const refKey = (ref) => ref.type + ':' + ref.id;

    // 其他玩家的排序方式 (只記在這台瀏覽器)
    const ROSTER_SORT_KEY = 'bond_roster_sort_v1';
    const ROSTER_SORTS = [
        ['added', '加入順序'],
        ['idleFirst', '未羈絆優先'],
        ['levelDesc', '等級高到低'],
        ['levelAsc', '等級低到高'],
        ['name', '名稱'],
    ];
    let rosterSort = ROSTER_SORTS.some(([k]) => k === store.get(ROSTER_SORT_KEY)) ? store.get(ROSTER_SORT_KEY) : 'added';

    // 隊友名單：自己的帳號 + 其他玩家。收合時只看摘要，點開才看和各帳號的羈絆
    function renderRoster() {
        const box = $('rosterSection');
        const relations = (ref) => partnerBonds(ref, { ownSide: true });
        const summaryOf = (list) => {
            if (list.length === 0) return h('span', { class: 'roster-brief idle', text: '未羈絆' });
            const pending = list.filter((x) => !x.s.completedToday).length;
            const done = list.length - pending;
            return h('span', { class: 'roster-brief' + (pending ? ' pending' : ' done') },
                [pending ? `隊伍中 ${pending}` : '', done ? `今天已羈完 ${done}` : ''].filter(Boolean).join('・'));
        };
        // 點了切到羈絆所在的帳號 (自己帳號那一列的「它自己去羈絆的」在 from 帳號底下)
        const relationItems = (list) => (list.length === 0
            ? [h('span', { class: 'roster-chip idle', text: '還沒有和任何帳號羈絆' })]
            : list.map(({ acc, label, b, s, from }) => {
                const name = label || acc.name;
                const target = from || acc;
                return h('button', {
                    type: 'button', class: 'roster-chip' + (s.completedToday ? ' done' : ''), title: `切換到 ${target.name}`,
                    onclick: () => selectAccount(target.id),
                }, (s.completedToday ? `${name} ✅ 已羈完` : `${name}：還差 ${s.remainingGames} 場`) + `・本輪 ${b.cycleCount}/${L.CYCLE_LENGTH}`);
            }));
        const progressBtn = (ref) => h('button', {
            type: 'button', class: 'btn btn-sm btn-outline-primary', onclick: () => openProgressModal(ref),
        }, icon('bi-sliders'), ' 調整進度');
        let toggleBtn = null;
        const allRowsNow = () => [...box.querySelectorAll('.roster-row')];
        // 手動展開 / 收合任何一列後，按鈕文字跟著目前狀態 (有任何一列開著 → 全部收合)
        const syncToggle = () => { if (toggleBtn) toggleBtn.textContent = allRowsNow().some((r) => r.open) ? '全部收合' : '全部展開'; };
        const row = (label, meta, ref, actions, list = relations(ref), body = null) => {
            const key = refKey(ref);
            // 整列用顏色標狀態：今天全部羈完 → 綠色；還有隊伍中的 → 粉紅色左邊條；沒羈絆 → 不變
            const pendingN = list.filter((x) => !x.s.completedToday).length;
            const state = list.length === 0 ? 'idle' : pendingN === 0 ? 'done' : 'pending';
            const el = h('details', { class: 'roster-row state-' + state, open: rosterOpen.has(key) },
                h('summary', { class: 'roster-summary-line' },
                    h('span', { class: 'roster-who' }, h('strong', { text: (state === 'done' ? '✅ ' : '') + label }), meta ? h('span', { class: 'roster-meta', text: meta }) : null),
                    summaryOf(list)),
                h('div', { class: 'roster-body' },
                    body || h('div', { class: 'roster-status' }, relationItems(list)),
                    h('div', { class: 'roster-actions' }, actions)));
            el.addEventListener('toggle', () => {
                if (el.open) rosterOpen.add(key); else rosterOpen.delete(key);
                saveRosterOpen();
                syncToggle();
            });
            return el;
        };

        const own = data.accounts.length >= 2
            ? data.accounts.map((a) => row('👤 ' + a.name, `等級 ${a.level}`, { type: 'account', id: a.id }, [progressBtn({ type: 'account', id: a.id })]))
            : [];
        // 其他玩家：一位玩家 (社群帳號) 一列，展開後每個遊戲帳號各自列出和我各帳號的羈絆
        const playerRows = data.roster.map((p, i) => {
            const members = p.members.map((m) => ({ m, list: relations({ type: 'player', id: m.id }) }));
            return { p, i, members, list: members.flatMap((x) => x.list), maxLevel: Math.max(0, ...p.members.map((m) => m.level)), minLevel: Math.min(L.LEVEL_MAX, ...p.members.map((m) => m.level)) };
        });
        const bySort = {
            added: (x, y) => x.i - y.i,
            idleFirst: (x, y) => (x.list.length === 0 ? 0 : 1) - (y.list.length === 0 ? 0 : 1) || x.i - y.i,
            levelDesc: (x, y) => y.maxLevel - x.maxLevel || x.i - y.i,
            levelAsc: (x, y) => x.minLevel - y.minLevel || x.i - y.i,
            name: (x, y) => L.playerName(x.p).localeCompare(L.playerName(y.p), 'zh-Hant') || x.i - y.i,
        }[rosterSort];
        const platformText = (social) => (social.platform === '其他' ? (social.customPlatform || '') : social.platform);
        const players = playerRows.sort(bySort).map(({ p, members, list }) => {
            const name = L.playerName(p);
            const meta = [p.social.handle ? platformText(p.social) : '',
                members.map(({ m }) => `${m.name} ${m.level}`).join('、'), p.note].filter(Boolean).join('・');
            const body = h('div', { class: 'member-list' }, members.map(({ m, list: ml }) => h('div', { class: 'member-block' },
                h('div', { class: 'member-head' },
                    h('span', { class: 'member-name', text: `🎮 ${m.name}` }), h('span', { class: 'roster-meta', text: `等級 ${m.level}` }),
                    progressBtn({ type: 'player', id: m.id })),
                h('div', { class: 'roster-status' }, relationItems(ml)))));
            return row('🌐 ' + name, meta, { type: 'person', id: p.id },
                [h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', 'aria-label': `編輯 ${name}`, onclick: () => openPlayerModal(p.id) }, icon('bi-pencil'), ' 編輯'),
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-danger', 'aria-label': `刪除 ${name}`, onclick: () => deletePlayer(p.id) }, icon('bi-trash'), ' 刪除')], list, body);
        });
        const allRows = [...own, ...players];
        const anyOpen = allRows.some((r) => r.open);
        const toggleAll = allRows.length ? h('button', {
            type: 'button', class: 'btn btn-sm btn-outline-secondary',
            onclick: () => {
                const keys = [...(data.accounts.length >= 2 ? data.accounts.map((a) => refKey({ type: 'account', id: a.id })) : []),
                    ...data.roster.map((p) => refKey({ type: 'person', id: p.id }))];
                // 依按下當時的狀態決定，不是畫面建立時的狀態
                if (allRowsNow().some((r) => r.open)) rosterOpen.clear(); else keys.forEach((k) => rosterOpen.add(k));
                saveRosterOpen();
                renderRoster();
            },
        }, anyOpen ? '全部收合' : '全部展開') : null;
        toggleBtn = toggleAll;
        const sortSelect = data.roster.length > 1 ? h('select', {
            class: 'form-select form-select-sm roster-sort', 'aria-label': '其他玩家排序方式',
            onchange: (ev) => { rosterSort = ev.target.value; store.set(ROSTER_SORT_KEY, rosterSort); renderRoster(); },
        }, ROSTER_SORTS.map(([k, label]) => h('option', { value: k, text: label, selected: k === rosterSort }))) : null;

        // 隊伍裡的都是還沒羈完的 (羈完會自動退出)
        // 自己兩個帳號之間的羈絆兩邊都有一份，只算一次
        const once = (acc, e) => !e.partnerAccountId || !data.accounts.some((a) => a.id === e.partnerAccountId) || acc.id < e.partnerAccountId;
        const pendingTotal = data.accounts.reduce((n, acc) => n + acc.bonds.filter((e) => once(acc, e)).length, 0);
        const doneTotal = data.accounts.reduce((n, acc) => n + acc.history.filter((e) => e.lastCompletedDate === today() && once(acc, e)).length, 0);
        const summary = pendingTotal === 0
            ? (doneTotal ? `🎉 今天已羈完 ${doneTotal} 段，隊伍都空出來了` : '')
            : `今天還有 ${pendingTotal} 段沒羈完` + (doneTotal ? `・已羈完 ${doneTotal} 段` : '');

        box.replaceChildren(h('div', {},
            h('div', { class: 'roster-head' },
                h('h2', { class: 'section-title m-0' }, icon('bi-person-lines-fill'), ' 隊友名單'),
                summary ? h('span', { class: 'roster-summary', text: summary }) : null,
                h('span', { class: 'ms-auto d-flex gap-2' }, toggleAll,
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-primary', onclick: () => openPlayerModal(null) }, icon('bi-person-plus'), ' 新增玩家'))),
            own.length ? h('div', { class: 'roster-group-title', text: '自己的帳號' }) : null,
            own.length ? h('ul', { class: 'roster-list' }, own) : null,
            h('div', { class: 'roster-group-title roster-group-row' }, h('span', { text: '其他玩家' }), sortSelect),
            players.length ? h('ul', { class: 'roster-list' }, players)
                : h('p', { class: 'text-muted small mb-0', text: '還沒有其他玩家。按「新增玩家」建立後，再到帳號底下「從名單選隊友」。' })));
    }

    // ---------------- 今天一起打：選好其他玩家的遊戲帳號，程式排出每場帶哪幾個自己的帳號 ----------------
    // 選擇只記在這台瀏覽器 (今天要跟誰打是當下的事，不需要同步)
    const PLAY_MEMBERS_KEY = 'bond_play_members_v1';
    const PLAY_ACCOUNTS_KEY = 'bond_play_accounts_v1';
    const readIds = (key) => { try { const v = JSON.parse(store.get(key) || 'null'); return Array.isArray(v) ? v : null; } catch (e) { return null; } };
    let playMembers = readIds(PLAY_MEMBERS_KEY) || [];
    let playAccounts = readIds(PLAY_ACCOUNTS_KEY);   // null = 全部帳號
    let playNext = null;                              // 這一場要記錄的自己帳號 (使用者改過的話)；null = 照建議
    const MAX_PLAY_MEMBERS = L.PARTY_SIZE - 1;

    // 自己的每個帳號一個固定顏色 (分頁、今天一起打都用同一個顏色，比較好認)
    const ACCOUNT_COLORS = ['#5c6bc0', '#26a69a', '#ef6c00', '#8e24aa', '#1e88e5', '#6d4c41', '#c0ca33', '#d81b60'];
    const accColor = (id) => ACCOUNT_COLORS[Math.max(0, data.accounts.findIndex((a) => a.id === id)) % ACCOUNT_COLORS.length];
    const accPill = (id) => h('span', { class: 'acc-pill', style: `--acc:${accColor(id)}`, text: (data.accounts.find((a) => a.id === id) || {}).name || '?' });
    const pillsJoined = (ids) => ids.flatMap((id, i) => (i ? [h('span', { class: 'acc-plus', text: '+' }), accPill(id)] : [accPill(id)]));

    function renderPlay() {
        const box = $('playSection');
        const members = L.rosterMembers(data.roster);
        playMembers = playMembers.filter((id) => members.some((x) => x.member.id === id));
        const accIds = data.accounts.map((a) => a.id);
        const chosenAccounts = (playAccounts || accIds).filter((id) => accIds.includes(id));
        // 某個遊戲帳號今天已經和幾個「參加排程的自己帳號」羈完
        const tNow = today();
        const doneCount = (memberId) => chosenAccounts.filter((accId) => {
            const acc = data.accounts.find((a) => a.id === accId);
            const f = acc && L.findPair(acc, { type: 'player', id: memberId });
            return f && f.entry.lastCompletedDate === tNow;
        }).length;
        const allDone = (memberId) => chosenAccounts.length > 0 && doneCount(memberId) === chosenAccounts.length;
        // 和自己的帳號都羈完了 → 自動取消選取 (今天不用再跟他打)
        const before = playMembers.length;
        playMembers = playMembers.filter((id) => !allDone(id));
        if (playMembers.length !== before) store.set(PLAY_MEMBERS_KEY, JSON.stringify(playMembers));
        if (members.length === 0 || data.accounts.length === 0) {
            box.replaceChildren(h('div', {},
                h('h2', { class: 'section-title m-0' }, icon('bi-controller'), ' 今天一起打'),
                h('p', { class: 'text-muted small mb-0 mt-2', text: '先新增自己的帳號和名單上的其他玩家，就能在這裡選今天要一起打的人，程式會排出每場帶哪幾個帳號最省場數。' })));
            return;
        }
        const t = today();

        // 1. 選其他玩家的遊戲帳號 (最多 3 個：一場 4 人，至少要留 1 個位子給自己)
        const memberPicker = h('div', { class: 'play-pick' }, data.roster.map((p) => h('div', { class: 'play-person' },
            h('span', { class: 'play-person-name', text: L.playerName(p) }),
            p.members.map((m) => {
                const on = playMembers.includes(m.id);
                const n = doneCount(m.id);
                const done = allDone(m.id);
                return h('button', {
                    type: 'button', class: 'play-chip' + (on ? ' on' : '') + (done ? ' done' : ''), 'aria-pressed': on ? 'true' : 'false',
                    title: done ? '今天已經和你的帳號都羈完' : n ? `今天已和 ${n} 個帳號羈完` : null,
                    disabled: done || (!on && playMembers.length >= MAX_PLAY_MEMBERS),
                    onclick: () => {
                        playMembers = on ? playMembers.filter((id) => id !== m.id) : [...playMembers, m.id];
                        store.set(PLAY_MEMBERS_KEY, JSON.stringify(playMembers));
                        playNext = null;
                        renderPlay();
                    },
                }, done ? '✅ ' : '', `${m.name}・${m.level}`,
                n && !done ? h('span', { class: 'play-chip-count', text: `✓ ${n}/${chosenAccounts.length}` }) : null);
            }))));

        // 2. 要一起羈絆的自己帳號
        const accountPicker = h('div', { class: 'play-pick-row' }, data.accounts.map((a) => {
            const on = chosenAccounts.includes(a.id);
            return h('button', {
                type: 'button', class: 'play-chip own' + (on ? ' on' : ''), 'aria-pressed': on ? 'true' : 'false', style: `--acc:${accColor(a.id)}`,
                onclick: () => {
                    const next = on ? chosenAccounts.filter((id) => id !== a.id) : [...chosenAccounts, a.id];
                    playAccounts = accIds.every((id) => next.includes(id)) ? null : next;
                    store.set(PLAY_ACCOUNTS_KEY, playAccounts ? JSON.stringify(playAccounts) : '');
                    playNext = null;
                    renderPlay();
                },
            }, a.name);
        }));

        const head = h('div', { class: 'roster-head' }, h('h2', { class: 'section-title m-0' }, icon('bi-controller'), ' 今天一起打'));
        const pickers = [
            h('div', { class: 'play-label', text: `這幾場的其他玩家（最多 ${MAX_PLAY_MEMBERS} 個遊戲帳號）` }), memberPicker,
            h('div', { class: 'play-label', text: '參加排程的自己帳號（點一下排除 / 加回）' }), accountPicker,
        ];
        if (playMembers.length === 0 || chosenAccounts.length === 0) {
            box.replaceChildren(h('div', {}, head, ...pickers,
                h('p', { class: 'text-muted small mb-0 mt-2', text: '選好其他玩家的遊戲帳號，就會算出每場帶哪幾個自己的帳號、總共要打幾場。' })));
            return;
        }

        const plan = L.planPlayTogether(data, chosenAccounts, playMembers, t);
        const memberOf = (id) => L.findMember(data.roster, id).member;
        const accName = (id) => (data.accounts.find((a) => a.id === id) || {}).name;

        // 3. 每個帳號 × 每個遊戲帳號還差幾場
        const cellText = (c) => (c.state === 'doneToday' ? '✅ 已羈完' : c.state === 'notInTeam' ? `不在隊伍・約 ${c.need} 場` : `還差 ${c.need} 場`);
        const grid = h('div', { class: 'table-responsive' }, h('table', { class: 'table table-sm play-table mb-2' },
            h('thead', {}, h('tr', {}, h('th', { text: '' }), playMembers.map((id) => h('th', { text: memberOf(id).name })))),
            h('tbody', {}, plan.rows.map((r) => h('tr', { class: r.full ? 'text-muted' : '' },
                h('th', { scope: 'row' }, accPill(r.accountId), r.full ? h('div', { class: 'small text-danger', text: '隊伍位子不夠' }) : null),
                r.cells.map((c) => h('td', { class: c.state === 'doneToday' ? 'text-success' : '', text: cellText(c) })))))));

        const fullNames = plan.rows.filter((r) => r.full).map((r) => accName(r.accountId));
        const notes = [];
        if (fullNames.length) notes.push(`${fullNames.join('、')} 的隊伍位子不夠（最多 ${L.MAX_BONDS_PER_ACCOUNT} 位），先結束一位才能一起排。`);
        if (plan.rows.some((r) => !r.full && r.toAdd > 0)) notes.push('「不在隊伍」的會在記錄第一場時自動加進隊伍；以前羈絆過的會接續次數。');

        // 4. 排程：一步一步
        let planBlock;
        if (plan.total === 0) {
            planBlock = h('div', { class: 'play-plan done', text: '🎉 和這幾位今天都羈完了（或沒有可以排的帳號）' });
        } else {
            const first = plan.steps[0];
            planBlock = h('div', { class: 'play-plan' },
                // 最醒目：下一場帶誰
                h('div', { class: 'play-next' },
                    h('div', { class: 'play-next-label', text: '下一場帶' }),
                    h('div', { class: 'play-next-pills' }, pillsJoined(first.accountIds)),
                    h('div', { class: 'play-next-sub', text: (first.accountIds.length < plan.slots ? '其他位子隨意・' : '') + `這個組合還要打 ${first.games} 場` })),
                h('div', { class: 'play-plan-title', text: `全部排程：最少 ${plan.total} 場（每場帶 ${plan.slots} 個自己的帳號）` }),
                h('ol', { class: 'play-steps' }, plan.steps.map((s, i) => h('li', { class: i === 0 ? 'current' : '' },
                    h('span', { class: 'play-step-pills' }, pillsJoined(s.accountIds)),
                    h('span', { class: 'play-step-games', text: `× ${s.games} 場` }),
                    i === 0 ? h('span', { class: 'play-step-now', text: '現在' }) : null))));
        }

        // 5. 記錄這一場：預設照建議的第一步，可以改
        const suggested = plan.steps.length ? plan.steps[0].accountIds : [];
        const next = (playNext || suggested).filter((id) => chosenAccounts.includes(id));
        const nextPicker = h('div', { class: 'play-pick-row' }, chosenAccounts.map((id) => {
            const on = next.includes(id);
            const row = plan.rows.find((r) => r.accountId === id);
            return h('button', {
                type: 'button', class: 'play-chip own' + (on ? ' on' : ''), 'aria-pressed': on ? 'true' : 'false',
                disabled: (!on && next.length >= plan.slots) || (row && row.full), style: `--acc:${accColor(id)}`,
                onclick: () => { playNext = on ? next.filter((x) => x !== id) : [...next, id]; renderPlay(); },
            }, accName(id));
        }));
        const recordBlock = plan.total === 0 ? null : h('div', { class: 'play-record' },
            h('div', { class: 'play-label', text: playNext ? '這一場實際帶了誰？（已改過，和建議不同）' : '這一場實際帶了誰？（預設照「下一場帶」）' }), nextPicker,
            h('button', {
                type: 'button', class: 'btn btn-accent mt-2', disabled: next.length === 0,
                onclick: () => recordPlay(next, playMembers),
            }, icon('bi-plus-lg'), ` 打完這場（${next.length * playMembers.length} 段各 +1）`));

        box.replaceChildren(h('div', {}, head, ...pickers, grid,
            notes.map((n) => h('div', { class: 'form-text', text: n })),
            planBlock, recordBlock));
    }

    function recordPlay(accountIds, memberIds) {
        const t = today();
        let r;
        commit(() => {
            r = L.recordPlayTogether(data, accountIds, memberIds, t);
            data = r.data;
        });
        playNext = null;
        renderPlay();
        const memberName = (id) => ((L.findMember(data.roster, id) || {}).member || {}).name;
        const accName = (id) => (data.accounts.find((a) => a.id === id) || {}).name;
        const parts = [];
        if (r.completions.length) parts.push('達成：' + r.completions.map((c) => `${accName(c.accountId)}×${memberName(c.memberId)} 第 ${c.completion.number} 次 ${c.completion.reward.name}`).join('；'));
        const full = r.skipped.filter((s) => s.reason === 'full');
        if (full.length) parts.push('隊伍已滿沒加進去：' + full.map((s) => `${accName(s.accountId)}×${memberName(s.memberId)}`).join('、'));
        if (r.completions.length === 1 && !full.length) {
            const c = r.completions[0];
            showToast(parts[0], 'reward', { label: '還沒滿', run: () => undoCompletion(c.accountId, c.bondId) });
        } else if (parts.length) showToast(parts.join('。') + (r.completions.length ? '（還沒滿的話，到帳號底下「今天已羈完」按「還沒滿」）' : ''), r.completions.length ? 'reward' : 'error');
        else showToast(`已記錄一場，${r.added} 段羈絆各 +1 場`);
    }

    function renderTabs() {
        const nav = $('accountTabs');
        nav.replaceChildren(
            ...data.accounts.map((a) => h('button', {
                type: 'button',
                class: 'account-tab' + (a.id === currentAccountId ? ' active' : ''),
                'aria-pressed': String(a.id === currentAccountId),
                onclick: () => selectAccount(a.id),
            }, h('span', { class: 'acc-dot', style: `--acc:${accColor(a.id)}`, 'aria-hidden': 'true' }), `${a.name}（${a.level}）`)),
            h('button', { type: 'button', class: 'account-tab add', onclick: () => openAccountModal(null) }, icon('bi-plus-lg'), ' 新增帳號'),
        );
    }

    function renderAccount() {
        const panel = $('accountPanel');
        const acc = currentAccount();
        if (!acc) {
            panel.replaceChildren(h('section', { class: 'section-card empty-state' },
                h('p', { class: 'fs-5 mb-2', text: '還沒有帳號' }),
                h('p', { text: '先新增自己的遊戲帳號和等級，再加入羈絆隊友。' }),
                h('button', { type: 'button', class: 'btn btn-accent', onclick: () => openAccountModal(null) }, icon('bi-plus-lg'), ' 新增帳號')));
            return;
        }
        const t = today();
        const statuses = acc.bonds.map((b) => ({ bond: b, s: L.todayStatus(b, acc.level, data.settings, t) }));
        const pending = statuses.filter((x) => !x.s.completedToday);

        const levelInput = h('input', {
            type: 'number', inputmode: 'numeric', min: L.LEVEL_MIN, max: L.LEVEL_MAX,
            class: 'form-control form-control-sm level-input', value: acc.level, 'aria-label': '我的等級',
        });
        levelInput.addEventListener('change', () => changeMyLevel(acc.id, levelInput));

        const head = h('div', { class: 'account-head' },
            h('h2', { text: acc.name }),
            h('label', { class: 'inline-field' }, '我的等級', levelInput),
            h('div', { class: 'actions' },
                h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', onclick: () => openAccountModal(acc.id) }, icon('bi-pencil'), ' 改名'),
                h('button', { type: 'button', class: 'btn btn-sm btn-outline-danger', onclick: () => deleteAccount(acc.id) }, icon('bi-trash'), ' 刪除帳號')));

        // 羈完的隊友會自動退出隊伍，所以隊伍裡都是今天還沒羈完的
        const doneToday = acc.history.filter((e) => e.lastCompletedDate === t);
        let overview;
        if (pending.length === 0) {
            overview = doneToday.length ? h('div', { class: 'overview' }, h('span', { class: 'overview-title', text: `🎉 今天已羈完 ${doneToday.length} 位，可以再從名單選其他隊友` })) : null;
        } else {
            overview = h('div', { class: 'overview' },
                h('span', { class: 'overview-title', text: `今天還有 ${pending.length} 位沒羈完` + (doneToday.length ? `（已羈完 ${doneToday.length} 位）` : '') }),
                ...pending.map(({ bond, s }) => h('span', { class: 'overview-item', text: `${partnerLabel(bond)}：還差 ${s.remainingGames} 場` })),
                h('span', { class: 'overview-hint', text: '打完一場到上面「今天一起打」記錄' }));
        }

        const full = acc.bonds.length >= L.MAX_BONDS_PER_ACCOUNT;
        const addBtn = h('button', {
            type: 'button', class: 'btn btn-outline-primary', disabled: full,
            onclick: () => openPickModal(),
        }, icon('bi-person-plus'), ' 從名單選隊友');

        const bondsArea = acc.bonds.length === 0
            ? h('div', { class: 'empty-state' }, h('p', { text: '還沒有羈絆隊友。' }), addBtn)
            : h('div', {}, h('div', { class: 'bond-grid' }, statuses.map(({ bond, s }) => bondCard(acc, bond, s))),
                h('div', { class: 'mt-3 d-flex align-items-center gap-2 flex-wrap' }, addBtn,
                    full ? h('span', { class: 'text-muted small', text: `一個帳號最多同時和 ${L.MAX_BONDS_PER_ACCOUNT} 位隊友羈絆。` }) : null));

        panel.replaceChildren(h('section', { class: 'section-card' },
            head, overview,
            h('h3', { class: 'section-title' }, icon('bi-people-fill'), ` 羈絆隊友（${acc.bonds.length} / ${L.MAX_BONDS_PER_ACCOUNT}）`),
            bondsArea,
            doneTodaySection(acc, doneToday),
            historySection(acc)));
    }

    function bondCard(acc, bond, s) {
        const t = today();
        const levelInput = h('input', {
            type: 'number', inputmode: 'numeric', min: L.LEVEL_MIN, max: L.LEVEL_MAX,
            class: 'form-control form-control-sm', value: bond.partnerLevel, 'aria-label': `${bond.partnerGameName} 的等級`,
        });
        levelInput.addEventListener('change', () => changePartnerLevel(acc.id, bond.id, levelInput));
        const linked = !!bond.partnerAccountId;
        const found = bond.partnerPlayerId ? L.findMember(data.roster, bond.partnerPlayerId) : null;
        const player = found ? found.player : null;
        // 自己的帳號：等級跟著那個帳號，在這裡不能改；可以點名稱切到那個帳號
        const levelField = linked
            ? h('span', { text: `隊友等級 ${bond.partnerLevel}（跟著帳號）` })
            : h('label', { class: 'inline-field' }, '隊友等級', levelInput);
        const socialLine = linked
            ? h('div', { class: 'bond-social' }, h('span', { class: 'own-badge', text: '👤 自己的帳號' }), ' ',
                h('button', { type: 'button', class: 'btn btn-link btn-sm p-0 align-baseline', onclick: () => selectAccount(bond.partnerAccountId) }, '切換到這個帳號'))
            : h('div', { class: 'bond-social' }, icon(PLATFORM_ICONS[bond.partnerSocial.platform] || PLATFORM_ICONS.其他), ' ', socialLabel(bond.partnerSocial));

        const needBox = s.completedToday
            ? h('div', { class: 'need-box done' }, h('div', { class: 'need-main' }, '✅ 今天已達成'),
                h('div', { class: 'need-sub', text: '明天再繼續' }))
            : h('div', { class: 'need-box' },
                h('div', { class: 'need-main', text: `還差 ${s.remainingGames} 場` }),
                h('div', { class: 'need-sub', text: `約 ${s.remainingStamina} 體（每場 ${s.staminaPerGame} 體）` }));

        const gamesPct = s.completedToday ? 100 : Math.min(100, Math.round((s.played / s.limit) * 100));
        const barLabel = h('span', { class: 'bar-label' },
            s.completedToday ? `羈絆條：上限 ${s.limit} 場` : `羈絆條：${s.played} / ${s.limit} 場`,
            h('span', { class: 'tag', text: s.overridden ? '已修正' : `估算（約 ${s.stamina} 體）` }));
        const progress = (pct, cls, label) => h('div', { class: 'progress', role: 'progressbar', 'aria-label': label, 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
            h('div', { class: 'progress-bar ' + cls, style: `width:${pct}%` }));

        const buttons = s.completedToday
            ? h('div', { class: 'btn-row' },
                L.canUndoCompletion(bond, t)
                    ? h('button', { type: 'button', class: 'btn btn-outline-secondary', onclick: () => undoCompletion(acc.id, bond.id) }, '還沒滿？撤銷今天這次')
                    : h('button', { type: 'button', class: 'btn btn-outline-secondary', disabled: true }, '今天已達成'))
            : h('div', { class: 'btn-row' },
                // 記錄場數統一在「今天一起打」；這裡只留修正用的按鈕
                h('button', { type: 'button', class: 'btn btn-outline-secondary', 'aria-label': '記錯了，減 1 場', disabled: s.played === 0, onclick: () => minusGame(acc.id, bond.id) }, '−1 場（記錯了）'),
                h('button', { type: 'button', class: 'btn btn-outline-success', onclick: () => markFull(acc.id, bond.id) }, '已經滿了'));

        const nextNo = bond.cycleCount + 1;
        const nextReward = L.rewardFor(nextNo);
        const ticket = L.ticketInfo(bond.cycleCount, s.completedToday);
        let ticketText;
        let ticketNow = false;
        if (ticket.todayGetsTicket) { ticketText = '💎 今天達成就能拿到寶珠交換券！'; ticketNow = true; }
        else if (ticket.tomorrowGetsTicket) { ticketText = '💎 寶珠券還差 1 天（明天）'; }
        else ticketText = `💎 寶珠券還差 ${ticket.days} 天（${ticket.includesToday ? '含今天' : '從明天起算'}，第 ${ticket.ticketNo} 次）`;

        return h('article', { class: 'bond-card' + (s.completedToday ? ' done' : '') },
            h('div', { class: 'bond-top' },
                h('div', { style: 'min-width:0' },
                    h('h4', { class: 'bond-name', text: bond.partnerGameName }),
                    socialLine,
                    player && player.note ? h('div', { class: 'bond-note', text: player.note }) : null),
                h('div', { class: 'actions' },
                    player ? h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary icon-btn', title: '編輯隊友資料', 'aria-label': '編輯隊友資料', onclick: () => openPlayerModal(player.id) }, icon('bi-pencil')) : null,
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-danger icon-btn', title: '結束羈絆', 'aria-label': '結束羈絆', onclick: () => endBond(acc.id, bond.id) }, icon('bi-box-arrow-right')))),
            h('div', { class: 'bond-level' },
                levelField,
                h('span', { text: `等級差 ${s.diff}` })),
            needBox,
            h('div', { class: 'bar-row' }, barLabel, progress(gamesPct, 'games', '羈絆條進度')),
            buttons,
            h('div', { class: 'bar-row' },
                h('span', { class: 'bar-label', text: `本輪已達成 ${bond.cycleCount} / ${L.CYCLE_LENGTH} 次` + (bond.totalCycles ? `・已完成 ${bond.totalCycles} 輪` : '') }),
                progress(Math.round((bond.cycleCount / L.CYCLE_LENGTH) * 100), 'cycle', '本輪達成次數')),
            h('div', { class: 'reward-line' + (nextReward.orbTicket ? ' orb' : ''), text: `下一次：第 ${nextNo} 次 ${nextReward.name}` }),
            h('div', { class: 'ticket-line' + (ticketNow ? ' now' : ''), text: ticketText }),
            h('div', { class: 'btn-row' },
                h('button', { type: 'button', class: 'btn btn-sm btn-link text-secondary', style: 'min-height:auto', onclick: () => openCountsModal(bond.id) }, icon('bi-sliders'), ' 修改次數 / 設定')));
    }

    // 今天已羈完 (已退出隊伍) 的隊友：顯示這次拿到的獎勵，按錯可以放回隊伍
    function doneTodaySection(acc, doneToday) {
        if (doneToday.length === 0) return null;
        const t = today();
        // 預設收起來，點開才看每一位拿到的獎勵和「還沒滿」
        return h('details', { class: 'mt-4 done-today' },
            h('summary', { class: 'section-title' }, icon('bi-check2-circle'), ` 今天已羈完（${doneToday.length}）`),
            h('ul', { class: 'list-group mt-2' }, doneToday.map((e) => {
                const number = e.cycleCount === 0 ? L.CYCLE_LENGTH : e.cycleCount;
                const reward = L.rewardFor(number);
                return h('li', { class: 'list-group-item history-item done-item' },
                    h('strong', { text: '✅ ' + partnerLabel(e) }),
                    h('span', { class: 'meta', text: `第 ${number} 次：${reward.name}` }),
                    h('span', { class: 'actions' },
                        L.canUndoCompletion(e, t)
                            ? h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', onclick: () => undoCompletion(acc.id, e.id) }, '還沒滿？放回隊伍')
                            : null));
            })));
    }

    function historySection(acc) {
        const t = today();
        const older = acc.history.filter((e) => e.lastCompletedDate !== t);
        if (older.length === 0) return null;
        return h('details', { class: 'mt-4' },
            h('summary', { class: 'fw-bold' }, `歷史紀錄（${older.length}）`),
            h('div', { class: 'form-text', text: '從名單再選回同一位隊友時，會自動接續之前的次數。' }),
            h('ul', { class: 'list-group mt-2' }, older.map((e) => h('li', { class: 'list-group-item history-item' },
                h('strong', { text: partnerLabel(e) }),
                e.partnerAccountId ? null : h('span', { class: 'meta', text: socialLabel(e.partnerSocial) }),
                h('span', { class: 'meta', text: `第 ${e.cycleCount} / ${L.CYCLE_LENGTH} 次・${e.totalCycles} 輪・${e.startedAt || '?'} ～ ${e.endedAt}` }),
                h('span', { class: 'actions' },
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-danger', onclick: () => deleteHistory(acc.id, e.id) }, icon('bi-trash'), ' 刪除'))))));
    }

    // ---------------- 操作 ----------------
    function withAccount(accId, fn) {
        const acc = data.accounts.find((a) => a.id === accId);
        if (acc) fn(acc);
    }

    function replaceBond(acc, bond) {
        acc.bonds = acc.bonds.map((b) => (b.id === bond.id ? bond : b));
    }

    function reportCompletion(acc, bond, completion) {
        const nameText = `${bond.partnerGameName} 第 ${completion.number} 次達成：${completion.reward.name}${completion.reward.orbTicket ? ' 🎉' : ''}`;
        showToast(nameText, 'reward', { label: '還沒滿', run: () => undoCompletion(acc.id, bond.id) });
    }

    function minusGame(accId, bondId) {
        withAccount(accId, (acc) => commit(() => { const b = findBond(acc, bondId); if (b) replaceBond(acc, L.removeGame(b)); }));
    }

    function markFull(accId, bondId) {
        withAccount(accId, (acc) => {
            const b = findBond(acc, bondId);
            if (!b) return;
            const played = b.gamesPlayed || 0;
            const msg = played >= 1
                ? `確定「${b.partnerGameName}」已經跑滿了？\n會算達成一次，之後跑滿上限改成 ${played} 場。`
                : `確定「${b.partnerGameName}」已經跑滿了？\n目前沒有記錄場數，會算達成一次，上限不變。`;
            if (!confirm(msg)) return;
            let r;
            commit(() => { r = L.markFull(b, acc.level, data.settings, today()); replaceBond(acc, r.bond); });
            if (r.completion) reportCompletion(acc, r.bond, r.completion);
        });
    }

    // 「還沒滿」：羈完的隊友已經退出隊伍 (在歷史裡)，放回隊伍並撤銷這次
    function undoCompletion(accId, bondId) {
        withAccount(accId, (acc) => {
            const e = acc.history.find((x) => x.id === bondId);
            if (!e) return;
            if (e.partnerAccountId && !L.ownPairHasRoom(data, e.partnerAccountId, acc.id)) {
                showToast(`${e.partnerGameName} 的隊伍已滿 3 位，請先在那個帳號結束一位再放回`, "error");
                return;
            }
            const r = L.undoDoneToday(acc, bondId, data.settings, today());
            if (r.error === 'full') { showToast('隊伍已滿 3 位，請先結束一位再放回', 'error'); return; }
            if (r.error) { showToast('已經換日，無法撤銷，請用「修改次數」調整', 'error'); return; }
            commit(() => { data.accounts = data.accounts.map((a) => (a.id === accId ? r.account : a)); });
            showToast(`已放回隊伍，${e.partnerGameName} 之後跑滿上限改成 ${r.newLimit} 場`, 'info');
        });
    }

    function changeMyLevel(accId, input) {
        const level = L.parseLevel(input.value);
        withAccount(accId, (acc) => {
            if (level === null) { showToast(`等級請輸入 ${L.LEVEL_MIN}–${L.LEVEL_MAX} 的整數`, 'error'); input.value = acc.level; return; }
            if (level === acc.level) return;
            commit(() => { acc.level = level; });
        });
    }

    function changePartnerLevel(accId, bondId, input) {
        const level = L.parseLevel(input.value);
        withAccount(accId, (acc) => {
            const b = findBond(acc, bondId);
            if (!b) return;
            if (level === null) { showToast(`等級請輸入 ${L.LEVEL_MIN}–${L.LEVEL_MAX} 的整數`, 'error'); input.value = b.partnerLevel; return; }
            if (level === b.partnerLevel) return;
            // 名單玩家：改的是名單上的等級，所有和他羈絆的帳號一起更新
            const x = b.partnerPlayerId && L.findMember(data.roster, b.partnerPlayerId);
            commit(() => { if (x) x.member.level = level; else replaceBond(acc, { ...b, partnerLevel: level }); });
        });
    }

    function endBond(accId, bondId) {
        withAccount(accId, (acc) => {
            const b = findBond(acc, bondId);
            if (!b || !confirm(`結束和「${b.partnerGameName}」的羈絆？\n目前的次數會留在歷史紀錄，之後從名單再選回來會接續。`)) return;
            commit(() => {
                acc.bonds = acc.bonds.filter((x) => x.id !== bondId);
                acc.history.unshift(L.endBond(b, today()));
            });
            showToast(`已結束和 ${b.partnerGameName} 的羈絆`, 'info');
        });
    }

    function deleteHistory(accId, entryId) {
        withAccount(accId, (acc) => {
            const e = acc.history.find((x) => x.id === entryId);
            if (!e || !confirm(`永久刪除「${e.partnerGameName}」的歷史紀錄？刪除後無法找回。`)) return;
            commit(() => { acc.history = acc.history.filter((x) => x.id !== entryId); });
        });
    }

    function deleteAccount(accId) {
        withAccount(accId, (acc) => {
            const linkedFrom = data.accounts.filter((a) => a.id !== accId && a.bonds.some((b) => b.partnerAccountId === accId)).map((a) => a.name);
            if (!confirm(`刪除帳號「${acc.name}」？\n會一起刪除 ${acc.bonds.length} 段羈絆和 ${acc.history.length} 筆歷史紀錄，無法復原。` +
                (linkedFrom.length ? `\n\n${linkedFrom.join('、')} 和這個帳號的羈絆會保留，這個帳號改成名單裡的其他玩家。` : ''))) return;
            commit(() => {
                data.accounts = data.accounts.filter((a) => a.id !== accId);
                fixCurrentAccount();
                store.set(CURRENT_ACCOUNT_KEY, currentAccountId || '');
            });
            showToast(`已刪除帳號 ${acc.name}`, 'info');
        });
    }

    // ---------------- Modal：帳號 ----------------
    const modal = (id) => window.bootstrap.Modal.getOrCreateInstance($(id));
    let editingAccountId = null;

    function openAccountModal(accId) {
        editingAccountId = accId;
        const acc = accId ? data.accounts.find((a) => a.id === accId) : null;
        $('accountModalTitle').textContent = acc ? '修改帳號' : '新增帳號';
        $('accountName').value = acc ? acc.name : '';
        $('accountLevel').value = acc ? acc.level : '';
        modal('accountModal').show();
    }

    $('accountForm').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const name = $('accountName').value.trim();
        const level = L.parseLevel($('accountLevel').value);
        if (!name) { showToast('請輸入帳號名稱', 'error'); return; }
        if (level === null) { showToast(`等級請輸入 ${L.LEVEL_MIN}–${L.LEVEL_MAX} 的整數`, 'error'); return; }
        const acc = editingAccountId && data.accounts.find((a) => a.id === editingAccountId);
        if (editingAccountId && !acc) {
            modal('accountModal').hide();
            showToast('這個帳號已被刪除', 'info');
            return;
        }
        commit(() => {
            if (acc) {
                acc.name = name;
                acc.level = level;
            } else {
                const a = L.makeAccount({ name, level });
                data.accounts.push(a);
                currentAccountId = a.id;
                store.set(CURRENT_ACCOUNT_KEY, a.id);
            }
        });
        modal('accountModal').hide();
    });

    // ---------------- Modal：從名單選隊友 ----------------
    let pickAccountId = null;
    function openPickModal(accId = currentAccountId) {
        const acc = data.accounts.find((a) => a.id === accId);
        if (!acc) return;
        if (acc.bonds.length >= L.MAX_BONDS_PER_ACCOUNT) { showToast('一個帳號最多 3 位隊友', 'error'); return; }
        pickAccountId = acc.id;
        const candidates = [
            ...data.accounts.filter((a) => a.id !== acc.id).map((a) => ({ ref: { type: 'account', id: a.id }, label: '👤 ' + a.name, meta: `自己的帳號・等級 ${a.level}` })),
            ...L.rosterMembers(data.roster).map(({ player, member }) => ({ ref: { type: 'player', id: member.id }, label: '🎮 ' + member.name, meta: `${L.playerName(player)}・等級 ${member.level}` })),
        ];
        const items = candidates.map(({ ref, label, meta }) => {
            const taken = acc.bonds.some((b) => L.sameRef(b, ref));
            const past = acc.history.filter((e) => L.sameRef(e, ref)).sort((x, y) => String(y.endedAt).localeCompare(String(x.endedAt)))[0];
            const doneToday = !taken && past && past.lastCompletedDate === today();
            const otherFull = !taken && !doneToday && ref.type === "account" && !L.ownPairHasRoom(data, ref.id, acc.id);
            const others = partnerBonds(ref).filter((x) => x.acc.id !== acc.id).map((x) => x.acc.name);
            return h('button', {
                type: 'button', class: 'list-group-item list-group-item-action pick-item', disabled: taken || doneToday || otherFull,
                onclick: () => { modal('pickModal').hide(); pickPartner(acc.id, ref); },
            },
            h('div', { class: 'd-flex justify-content-between gap-2' }, h('strong', { text: label }), h('span', { class: 'text-muted small', text: meta })),
            taken ? h('div', { class: 'small text-muted', text: '已經在這個帳號的隊伍裡' }) : null,
            doneToday ? h('div', { class: 'small text-success', text: '✅ 今天已羈完，明天再選' }) : null,
            otherFull ? h('div', { class: 'small text-muted', text: '這個帳號的隊伍已滿 3 位' }) : null,
            !taken && !doneToday && !otherFull && past ? h('div', { class: 'small text-primary', text: `以前羈絆到第 ${past.cycleCount} 次，選了會接續` }) : null,
            others.length ? h('div', { class: 'small text-muted', text: `也和 ${others.join('、')} 羈絆中` }) : null);
        });
        $('pickList').replaceChildren(...(items.length ? items
            : [h('div', { class: 'text-muted small p-2', text: '名單還是空的，先新增玩家。' })]));
        modal('pickModal').show();
    }

    function pickPartner(accId, ref) {
        withAccount(accId, (acc) => {
            if (ref.type === 'player' && !L.findMember(data.roster, ref.id)) {
                showToast('這位隊友已從名單移除', 'info');
                return;
            }
            if (ref.type === "account" && !L.ownPairHasRoom(data, ref.id, acc.id)) {
                const other = data.accounts.find((a) => a.id === ref.id);
                showToast(`${other ? other.name : "那個帳號"} 的隊伍已滿 3 位，同一段羈絆兩邊都要有位子`, "error");
                return;
            }
            const r = L.selectPartner(acc, ref, today());
            if (r.error) {
                showToast({ full: '一個帳號最多 3 位隊友', duplicate: '已經在這個帳號的隊伍裡', self: '不能選自己', doneToday: '今天已經羈完了，明天再選' }[r.error], 'error');
                return;
            }
            commit(() => { data.accounts = data.accounts.map((a) => (a.id === accId ? r.account : a)); });
            const saved = data.accounts.find((a) => a.id === accId);
            const name = ((saved && findBond(saved, r.bond.id)) || r.bond).partnerGameName;
            showToast(r.resumedFrom ? `已加入 ${name}，接續之前的第 ${r.resumedFrom.cycleCount} 次` : `已加入 ${name}`);
        });
    }

    $('pickNewPlayer').addEventListener('click', () => {
        modal('pickModal').hide();
        if (data.accounts.some((a) => a.id === pickAccountId)) openPlayerModal(null, pickAccountId);
    });

    // ---------------- Modal：調整和某位隊友的進度 ----------------
    let progressPairs = [];   // [{ accId, ref }]：每一列是「哪個帳號」和「哪位隊友」的那一段羈絆
    const pairProgress = (entry, date) => ({
        cycleCount: entry ? entry.cycleCount : 0,
        totalCycles: entry ? entry.totalCycles : 0,
        completedToday: !!entry && entry.lastCompletedDate === date,
    });

    // 名單某一列要列出哪些羈絆：
    //  ・其他玩家 → 自己每個帳號和他
    //  ・自己的帳號 → 其他帳號和它 (存在對方帳號底下)，加上它和名單上每位其他玩家
    function progressPairsFor(ref) {
        const pairs = data.accounts
            .filter((a) => !(ref.type === 'account' && a.id === ref.id))
            .map((a) => (ref.type === 'account'
                // 自己兩個帳號之間：紀錄可能在任一邊的隊伍裡，用實際有紀錄的那一邊
                ? pickSide({ accId: a.id, ref }, { accId: ref.id, ref: { type: 'account', id: a.id } })
                : { accId: a.id, ref })
            ).map((p) => ({ ...p, label: (data.accounts.find((a) => a.id === (p.accId === ref.id ? p.ref.id : p.accId)) || {}).name, group: '自己的帳號' }));
        if (ref.type === 'account') {
            for (const { player, member } of L.rosterMembers(data.roster)) {
                pairs.push({ accId: ref.id, ref: { type: 'player', id: member.id }, label: `${member.name}（${L.playerName(player)}）`, group: '其他玩家' });
            }
        }
        return pairs;
    }

    // 兩邊都可能有紀錄時：隊伍中的優先，其次今天羈完 / 最近結束的那筆；都沒有就記在第一邊
    function pickSide(...sides) {
        const t = today();
        const score = (side) => {
            const acc = data.accounts.find((a) => a.id === side.accId);
            const found = acc && L.findPair(acc, side.ref);
            if (!found) return [0, ''];
            if (found.active) return [3, ''];
            return [found.entry.lastCompletedDate === t ? 2 : 1, String(found.entry.endedAt || '')];
        };
        return sides.map((s) => ({ s, k: score(s) }))
            .reduce((best, x) => (x.k[0] > best.k[0] || (x.k[0] === best.k[0] && x.k[1] > best.k[1]) ? x : best)).s;
    }

    function openProgressModal(ref) {
        const t = today();
        const name = ref.type === 'account'
            ? (data.accounts.find((a) => a.id === ref.id) || {}).name
            : ((L.findMember(data.roster, ref.id) || {}).member || {}).name;
        $('progressModalTitle').textContent = `和 ${name} 的羈絆進度`;
        progressPairs = progressPairsFor(ref);
        const rows = [];
        let lastGroup = null;
        const showGroups = ref.type === 'account' && progressPairs.some((p) => p.group === '其他玩家');
        progressPairs.forEach((pair, i) => {
            const acc = data.accounts.find((a) => a.id === pair.accId);
            if (!acc) return;
            if (showGroups && pair.group !== lastGroup) {
                rows.push(h('div', { class: 'progress-group', text: pair.group }));
                lastGroup = pair.group;
            }
            const found = L.findPair(acc, pair.ref);
            const e = found && found.entry;
            pair.initial = pairProgress(e, t);
            let status;
            if (!found) status = '還沒有紀錄';
            else if (found.active) {
                const s = L.todayStatus(e, acc.level, data.settings, t);
                status = `隊伍中・羈絆條 ${s.played} / ${s.limit} 場`;
            } else if (e.lastCompletedDate === t) status = '今天已羈完';
            else status = '不在隊伍';
            const num = (cls, min, max, value, label) => h('input', {
                type: 'number', inputmode: 'numeric', min, max, class: 'form-control form-control-sm ' + cls,
                value: value, placeholder: '0', 'aria-label': `${pair.label} ${label}`,
            });
            rows.push(h('div', { class: 'progress-row', 'data-pair': String(i) },
                h('div', { class: 'progress-who' }, h('strong', { text: pair.label }), h('span', { class: 'roster-meta', text: status })),
                h('label', { class: 'inline-field' }, '本輪已達成', num('p-cycle', 0, L.CYCLE_LENGTH - 1, e ? e.cycleCount : '', '本輪已達成次數'), `/ ${L.CYCLE_LENGTH} 次`),
                h('label', { class: 'inline-field' }, '已完成', num('p-rounds', 0, 9999, e ? e.totalCycles : '', '已完成輪數'), '輪'),
                h('label', { class: 'form-check-label d-inline-flex align-items-center gap-1' },
                    h('input', { type: 'checkbox', class: 'form-check-input m-0 p-today', checked: !!(e && e.lastCompletedDate === t) }), '今天已羈完')));
        });
        $('progressRows').replaceChildren(...(rows.length ? rows : [h('p', { class: 'text-muted small', text: '需要先有其他帳號或名單玩家。' })]));
        modal('progressModal').show();
    }

    $('progressForm').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const t = today();
        const changes = [];
        for (const row of $('progressRows').querySelectorAll('.progress-row')) {
            const pair = progressPairs[Number(row.dataset.pair)];
            const acc = pair && data.accounts.find((a) => a.id === pair.accId);
            if (!acc) continue;
            const exists = pair.ref.type === 'account' ? data.accounts.some((a) => a.id === pair.ref.id)
                : L.findMember(data.roster, pair.ref.id);
            if (!exists) continue;
            const cycleRaw = row.querySelector('.p-cycle').value.trim();
            const roundsRaw = row.querySelector('.p-rounds').value.trim();
            const cycleCount = cycleRaw === '' ? 0 : L.parseIntInRange(cycleRaw, 0, L.CYCLE_LENGTH - 1);
            const totalCycles = roundsRaw === '' ? 0 : L.parseIntInRange(roundsRaw, 0, 9999);
            const completedToday = row.querySelector('.p-today').checked;
            if (cycleCount === null) { showToast(`${pair.label}：次數請輸入 0–${L.CYCLE_LENGTH - 1}`, 'error'); return; }
            if (totalCycles === null) { showToast(`${pair.label}：輪數請輸入 0 以上的整數`, 'error'); return; }
            const found = L.findPair(acc, pair.ref);
            const values = pairProgress(found && found.entry, t);
            let changed = false;
            Object.entries({ cycleCount, totalCycles, completedToday }).forEach(([key, value]) => {
                if (value === pair.initial[key] || value === values[key]) return;
                values[key] = value;
                changed = true;
            });
            if (changed) changes.push({ accId: acc.id, ref: pair.ref, values });
        }
        modal('progressModal').hide();
        if (changes.length === 0) return;
        commit(() => {
            data.accounts = data.accounts.map((a) => changes
                .filter((c) => c.accId === a.id)
                .reduce((acc, c) => L.setPairProgress(acc, c.ref, c.values, t), a));
        });
        showToast(`已更新 ${changes.length} 段羈絆的進度`);
    });

    // ---------------- Modal：名單玩家 (社群帳號 + 好幾個遊戲帳號) ----------------
    let editingPlayerId = null;
    let pickAfterCreateFor = null;   // 從「選隊友」那邊新增時，建立後直接加進這個帳號

    $('partnerPlatform').replaceChildren(...L.SOCIAL_PLATFORMS.map((p) => h('option', { value: p, text: p })));
    const syncCustomPlatform = () => { $('partnerCustomPlatform').hidden = $('partnerPlatform').value !== '其他'; };
    $('partnerPlatform').addEventListener('change', syncCustomPlatform);

    // 一列遊戲帳號：名稱、等級、移除。data-id 是既有遊戲帳號的 id (新增的沒有)
    function memberRow(m = null) {
        const row = h('div', { class: 'member-row', 'data-id': m ? m.id : null },
            h('input', { type: 'text', class: 'form-control form-control-sm m-name', maxlength: 40, placeholder: '遊戲名稱', value: m ? m.name : '', 'aria-label': '遊戲名稱' }),
            h('input', { type: 'number', inputmode: 'numeric', min: L.LEVEL_MIN, max: L.LEVEL_MAX, class: 'form-control form-control-sm m-level', placeholder: '等級', value: m ? m.level : '', 'aria-label': '等級' }),
            h('button', {
                type: 'button', class: 'btn btn-sm btn-outline-danger icon-btn', title: '移除這個遊戲帳號', 'aria-label': '移除這個遊戲帳號',
                onclick: () => { row.remove(); if (!$('memberRows').children.length) $('memberRows').append(memberRow()); },
            }, icon('bi-x-lg')));
        return row;
    }
    $('addMemberRow').addEventListener('click', () => {
        const row = memberRow();
        $('memberRows').append(row);
        row.querySelector('.m-name').focus();
    });

    function openPlayerModal(playerId, pickForAccountId = null) {
        editingPlayerId = playerId;
        pickAfterCreateFor = playerId ? null : pickForAccountId;
        const p = playerId ? data.roster.find((x) => x.id === playerId) : null;
        $('playerModalTitle').textContent = p ? '編輯玩家' : (pickForAccountId ? '新增玩家並加入隊友' : '新增玩家到名單');
        $('partnerPlatform').value = p ? p.social.platform : 'LINE';
        $('partnerCustomPlatform').value = p ? (p.social.customPlatform || '') : '';
        $('partnerHandle').value = p ? p.social.handle : '';
        $('playerNote').value = p ? p.note : '';
        $('memberRows').replaceChildren(...(p && p.members.length ? p.members.map((m) => memberRow(m)) : [memberRow()]));
        syncCustomPlatform();
        modal('playerModal').show();
    }

    // 把某些遊戲帳號的羈絆結束 (進度留在歷史)
    function endBondsWithMembers(memberIds) {
        data.accounts.forEach((acc) => {
            const ending = acc.bonds.filter((b) => memberIds.includes(b.partnerPlayerId));
            acc.bonds = acc.bonds.filter((b) => !memberIds.includes(b.partnerPlayerId));
            acc.history.unshift(...ending.map((b) => L.endBond(b, today())));
        });
    }

    $('playerForm').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const social = {
            platform: $('partnerPlatform').value,
            customPlatform: $('partnerPlatform').value === '其他' ? $('partnerCustomPlatform').value.trim() : '',
            handle: $('partnerHandle').value.trim(),
        };
        const rows = [...$('memberRows').querySelectorAll('.member-row')]
            .map((r) => ({ id: r.dataset.id || null, name: r.querySelector('.m-name').value.trim(), levelRaw: r.querySelector('.m-level').value }))
            .filter((r) => r.name || r.levelRaw.trim());
        if (rows.length === 0) { showToast('至少要有一個遊戲帳號', 'error'); return; }
        for (const r of rows) {
            if (!r.name) { showToast('遊戲帳號要填名稱', 'error'); return; }
            r.level = L.parseLevel(r.levelRaw);
            if (r.level === null) { showToast(`${r.name}：等級請輸入 ${L.LEVEL_MIN}–${L.LEVEL_MAX} 的整數`, 'error'); return; }
        }
        const existing = editingPlayerId && data.roster.find((x) => x.id === editingPlayerId);
        if (editingPlayerId && !existing) {
            modal('playerModal').hide();
            showToast('這位玩家已從名單移除', 'info');
            return;
        }
        // 同一個社群帳號已經在名單上 → 不重複建立
        const key = L.socialKey(social);
        const dup = key && data.roster.find((x) => x !== existing && L.socialKey(x.social) === key);
        if (dup) { showToast(`名單上已經有 ${L.playerName(dup)}，請到那位玩家的「編輯」新增遊戲帳號`, 'error'); return; }
        const removed = existing ? existing.members.filter((m) => !rows.some((r) => r.id === m.id)) : [];
        const removedBonded = removed.filter((m) => partnerBonds({ type: 'player', id: m.id }).length);
        if (removedBonded.length && !confirm(`移除遊戲帳號「${removedBonded.map((m) => m.name).join('、')}」？\n和它們羈絆中的帳號會結束羈絆，次數留在歷史紀錄。`)) return;
        const note = $('playerNote').value.trim();
        let created = null;
        commit(() => {
            if (existing) {
                endBondsWithMembers(removed.map((m) => m.id));
                existing.social = social;
                existing.note = note;
                existing.members = rows.map((r) => {
                    const old = r.id && existing.members.find((m) => m.id === r.id);
                    return old ? { ...old, name: r.name, level: r.level } : L.makeMember({ name: r.name, level: r.level });
                });
            } else {
                created = L.makePlayer({ social, note, members: rows.map((r) => ({ name: r.name, level: r.level })) });
                data.roster.push(created);
            }
        });
        modal('playerModal').hide();
        const saved = data.roster.find((p) => p.id === (existing || created).id);
        if (!saved) return;
        const name = L.playerName(saved);
        if (created && pickAfterCreateFor) {
            // 只有一個遊戲帳號 → 直接加入；有好幾個 → 回到選隊友讓使用者挑
            if (saved.members.length === 1) pickPartner(pickAfterCreateFor, { type: 'player', id: saved.members[0].id });
            else { showToast(`已把 ${name} 加入名單，請選要羈絆的遊戲帳號`); openPickModal(pickAfterCreateFor); }
        } else showToast(existing ? `已更新 ${name}` : `已把 ${name} 加入名單`);
    });

    // 從名單刪除：和他各遊戲帳號羈絆中的帳號先結束羈絆 (進度留在歷史)
    function deletePlayer(playerId) {
        const p = data.roster.find((x) => x.id === playerId);
        if (!p) return;
        const ids = p.members.map((m) => m.id);
        const bondedWith = [...new Set(ids.flatMap((id) => partnerBonds({ type: 'player', id }).map((x) => x.acc.name)))];
        if (!confirm(`從名單刪除「${L.playerName(p)}」和他的 ${p.members.length} 個遊戲帳號？` +
            (bondedWith.length ? `\n\n${bondedWith.join('、')} 和他的羈絆會結束，次數留在歷史紀錄。` : ''))) return;
        commit(() => {
            endBondsWithMembers(ids);
            data.roster = data.roster.filter((x) => x.id !== playerId);
        });
        showToast(`已從名單刪除 ${L.playerName(p)}`, 'info');
    }

    // ---------------- Modal：修改次數 ----------------
    let countsBondId = null;
    let countsAccountId = null;

    function openCountsModal(bondId) {
        const acc = currentAccount();
        const b = acc && findBond(acc, bondId);
        if (!b) return;
        countsBondId = bondId;
        countsAccountId = acc.id;
        const s = L.todayStatus(b, acc.level, data.settings, today());
        $('countsModalTitle').textContent = `修改次數 / 設定：${b.partnerGameName}`;
        $('countsSpg').value = b.staminaPerGame || '';
        $('countsSpg').placeholder = `預設 ${data.settings.staminaPerGame}`;
        $('countsCycle').value = b.cycleCount;
        $('countsToday').checked = s.completedToday;
        $('countsGames').value = b.gamesPlayed || 0;
        $('countsLimit').value = s.overridden ? s.limit : '';
        $('countsLimit').placeholder = `估算 ${s.estimate} 場`;
        $('countsLimitHint').textContent = `留空 = 用估算（等級差 ${s.diff}，約 ${s.stamina} 體 ÷ 每場 ${s.staminaPerGame} 體 = ${s.estimate} 場）。`;
        modal('countsModal').show();
    }

    $('countsForm').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const acc = data.accounts.find((a) => a.id === countsAccountId);
        const b = acc && findBond(acc, countsBondId);
        if (!b) return;
        const cycleCount = L.parseIntInRange($('countsCycle').value, 0, L.CYCLE_LENGTH - 1);
        const gamesPlayed = L.parseIntInRange($('countsGames').value, 0, 999);
        const limitRaw = $('countsLimit').value.trim();
        const limit = limitRaw === '' ? null : L.parseIntInRange(limitRaw, 1, 999);
        if (cycleCount === null) { showToast(`次數請輸入 0–${L.CYCLE_LENGTH - 1}`, 'error'); return; }
        if (gamesPlayed === null) { showToast('場數請輸入 0 以上的整數', 'error'); return; }
        if (limitRaw !== '' && limit === null) { showToast('上限請輸入 1 以上的整數，或留空', 'error'); return; }
        const spgRaw = $('countsSpg').value.trim();
        const spg = spgRaw === '' ? null : L.parseStaminaPerGame(spgRaw);
        if (spgRaw !== '' && spg === null) { showToast(`每場體力請輸入 1–${L.STAMINA_PER_GAME_MAX} 的整數`, 'error'); return; }
        // 每場體力改了、上限沒改：舊的修正場數不適用，改回估算
        const spgChanged = spg !== (b.staminaPerGame || null);
        const shownLimit = L.isOverrideValid(b, acc.level, data.settings) ? b.gamesOverride : null;
        const finalLimit = spgChanged && limit === shownLimit ? null : limit;
        commit(() => replaceBond(acc, L.setCounts({ ...b, staminaPerGame: spg },
            { cycleCount, completedToday: $('countsToday').checked, gamesPlayed, limit: finalLimit }, acc.level, data.settings, today())));
        modal('countsModal').hide();
        showToast('已更新');
    });

    // ---------------- 設定與備份 ----------------
    $('globalStaminaPerGame').addEventListener('change', (ev) => {
        const v = L.parseStaminaPerGame(ev.target.value);
        if (v === null) { showToast(`每場體力請輸入 1–${L.STAMINA_PER_GAME_MAX} 的整數`, 'error'); ev.target.value = data.settings.staminaPerGame; return; }
        if (v === data.settings.staminaPerGame) return;
        commit(() => { data.settings.staminaPerGame = v; });
        if (!$('toast').classList.contains('show')) showToast(`每場體力預設改為 ${v}`);
    });

    $('exportBtn').addEventListener('click', () => downloadJson(data, `bond_tracker_${today()}.json`));
    $('importBtn').addEventListener('click', () => $('importFile').click());
    $('importFile').addEventListener('change', async (ev) => {
        const file = ev.target.files[0];
        ev.target.value = '';
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            const next = S.sanitizeLocalData(parsed);
            if (!next) throw new Error('格式不符');
            if (!confirm(`載入備份會取代目前的資料（${next.accounts.length} 個帳號）；登入時雲端的資料也會一併被取代。

按「確定」會先自動下載目前資料的備份，再載入。`)) return;
            if (hasAnyData(data)) downloadJson(data, `bond_載入前_${today()}.json`);
            commit(() => { data = L.normalizeData(next, today()).data; fixCurrentAccount(); });
            showToast('已載入備份');
        } catch (e) {
            console.error(e);
            showToast('備份檔格式不正確', 'error');
        }
    });

    // ---------------- 懸浮工具箱 ----------------
    // 選單重建交給共用檔；共用檔沒載入時維持 HTML 裡寫死的連結
    function loadToolboxMenu() {
        if (window.MSShared && window.MSShared.loadToolboxMenu) window.MSShared.loadToolboxMenu(THIS_TOOL_ID);
        else console.warn('[TOOLBOX] 共用檔 shared.js 沒載入，使用內建連結');
    }

    // ---------------- 啟動 ----------------
    checkAuthCache();
    loadLocal();
    render();
    updateCloudStatus('offline', '離線模式 (資料存在本機)');
    initFirebaseAuth();
    loadToolboxMenu();

    // 換日時自動重畫 (頁面開著跨過 00:00)
    setInterval(() => { if (today() !== lastRenderedDate) render(); }, 30 * 1000);
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        pullFromOtherTabs();
        schedulePulledChanges();
        if (today() !== lastRenderedDate) render();
    });
});
