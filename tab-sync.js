// 分頁與雲端的三方合併 (瀏覽器：BondTabSync；Node：require)
(function (root) {
    'use strict';
    const L = typeof module !== 'undefined' && module.exports ? require('./bond.js') : root.BondLogic;
    const keys = {
        data: 'bond_tracker_data_v1', lastUid: 'bond_last_uid_v1', unsynced: 'bond_unsynced_v1',
        base: 'bond_sync_base_v1_', stamp: 'bond_sync_stamp_v1_', emptied: 'bond_emptied_v1',
        origin: 'bond_detached_uid_v1',   // 解除對應前屬於哪個帳號 (只用來決定上傳前要不要先問)
    };
    const clone = (d) => JSON.parse(JSON.stringify(d));
    const hasAnyData = (d) => d.accounts.length > 0 || d.roster.length > 0;
    const isWiped = (base, d) => !!base && ((base.accounts.length > 0 && d.accounts.length === 0)
        || (hasAnyData(base) && !hasAnyData(d)));

    function sanitizeLocalData(raw) {
        if (!raw || !Array.isArray(raw.accounts)) return null;
        const data = L.sanitizeData(raw);
        return raw.accounts.length > 0 && data.accounts.length === 0 ? null : data;
    }

    function parse(raw) {
        try { return JSON.parse(raw); } catch (e) { return null; }
    }
    function parseStamp(raw) {
        const s = parse(raw);
        return s && Number.isInteger(s.version) && (s.updatedAt === null || Number.isFinite(s.updatedAt)) ? s : null;
    }

    function resolveCloudLoad({ local, base, cloud, hasEdits, pendingWipe, today }) {
        const wiped = !!pendingWipe && isWiped(base, local);
        const pending = hasEdits && (base ? (!isWiped(base, local) || wiped) : hasAnyData(local));
        if (pending && base) {
            const merge = L.mergeData(base, local, cloud);
            const data = L.normalizeData(merge.data, today).data;
            // 兩台裝置各刪一部分、合起來刪光也算
            return { data, merge, changes: L.countChanges(base, local),
                wiped: wiped || isWiped(cloud, data), unsyncedLocal: null };
        }
        const needsBackup = hasAnyData(local) && (pending || isWiped(base, local));
        return { data: L.normalizeData(cloud, today).data, merge: null, changes: 0,
            wiped: false, unsyncedLocal: needsBackup ? local : null };
    }

    function resolveCloudWrite({ data, knownStamp, base, snapshot, today }) {
        const current = L.cloudStampOf(data);
        // 雲端文件不見了：不能當成「別台把資料都刪了」，直接寫回這台的內容 (版本接著往上加)
        if (!data) return { written: snapshot, merge: null, version: (knownStamp ? knownStamp.version : 0) + 1 };
        if (L.sameStamp(current, knownStamp)) return { written: snapshot, merge: null, version: current.version + 1 };
        const remote = L.sanitizeData(data);
        const merge = L.mergeData(base || L.emptyData(), snapshot, remote);
        return { written: L.normalizeData(merge.data, today).data, merge, remote, version: current.version + 1 };
    }

    function createTabState({ store, today = L.getGameDate }) {
        let owner = null;
        let base = null;
        let stamp = null;
        let stampRaw = null;
        let lastRaw = null;
        let lastData = L.emptyData();
        let edited = false;
        let detachedDirty = false;
        let pendingWipe = false;
        let exportedRaw = null;

        const localOwner = () => store.get(keys.lastUid) || null;
        const attached = () => localOwner() === owner;
        const mark = () => owner + '|' + (stampRaw || '');
        const normalize = (d) => L.normalizeData(d, today()).data;
        const unsynced = () => store.get(keys.unsynced) === '1';
        const set = (key, value) => store.get(key) === value || (value === null ? store.del(key) : store.set(key, value));

        // 先解開帳號對應；清除資料時，其他分頁就不會把它當成一次刪除。
        function detach(uid, clearData) {
            if (localOwner() !== uid || !store.del(keys.lastUid)) return false;
            if (clearData) {
                store.del(keys.data);
                store.del(keys.origin);
            } else set(keys.origin, uid);
            store.del(keys.base + uid);
            store.del(keys.stamp + uid);
            store.del(keys.unsynced);
            store.del(keys.emptied);
            return true;
        }

        function open() {
            owner = localOwner();
            const raw = store.get(keys.data);
            const clean = sanitizeLocalData(parse(raw));
            if (raw !== null && !clean) store.set(keys.data + '_corrupt_backup', raw);
            if (!clean && owner && store.get(keys.base + owner) !== null) {
                detach(owner, false);
                owner = localOwner();
            }
            stampRaw = owner ? store.get(keys.stamp + owner) : null;
            base = owner && clean ? sanitizeLocalData(parse(store.get(keys.base + owner))) : null;
            stamp = base ? parseStamp(stampRaw) : null;
            // 帳號不見了卻沒有刪光記號 (舊版留下、記號沒寫成)：不再算是這個帳號的資料，
            // 否則之後新增一個帳號，其他帳號就會被當成刪除
            if (clean && isWiped(base, clean) && !matchesStoredWipe(clean)) {
                const wasUnsynced = unsynced();
                detach(owner, false);
                if (wasUnsynced) set(keys.unsynced, '1');
                owner = localOwner();
                base = stamp = stampRaw = null;
            }
            lastRaw = raw;
            lastData = normalize(clean || L.emptyData());
            edited = detachedDirty = false;
            pendingWipe = matchesStoredWipe(lastData);
            exportedRaw = null;
            return clone(lastData);
        }

        function matchesStoredWipe(data) {
            return !!owner && (stampRaw === null || !!stamp) && isWiped(base, data)
                && store.get(keys.emptied) === mark();
        }

        function isPendingWipe(data) {
            if (!owner || !pendingWipe || !isWiped(base, data)) return false;
            return !attached() || (store.get(keys.stamp + owner) === stampRaw && matchesStoredWipe(data));
        }

        function adoptSync() {
            if (!owner) return;
            const raw = store.get(keys.stamp + owner);
            if (raw === stampRaw) return;
            const nextStamp = parseStamp(raw);
            const nextBase = sanitizeLocalData(parse(store.get(keys.base + owner)));
            if (!nextStamp || !nextBase || (stamp && nextStamp.version < stamp.version)) return;
            base = nextBase;
            stamp = nextStamp;
            stampRaw = raw;
        }

        function pull(data) {
            if (!attached()) return { data, changed: false };
            const raw = store.get(keys.data);
            const remote = raw === lastRaw ? lastData : sanitizeLocalData(parse(raw));
            let merge = null;
            const local = data;
            // 執行期間資料消失或損毀時保留記憶體中的副本。
            if (raw === null || !remote) return { data, changed: false };
            // 先採用新的基準與版本：別分頁刪光並同步完成後記號已清掉，要用新基準判斷
            const kept = [base, stamp, stampRaw];
            adoptSync();
            // 帳號全空卻沒有刪光記號 (例如舊版分頁沒登入時清空)：一樣保留記憶體，不當成刪光。
            // 正常的刪光是資料先寫、記號後寫，記號寫好會再併入一次
            if (raw !== lastRaw && !isWiped(base, data) && isWiped(base, remote) && !matchesStoredWipe(remote)) {
                [base, stamp, stampRaw] = kept;   // 資料沒跟上，基準與版本也不能先換
                return { data, changed: false };
            }
            if (raw !== lastRaw) {
                merge = L.mergeData(lastData, data, remote);
                data = normalize(merge.data);
                lastRaw = raw;
                lastData = clone(remote);
            }
            pendingWipe = isWiped(base, data) && matchesStoredWipe(remote);
            return { data, changed: !L.sameData(local, data), merge, local, remote };
        }

        // 資料 → 基準 → 版本 → 未上傳 → 刪光。資料沒寫成就停止；基準或版本沒寫成仍要寫未上傳，
        // 否則已存到本機的修改重新整理後會被當成已同步而消失 (資料新、基準舊不會造成誤刪)。
        function persist(data, dirty, wiped) {
            const raw = JSON.stringify(data);
            if (!set(keys.data, raw)) return false;
            lastRaw = raw;
            lastData = clone(data);
            const synced = !owner || !base || (set(keys.base + owner, JSON.stringify(base))
                && (!stamp || set(keys.stamp + owner, stampRaw)));
            if (!set(keys.unsynced, dirty ? '1' : null)) return false;
            if (!synced) { set(keys.emptied, null); return false; }
            return set(keys.emptied, wiped ? mark() : null);
        }

        // commit 已先整理本分頁的內容；pull 有合併時會再整理合併結果。
        function write(data, { before, userUid }) {
            const local = data;
            const result = pull(data);
            data = result.data;
            // 這分頁自己刪光，或和別分頁剛做的刪除合起來刪光 (別分頁已有有效記號的不算這次刪的)
            const wipedHere = !isWiped(base, before) && isWiped(base, local);
            const deletedAll = wipedHere || (!isWiped(base, before) && !pendingWipe && isWiped(base, data));
            edited = true;
            let localOnlyWipe = false;
            // 未登入，或登入的不是這份資料的帳號：只刪這台電腦，不當成要刪雲端
            if (deletedAll && owner && userUid !== owner) {
                localOnlyWipe = true;
                if (attached()) detach(owner, false);
                owner = base = stamp = stampRaw = null;
                pendingWipe = false;
            }
            const wiped = isWiped(base, data) && !!owner
                && (isPendingWipe(data) || (userUid === owner && deletedAll));
            if (attached()) {
                pendingWipe = persist(data, true, wiped) && wiped;
            } else {
                pendingWipe = wiped;
                detachedDirty = true;
            }
            return { ...result, data, localOnlyWipe };
        }

        function setSync(newBase, newStamp) {
            base = clone(newBase);
            stamp = { ...newStamp };
            stampRaw = JSON.stringify(stamp);
        }

        // 呼叫端已併入其他分頁的修改，並完成帳號確認。
        function replaceForCloud(uid, data, newBase, newStamp, dirty, wiped) {
            const previous = localOwner();
            const previousRaw = store.get(keys.data);
            owner = uid;
            setSync(newBase, newStamp);
            edited = detachedDirty = dirty;
            pendingWipe = dirty && !!wiped && isWiped(base, data);
            lastRaw = previousRaw;
            lastData = sanitizeLocalData(parse(previousRaw)) || L.emptyData();
            if (!set(keys.lastUid, uid)) return;
            set(keys.origin, null);
            if (persist(data, dirty, pendingWipe)) detachedDirty = false;
            else if (previous !== uid && attached() && lastRaw === previousRaw && previousRaw !== JSON.stringify(data)) {
                // 資料寫入失敗時，把資料原先的帳號對應還原。
                set(keys.lastUid, previous);
            }
        }

        function commitCloudSave({ uid, snapshot, written, stamp: newStamp, data }) {
            const pulled = pull(data);
            data = pulled.data;
            const local = data;
            const wasWiped = isPendingWipe(data);
            let merge = null;
            if (owner === uid && (!stamp || stamp.version <= newStamp.version)) {
                if (pulled.changed || !L.sameData(written, snapshot)) {
                    merge = L.mergeAfterCloudSave(base || L.emptyData(), snapshot, data, written);
                    data = normalize(merge.data);
                }
                setSync(written, newStamp);
            }
            const dirty = isDirtyAgainstBase(data);
            edited = dirty;
            // 快照還有帳號、存檔期間才刪光 (例如第一個帳號上傳途中刪掉) 也要留記號
            pendingWipe = dirty && isWiped(base, data) && (wasWiped || (owner === uid && !isWiped(base, snapshot)));
            if (attached() && owner === uid) persist(data, dirty, pendingWipe);
            else detachedDirty = dirty;
            return { data, dirty, pulled, merge, local, remote: written };
        }

        const hasEdits = () => edited || detachedDirty || (attached() && unsynced());
        const isDirtyAgainstBase = (data) => !base || !L.sameData(data, base);
        const isDirty = (data) => base ? isDirtyAgainstBase(data) : hasEdits();
        const hasLocalEdits = (data) => isDirtyAgainstBase(data) && hasEdits();
        const needsBackup = (data) => isDirty(data) && (hasAnyData(data) || isPendingWipe(data));

        function clear(uid) {
            detach(uid, true);
            return open();
        }

        return { open, attached, pull, write, replaceForCloud, commitCloudSave, isDirty, hasLocalEdits, needsBackup, isPendingWipe, clear,
            baseFor: (uid) => owner && owner === uid ? base : null,
            getStamp: () => stamp,
            getOwner: () => owner,
            getOrigin: () => owner || store.get(keys.origin) || null,
            markExported: (data) => { exportedRaw = JSON.stringify(data); },
            alreadyExported: (data) => exportedRaw !== null && exportedRaw === JSON.stringify(data),
        };
    }

    const api = { keys, createTabState, resolveCloudLoad, resolveCloudWrite, isWiped, hasAnyData, sanitizeLocalData };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.BondTabSync = api;
})(this);
