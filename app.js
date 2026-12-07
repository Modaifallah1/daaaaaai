// Batch Processor V2 — Pure Browser WebApp (No Python, No Oracle, No Binaries)

const LS_SETTINGS_KEY = "bp_v2_web_settings";
const LS_CORRECTIONS_KEY = "bp_v2_web_corrections";
const LS_DONE_KEY = "bp_v2_web_done";
const LS_PENDING_WIPE_KEY = "bp_v2_pending_pdf_wipe";
const LS_PDF_SIZE_MAP_KEY = "bp_v2_pdf_cache_sizes";
const LS_RIGHT_PANEL_WIDTH_KEY = "bp_v2_right_panel_width";
const LS_NO_CONS_KEY = "bp_v2_no_cons_active";
const IDB_NAME = "BP_V2_WebCache";
const IDB_VERSION = 4;
const IDB_STORE = "analyses";
const IDB_PDF_STORE = "pdf_blobs";
const IDB_BATCH_STORE = "batch_index";
const IDB_HANDLE_STORE = "app_handles";
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const RAM_PDF_CACHE_MAX_BYTES = 150 * 1024 * 1024; // 150 MB RAM LRU bound

const VALID_ACTS = Array.isArray(window.BP_VALID_ACTS) ? window.BP_VALID_ACTS : [];
const VALID_ACTS_BY_LOWER = {};
for (const a of VALID_ACTS) {
    VALID_ACTS_BY_LOWER[a.trim().toLowerCase()] = a;
}

const SERVICE_TYPE_MAP = {
    "hos-ip-srv": "152",
    "hos-ip-ci": "249",
    "hos-ip-cr": "251",
    "hos-ip-prx": "250",
    "hos-icu-srv": "154",
};

const STATE = {
    settings: loadSettings(),
    corrections: loadCorrections(),
    doneMap: loadDoneMap(),
    folderName: "",
    files: [], // { name, file, handle, claimNum, cachedLocal, dotState, ... }
    currentIndex: -1,
    activePdfDoc: null,
    activePdfBlobUrl: null,
    activePdfZoom: 1.0,
    activePdfUseNativeFit: true,
    activePdfFitScale: 1.0,
    activePdfObserver: null,
    activePdfRendered: new Set(),
    activePdfRendering: new Set(),
    activePdfPageCount: 0,
    activePdfCurrentPage: 1,
    isBatchRunning: false,
    batchCancelRequested: false,
    batchGeneration: 0,
    prepromptGeneration: 0,
    priorityDownloadIdx: null,
    isDbIndexing: false,
    dbIndexCancelled: false,
    dirListCancelled: false,
    pendingPreLoad: null,
    activeDirHandle: null,
    activeBatchRelPath: "",
    liveIndexedFolders: new Map(), // relPath -> record (instant search during active scan)
    liveSearchTarget: "",
    inMemoryCache: new Map(),
    ramPdfCache: new Map(), // pdfKey -> Uint8Array
    ramPdfBytes: 0,
    pendingPdfReads: new Map(), // pdfKey -> Promise<Uint8Array>
    parentSubfolderFiles: new Map(), // folderName -> File[] (for file:// session)
    noConsActive: (() => { try { return localStorage.getItem("bp_v2_no_cons_active") === "1"; } catch (e) { return false; } })(),
    savedConsPct: 10,
};

// ===== STORAGE HELPERS =====
function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function loadSettings() {
    const base = deepClone(window.BP_DEFAULT_SETTINGS || {
        gemini_key: "",
        gemini_model: "gemini-3.5-flash-lite",
        mode: "full_analysis",
        extraction: { description_column: "الجهة", amount_column: "المبلغ", consumables_deduction_pct: 10 },
        overhead_rate: 21,
        always_deduct: ["Procalcitonin", "d dimer", "vitamin D"],
        preprompt_count: 3,
        clear_on_exit: false,
        pdf_viewer: "native",
    });
    try {
        const raw = localStorage.getItem(LS_SETTINGS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            return {
                clear_on_exit: false,
                pdf_viewer: "native",
                ...base,
                ...parsed,
                extraction: { ...base.extraction, ...(parsed.extraction || {}) },
            };
        }
    } catch (e) {
        console.warn("Settings load fallback:", e);
    }
    return base;
}

function persistSettings() {
    try {
        localStorage.setItem(LS_SETTINGS_KEY, JSON.stringify(STATE.settings));
    } catch (e) {
        console.warn("Settings save error:", e);
    }
}

function loadCorrections() {
    const base = deepClone(window.BP_DEFAULT_CORRECTIONS || {});
    try {
        const raw = localStorage.getItem(LS_CORRECTIONS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed;
            }
        }
    } catch (e) {
        console.warn("Corrections load fallback:", e);
    }
    return base;
}

function persistCorrections() {
    try {
        localStorage.setItem(LS_CORRECTIONS_KEY, JSON.stringify(STATE.corrections));
    } catch (e) {
        console.warn("Corrections save error:", e);
    }
}

function loadDoneMap() {
    try {
        const raw = localStorage.getItem(LS_DONE_KEY);
        if (raw) return JSON.parse(raw) || {};
    } catch (e) { /* ignore */ }
    return {};
}

function persistDoneMap() {
    try {
        localStorage.setItem(LS_DONE_KEY, JSON.stringify(STATE.doneMap));
    } catch (e) { /* ignore */ }
}

function openCacheDB() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) {
            reject(new Error("IndexedDB unavailable"));
            return;
        }
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
                db.createObjectStore(IDB_STORE, { keyPath: "key" });
            }
            if (!db.objectStoreNames.contains(IDB_PDF_STORE)) {
                db.createObjectStore(IDB_PDF_STORE, { keyPath: "key" });
            }
            if (db.objectStoreNames.contains(IDB_BATCH_STORE)) {
                db.deleteObjectStore(IDB_BATCH_STORE);
            }
            db.createObjectStore(IDB_BATCH_STORE, { keyPath: "relPath" });
            if (!db.objectStoreNames.contains(IDB_HANDLE_STORE)) {
                db.createObjectStore(IDB_HANDLE_STORE, { keyPath: "id" });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IDB open failed"));
    });
}

function makeCacheKey(filename, mode) {
    const prefix = mode === "data_entry" ? "de:" : "fa:";
    return `${prefix}${STATE.folderName.toLowerCase()}/${filename.toLowerCase()}`;
}

function makePdfBlobKey(filename) {
    return `${STATE.folderName.toLowerCase()}/${filename.toLowerCase()}`;
}

function putRamPdfCache(pdfKey, uint8) {
    if (STATE.ramPdfCache.has(pdfKey)) {
        STATE.ramPdfBytes -= STATE.ramPdfCache.get(pdfKey).byteLength;
        STATE.ramPdfCache.delete(pdfKey);
    }
    while (STATE.ramPdfBytes + uint8.byteLength > RAM_PDF_CACHE_MAX_BYTES && STATE.ramPdfCache.size > 0) {
        const oldestKey = STATE.ramPdfCache.keys().next().value;
        const oldestVal = STATE.ramPdfCache.get(oldestKey);
        STATE.ramPdfBytes -= oldestVal.byteLength;
        STATE.ramPdfCache.delete(oldestKey);
    }
    STATE.ramPdfCache.set(pdfKey, uint8);
    STATE.ramPdfBytes += uint8.byteLength;
}

async function getCachedPdfBlob(filename) {
    const key = makePdfBlobKey(filename);
    if (STATE.ramPdfCache.has(key)) {
        const bytes = STATE.ramPdfCache.get(key);
        putRamPdfCache(key, bytes); // refresh LRU
        return bytes.slice();
    }
    try {
        const db = await openCacheDB();
        const entry = await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_PDF_STORE, "readonly");
            const req = tx.objectStore(IDB_PDF_STORE).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        db.close();
        if (entry && entry.bytes) {
            const uint8 = entry.bytes instanceof ArrayBuffer
                ? new Uint8Array(entry.bytes)
                : new Uint8Array(entry.bytes.buffer || entry.bytes);
            if (uint8.byteLength > 0) {
                putRamPdfCache(key, uint8);
                return uint8.slice();
            }
        }
    } catch (e) { /* ignore IDB read failures */ }
    return null;
}

function loadPdfSizeMap() {
    try {
        const raw = localStorage.getItem(LS_PDF_SIZE_MAP_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        }
    } catch (e) { /* ignore */ }
    return {};
}

function persistPdfSizeMap(sizeMap) {
    try {
        localStorage.setItem(LS_PDF_SIZE_MAP_KEY, JSON.stringify(sizeMap));
    } catch (e) { /* ignore */ }
}

async function putCachedPdfBlob(filename, uint8) {
    const key = makePdfBlobKey(filename);
    const storedCopy = uint8.slice();
    putRamPdfCache(key, storedCopy);
    const sizeMap = loadPdfSizeMap();
    sizeMap[key] = storedCopy.byteLength;
    persistPdfSizeMap(sizeMap);
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_PDF_STORE, "readwrite");
            tx.objectStore(IDB_PDF_STORE).put({
                key,
                bytes: storedCopy.buffer.slice(0),
                size: storedCopy.byteLength,
                timestamp: Date.now(),
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) {
        console.warn("IDB PDF blob save error:", e);
    }
    refreshCacheStats();
}

async function refreshCacheStats() {
    const label = document.getElementById("cacheStatsText");
    if (!label) return new Set();
    try {
        const db = await openCacheDB();
        const keys = await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_PDF_STORE, "readonly");
            const req = tx.objectStore(IDB_PDF_STORE).getAllKeys();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });

        const sizeMap = loadPdfSizeMap();
        const missing = keys.filter((k) => typeof sizeMap[k] !== "number");
        if (missing.length > 0) {
            await new Promise((resolve) => {
                const tx = db.transaction(IDB_PDF_STORE, "readonly");
                const store = tx.objectStore(IDB_PDF_STORE);
                for (const k of missing) {
                    const req = store.get(k);
                    req.onsuccess = () => {
                        const row = req.result;
                        sizeMap[k] = row ? (row.size || row.bytes?.byteLength || 0) : 0;
                    };
                }
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            });
            persistPdfSizeMap(sizeMap);
        }
        db.close();

        const keySet = new Set(keys);
        let totalBytes = 0;
        for (const k of keys) totalBytes += (sizeMap[k] || 0);
        const mb = (totalBytes / (1024 * 1024)).toFixed(1);
        label.textContent = `Cache: ${keys.length} PDFs (${mb} MB)`;
        return keySet;
    } catch (e) {
        label.textContent = "Cache: ready";
        return new Set();
    }
}

async function readFileWithProgress(fileObj, onProgress) {
    if (typeof fileObj.stream !== "function") {
        return new Uint8Array(await fileObj.arrayBuffer());
    }
    const reader = fileObj.stream().getReader();
    const chunks = [];
    let received = 0;
    let lastReport = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) {
                chunks.push(value);
                received += value.byteLength;
                const now = Date.now();
                if (onProgress && (now - lastReport >= 350 || (fileObj.size > 0 && received >= fileObj.size))) {
                    lastReport = now;
                    onProgress(received, fileObj.size || 0);
                }
            }
        }
    } finally {
        try { reader.releaseLock(); } catch (e) { /* ignore */ }
    }
    if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
        return chunks[0];
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

async function refreshItemFileHandle(item) {
    if (!STATE.activeDirHandle && STATE.activeBatchRelPath) {
        const parentHandle = await loadParentHandle();
        if (parentHandle) {
            try {
                STATE.activeDirHandle = await resolveBatchHandleByPath(parentHandle, STATE.activeBatchRelPath);
            } catch (e) { /* ignore */ }
        }
    }
    if (!STATE.activeDirHandle) return item.handle || null;

    // 1. Direct lookup on current directory handle
    try {
        const fresh = await STATE.activeDirHandle.getFileHandle(item.name);
        if (fresh) {
            item.handle = fresh;
            return fresh;
        }
    } catch (err) {
        // 2. If directory handle went stale over SMB/VPN, re-resolve from parent_dir
        if (STATE.activeBatchRelPath) {
            try {
                const parentHandle = await loadParentHandle();
                if (parentHandle) {
                    STATE.activeDirHandle = await resolveBatchHandleByPath(parentHandle, STATE.activeBatchRelPath);
                    const fresh = await STATE.activeDirHandle.getFileHandle(item.name);
                    if (fresh) {
                        item.handle = fresh;
                        return fresh;
                    }
                }
            } catch (resolveErr) { /* fall through to case-insensitive scan */ }
        }
    }

    // 3. Fallback: case-insensitive scan of active directory entries
    try {
        const targetLower = item.name.toLowerCase();
        for await (const entry of STATE.activeDirHandle.values()) {
            if (entry.kind === "file" && entry.name.toLowerCase() === targetLower) {
                item.handle = entry;
                return entry;
            }
        }
    } catch (scanErr) { /* ignore */ }

    return item.handle || null;
}

async function ensurePdfBytes(item, { quiet = false } = {}) {
    const pdfKey = makePdfBlobKey(item.name);

    // 1. RAM LRU hit
    if (STATE.ramPdfCache.has(pdfKey)) {
        item.cachedLocal = true;
        return STATE.ramPdfCache.get(pdfKey).slice();
    }

    // 2. Deduplicate concurrent reads (e.g. viewer + AI needing same PDF)
    if (STATE.pendingPdfReads.has(pdfKey)) {
        const shared = await STATE.pendingPdfReads.get(pdfKey);
        return shared.slice();
    }

    const readPromise = (async () => {
        // 3. IndexedDB local cache hit (zero VPN traffic!)
        const idbBytes = await getCachedPdfBlob(item.name);
        if (idbBytes) {
            item.cachedLocal = true;
            item.error = "";
            const idx = STATE.files.indexOf(item);
            if (idx >= 0) updateSidebarRowDot(idx);
            return idbBytes;
        }

        // 4. Read from disk / VPN share with fresh handle + streaming retries
        const idx = STATE.files.indexOf(item);
        const prevDot = item.dotState;
        const restoreDot = (prevDot === "idle" || prevDot === "error") ? "idle" : prevDot;
        if (prevDot === "idle" || prevDot === "error") {
            item.dotState = "downloading";
            if (idx >= 0) updateSidebarRowDot(idx);
        }
        if (!quiet) {
            setStatus(`⬇ Downloading ${item.name} from folder/VPN into local cache...`, "var(--accent)");
        }

        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                if ((attempt > 0 || (!item.handle && !item.file)) && (item.handle || STATE.activeDirHandle)) {
                    await refreshItemFileHandle(item);
                }
                const fileObj = item.handle ? await item.handle.getFile() : item.file;
                if (!fileObj) throw new Error("No file handle available");

                const uint8 = await readFileWithProgress(fileObj, quiet ? null : (loaded, total) => {
                    const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
                    const totalText = total > 0 ? ` / ${(total / (1024 * 1024)).toFixed(1)} MB` : " MB";
                    setStatus(`⬇ Downloading ${item.name}... ${loadedMb}${totalText}`, "var(--accent)");
                });
                if (!uint8.byteLength) throw new Error("Empty PDF buffer");
                await putCachedPdfBlob(item.name, uint8);
                item.cachedLocal = true;
                item.error = "";
                if (item.dotState === "downloading" || item.dotState === "error") item.dotState = restoreDot;
                if (idx >= 0) updateSidebarRowDot(idx);
                return uint8;
            } catch (err) {
                lastErr = err;
                if (attempt < 2) {
                    await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
                }
            }
        }
        const errMsg = lastErr?.message || String(lastErr || `Failed reading ${item.name}`);
        item.error = errMsg;
        if (item.dotState === "downloading" || item.dotState === "idle") item.dotState = "error";
        if (idx >= 0) updateSidebarRowDot(idx);
        if (!quiet) {
            setStatus(`⚠ Failed opening ${item.name} from VPN share: ${errMsg}`, "var(--danger)");
        }
        throw lastErr || new Error(errMsg);
    })();

    STATE.pendingPdfReads.set(pdfKey, readPromise);
    try {
        const res = await readPromise;
        return res.slice();
    } finally {
        STATE.pendingPdfReads.delete(pdfKey);
    }
}

async function getAllCachedAnalysesForFolder(folderName, mode) {
    const result = new Map();
    const prefix = mode === "data_entry" ? "de:" : "fa:";
    const folderPrefix = `${prefix}${String(folderName || "").toLowerCase()}/`;
    const now = Date.now();
    try {
        const db = await openCacheDB();
        const rows = await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readonly");
            const range = IDBKeyRange.bound(folderPrefix, folderPrefix + "\uffff");
            const req = tx.objectStore(IDB_STORE).getAll(range);
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
        db.close();
        for (const entry of rows) {
            if (entry && entry.key && (now - entry.timestamp < CACHE_MAX_AGE_MS)) {
                STATE.inMemoryCache.set(entry.key, entry);
                result.set(entry.key, entry.data);
            }
        }
    } catch (e) {
        // Fallback silently
    }
    return result;
}

async function getCachedAnalysis(filename, mode) {
    const key = makeCacheKey(filename, mode);
    if (STATE.inMemoryCache.has(key)) {
        const entry = STATE.inMemoryCache.get(key);
        if (Date.now() - entry.timestamp < CACHE_MAX_AGE_MS) {
            return deepClone(entry.data);
        }
        STATE.inMemoryCache.delete(key);
    }
    try {
        const db = await openCacheDB();
        const entry = await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readonly");
            const req = tx.objectStore(IDB_STORE).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        db.close();
        if (entry && (Date.now() - entry.timestamp < CACHE_MAX_AGE_MS)) {
            STATE.inMemoryCache.set(key, entry);
            return deepClone(entry.data);
        }
    } catch (e) {
        // Fallback already checked
    }
    return null;
}

async function putCachedAnalysis(filename, mode, data) {
    const key = makeCacheKey(filename, mode);
    const record = { key, mode, data: deepClone(data), timestamp: Date.now() };
    STATE.inMemoryCache.set(key, record);
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            tx.objectStore(IDB_STORE).put(record);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) {
        // Ignore IDB failures silently
    }
}

async function deleteCachedAnalysis(filename, mode) {
    const key = makeCacheKey(filename, mode);
    STATE.inMemoryCache.delete(key);
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            tx.objectStore(IDB_STORE).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) { /* ignore */ }
}

async function clearPdfBlobCache({ silent = false } = {}) {
    STATE.ramPdfCache.clear();
    STATE.ramPdfBytes = 0;
    STATE.pendingPdfReads.clear();
    for (const f of STATE.files) f.cachedLocal = false;
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_PDF_STORE, "readwrite");
            tx.objectStore(IDB_PDF_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) { /* ignore */ }
    try { localStorage.removeItem(LS_PENDING_WIPE_KEY); } catch (e) { /* ignore */ }
    try { localStorage.removeItem(LS_PDF_SIZE_MAP_KEY); } catch (e) { /* ignore */ }
    await refreshCacheStats();
    renderSidebarList();
    if (!silent) setStatus("🗑 Local downloaded PDF cache cleared", "var(--success)");
}

async function clearAnalysisCache({ silent = false } = {}) {
    STATE.inMemoryCache.clear();
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            tx.objectStore(IDB_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) { /* ignore */ }
    if (!silent) setStatus("🗑 Local analysis cache cleared", "var(--success)");
}

async function wipeAllLocalCache() {
    cancelBatchRun();
    await clearPdfBlobCache({ silent: true });
    await clearAnalysisCache({ silent: true });
    for (const f of STATE.files) {
        if (f.dotState !== "done") f.dotState = "idle";
    }
    renderSidebarList();
    setStatus("🧹 Wiped all local PDF bytes & analysis cache — safe to exit", "var(--success)");
}

// ===== FILENAME & SORT HELPERS =====
function extractTrailingClaimNum(filename) {
    const stem = String(filename || "").replace(/\.pdf$/i, "").trim();
    const match = stem.match(/-(\d+)$/);
    if (!match) return null;
    const num = parseInt(match[1], 10);
    return Number.isNaN(num) ? null : num;
}

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function naturalCompare(a, b) {
    return NATURAL_COLLATOR.compare(a, b);
}

function getClaimCodeFromFilename(filename) {
    return String(filename || "").replace(/\.pdf$/i, "").trim();
}

function mapServiceType(svcText) {
    const clean = String(svcText || "").trim().toLowerCase();
    if (!clean) return "MANUAL";
    if (SERVICE_TYPE_MAP[clean]) return SERVICE_TYPE_MAP[clean];
    for (const [k, v] of Object.entries(SERVICE_TYPE_MAP)) {
        if (clean.includes(k) || k.includes(clean)) return v;
    }
    if (clean.includes("srv") || clean.includes("service")) return "152";
    if (clean.includes("prx")) return "250";
    if (clean.includes("icu")) return "154";
    return "MANUAL";
}

// ===== UI STATUS & MODE =====
function setStatus(msg, color = "var(--text-muted)") {
    const bar = document.getElementById("statusBar");
    bar.textContent = msg;
    bar.style.color = color;
}

function applyModeUI() {
    const mode = STATE.settings.mode || "full_analysis";
    const badge = document.getElementById("modeBadge");
    const btnAnalyze = document.getElementById("btnAnalyze");
    const btnBatch = document.getElementById("btnBatchAnalyze");
    const notesPanel = document.getElementById("deductionNotesPanel");

    if (mode === "data_entry") {
        badge.textContent = "Data Entry";
        badge.style.background = "rgba(16, 185, 129, 0.2)";
        badge.style.color = "#34d399";
        btnAnalyze.textContent = "⚡ Extract Approval & Acts";
        btnBatch.textContent = "⚡ Extract All (Data Entry)";
        notesPanel.style.display = "none";
    } else {
        badge.textContent = "Full Analysis";
        badge.style.background = "rgba(56, 189, 248, 0.15)";
        badge.style.color = "var(--accent)";
        btnAnalyze.textContent = "🔍 Analyze Full Bill";
        btnBatch.textContent = "⚡ Analyze All (3x3)";
    }
}

// ===== FOLDER SELECTION =====
function triggerFreshFileInput({ directory = false, multiple = true, accept = "" }, onFiles, onCancel) {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.style.display = "none";
    if (directory) {
        inp.setAttribute("webkitdirectory", "");
        inp.setAttribute("directory", "");
    } else if (multiple) {
        inp.multiple = true;
    }
    if (accept) inp.accept = accept;

    document.body.appendChild(inp);

    let finished = false;
    const cleanup = () => {
        if (inp.parentNode) inp.parentNode.removeChild(inp);
        window.removeEventListener("focus", focusFallback);
    };
    const focusFallback = () => {
        setTimeout(() => {
            if (!finished && (!inp.files || inp.files.length === 0)) {
                finished = true;
                cleanup();
                if (onCancel) onCancel();
            }
        }, 600);
    };

    inp.addEventListener("change", () => {
        finished = true;
        const files = Array.from(inp.files || []);
        cleanup();
        if (files.length > 0) {
            onFiles(files);
        } else if (onCancel) {
            onCancel();
        }
    });
    inp.addEventListener("cancel", () => {
        if (finished) return;
        finished = true;
        cleanup();
        if (onCancel) onCancel();
    });
    window.addEventListener("focus", focusFallback, { once: true });

    inp.click();
}

async function selectFolder() {
    const canUsePicker = window.location.protocol !== "file:" && typeof window.showDirectoryPicker === "function";
    if (canUsePicker) {
        try {
            const dirHandle = await window.showDirectoryPicker({ mode: "read" });
            openPreLoadBatchModal(dirHandle, dirHandle.name, "");
            return;
        } catch (err) {
            if (err && err.name === "AbortError") {
                setStatus("Folder selection cancelled", "var(--text-muted)");
                return;
            }
            console.warn("Directory picker fallback to webkitdirectory input:", err);
        }
    }

    setStatus("📂 Choose batch folder (note: Chrome scans subfolders here — use 📄 PDFs on slow VPN)", "var(--accent)");
    triggerFreshFileInput(
        { directory: true },
        (files) => handleFolderFilesArray(files),
        () => setStatus("Ready — use 📄 PDFs (fast) or host over https/localhost for instant folder access", "var(--text-muted)")
    );
}

function selectPdfFilesDirect() {
    setStatus("📄 Select PDF files inside your batch folder (Ctrl+A → Open)...", "var(--accent)");
    triggerFreshFileInput(
        { directory: false, multiple: true, accept: ".pdf,application/pdf" },
        (files) => {
            const pdfs = files.filter((f) => /\.pdf$/i.test(f.name));
            if (!pdfs.length) {
                setStatus("No PDF files selected", "var(--warning)");
                return;
            }
            // Infer batch name from prefix (e.g. 219603-264.pdf -> Batch_219603)
            const firstMatch = pdfs[0].name.match(/^(\d+)-/);
            const inferredBatch = firstMatch ? `Batch_${firstMatch[1]}` : "Selected PDFs";
            loadFolderFiles(inferredBatch, pdfs.map((f) => ({ name: f.name, file: f, handle: null })));
        },
        () => setStatus("File selection cancelled", "var(--text-muted)")
    );
}

function handleFolderFilesArray(allFiles) {
    if (!allFiles || allFiles.length === 0) return;

    // Infer folder name from webkitRelativePath ("FolderName/file.pdf")
    let folderName = "Selected Folder";
    const firstRel = allFiles[0].webkitRelativePath || "";
    if (firstRel.includes("/")) {
        folderName = firstRel.split("/")[0] || folderName;
    }

    // Prefer top-level PDFs inside the selected folder; if none top-level, include nested PDFs
    const topLevelPdfs = allFiles.filter((f) => {
        if (!/\.pdf$/i.test(f.name)) return false;
        const rel = f.webkitRelativePath || "";
        return !rel || rel.split("/").length <= 2;
    });
    const pdfs = (topLevelPdfs.length > 0
        ? topLevelPdfs
        : allFiles.filter((f) => /\.pdf$/i.test(f.name)))
        .map((f) => ({ name: f.name, file: f, handle: null }));

    if (pdfs.length === 0) {
        setStatus(`No PDF files found in "${folderName}"`, "var(--warning)");
        return;
    }
    loadFolderFiles(folderName, pdfs);
}

function handleFolderInputChange(event) {
    handleFolderFilesArray(Array.from(event.target.files || []));
}

function createEmptyFileState(entry) {
    const doneKey = `${STATE.folderName.toLowerCase()}/${entry.name.toLowerCase()}`;
    const isDone = Boolean(STATE.doneMap[doneKey]);
    return {
        name: entry.name,
        file: entry.file || null,
        handle: entry.handle || null,
        cachedLocal: false,
        claimNum: extractTrailingClaimNum(entry.name),
        dotState: isDone ? "done" : "idle", // idle | downloading | busy | ready | done | error
        acts: [],
        original_acts: [],
        approval: "",
        icd: "",
        service_type: "",
        diagnosis: "",
        patient_name: "",
        report_patient_name: "",
        clinical_warning: "",
        flagged_items: [],
        deductions_applied: [],
        deductions_reviewed: false,
        overhead_deducted: 0,
        deduction_notes: "",
        consumables_pct: computeRandomizedConsumablesPct(),
        _manualConsPct: false,
        skip_finalize: false,
        error: "",
    };
}

async function loadFolderFiles(folderName, rawEntries, { dirHandle = null, relPath = "" } = {}) {
    cancelBatchRun();
    STATE.prepromptGeneration++;
    STATE.activeDirHandle = dirHandle;
    STATE.activeBatchRelPath = relPath || "";
    STATE.folderName = folderName;
    rawEntries.sort((a, b) => naturalCompare(a.name, b.name));

    STATE.files = rawEntries.map(createEmptyFileState);
    STATE.currentIndex = -1;
    clearEditorView();
    resetPdfViewer();

    document.getElementById("folderNameLabel").textContent = `📁 ${folderName} (${STATE.files.length} PDFs)`;
    document.getElementById("folderNameLabel").title = folderName;
    document.getElementById("btnBatchAnalyze").style.display = "flex";
    document.getElementById("sidebarRangeRow").style.display = "flex";
    const addRangeBtn = document.getElementById("btnAddDirectRange");
    if (addRangeBtn) addRangeBtn.style.display = dirHandle ? "inline-flex" : "none";

    // Restore dot indicator & local PDF blob cache status in 2 fast batch IndexedDB reads (zero VPN/blob reads!)
    const mode = STATE.settings.mode || "full_analysis";
    const [cachedBlobKeys, cachedAnalyses] = await Promise.all([
        refreshCacheStats(),
        getAllCachedAnalysesForFolder(folderName, mode),
    ]);
    for (const f of STATE.files) {
        if (cachedBlobKeys.has(makePdfBlobKey(f.name))) {
            f.cachedLocal = true;
        }
        const cached = cachedAnalyses.get(makeCacheKey(f.name, mode));
        if (cached) {
            hydrateFileStateFromResult(f, cached);
            if (f.dotState !== "done") f.dotState = "ready";
        }
    }

    renderSidebarList();

    // Show modal FIRST before triggering any VPN download so user can pick range / all
    openBatchActionModal();
    setStatus(`Loaded ${STATE.files.length} PDF(s) from "${folderName}" — Choose All or Range to start`, "var(--success)");
}

function clearFolder() {
    cancelBatchRun();
    STATE.isBatchRunning = false;
    STATE.prepromptGeneration++;
    STATE.activeDirHandle = null;
    STATE.activeBatchRelPath = "";
    STATE.folderName = "";
    STATE.files = [];
    STATE.currentIndex = -1;
    clearEditorView();
    resetPdfViewer();
    document.getElementById("folderNameLabel").textContent = "No folder selected";
    document.getElementById("btnBatchAnalyze").style.display = "none";
    document.getElementById("btnCancelBatch").style.display = "none";
    document.getElementById("sidebarRangeRow").style.display = "none";
    renderSidebarList();
    setStatus("Cleared folder");
}

function clearEditorView() {
    document.getElementById("warningBanner").style.display = "none";
    document.getElementById("diagnosisBanner").style.display = "none";
    document.getElementById("deductionNotesPanel").style.display = "none";
    document.getElementById("inpApproval").value = "";
    document.getElementById("inpIcd").value = "";
    document.getElementById("inpServiceType").value = "";
    document.getElementById("inpConsPct").value = "0";
    document.getElementById("totalAmount").textContent = "0.00";
    document.getElementById("analysisStatus").style.display = "none";
    const auditBtn = document.getElementById("btnReviewAudit");
    if (auditBtn) auditBtn.style.display = "none";
    document.getElementById("actsBody").innerHTML = '<tr><td colspan="5" style="text-align:center; padding:18px; color:var(--text-muted);">Select a folder and click a claim file to begin</td></tr>';
}

// ===== POST-FOLDER BATCH MODAL (ALL VS XXXX-YY RANGE) =====
function openBatchActionModal() {
    if (STATE.files.length === 0) return;

    const nums = STATE.files.map((f) => f.claimNum).filter((n) => n !== null);
    const minNum = nums.length ? Math.min(...nums) : null;
    const maxNum = nums.length ? Math.max(...nums) : null;

    const summaryEl = document.getElementById("batchModalSummary");
    const numberedText = minNum !== null
        ? `<br>Detected claim numbers (<code>XXXX-YY</code>): <b>${minNum}</b> to <b>${maxNum}</b> (${nums.length} numbered PDFs)`
        : `<br><span style="color:var(--warning);">No filenames ending in <code>XXXX-YY.pdf</code> detected.</span>`;
    summaryEl.innerHTML = `📁 <b>${escapeHtml(STATE.folderName)}</b> — <b>${STATE.files.length}</b> PDF file(s) loaded.${numberedText}`;

    const fromInp = document.getElementById("modalRangeFrom");
    const toInp = document.getElementById("modalRangeTo");
    fromInp.value = minNum !== null ? String(minNum) : "";
    toInp.value = maxNum !== null ? String(maxNum) : "";

    const btnAll = document.getElementById("btnModalAnalyzeAll");
    btnAll.textContent = (STATE.settings.mode === "data_entry")
        ? `⚡ Extract All (${STATE.files.length} PDFs)`
        : `⚡ Analyze All (${STATE.files.length} PDFs)`;

    updateRangeMatchPreview();
    document.getElementById("batchActionModal").style.display = "flex";
}

function closeBatchActionModal() {
    document.getElementById("batchActionModal").style.display = "none";
}

function getRangeIndices(fromVal, toVal) {
    const f = parseInt(fromVal, 10);
    const t = parseInt(toVal, 10);
    if (Number.isNaN(f) && Number.isNaN(t)) return [];
    const lo = Number.isNaN(f) ? t : (Number.isNaN(t) ? f : Math.min(f, t));
    const hi = Number.isNaN(t) ? f : (Number.isNaN(f) ? t : Math.max(f, t));

    const indices = [];
    STATE.files.forEach((item, idx) => {
        if (item.claimNum !== null && item.claimNum >= lo && item.claimNum <= hi) {
            indices.push(idx);
        }
    });
    return indices;
}

function updateRangeMatchPreview() {
    const fromVal = document.getElementById("modalRangeFrom").value;
    const toVal = document.getElementById("modalRangeTo").value;
    const infoEl = document.getElementById("modalRangeMatchInfo");
    const btnRange = document.getElementById("btnModalAnalyzeRange");

    const indices = getRangeIndices(fromVal, toVal);
    if (indices.length === 0) {
        infoEl.textContent = "No matching XXXX-YY PDFs in this range.";
        infoEl.style.color = "var(--warning)";
        btnRange.disabled = true;
    } else {
        const first = STATE.files[indices[0]].name;
        const last = STATE.files[indices[indices.length - 1]].name;
        infoEl.textContent = `Matches ${indices.length} file(s): ${first}${indices.length > 1 ? " … " + last : ""}`;
        infoEl.style.color = "var(--accent)";
        btnRange.disabled = false;
    }
}

// ===== SIDEBAR RENDER =====
function renderSidebarList() {
    const list = document.getElementById("fileList");
    document.getElementById("fileCount").textContent = `${STATE.files.length} files`;
    const doneTotal = STATE.files.filter((f) => f.dotState === "done").length;
    document.getElementById("doneCount").textContent = `${doneTotal} done`;

    if (STATE.files.length === 0) {
        list.innerHTML = '<div style="padding:20px; text-align:center; color:var(--text-muted); font-size:0.8rem;">Click <b>Select PDF Folder</b> to load claim PDFs</div>';
        return;
    }

    const fragment = document.createDocumentFragment();
    STATE.files.forEach((item, idx) => {
        const div = document.createElement("div");
        div.className = "file-item" + (idx === STATE.currentIndex ? " active" : "");
        div.dataset.idx = String(idx);

        const dot = document.createElement("span");
        dot.className = "dot " + dotClassFor(item.dotState);
        if (item.error) dot.title = item.error;

        const nameSpan = document.createElement("span");
        nameSpan.className = "file-name";
        nameSpan.textContent = item.name;
        nameSpan.title = item.name;

        div.appendChild(dot);
        div.appendChild(nameSpan);
        if (item.cachedLocal) {
            const tag = document.createElement("span");
            tag.className = "cache-tag";
            tag.textContent = "💾";
            tag.title = "Downloaded & cached locally (offline-ready)";
            div.appendChild(tag);
        }
        div.addEventListener("click", () => selectFile(idx));
        fragment.appendChild(div);
    });

    list.innerHTML = "";
    list.appendChild(fragment);
}

function dotClassFor(dotState) {
    switch (dotState) {
        case "downloading": return "dot-downloading";
        case "busy": return "dot-blue";
        case "ready": return "dot-green";
        case "done": return "dot-done";
        case "error": return "dot-yellow";
        default: return "dot-gray";
    }
}

function updateSidebarRowDot(idx) {
    const row = document.querySelector(`.file-item[data-idx="${idx}"]`);
    if (row) {
        const dot = row.querySelector(".dot");
        const item = STATE.files[idx];
        if (dot && item) {
            dot.className = "dot " + dotClassFor(item.dotState);
            dot.title = item.error || "";
            let tag = row.querySelector(".cache-tag");
            if (item.cachedLocal && !tag) {
                tag = document.createElement("span");
                tag.className = "cache-tag";
                tag.textContent = "💾";
                tag.title = "Downloaded & cached locally (offline-ready)";
                row.appendChild(tag);
            } else if (!item.cachedLocal && tag) {
                tag.remove();
            }
        }
    }
    const doneTotal = STATE.files.filter((f) => f.dotState === "done").length;
    document.getElementById("doneCount").textContent = `${doneTotal} done`;
}

// ===== SELECT FILE & RENDER EDITOR + PDF VIEWER =====
async function selectFile(idx, { skipPreprompt = false } = {}) {
    if (idx < 0 || idx >= STATE.files.length) return;
    STATE.currentIndex = idx;
    if (STATE.isBatchRunning) {
        STATE.priorityDownloadIdx = idx;
    }
    renderSidebarList();

    const activeRow = document.querySelector(`.file-item[data-idx="${idx}"]`);
    if (activeRow) activeRow.scrollIntoView({ block: "nearest" });

    const item = STATE.files[idx];

    // Update center editor immediately from memory (or cache)
    const mode = STATE.settings.mode || "full_analysis";
    if (!item.acts.length && !item.approval && !item.icd) {
        const cached = await getCachedAnalysis(item.name, mode);
        if (STATE.currentIndex !== idx) return;
        if (cached) {
            hydrateFileStateFromResult(item, cached);
            if (item.dotState === "idle") item.dotState = "ready";
            updateSidebarRowDot(idx);
        }
    }

    if (STATE.currentIndex !== idx) return;
    renderCurrentItemToEditor();
    const viewerOk = await loadPdfViewer(item);
    if (STATE.currentIndex !== idx) return;

    // Pop open Clinical Audit modal if this batch-analyzed claim still has unreviewed flagged items
    if (mode !== "data_entry" && item.flagged_items.length > 0 && !item.deductions_reviewed) {
        showDeductionModal(item);
    }

    // Trigger sequential background preloading + pre-prompting only if active PDF loaded cleanly
    if (viewerOk && !skipPreprompt && (STATE.settings.preprompt_count || 0) > 0 && !STATE.isBatchRunning) {
        prepromptNextFiles(idx);
    }
}

function reviewCurrentAuditFlags() {
    if (STATE.currentIndex < 0) return;
    const item = STATE.files[STATE.currentIndex];
    if (item && item.flagged_items.length > 0) {
        showDeductionModal(item);
    }
}

function renderCurrentItemToEditor() {
    if (STATE.currentIndex < 0) return;
    const item = STATE.files[STATE.currentIndex];

    document.getElementById("inpApproval").value = item.approval || "";
    document.getElementById("inpIcd").value = formatICDCode(item.icd || "");
    document.getElementById("inpServiceType").value = item.service_type || "";

    const consInp = document.getElementById("inpConsPct");
    if (STATE.noConsActive) {
        consInp.value = "0";
        consInp.disabled = true;
    } else {
        consInp.disabled = false;
        consInp.value = String(item.consumables_pct ?? 0);
    }

    // Global CONS toggle button state persists across all files
    updateNoConsButton(item);

    // Diagnosis banner
    const diagBanner = document.getElementById("diagnosisBanner");
    if (item.diagnosis) {
        diagBanner.style.display = "block";
        document.getElementById("diagnosisText").textContent = item.diagnosis;
    } else {
        diagBanner.style.display = "none";
    }

    // Status pill & Clinical Audit review button
    const auditBtn = document.getElementById("btnReviewAudit");
    if (auditBtn) {
        if ((STATE.settings.mode || "full_analysis") !== "data_entry" && item.flagged_items.length > 0) {
            auditBtn.style.display = "inline-flex";
            auditBtn.textContent = `⚠ Audit (${item.flagged_items.length})`;
        } else {
            auditBtn.style.display = "none";
        }
    }

    const pill = document.getElementById("analysisStatus");
    if (item.dotState === "busy") {
        pill.style.display = "inline-block";
        pill.textContent = "⏳ Analyzing...";
        pill.style.background = "rgba(56, 189, 248, 0.2)";
        pill.style.color = "var(--accent)";
    } else if (item.error) {
        pill.style.display = "inline-block";
        pill.textContent = `⚠ ${item.error.slice(0, 48)}`;
        pill.style.background = "rgba(245, 158, 11, 0.2)";
        pill.style.color = "var(--warning)";
    } else if (item.acts.length > 0 || item.approval || item.icd) {
        pill.style.display = "inline-block";
        pill.textContent = "✔ Extracted";
        pill.style.background = "rgba(16, 185, 129, 0.2)";
        pill.style.color = "#34d399";
    } else {
        pill.style.display = "none";
    }

    renderActsTable(item);
    checkWarnings(item);
    renderDeductionNotesPanel(item);
}

// ===== PDF VIEWER (CHROME BUILT-IN + PDF.JS OPTION) =====
function applyNativePdfSrc() {
    const frame = document.getElementById("nativePdfFrame");
    const blobUrl = STATE.activePdfBlobUrl;
    if (!frame || !blobUrl) return;
    const page = Math.max(1, STATE.activePdfCurrentPage || 1);
    const zoomPct = Math.round((STATE.activePdfZoom || 1.0) * 100);
    const hash = STATE.activePdfUseNativeFit
        ? `page=${page}&view=FitH`
        : `page=${page}&zoom=${zoomPct}`;
    const targetUrl = `${blobUrl}#${hash}`;
    frame.src = "about:blank";
    requestAnimationFrame(() => {
        if (STATE.activePdfBlobUrl === blobUrl) frame.src = targetUrl;
    });
    document.getElementById("pageInfo").textContent = `P.${page}`;
    document.getElementById("zoomInfo").textContent = STATE.activePdfUseNativeFit ? "Fit" : `${zoomPct}%`;
}

function resetPdfViewer() {
    if (STATE.activePdfObserver) {
        STATE.activePdfObserver.disconnect();
        STATE.activePdfObserver = null;
    }
    if (STATE.activePdfDoc) {
        try { STATE.activePdfDoc.destroy(); } catch (e) { /* ignore */ }
        STATE.activePdfDoc = null;
    }
    if (STATE.activePdfBlobUrl) {
        try { URL.revokeObjectURL(STATE.activePdfBlobUrl); } catch (e) { /* ignore */ }
        STATE.activePdfBlobUrl = null;
    }
    STATE.activePdfRendered.clear();
    STATE.activePdfRendering.clear();
    STATE.activePdfPageCount = 0;
    STATE.activePdfCurrentPage = 1;
    const frame = document.getElementById("nativePdfFrame");
    if (frame) {
        frame.src = "about:blank";
        frame.style.display = "none";
    }
    document.getElementById("pdfViewerScroll").innerHTML = "";
    document.getElementById("pdfViewerScroll").style.display = "none";
    document.getElementById("pdfPlaceholder").style.display = "flex";
    document.getElementById("pageInfo").textContent = "0 / 0";
    document.getElementById("zoomInfo").textContent = (STATE.settings.pdf_viewer !== "pdfjs" && STATE.activePdfUseNativeFit)
        ? "Fit"
        : `${Math.round(STATE.activePdfZoom * 100)}%`;
}

async function loadPdfViewer(item) {
    resetPdfViewer();
    const scrollEl = document.getElementById("pdfViewerScroll");
    const frame = document.getElementById("nativePdfFrame");
    const placeholder = document.getElementById("pdfPlaceholder");
    const useNative = (STATE.settings.pdf_viewer || "native") !== "pdfjs";

    if (!useNative && !window.pdfjsLib) {
        placeholder.textContent = "PDF.js library failed to load.";
        return false;
    }

    placeholder.textContent = item.cachedLocal
        ? `Opening ${item.name} from local cache...`
        : `⬇ Downloading ${item.name} (VPN / folder)...`;
    try {
        const bytes = await ensurePdfBytes(item);

        // Abort if user switched files while downloading
        if (STATE.currentIndex < 0 || STATE.files[STATE.currentIndex].name !== item.name) {
            return false;
        }

        if (useNative && frame) {
            const blob = new Blob([bytes], { type: "application/pdf" });
            STATE.activePdfBlobUrl = URL.createObjectURL(blob);
            STATE.activePdfCurrentPage = 1;
            placeholder.style.display = "none";
            scrollEl.style.display = "none";
            frame.style.display = "block";
            applyNativePdfSrc();
            return true;
        }

        const loadingTask = pdfjsLib.getDocument({ data: bytes });
        const pdfDoc = await loadingTask.promise;

        // Abort if user switched files while loading
        if (STATE.currentIndex < 0 || STATE.files[STATE.currentIndex].name !== item.name) {
            pdfDoc.destroy();
            return false;
        }

        STATE.activePdfDoc = pdfDoc;
        STATE.activePdfPageCount = pdfDoc.numPages;
        STATE.activePdfCurrentPage = 1;
        document.getElementById("pageInfo").textContent = `1 / ${pdfDoc.numPages}`;

        placeholder.style.display = "none";
        if (frame) frame.style.display = "none";
        scrollEl.style.display = "flex";
        await buildPdfPageSlots(pdfDoc);
        return true;
    } catch (err) {
        placeholder.style.display = "flex";
        placeholder.textContent = `Failed to open PDF: ${err.message || err}`;
        return false;
    }
}

async function buildPdfPageSlots(pdfDoc) {
    const scrollEl = document.getElementById("pdfViewerScroll");
    scrollEl.innerHTML = "";
    STATE.activePdfRendered.clear();
    STATE.activePdfRendering.clear();
    if (STATE.activePdfObserver) STATE.activePdfObserver.disconnect();

    const firstPage = await pdfDoc.getPage(1);
    const availWidth = Math.max(240, (scrollEl.clientWidth || document.getElementById("rightPanel").clientWidth || 500) - 28);
    const unscaledVp = firstPage.getViewport({ scale: 1 });
    STATE.activePdfFitScale = Math.min(2.0, availWidth / Math.max(1, unscaledVp.width));
    const effectiveScale = STATE.activePdfFitScale * STATE.activePdfZoom;

    const vp = firstPage.getViewport({ scale: effectiveScale });
    const estW = Math.round(vp.width);
    const estH = Math.round(vp.height);

    for (let i = 1; i <= pdfDoc.numPages; i++) {
        const slot = document.createElement("div");
        slot.className = "page-slot";
        slot.dataset.page = String(i);
        slot.style.width = `${estW}px`;
        slot.style.height = `${estH}px`;

        const label = document.createElement("span");
        label.className = "page-slot-num";
        label.textContent = `Page ${i}`;
        slot.appendChild(label);
        scrollEl.appendChild(slot);
    }

    const slots = Array.from(scrollEl.querySelectorAll(".page-slot"));
    STATE.activePdfObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const p = parseInt(entry.target.dataset.page, 10);
            const buffer = 2;
            for (let k = Math.max(1, p - buffer); k <= Math.min(pdfDoc.numPages, p + buffer); k++) {
                renderViewerPage(pdfDoc, k);
            }
        }
    }, { root: scrollEl, rootMargin: "450px 0px" });

    slots.forEach((s) => STATE.activePdfObserver.observe(s));
    renderViewerPage(pdfDoc, 1);
    if (pdfDoc.numPages > 1) renderViewerPage(pdfDoc, 2);
}

async function renderViewerPage(pdfDoc, pageNum) {
    if (STATE.activePdfDoc !== pdfDoc) return;
    if (STATE.activePdfRendered.has(pageNum) || STATE.activePdfRendering.has(pageNum)) return;
    STATE.activePdfRendering.add(pageNum);

    try {
        const page = await pdfDoc.getPage(pageNum);
        if (STATE.activePdfDoc !== pdfDoc) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssScale = (STATE.activePdfFitScale || 1.0) * STATE.activePdfZoom;
        const viewport = page.getViewport({ scale: cssScale });

        const slot = document.querySelector(`#pdfViewerScroll .page-slot[data-page="${pageNum}"]`);
        if (!slot) return;

        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext("2d");
        ctx.scale(dpr, dpr);
        await page.render({ canvasContext: ctx, viewport }).promise;

        if (STATE.activePdfDoc !== pdfDoc) return;
        slot.innerHTML = "";
        slot.style.width = `${Math.floor(viewport.width)}px`;
        slot.style.height = `${Math.floor(viewport.height)}px`;
        slot.appendChild(canvas);
        STATE.activePdfRendered.add(pageNum);
    } catch (e) {
        console.warn(`Viewer render error page ${pageNum}:`, e);
    } finally {
        STATE.activePdfRendering.delete(pageNum);
    }
}

function goToViewerPage(pageNum) {
    if (STATE.activePdfBlobUrl && (STATE.settings.pdf_viewer || "native") !== "pdfjs") {
        STATE.activePdfCurrentPage = Math.max(1, pageNum);
        applyNativePdfSrc();
        return;
    }
    if (!STATE.activePdfDoc || STATE.activePdfPageCount === 0) return;
    const clamped = Math.max(1, Math.min(STATE.activePdfPageCount, pageNum));
    STATE.activePdfCurrentPage = clamped;
    document.getElementById("pageInfo").textContent = `${clamped} / ${STATE.activePdfPageCount}`;
    const slot = document.querySelector(`#pdfViewerScroll .page-slot[data-page="${clamped}"]`);
    if (slot) slot.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function setViewerZoom(newZoom, { fit = false } = {}) {
    STATE.activePdfZoom = Math.max(0.4, Math.min(3.0, Math.round(newZoom * 100) / 100));
    STATE.activePdfUseNativeFit = Boolean(fit);
    if (STATE.activePdfBlobUrl && (STATE.settings.pdf_viewer || "native") !== "pdfjs") {
        applyNativePdfSrc();
        return;
    }
    document.getElementById("zoomInfo").textContent = `${Math.round(STATE.activePdfZoom * 100)}%`;
    if (STATE.activePdfDoc) {
        await buildPdfPageSlots(STATE.activePdfDoc);
    }
}

// ===== OFFSCREEN PDF -> GRAYSCALE JPEG BASE64 (MATCHES ai_extractor.py 96 DPI / q=40) =====
async function renderPdfToGrayscaleJpegs(itemOrBytes, onProgress) {
    const bytes = itemOrBytes instanceof Uint8Array
        ? itemOrBytes.slice()
        : await ensurePdfBytes(itemOrBytes);
    const pdfDoc = await pdfjsLib.getDocument({ data: bytes }).promise;
    const pages = [];

    try {
        const baseScale = 96 / 72;
        const maxWidth = 1200;
        const total = pdfDoc.numPages;

        for (let i = 1; i <= total; i++) {
            const page = await pdfDoc.getPage(i);
            let viewport = page.getViewport({ scale: baseScale });
            if (viewport.width > maxWidth) {
                const downScale = baseScale * (maxWidth / viewport.width);
                viewport = page.getViewport({ scale: downScale });
            }

            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.floor(viewport.width));
            canvas.height = Math.max(1, Math.floor(viewport.height));
            const ctx = canvas.getContext("2d", { willReadFrequently: true });

            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvasContext: ctx, viewport }).promise;

            // Convert to grayscale luminance before JPEG compression (matches Pillow convert('L'))
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const d = imgData.data;
            for (let p = 0; p < d.length; p += 4) {
                const lum = Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]);
                d[p] = lum;
                d[p + 1] = lum;
                d[p + 2] = lum;
            }
            ctx.putImageData(imgData, 0, 0);

            const dataUrl = canvas.toDataURL("image/jpeg", 0.40);
            const b64 = dataUrl.split(",")[1];
            pages.push(b64);

            canvas.width = 0;
            canvas.height = 0;
            if (onProgress) onProgress(i, total);
        }
    } finally {
        try { pdfDoc.destroy(); } catch (e) { /* ignore */ }
    }
    return pages;
}

// ===== GEMINI PROMPTS & API CALLS =====
function getValidActsText() {
    return VALID_ACTS.map((a) => `  - ${a}`).join("\n");
}

function buildFullAnalysisPrompt() {
    const ext = STATE.settings.extraction || {};
    const descCol = ext.description_column || "الجهة";
    const amtCol = ext.amount_column || "المبلغ";
    const alwaysDeduct = STATE.settings.always_deduct || ["Procalcitonin", "d dimer", "vitamin D"];
    const alwaysList = alwaysDeduct.length ? alwaysDeduct.map((x) => `  * ${x}`).join("\n") : "  * (None configured)";
    const validList = getValidActsText();

    return `You are a Medical Claims Auditor & Data Extractor reviewing a hospital inpatient claim PDF.
This PDF contains:
  1. Approval Letter (may be in English or Arabic)
  2. Hospital Invoice Summary (Arabic table with service categories)
  3. Detailed Itemized Bill (multiple pages listing every test, drug, procedure, room charge, etc.)
  4. Possibly Investigation Results / Medical Reports (lab reports, radiology reports, discharge summary, clinical notes)

Your job is to perform BOTH accurate data extraction AND clinical necessity auditing.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PART 1: APPROVAL LETTER & PATIENT NAME
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
From the Approval Letter page(s):
- approval_number: Extract ONLY digits. Note: on some approvals it is prefixed by "OP-" or similar; strip non-digits.
- icd_code: ICD-10 diagnosis code. Look carefully at BOTH the approval letter AND any discharge summary/medical report. Normalize to a clean ICD-10 code like "J06.9" or "K80.2".
- service_type: Normalize to one of HOS-IP-SRV, HOS-IP-CI, HOS-IP-CR, HOS-IP-PRX, HOS-ICU-SRV (or exact value shown).
- diagnosis: Short clinical diagnosis text in English (translate from Arabic if needed).
- patient_name: Full patient name on the Approval Letter.
- report_patient_name: Full patient name on any Medical Report / Discharge Summary / Lab Report (empty "" if none).

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PART 2: INVOICE SUMMARY EXTRACTION
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Find the FINAL Hospital Invoice Summary table (usually showing "الإجمالى" / subtotal and "اجمالى المستحق" / final total).
⚠️ CRITICAL — BRING SUMMARY TABLE EXACTLY AS IS (INCLUDING LINES BELOW INTERMEDIATE SUBTOTALS):
- Extract EVERY category/charge line item with Sponsor Net > 0 from the summary table AND any charge rows listed immediately below an intermediate "الإجمالى" subtotal before "اجمالى المستحق" (Final Total), including:
  * "المصروفات الإدارية" / "مصاريف إدارية" / "الدمغة" / Admin fees / Stamp duty -> "Hospital Administration Fees"
  * "خدمات" / "خدمات عامة" / "خدمات مستشفى" / "خدمة فندقية" / "Hospital Services" -> "Hospital Services"
  * "الأدوية" / "الأدوية والمستلزمات الطبية" / Medications / Consumables -> extract every positive summary line!
- Use amount column "${amtCol}" ("تحمل الجهة" / Sponsor Net share) — NOT Total Before Discount, NOT Discount, NOT Patient Share ("تحمل المريض").
- IMPORTANT EXCEPTION FOR AS-SALAM HOSPITAL (مستشفى السلام الدولي): If the invoice is from As-Salam Hospital AND has columns "الاجمالى" (Total) and "تحمل المريض" (Patient Share) WITHOUT a pre-calculated Sponsor Net column, calculate Sponsor Net = Total - Patient Share for each item.
- SKIP any service line item whose net sponsor amount is 0 (0.00). Omit zero-amount rows completely. Do NOT include Subtotal ("الإجمالى") or Final Total ("اجمالى المستحق") rows as acts.
- ⚠️ ADDITIONS / MARKUPS vs CONTRACT DISCOUNTS ("نسبة X% طبقا للعقد" / "خصم تعاقد"):
  * Look at the FINAL due total ("اجمالى المستحق" / "ما يتحمله التعاقد" / "صافي الفاتورة").
  * If a percentage row below the subtotal ADDS to the final total (final_contract_amount > subtotal, e.g. Subtotal 2,620 + 10% contract addition 262 + 12% admin 345.6 + Meds 1,635.09 = Final 4,862.69): it is a FEE/MARKUP, NOT a discount! Set "contract_discount": 0, "contract_discount_pct": 0, and extract positive fee rows (e.g. contract addition / "Hospital Services", admin fees / "Hospital Administration Fees") so sum(acts) matches final_contract_amount!
  * ONLY set "contract_discount" > 0 (and/or "contract_discount_pct" > 0) if the invoice explicitly SUBTRACTS a contract discount such that final_contract_amount < invoice_gross_total AND the row amounts above are still pre-discount. Do NOT double-deduct if rows already show discounted Sponsor Net.
- Report "invoice_summary":
  * "invoice_gross_total": total before contract discount (float, 0 if none)
  * "contract_discount": subtracted contract discount value in currency (0 if none or if percentage was an addition!)
  * "final_contract_amount": final net amount due by sponsor/company ("اجمالى المستحق" / "ما يتحمله التعاقد" / "صافي الفاتورة")
- ⚠️ SELF-AUDIT BEFORE OUTPUT: Verify that sum(amount for all extracted acts) matches final_contract_amount (if shown)!
- For each line item extract:
  - original: Exact Arabic/English description from "${descCol}" or "البند" / "البيان" / "نوع الإجراء".
  - mapped_act: MUST be mapped strictly to ONE of the 25 Valid Act Names below.
  - amount: Numeric Sponsor Net amount (float).

CRITICAL MAPPING RULES:
1. Services vs Admin Fees:
   - "خدمات" / "خدمات عامة" / "خدمات مستشفى" / "خدمة فندقية" / "Hospital Services" -> "Hospital Services"
   - "رسم ادارى" / "مصاريف ادارية" / "المصروفات الإدارية" / "دمغة" / "اشراف اداري" / "فتح ملف" -> "Hospital Administration Fees"
2. Medical Care vs Surgical Care:
   - "رعاية طبية" / "اشراف طبي" / "زيارات" / "متابعة" / "كشف" -> "hospital medical supervision-IP"
   - "اتعاب جراح" / "فريق جراحي" / "جراحة" / "تخدير" -> check exact Surgical/Anesthesia act
3. Clinical Procedures vs Surgery:
   - "اجراءات اكلينيكية" / "غيار" / "تركيب كانيولا" / "رسم قلب" / "استنشاق" -> "Hospital Clinical Procedures"

STRICT LIST OF 25 VALID ACT NAMES (copy spelling & capitalization EXACTLY):
${validList}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PART 3: CLINICAL AUDIT (DETAILED BILL vs DIAGNOSIS & MEDICAL REPORTS)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Review the Detailed Itemized Bill pages carefully and flag ONLY truly unjustified or suspicious items into "flagged_items".
READ EVERY CLINICAL RULE CAREFULLY:
1. NEVER audit or flag Medications (الأدوية) or Consumables (المستلزمات). Patients often receive supportive or symptomatic meds not literally named in the diagnosis. Do NOT flag drugs or consumables!
2. Focus ONLY on Laboratory Tests (التحاليل), Radiology/Imaging (الأشعة), and Procedures:
   - ALWAYS DEDUCT list (flag automatically whenever billed in Detailed Bill):
${alwaysList}
   - Flag routine/expensive/screening labs or imaging clearly unrelated to the admission diagnosis AND without clinical justification in the reports (e.g. Tumor markers, HbA1c in non-diabetic acute trauma, Thyroid panel in orthopedic fracture, ANA/autoimmune panel without suspicion, repetitive daily CBC/CRP twice same day without ICU justification, CT Brain for simple ankle sprain).
   - Virology (HCV Ab, HBsAg, HIV): ONLY justified if surgical/endoscopic/invasive procedure was performed, or liver/viral diagnosis, or blood transfusion! Wait — if an endoscopic, surgical, or invasive procedure is in the claim, pre-op virology IS justified so do NOT flag it.
   - Random Blood Sugar / Glucose: Routine/justified in almost all IP admissions; do NOT flag.
   - Cardiac markers (Troponin, CK-MB, ECG) in chest pain, dyspnea, sepsis, ICU, elderly >50 pre-op, syncope: justified; do NOT flag.
3. For each flagged item in the detailed bill, you MUST extract its EXACT individual net price from the itemized bill (after applying the same line discount/patient-share percentage if visible) and classify which Invoice Summary category it belongs to ("Hospital Laboratory services" or "Hospital Radio Services" or "Hospital Services" etc.).
   If a test appears multiple times, sum or list each occurrence accurately with count in description (e.g. "procalcitonin*2").
4. Check for Patient Name mismatch between Approval Letter and Medical Reports (ONLY note in clinical_warning if genuinely different people, ignoring minor Arabic/English transliteration differences).

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
OUTPUT FORMAT (STRICT VALID JSON ONLY — NO MARKDOWN CODE FENCES)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
{
  "approval_number": "123456",
  "icd_code": "J06.9",
  "service_type": "HOS-IP-SRV",
  "diagnosis": "Short clinical diagnosis",
  "patient_name": "...",
  "report_patient_name": "...",
  "invoice_summary": {
    "invoice_gross_total": 1500.00,
    "contract_discount": 0,
    "final_contract_amount": 1500.00
  },
  "contract_discount_pct": 0,
  "clinical_warning": "",
  "acts": [
    {"original": "الاقامة", "mapped_act": "Hospital Accommodation", "amount": 1500.00}
  ],
  "flagged_items": [
    {
      "item_name": "Procalcitonin*1",
      "category": "Hospital Laboratory services",
      "amount": 650.00,
      "reason": "Not routinely indicated / Always-deduct policy"
    }
  ]
}`;
}

function buildDataEntryPrompt() {
    const ext = STATE.settings.extraction || {};
    const descCol = ext.description_column || "الجهة";
    const amtCol = ext.amount_column || "المبلغ";
    const validList = getValidActsText();

    return `You are a Medical Claims Data Extractor reviewing a hospital inpatient claim PDF.
Do ONLY fast data extraction from:
  1. The Approval Letter
  2. The FINAL Hospital Invoice Summary table

DO NOT perform clinical auditing or list individual detailed lab tests. Keep "flagged_items" as an empty array [].

EXTRACT CAREFULLY:
1. From Approval Letter:
   - "approval_number": digits only (strip prefixes like OP-).
   - "icd_code": ICD-10 diagnosis code from approval/discharge report.
   - "service_type": normalize to HOS-IP-SRV, HOS-IP-CI, HOS-IP-CR, HOS-IP-PRX, or HOS-ICU-SRV.
   - "diagnosis": brief diagnosis text.
2. From the FINAL Hospital Invoice Summary table (including charges listed below an intermediate "الإجمالى" subtotal before "اجمالى المستحق"):
   - Extract EVERY positive summary line AND below-subtotal fees/items (e.g. "المصروفات الإدارية", "الدمغة", "الأدوية والمستلزمات الطبية", "Hospital Services"). Do NOT omit non-medical charges!
   - Look at column "${amtCol}" ("تحمل الجهة" / Sponsor Net share). Do NOT use Total Before Discount, Discount, or Patient Share ("تحمل المريض").
   - IMPORTANT EXCEPTION FOR AS-SALAM HOSPITAL (مستشفى السلام الدولي): If As-Salam invoice lacks a Sponsor Net column and only shows Total ("الاجمالى") minus Patient Share ("تحمل المريض"), subtract Patient Share from Total per item.
   - SKIP all zero-amount rows (amount == 0) and SKIP Subtotal/Total rows ("الإجمالى", "اجمالى المستحق").
   - ADDITIONS vs DISCOUNTS: If a percentage below subtotal ADDS to final total (final_contract_amount > subtotal), set "contract_discount": 0 and "contract_discount_pct": 0 and include added charges so sum(acts) equals final_contract_amount. Only report contract_discount > 0 when final_contract_amount < invoice_gross_total AND row amounts are pre-discount.
   - SELF-AUDIT: Verify sum(acts) matches final_contract_amount.
   - For each summary line item:
     * "original": description from "${descCol}" / "البند" / "نوع الإجراء".
     * "mapped_act": map strictly to one of the 25 Valid Act Names below.
     * "amount": float.

CRITICAL MAPPING RULES:
- "خدمات" / "خدمات عامة" / "خدمات مستشفى" / "خدمة فندقية" -> "Hospital Services"
- "رسم ادارى" / "مصاريف ادارية" / "المصروفات الإدارية" / "دمغة" / "فتح ملف" -> "Hospital Administration Fees"
- "رعاية طبية" / "اشراف طبي" / "زيارات" -> "hospital medical supervision-IP"

25 VALID ACT NAMES (exact spelling):
${validList}

OUTPUT FORMAT (STRICT JSON ONLY — NO MARKDOWN):
{
  "approval_number": "123456",
  "icd_code": "J06.9",
  "service_type": "HOS-IP-SRV",
  "diagnosis": "",
  "patient_name": "",
  "report_patient_name": "",
  "invoice_summary": {
    "invoice_gross_total": 1500.00,
    "contract_discount": 0,
    "final_contract_amount": 1500.00
  },
  "contract_discount_pct": 0,
  "clinical_warning": "",
  "acts": [
    {"original": "الاقامة", "mapped_act": "Hospital Accommodation", "amount": 1500.00}
  ],
  "flagged_items": []
}`;
}

function cleanAndParseJson(rawText) {
    let txt = String(rawText || "").trim();
    txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
        return JSON.parse(txt);
    } catch (e) {
        const firstBrace = txt.indexOf("{");
        const lastBrace = txt.lastIndexOf("}");
        if (firstBrace !== -1 && lastBrace > firstBrace) {
            return JSON.parse(txt.slice(firstBrace, lastBrace + 1));
        }
        throw e;
    }
}

function canonicalizeActName(name) {
    const clean = String(name || "").trim();
    if (!clean) return clean;
    const hit = VALID_ACTS_BY_LOWER[clean.toLowerCase()];
    if (hit) return hit;

    const lower = clean.toLowerCase();
    for (const [k, v] of Object.entries(VALID_ACTS_BY_LOWER)) {
        if (lower.includes(k) || k.includes(lower)) return v;
    }
    return clean;
}

function parseMoney(val) {
    if (typeof val === "number") return Number.isFinite(val) ? val : 0;
    const cleaned = String(val ?? "").replace(/,/g, "").replace(/[^\d.-]/g, "");
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : 0;
}

function parseMoneyExpr(val) {
    if (typeof val === "number") return Number.isFinite(val) ? val : 0;
    const s = String(val ?? "").replace(/,/g, "").replace(/\s+/g, "");
    if (!s) return 0;
    const terms = s.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g);
    if (!terms) return parseMoney(s);
    const total = terms.reduce((sum, t) => {
        const n = parseFloat(t);
        return sum + (Number.isFinite(n) ? n : 0);
    }, 0);
    return Number.isFinite(total) ? total : 0;
}

function formatNum(val) {
    return (Number(val) || 0).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
}

function applyCorrectionAndCanonicalize(acts) {
    const corrEntries = Object.entries(STATE.corrections || {});
    return (acts || []).map((act) => {
        const orig = String(act.original || act.service_name || act.description || "").trim();
        const origLower = orig.toLowerCase();
        let mapped = act.mapped_act || "";

        // Check local learned corrections first (exact match, then substring)
        for (const [pattern, correctAct] of corrEntries) {
            if (origLower === pattern.trim().toLowerCase()) {
                mapped = correctAct;
                break;
            }
        }
        if (mapped === act.mapped_act) {
            for (const [pattern, correctAct] of corrEntries) {
                const pLower = pattern.trim().toLowerCase();
                if (pLower.length >= 3 && origLower.includes(pLower)) {
                    mapped = correctAct;
                    break;
                }
            }
        }

        const rawAmt = act.amount !== undefined ? act.amount : (act.net_amount !== undefined ? act.net_amount : act.gross_amount);
        const amt = parseMoney(rawAmt);
        const ded = parseMoney(act.deduction || 0);
        return {
            original: orig,
            mapped_act: canonicalizeActName(mapped),
            amount: Math.round(amt * 100) / 100,
            deduction: Math.round(ded * 100) / 100,
        };
    }).filter((a) => a.amount > 0);
}

// Mirrors ai_extractor.py _distribute_contract_discount with double-discount & addition/consumables guards!
function distributeContractDiscount(acts, invoiceSummary, contractDiscountPct, flaggedItems) {
    if (!acts || acts.length === 0) return acts;

    const sumObj = (invoiceSummary && typeof invoiceSummary === "object") ? invoiceSummary : {};
    const grossTotal = parseMoney(sumObj.invoice_gross_total || 0);
    const discountCurrency = parseMoney(sumObj.contract_discount || 0);
    const finalNet = parseMoney(sumObj.final_contract_amount || 0);
    const pct = parseFloat(contractDiscountPct) || 0;

    const isCons = (a) => String(a.mapped_act || "").toLowerCase().includes("consumables");
    let originalSum = 0;
    let consumablesSum = 0;
    for (const a of acts) {
        const val = parseMoney(a.amount !== undefined ? a.amount : (a.net_amount || 0));
        originalSum += val;
        if (isCons(a)) consumablesSum += val;
    }

    // Never subtract a discount if invoice final total is GREATER than or equal to extracted sum (e.g. fees/markups added!)
    if (finalNet > 0) {
        const diffFromFinal = originalSum - finalNet;
        if (diffFromFinal <= 1.0) {
            return acts;
        }
        const effectiveDiscount = discountCurrency > 0 ? discountCurrency : (pct > 0 ? originalSum * (pct / 100) : 0);
        const looksUndiscounted = (effectiveDiscount > 0)
            && (diffFromFinal >= effectiveDiscount * 0.8)
            && (grossTotal <= 0 || originalSum >= grossTotal - Math.max(5.0, grossTotal * 0.02));
        if (!looksUndiscounted) return acts;

        const nonConsSum = originalSum - consumablesSum;
        const targetNonCons = finalNet - consumablesSum;
        if (nonConsSum <= 0 || targetNonCons <= 0) return acts;

        const factor = targetNonCons / nonConsSum;
        let running = 0;
        const adjusted = acts.map((a) => {
            const val = parseMoney(a.amount !== undefined ? a.amount : (a.net_amount || 0));
            const nextAmt = isCons(a) ? Math.round(val * 100) / 100 : Math.round(val * factor * 100) / 100;
            running += nextAmt;
            return { ...a, amount: nextAmt };
        });
        const diff = Math.round((finalNet - running) * 100) / 100;
        if (diff !== 0) {
            const nonCons = adjusted.filter((a) => !isCons(a));
            const pool = nonCons.length ? nonCons : adjusted;
            const largest = pool.reduce((best, x) => (x.amount > best.amount ? x : best), pool[0]);
            largest.amount = Math.round((largest.amount + diff) * 100) / 100;
        }
        if (Array.isArray(flaggedItems)) {
            for (const f of flaggedItems) {
                const amt = parseFloat(f.amount) || 0;
                if (amt > 0) f.amount = Math.round(amt * factor * 100) / 100;
            }
        }
        return adjusted;
    }

    if (pct <= 0 || pct >= 90) return acts;
    const factor = 1 - pct / 100;
    const adjusted = acts.map((a) => {
        const val = parseMoney(a.amount !== undefined ? a.amount : (a.net_amount || 0));
        return {
            ...a,
            amount: isCons(a) ? Math.round(val * 100) / 100 : Math.round(val * factor * 100) / 100,
        };
    });
    if (Array.isArray(flaggedItems)) {
        for (const f of flaggedItems) {
            const amt = parseFloat(f.amount) || 0;
            if (amt > 0) f.amount = Math.round(amt * factor * 100) / 100;
        }
    }
    return adjusted;
}

async function callGeminiVision(imageBase64List, promptText) {
    const apiKey = (STATE.settings.gemini_key || "").trim();
    if (!apiKey) {
        throw new Error("Missing Gemini API Key — open Settings to add it.");
    }

    const model = STATE.settings.gemini_model || "gemini-3.5-flash-lite";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const parts = [{ text: promptText }];
    for (const b64 of imageBase64List) {
        parts.push({
            inlineData: {
                mimeType: "image/jpeg",
                data: b64,
            },
        });
    }

    const generationConfig = {
        temperature: 0.1,
        responseMimeType: "application/json",
    };
    if (model.includes("3.5-flash-lite")) {
        generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
    }

    const payload = {
        contents: [{ parts }],
        generationConfig,
    };

    const maxRetries = 4;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            const resp = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });

            if (resp.status === 429 || resp.status === 503 || resp.status >= 500) {
                const errText = await resp.text();
                if (attempt < maxRetries - 1) {
                    const waitMs = Math.min(2000 * Math.pow(2, attempt), 15000);
                    await new Promise((r) => setTimeout(r, waitMs));
                    continue;
                }
                throw new Error(`Gemini HTTP ${resp.status}: ${errText.slice(0, 140)}`);
            }

            if (!resp.ok) {
                const errText = await resp.text();
                throw new Error(`Gemini HTTP ${resp.status}: ${errText.slice(0, 180)}`);
            }

            const json = await resp.json();
            const text = json?.candidates?.[0]?.content?.parts
                ?.map((p) => p.text || "")
                .join("\n") || "";
            if (!text.trim()) {
                throw new Error("Empty response from Gemini");
            }
            return cleanAndParseJson(text);
        } catch (err) {
            if (attempt < maxRetries - 1 && !String(err.message || "").includes("Missing Gemini API Key")) {
                const waitMs = 1500 * (attempt + 1);
                await new Promise((r) => setTimeout(r, waitMs));
                continue;
            }
            throw err;
        }
    }
    throw new Error("Gemini request exhausted retries");
}

function hydrateFileStateFromResult(item, rawResult) {
    const apprObj = rawResult.approval && typeof rawResult.approval === "object" ? rawResult.approval : {};
    const rawAppr = rawResult.approval_number ?? apprObj.approval_number ?? "";
    item.approval = String(rawAppr).replace(/[^0-9]/g, "") || String(rawAppr);
    item.icd = formatICDCode(rawResult.icd_code ?? apprObj.icd_code ?? "");
    item.service_type = rawResult.service_type ?? apprObj.service_type ?? "";
    item.diagnosis = rawResult.diagnosis || "";
    item.patient_name = rawResult.patient_name || "";
    item.report_patient_name = rawResult.report_patient_name || "";
    item.clinical_warning = rawResult.clinical_warning || "";
    item.flagged_items = Array.isArray(rawResult.flagged_items) ? deepClone(rawResult.flagged_items) : [];
    const rawActs = Array.isArray(rawResult.acts) ? rawResult.acts : (rawResult.invoice_summary?.acts || []);
    item.acts = applyCorrectionAndCanonicalize(rawActs);
    item.original_acts = deepClone(item.acts);
    if (!item._manualConsPct) {
        applyRandomizedConsumablesPct(item);
    }
    item.error = "";
}

async function analyzeFileItem(idx, { forceRefresh = false, showDeductionPopupIfCurrent = false, preloadedBytes = null } = {}) {
    const item = STATE.files[idx];
    if (!item) return;

    const mode = STATE.settings.mode || "full_analysis";
    if (!forceRefresh) {
        const cached = await getCachedAnalysis(item.name, mode);
        if (cached) {
            hydrateFileStateFromResult(item, cached);
            if (item.dotState !== "done") item.dotState = "ready";
            updateSidebarRowDot(idx);
            if (idx === STATE.currentIndex) renderCurrentItemToEditor();
            return;
        }
    } else {
        await deleteCachedAnalysis(item.name, mode);
    }

    if (!(STATE.settings.gemini_key || "").trim()) {
        item.error = "Missing API Key";
        item.dotState = "error";
        updateSidebarRowDot(idx);
        if (idx === STATE.currentIndex) renderCurrentItemToEditor();
        throw new Error("Missing Gemini API Key");
    }

    const progWrap = document.getElementById("pageLoadingProgress");
    const progBar = document.getElementById("progressBar");
    const progText = document.getElementById("progressText");

    try {
        const pdfBytes = preloadedBytes instanceof Uint8Array
            ? preloadedBytes.slice()
            : await ensurePdfBytes(item, { quiet: idx !== STATE.currentIndex });

        item.dotState = "busy";
        item.error = "";
        updateSidebarRowDot(idx);
        if (idx === STATE.currentIndex) renderCurrentItemToEditor();

        const pageImages = await renderPdfToGrayscaleJpegs(pdfBytes, (cur, tot) => {
            if (idx === STATE.currentIndex) {
                progWrap.style.display = "flex";
                progBar.style.width = `${Math.round((cur / tot) * 100)}%`;
                progText.textContent = `${cur}/${tot}p`;
            }
        });

        if (idx === STATE.currentIndex) {
            progText.textContent = "AI...";
        }

        const prompt = mode === "data_entry" ? buildDataEntryPrompt() : buildFullAnalysisPrompt();
        const parsed = await callGeminiVision(pageImages, prompt);

        // Apply contract discount distribution with double-discount & addition guards
        if ((parsed.contract_discount_pct > 0) || (parsed.invoice_summary?.contract_discount > 0)) {
            parsed.acts = distributeContractDiscount(
                parsed.acts || [],
                parsed.invoice_summary,
                parsed.contract_discount_pct,
                parsed.flagged_items || []
            );
        }

        // Suppress virology flag if claim contains surgical/endoscopic acts
        const normalizedActs = applyCorrectionAndCanonicalize(parsed.acts || []);
        if (Array.isArray(parsed.flagged_items) && hasSurgicalOrEndoscopicActs(normalizedActs)) {
            parsed.flagged_items = parsed.flagged_items.filter((f) => {
                const nm = String(f.item_name || "").toLowerCase();
                return !(nm.includes("hcv") || nm.includes("hbsag") || nm.includes("hiv") || nm.includes("virology") || nm.includes("hepatitis"));
            });
        }

        await putCachedAnalysis(item.name, mode, parsed);
        hydrateFileStateFromResult(item, parsed);
        if (item.dotState !== "done") item.dotState = "ready";
        updateSidebarRowDot(idx);

        if (idx === STATE.currentIndex) {
            renderCurrentItemToEditor();
            if (showDeductionPopupIfCurrent && mode !== "data_entry" && item.flagged_items.length > 0) {
                showDeductionModal(item);
            }
        }
    } catch (err) {
        item.error = err.message || String(err);
        item.dotState = "error";
        updateSidebarRowDot(idx);
        if (idx === STATE.currentIndex) renderCurrentItemToEditor();
        throw err;
    } finally {
        if (idx === STATE.currentIndex) {
            progWrap.style.display = "none";
            progBar.style.width = "0%";
        }
    }
}

async function runAnalysisForCurrent() {
    if (STATE.currentIndex < 0) return;
    if (!(STATE.settings.gemini_key || "").trim()) {
        openSettings();
        setStatus("Please enter your Gemini API Key first", "var(--warning)");
        return;
    }
    const item = STATE.files[STATE.currentIndex];
    setStatus(`Analyzing ${item.name}...`, "var(--accent)");
    try {
        await analyzeFileItem(STATE.currentIndex, { forceRefresh: false, showDeductionPopupIfCurrent: true });
        setStatus(`Analysis complete for ${item.name}`, "var(--success)");
    } catch (err) {
        setStatus(`Error on ${item.name}: ${err.message}`, "var(--danger)");
    }
}

async function reanalyzeCurrent() {
    if (STATE.currentIndex < 0) return;
    if (!(STATE.settings.gemini_key || "").trim()) {
        openSettings();
        setStatus("Please enter your Gemini API Key first", "var(--warning)");
        return;
    }
    const item = STATE.files[STATE.currentIndex];
    setStatus(`Re-analyzing ${item.name} (bypassing cache)...`, "var(--accent)");
    try {
        await analyzeFileItem(STATE.currentIndex, { forceRefresh: true, showDeductionPopupIfCurrent: true });
        setStatus(`Fresh analysis complete for ${item.name}`, "var(--success)");
    } catch (err) {
        setStatus(`Error on ${item.name}: ${err.message}`, "var(--danger)");
    }
}

function cancelBatchRun() {
    STATE.batchCancelRequested = true;
    STATE.batchGeneration++;
    if (STATE.isBatchRunning) {
        setStatus("⏹ Stopping sequential download & batch queue...", "var(--warning)");
    }
}

// ===== TWO-STAGE SEQUENTIAL VPN DOWNLOADER -> PARALLEL GEMINI POOL =====
async function runBatchIndices(indices) {
    if (!indices.length) return;
    if (!(STATE.settings.gemini_key || "").trim()) {
        closeBatchActionModal();
        openSettings();
        setStatus("Please enter your Gemini API Key in Settings first", "var(--warning)");
        return;
    }
    if (STATE.isBatchRunning) {
        setStatus("A batch run is already in progress", "var(--warning)");
        return;
    }

    closeBatchActionModal();
    STATE.isBatchRunning = true;
    STATE.batchCancelRequested = false;
    STATE.priorityDownloadIdx = null;
    STATE.prepromptGeneration++;
    const gen = ++STATE.batchGeneration;

    const btnBatch = document.getElementById("btnBatchAnalyze");
    const btnCancel = document.getElementById("btnCancelBatch");
    btnBatch.disabled = true;
    if (btnCancel) btnCancel.style.display = "inline-flex";

    // Open first claim in selected range immediately (viewer shares the same download promise!)
    if (STATE.currentIndex < 0 || !indices.includes(STATE.currentIndex)) {
        selectFile(indices[0], { skipPreprompt: true }).catch(() => {});
    }

    const mode = STATE.settings.mode || "full_analysis";
    const remainingToDownload = [...indices];
    const readyForAiQueue = [];
    const failedIndices = [];
    let downloadedCount = 0;
    let analyzedCount = 0;
    let downloaderDone = false;
    const waiters = [];

    const notifyQueue = () => {
        while (waiters.length) waiters.shift()();
    };
    const waitForQueue = () => new Promise((resolve) => waiters.push(resolve));

    const updateProgressStatus = (lastDownloadedName = "") => {
        if (STATE.batchCancelRequested || gen !== STATE.batchGeneration) return;
        const dlPart = lastDownloadedName
            ? `⬇ Cached ${downloadedCount}/${indices.length} (${lastDownloadedName})`
            : `⬇ Caching ${downloadedCount}/${indices.length}`;
        setStatus(`${dlPart}  |  🤖 Analyzed ${analyzedCount}/${indices.length}`, "var(--accent)");
    };

    // Stage 1: Strictly sequential VPN downloader (with click-priority jump!)
    const downloaderTask = (async () => {
        while (remainingToDownload.length > 0) {
            if (STATE.batchCancelRequested || gen !== STATE.batchGeneration) break;

            let nextPos = 0;
            if (STATE.priorityDownloadIdx !== null) {
                const priPos = remainingToDownload.indexOf(STATE.priorityDownloadIdx);
                if (priPos >= 0) nextPos = priPos;
                STATE.priorityDownloadIdx = null;
            }
            const fileIdx = remainingToDownload.splice(nextPos, 1)[0];
            const item = STATE.files[fileIdx];
            if (!item) continue;

            try {
                const cachedResult = await getCachedAnalysis(item.name, mode);
                if (cachedResult) {
                    hydrateFileStateFromResult(item, cachedResult);
                    if (item.dotState !== "done") item.dotState = "ready";
                    updateSidebarRowDot(fileIdx);
                    if (fileIdx === STATE.currentIndex) renderCurrentItemToEditor();
                    // Still download PDF bytes sequentially if not yet cached locally so it works offline
                    if (!item.cachedLocal) {
                        await ensurePdfBytes(item, { quiet: true });
                    }
                    downloadedCount++;
                    analyzedCount++;
                    updateProgressStatus(item.name);
                    continue;
                }

                updateProgressStatus(`loading ${item.name}...`);
                await ensurePdfBytes(item, { quiet: true });
                downloadedCount++;
                updateProgressStatus(item.name);

                readyForAiQueue.push(fileIdx);
                notifyQueue();
            } catch (err) {
                item.error = err.message || String(err);
                item.dotState = "error";
                updateSidebarRowDot(fileIdx);
                downloadedCount++;
                failedIndices.push(fileIdx);
            }
        }
        downloaderDone = true;
        notifyQueue();
    })();

    // Stage 2: Parallel Gemini analysis workers (up to 3 concurrent on already-downloaded PDFs)
    const workerCount = 3;
    const aiWorkers = Array.from({ length: workerCount }, async () => {
        while (true) {
            if (STATE.batchCancelRequested || gen !== STATE.batchGeneration) break;
            if (readyForAiQueue.length === 0) {
                if (downloaderDone) break;
                await waitForQueue();
                continue;
            }
            const fileIdx = readyForAiQueue.shift();
            try {
                await analyzeFileItem(fileIdx, { forceRefresh: false, showDeductionPopupIfCurrent: false });
            } catch (e) {
                failedIndices.push(fileIdx);
            } finally {
                analyzedCount++;
                updateProgressStatus();
            }
        }
    });

    try {
        await Promise.all([downloaderTask, ...aiWorkers]);

        // Single sequential retry pass for transient failures
        if (!STATE.batchCancelRequested && gen === STATE.batchGeneration && failedIndices.length > 0) {
            const uniqueFailed = [...new Set(failedIndices)];
            setStatus(`Retrying ${uniqueFailed.length} failed file(s)...`, "var(--warning)");
            for (const fileIdx of uniqueFailed) {
                if (STATE.batchCancelRequested || gen !== STATE.batchGeneration) break;
                try {
                    await analyzeFileItem(fileIdx, { forceRefresh: false, showDeductionPopupIfCurrent: false });
                } catch (e) { /* keep error dot */ }
            }
        }

        if (STATE.batchCancelRequested) {
            setStatus(`⏹ Batch stopped (${downloadedCount}/${indices.length} PDFs cached locally)`, "var(--warning)");
        } else {
            const errCount = indices.filter((i) => STATE.files[i]?.dotState === "error").length;
            if (errCount > 0) {
                setStatus(`Batch finished: ${indices.length - errCount}/${indices.length} ready (${errCount} errors)`, "var(--warning)");
            } else {
                setStatus(`✅ All ${indices.length} PDF(s) downloaded locally & analyzed!`, "var(--success)");
            }
        }
    } finally {
        STATE.isBatchRunning = false;
        btnBatch.disabled = false;
        if (btnCancel) btnCancel.style.display = "none";
        applyModeUI();
    }
}

// Strictly sequential preloading + pre-prompting next N files (avoids choking VPN)
async function prepromptNextFiles(startIdx) {
    const count = parseInt(STATE.settings.preprompt_count, 10) || 0;
    if (count <= 0) return;

    const myGen = ++STATE.prepromptGeneration;
    const mode = STATE.settings.mode || "full_analysis";
    const hasKey = Boolean((STATE.settings.gemini_key || "").trim());

    for (let offset = 1; offset <= count; offset++) {
        if (myGen !== STATE.prepromptGeneration || STATE.isBatchRunning) break;
        const idx = startIdx + offset;
        if (idx >= STATE.files.length) break;
        const f = STATE.files[idx];

        try {
            // Step A: Cache PDF bytes sequentially even without an API key so browsing next is instant
            if (!f.cachedLocal) {
                await ensurePdfBytes(f, { quiet: true });
            }
            if (myGen !== STATE.prepromptGeneration || STATE.isBatchRunning) break;

            // Step B: Pre-prompt with Gemini if API key configured and not already cached/analyzed
            if (hasKey && f.dotState === "idle") {
                const cached = await getCachedAnalysis(f.name, mode);
                if (!cached) {
                    await analyzeFileItem(idx, { forceRefresh: false, showDeductionPopupIfCurrent: false });
                } else {
                    hydrateFileStateFromResult(f, cached);
                    if (f.dotState !== "done") f.dotState = "ready";
                    updateSidebarRowDot(idx);
                }
            }
        } catch (e) {
            // Ignore transient background preload failure
        }
    }
}

// ===== EDITOR TABLE & DROPDOWN (COMPACT ORIGINAL STYLE) =====
function startInlineCellEdit(td, initialVal, inputType, onCommit) {
    if (td.querySelector("input")) return;
    const oldText = td.textContent;
    const inp = document.createElement("input");
    inp.type = inputType;
    if (inputType === "number") inp.step = "0.01";
    inp.className = "cell-edit-input";
    inp.value = initialVal;
    td.textContent = "";
    td.appendChild(inp);
    inp.focus();
    inp.select();

    let committed = false;
    const finish = (save) => {
        if (committed) return;
        committed = true;
        if (save) {
            onCommit(inp.value);
        } else {
            td.textContent = oldText;
        }
    };
    inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); finish(true); }
        if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    inp.addEventListener("blur", () => finish(true));
}

function renderActsTable(item) {
    const tbody = document.getElementById("actsBody");
    if (!item.acts || item.acts.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:18px; color:var(--text-muted);">No acts extracted yet — click Analyze / Extract above or + Add Act</td></tr>';
        updateTotals();
        return;
    }

    tbody.innerHTML = "";
    item.acts.forEach((act, rowIdx) => {
        const isCons = String(act.mapped_act || "").toLowerCase().includes("consumable");
        const isKnown = Boolean(VALID_ACTS_BY_LOWER[String(act.mapped_act || "").trim().toLowerCase()]);
        const ded = Number(act.deduction) || 0;

        const tr = document.createElement("tr");
        if (isCons) tr.className = "cons";

        // 1. Original (inline text click-to-edit)
        const tdOrig = document.createElement("td");
        tdOrig.className = "editable";
        tdOrig.textContent = act.original || "";
        tdOrig.title = "Click to edit original description";
        tdOrig.addEventListener("click", () => {
            startInlineCellEdit(tdOrig, act.original || "", "text", (val) => {
                act.original = val.trim() || act.original;
                renderActsTable(item);
            });
        });

        // 2. Mapped Act (clickable cell opening Act dropdown)
        const tdMap = document.createElement("td");
        tdMap.className = "editable act-map-cell";
        tdMap.textContent = act.mapped_act || "Select Act...";
        if (!isKnown) tdMap.style.color = "var(--warning)";
        tdMap.title = "Click to remap act";
        tdMap.addEventListener("click", (e) => openActDropdown(e.currentTarget, rowIdx));

        // 3. Amount (right-aligned monospace text, click-to-edit)
        const tdAmt = document.createElement("td");
        tdAmt.className = "editable";
        tdAmt.style.textAlign = "right";
        tdAmt.style.fontFamily = "'JetBrains Mono', monospace";
        tdAmt.textContent = formatNum(act.amount);
        tdAmt.title = "Click to edit net amount";
        tdAmt.addEventListener("click", () => {
            startInlineCellEdit(tdAmt, Number(act.amount || 0).toFixed(2), "text", (val) => {
                const n = parseMoneyExpr(val);
                act.amount = Math.round(n * 100) / 100;
                renderActsTable(item);
            });
        });

        // 4. Deduct (stored on act.deduction without altering act.amount; exported as a separate ACT row)
        const tdDed = document.createElement("td");
        tdDed.className = "editable deduct-cell";
        tdDed.textContent = ded > 0 ? `-${formatNum(ded)}` : "—";
        tdDed.title = "Click to set deduction amount (exported as a separate Act row)";
        tdDed.addEventListener("click", () => {
            const initVal = ded > 0 ? String(ded) : "";
            startInlineCellEdit(tdDed, initVal, "text", (val) => {
                const raw = String(val ?? "").trim();
                const dVal = raw === "" ? 0 : Math.max(0, parseMoneyExpr(raw));
                const prevManual = Number(act._manualDed) || 0;
                const otherDed = Math.max(0, (Number(act.deduction) || 0) - prevManual);
                act._manualDed = Math.round(dVal * 100) / 100;
                act.deduction = Math.round((otherDed + act._manualDed) * 100) / 100;
                recalculateServicesOverhead(item);
                renderActsTable(item);
                renderDeductionNotesPanel(item);
            });
        });

        // 5. Remove row
        const tdDel = document.createElement("td");
        tdDel.style.textAlign = "center";
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.textContent = "✕";
        delBtn.title = "Remove Act";
        delBtn.style.cssText = "background:transparent; border:none; color:#ef4444; font-weight:bold; cursor:pointer; font-size:12px; padding:2px 4px;";
        delBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            item.acts.splice(rowIdx, 1);
            recalculateServicesOverhead(item);
            renderActsTable(item);
            renderDeductionNotesPanel(item);
        });
        tdDel.appendChild(delBtn);

        tr.appendChild(tdOrig);
        tr.appendChild(tdMap);
        tr.appendChild(tdAmt);
        tr.appendChild(tdDed);
        tr.appendChild(tdDel);
        tbody.appendChild(tr);
    });

    updateTotals();
}

function addEmptyAct() {
    if (STATE.currentIndex < 0) return;
    const item = STATE.files[STATE.currentIndex];
    item.acts.push({ original: "Manual Entry", mapped_act: "Hospital Services", amount: 0, deduction: 0 });
    renderActsTable(item);
}

let activeDropdownRowIdx = -1;

function openActDropdown(anchorBtn, rowIdx) {
    activeDropdownRowIdx = rowIdx;
    const dropdown = document.getElementById("actDropdown");
    const rect = anchorBtn.getBoundingClientRect();

    dropdown.style.display = "block";
    dropdown.style.left = `${Math.min(rect.left, window.innerWidth - 320)}px`;
    dropdown.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - 280)}px`;

    dropdown.innerHTML = '<input type="text" id="actSearchInp" class="inp-field" placeholder="Search valid acts..." style="width:100%; margin-bottom:6px;">' +
        '<div id="actOptionsList" style="max-height:210px; overflow-y:auto;"></div>';

    const searchInp = document.getElementById("actSearchInp");
    const listDiv = document.getElementById("actOptionsList");

    const renderOpts = (q = "") => {
        const ql = q.trim().toLowerCase();
        const matches = VALID_ACTS.filter((a) => a.toLowerCase().includes(ql));
        listDiv.innerHTML = "";
        for (const actName of matches) {
            const opt = document.createElement("div");
            opt.className = "act-option";
            opt.textContent = actName;
            opt.addEventListener("click", () => selectMappedAct(rowIdx, actName));
            listDiv.appendChild(opt);
        }
    };

    renderOpts();
    searchInp.focus();
    searchInp.addEventListener("input", () => renderOpts(searchInp.value));
}

function selectMappedAct(rowIdx, newActName) {
    document.getElementById("actDropdown").style.display = "none";
    if (STATE.currentIndex < 0) return;
    const item = STATE.files[STATE.currentIndex];
    const row = item.acts[rowIdx];
    if (!row) return;

    row.mapped_act = canonicalizeActName(newActName);
    if (row.original && row.original !== "Manual Entry") {
        STATE.corrections[row.original] = row.mapped_act;
        persistCorrections();
        setStatus(`Learned mapping: "${row.original}" → ${row.mapped_act}`, "var(--success)");
    }
    recalculateServicesOverhead(item);
    renderActsTable(item);
    renderDeductionNotesPanel(item);
}

// ===== DEDUCTION MODAL & OVERHEAD LOGIC =====
function getFlaggedAmount(f) {
    if (!f || typeof f !== "object") return 0;
    if (f.amount !== undefined && f.amount !== null && f.amount !== "") {
        return Math.max(0, parseMoney(f.amount));
    }
    const unit = parseMoney(f.net_amount ?? f.price ?? 0);
    const qty = parseFloat(f.deduct_quantity ?? f.quantity ?? 1) || 1;
    return Math.max(0, Math.round(unit * qty * 100) / 100);
}

function showDeductionModal(item) {
    const list = document.getElementById("deductionList");
    list.innerHTML = "";
    item.flagged_items.forEach((f, idx) => {
        const card = document.createElement("label");
        card.style.cssText = "display:flex; gap:10px; align-items:flex-start; background:#0f172a; border:1px solid var(--border); border-radius:8px; padding:10px; cursor:pointer;";
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.checked = true;
        chk.dataset.flagIdx = String(idx);

        const amt = getFlaggedAmount(f);
        const body = document.createElement("div");
        body.style.flex = "1";
        body.innerHTML = `<div style="display:flex; justify-content:space-between; font-weight:700; font-size:0.86rem;">
            <span>${escapeHtml(f.item_name || f.service_name || "Item")}</span>
            <span style="color:var(--danger);">-${amt.toFixed(2)}</span>
        </div>
        <div style="font-size:0.74rem; color:var(--accent); margin-top:2px;">Category: ${escapeHtml(f.category || f.mapped_act || "Hospital Laboratory services")}</div>
        <div style="font-size:0.74rem; color:var(--text-muted); margin-top:3px;">${escapeHtml(f.reason || "")}</div>`;

        card.appendChild(chk);
        card.appendChild(body);
        list.appendChild(card);
    });
    document.getElementById("deductionModal").style.display = "flex";
}

function closeDeductionModal() {
    if (STATE.currentIndex >= 0 && STATE.files[STATE.currentIndex]) {
        STATE.files[STATE.currentIndex].deductions_reviewed = true;
    }
    document.getElementById("deductionModal").style.display = "none";
}

function recalculateServicesOverhead(item) {
    if (!item || !Array.isArray(item.acts)) return 0;

    // 1. Undo previous _overhead cleanly (idempotent)
    for (const act of item.acts) {
        if (act._overhead) {
            act.deduction = Math.max(0, Math.round(((Number(act.deduction) || 0) - act._overhead) * 100) / 100);
            delete act._overhead;
        }
    }
    item.overhead_deducted = 0;

    // 2. Sum non-consumable deductions (excluding overhead)
    let nonConsDeductions = 0;
    for (const act of item.acts) {
        const isCons = String(act.mapped_act || "").toLowerCase().includes("consumable");
        const ded = Number(act.deduction) || 0;
        if (!isCons && ded > 0) {
            nonConsDeductions += ded;
        }
    }

    const overheadRate = (parseFloat(STATE.settings.overhead_rate) || 0) / 100;
    if (overheadRate > 0 && nonConsDeductions > 0) {
        const srvRow = item.acts.find((a) => String(a.mapped_act || "").toLowerCase() === "hospital services");
        if (srvRow && srvRow.amount > 0) {
            const avail = Math.max(0, (Number(srvRow.amount) || 0) - (Number(srvRow.deduction) || 0));
            const ohAmt = Math.min(avail, Math.round(nonConsDeductions * overheadRate * 100) / 100);
            if (ohAmt > 0) {
                srvRow.deduction = Math.round(((Number(srvRow.deduction) || 0) + ohAmt) * 100) / 100;
                srvRow._overhead = ohAmt;
                item.overhead_deducted = ohAmt;
            }
        }
    }
    return item.overhead_deducted || 0;
}

function applySelectedDeductions() {
    if (STATE.currentIndex < 0) return;
    const item = STATE.files[STATE.currentIndex];
    item.deductions_reviewed = true;
    const checks = Array.from(document.querySelectorAll('#deductionList input[type="checkbox"]:checked'));
    const selected = checks.map((c) => item.flagged_items[parseInt(c.dataset.flagIdx, 10)]).filter(Boolean);

    closeDeductionModal();

    // Undo previous AI audit deductions & overhead so re-reviewing never double-deducts
    for (const act of item.acts || []) {
        if (act._auditDed) {
            act.deduction = Math.max(0, Math.round(((Number(act.deduction) || 0) - act._auditDed) * 100) / 100);
            delete act._auditDed;
        }
        if (act._overhead) {
            act.deduction = Math.max(0, Math.round(((Number(act.deduction) || 0) - act._overhead) * 100) / 100);
            delete act._overhead;
        }
    }
    item.deductions_applied = [];
    item.overhead_deducted = 0;

    for (const f of selected) {
        const dedAmt = getFlaggedAmount(f);
        if (dedAmt <= 0) continue;
        const catCanon = canonicalizeActName(f.category || f.mapped_act || "Hospital Laboratory services");

        // Match target row (never subtract from targetRow.amount; track deduction only so export splits into 2 rows)
        let targetRow = item.acts.find((a) => a.mapped_act.toLowerCase() === catCanon.toLowerCase());
        if (!targetRow && catCanon.toLowerCase().includes("lab")) {
            targetRow = item.acts.find((a) => a.mapped_act.toLowerCase().includes("lab"));
        } else if (!targetRow && catCanon.toLowerCase().includes("radio")) {
            targetRow = item.acts.find((a) => a.mapped_act.toLowerCase().includes("radio"));
        }

        if (targetRow) {
            targetRow.deduction = Math.round(((Number(targetRow.deduction) || 0) + dedAmt) * 100) / 100;
            targetRow._auditDed = Math.round(((Number(targetRow._auditDed) || 0) + dedAmt) * 100) / 100;
        }
        item.deductions_applied.push({
            item: f.item_name || catCanon,
            category: targetRow ? targetRow.mapped_act : catCanon,
            amount: dedAmt,
        });
    }

    recalculateServicesOverhead(item);
    renderActsTable(item);
    renderDeductionNotesPanel(item);
    setStatus(
        selected.length
            ? `Applied ${selected.length} clinical deduction(s) + ${item.overhead_deducted > 0 ? `overhead ${item.overhead_deducted.toFixed(2)} ` : ""}(exported as separate rows)`
            : "Cleared clinical audit deductions",
        "var(--success)"
    );
}

// ===== CONSUMABLES RANDOMIZATION & FINALIZATION MATH =====
function computeRandomizedConsumablesPct() {
    const basePct = parseFloat(STATE.settings.extraction?.consumables_deduction_pct) || 0;
    if (basePct <= 0) return 0;
    const jitter = (Math.random() * 2.0) - 1.0; // +/- 1%
    return Math.max(0, Math.round((basePct + jitter) * 10) / 10);
}

function applyRandomizedConsumablesPct(item) {
    if (!item) return;
    item.consumables_pct = computeRandomizedConsumablesPct();
}

function toggleNoCons() {
    STATE.noConsActive = !STATE.noConsActive;
    try { localStorage.setItem(LS_NO_CONS_KEY, STATE.noConsActive ? "1" : "0"); } catch (e) { /* ignore */ }

    const inp = document.getElementById("inpConsPct");
    const item = STATE.currentIndex >= 0 ? STATE.files[STATE.currentIndex] : null;
    if (STATE.noConsActive) {
        const curPct = parseFloat(inp.value);
        if (!Number.isNaN(curPct) && curPct > 0) STATE.savedConsPct = curPct;
        inp.value = "0";
        inp.disabled = true;
        setStatus("🚫 Consumables deduction DISABLED (persists across files) — F1 will Apply ICD & Save", "var(--warning)");
    } else {
        inp.disabled = false;
        let restorePct = (item && item.consumables_pct > 0) ? item.consumables_pct : computeRandomizedConsumablesPct();
        if (item && !(item.consumables_pct > 0)) item.consumables_pct = restorePct;
        inp.value = String(restorePct);
        setStatus("🧴 Consumables deduction re-enabled across files", "var(--success)");
    }
    updateNoConsButton(item);
}

function updateNoConsButton() {
    const btn = document.getElementById("btnNoCons");
    if (!btn) return;
    if (STATE.noConsActive) {
        btn.style.background = "var(--danger)";
        btn.style.color = "#fff";
        btn.style.borderColor = "var(--danger)";
        btn.textContent = "🚫 NO CONS";
    } else {
        btn.style.background = "";
        btn.style.color = "";
        btn.style.borderColor = "";
        btn.textContent = "🧴 CONS";
    }
}

function updateTotals() {
    if (STATE.currentIndex < 0) {
        document.getElementById("totalAmount").textContent = "0.00";
        return;
    }
    const item = STATE.files[STATE.currentIndex];
    const total = (item.acts || []).reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
    document.getElementById("totalAmount").textContent = total.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
}

function finalizeActsForExport(item) {
    // Sync latest editable header fields before export
    item.approval = document.getElementById("inpApproval").value.trim();
    item.icd = formatICDCode(document.getElementById("inpIcd").value.trim());
    item.service_type = document.getElementById("inpServiceType").value.trim();
    if (STATE.noConsActive) {
        item.consumables_pct = 0;
    } else {
        item.consumables_pct = parseFloat(document.getElementById("inpConsPct").value) || 0;
    }

    // Group case-insensitively & track remaining vs deducted cleanly (matching desktop exportAHK)
    const pct = STATE.noConsActive ? 0 : ((item.consumables_pct || 0) / 100);
    const actsMap = new Map();
    let consTotal = 0;
    let consManualDeduct = 0;

    for (const act of item.acts || []) {
        const canon = canonicalizeActName(act.mapped_act);
        if (!canon) continue;
        const lower = canon.toLowerCase();
        const isCons = lower.includes("consumable");
        const amt = Number(act.amount) || 0;
        const ded = Number(act.deduction) || 0;

        if (isCons) {
            consTotal += amt;
            consManualDeduct += ded;
        } else {
            if (!actsMap.has(lower)) actsMap.set(lower, { name: canon, remaining: 0, deducted: 0 });
            const bucket = actsMap.get(lower);
            bucket.remaining += Math.max(0, amt - ded);
            bucket.deducted += ded;
        }
    }

    if (consTotal > 0) {
        const afterManual = Math.max(0, consTotal - consManualDeduct);
        const pctDeduct = afterManual * pct;
        actsMap.set("hospital consumables", {
            name: canonicalizeActName("Hospital Consumables") || "Hospital Consumables",
            remaining: afterManual - pctDeduct,
            deducted: pctDeduct + consManualDeduct,
        });
    }

    const mainNonCons = [];
    const mainCons = [];
    const deductNonCons = [];
    const deductCons = [];

    for (const entry of actsMap.values()) {
        const isCons = entry.name.toLowerCase().includes("consumable");
        const rem = Math.round(entry.remaining * 100) / 100;
        const ded = Math.round(entry.deducted * 100) / 100;
        if (rem > 0) {
            const row = { name: entry.name, amount: rem };
            if (isCons) mainCons.push(row);
            else mainNonCons.push(row);
        }
        if (ded > 0) {
            const row = { name: entry.name, amount: ded };
            if (isCons) deductCons.push(row);
            else deductNonCons.push(row);
        }
    }

    return [...mainNonCons, ...mainCons, ...deductNonCons, ...deductCons];
}

// ===== FINALIZE & CLIPBOARD EXPORT FOR UNIFIED AHK =====
async function finalizeAndExport() {
    if (STATE.currentIndex < 0) return;
    const item = STATE.files[STATE.currentIndex];
    const finalizedActs = finalizeActsForExport(item);

    const claimCode = getClaimCodeFromFilename(item.name);
    const svcCode = mapServiceType(item.service_type);
    const lines = [
        "BP_AHK_DATA|",
        `HEADER|${claimCode}|${item.icd}|${svcCode}|${item.approval}`,
    ];
    if (STATE.noConsActive || item.skip_finalize) {
        lines.push("SKIP_FINALIZE");
    }
    for (const act of finalizedActs) {
        lines.push(`ACT|${act.name}|${act.amount.toFixed(2)}`);
    }

    const payload = lines.join("\n");
    await copyTextToClipboard(payload);

    item.dotState = "done";
    STATE.doneMap[`${STATE.folderName.toLowerCase()}/${item.name.toLowerCase()}`] = true;
    persistDoneMap();
    updateSidebarRowDot(STATE.currentIndex);

    setStatus(`✅ Copied ${finalizedActs.length} acts for ${claimCode} (${svcCode}) to clipboard — Press F1 in Java!`, "var(--success)");
}

async function markDoneAndNext() {
    if (STATE.currentIndex < 0) return;
    const item = STATE.files[STATE.currentIndex];
    item.dotState = "done";
    STATE.doneMap[`${STATE.folderName.toLowerCase()}/${item.name.toLowerCase()}`] = true;
    persistDoneMap();
    updateSidebarRowDot(STATE.currentIndex);

    if (STATE.currentIndex + 1 < STATE.files.length) {
        await selectFile(STATE.currentIndex + 1);
    } else {
        setStatus("🎉 Reached last file in folder", "var(--success)");
    }
}

async function copyTextToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext !== false) {
        try {
            await navigator.clipboard.writeText(text);
            return;
        } catch (e) { /* fallback below */ }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
}

// ===== HELPERS: ICD, WARNINGS, DEDUCTION NOTES =====
function formatICDCode(code) {
    let clean = String(code || "").trim().toUpperCase().replace(/\s+/g, "");
    if (!clean) return "";
    const dotIdx = clean.indexOf(".");
    if (dotIdx > 0) clean = clean.slice(0, dotIdx + 1);
    if (/^[A-Z][0-9A-Z]{2}$/.test(clean)) return `${clean}.`;
    return clean;
}

function hasSurgicalOrEndoscopicActs(acts) {
    return (acts || []).some((a) => {
        const lower = String(a.mapped_act || "").toLowerCase();
        return lower.includes("surg") || lower.includes("anesthesia") || lower.includes("endoscop") || lower.includes("operation") || lower.includes("operating");
    });
}

function namesMatch(a, b) {
    const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z\u0600-\u06ff\s]/g, " ").trim().split(/\s+/).filter(Boolean);
    const ta = norm(a);
    const tb = norm(b);
    if (!ta.length || !tb.length) return true;
    return ta[0] === tb[0] || ta.some((w) => tb.includes(w));
}

function checkWarnings(item) {
    const banner = document.getElementById("warningBanner");
    const txtEl = document.getElementById("warningText");
    const warnings = [];
    if (item.clinical_warning) warnings.push(item.clinical_warning);
    if (item.patient_name && item.report_patient_name && !namesMatch(item.patient_name, item.report_patient_name)) {
        warnings.push(`Patient name mismatch: Approval "${item.patient_name}" vs Report "${item.report_patient_name}"`);
    }
    if (warnings.length) {
        banner.style.display = "block";
        txtEl.textContent = "⚠ " + warnings.join(" | ");
    } else {
        banner.style.display = "none";
    }
}

function renderDeductionNotesPanel(item) {
    const panel = document.getElementById("deductionNotesPanel");
    const list = document.getElementById("deductionNotesList");
    if ((STATE.settings.mode || "full_analysis") === "data_entry") {
        panel.style.display = "none";
        return;
    }

    const deds = item.deductions_applied || [];
    const oh = item.overhead_deducted || 0;
    const rowDedSum = (item.acts || []).reduce((s, a) => s + (Number(a.deduction) || 0), 0);
    if (!deds.length && oh <= 0 && rowDedSum <= 0) {
        panel.style.display = "none";
        item.deduction_notes = "";
        return;
    }

    const totalDed = Math.max(rowDedSum, deds.reduce((s, d) => s + (Number(d.amount) || 0), 0) + oh);
    const grouped = new Map();
    for (const d of deds) {
        const k = d.category || "Other";
        if (!grouped.has(k)) grouped.set(k, []);
        grouped.get(k).push(d.item);
    }

    const copyLines = [];
    let html = `<div style="background:rgba(239,68,68,0.12); padding:6px 8px; border-radius:6px; margin-bottom:6px; font-size:0.78rem; color:#f87171; font-weight:700;">
        Total Deductions: ${totalDed.toFixed(2)}
    </div>`;

    for (const [cat, items] of grouped.entries()) {
        const noteText = items.join(", ");
        copyLines.push(`${cat}: ${noteText}`);
        html += `<div style="display:flex; justify-content:space-between; align-items:center; gap:6px; padding:4px 0; border-bottom:1px solid var(--border); font-size:0.74rem;">
            <span style="overflow:hidden; text-overflow:ellipsis;"><b>${escapeHtml(shortCatLabel(cat))}:</b> ${escapeHtml(noteText)}</span>
            <button type="button" class="btn-tiny" onclick="copyTextToClipboard('${escapeAttr(noteText)}')">Copy</button>
        </div>`;
    }

    if (oh > 0) {
        const ohLine = `Services Overhead (${STATE.settings.overhead_rate}%): ${oh.toFixed(2)}`;
        copyLines.push(ohLine);
        html += `<div style="padding:4px 0; font-size:0.74rem; color:var(--text-muted);">${escapeHtml(ohLine)}</div>`;
    }

    item.deduction_notes = copyLines.join(" | ");
    list.innerHTML = html;
    panel.style.display = "block";
}

function shortCatLabel(cat) {
    const l = String(cat).toLowerCase();
    if (l.includes("lab")) return "LAB";
    if (l.includes("radio")) return "RADIOLOGY";
    if (l.includes("serv")) return "SERVICES";
    return cat.toUpperCase();
}

function copyAllNotes() {
    if (STATE.currentIndex < 0) return;
    const note = STATE.files[STATE.currentIndex].deduction_notes || "";
    if (note) {
        copyTextToClipboard(note);
        setStatus("📋 Copied all deduction notes", "var(--success)");
    }
}

function clearApproval() {
    document.getElementById("inpApproval").value = "";
    if (STATE.currentIndex >= 0) STATE.files[STATE.currentIndex].approval = "";
}

// ===== SETTINGS & CORRECTIONS MANAGEMENT =====
function openSettings() {
    const s = STATE.settings;
    document.getElementById("setGeminiKey").value = s.gemini_key || "";
    document.getElementById("setGeminiModel").value = s.gemini_model || "gemini-3.5-flash-lite";
    document.getElementById("setMode").value = s.mode || "full_analysis";
    const viewerSel = document.getElementById("setPdfViewer");
    if (viewerSel) viewerSel.value = s.pdf_viewer || "native";
    document.getElementById("setDescCol").value = s.extraction?.description_column || "الجهة";
    document.getElementById("setAmtCol").value = s.extraction?.amount_column || "المبلغ";
    document.getElementById("setConsPct").value = String(s.extraction?.consumables_deduction_pct ?? 10);
    document.getElementById("setOverhead").value = String(s.overhead_rate ?? 21);
    document.getElementById("setPreprompt").value = String(s.preprompt_count ?? 3);
    document.getElementById("setAlwaysDeduct").value = (s.always_deduct || []).join(", ");
    const chkExit = document.getElementById("setClearOnExit");
    if (chkExit) chkExit.checked = Boolean(s.clear_on_exit);
    document.getElementById("settingsModal").style.display = "flex";
}

function closeSettings() {
    document.getElementById("settingsModal").style.display = "none";
}

async function saveSettings() {
    const prevMode = STATE.settings.mode;
    const prevViewer = STATE.settings.pdf_viewer || "native";
    const prevConsPct = parseFloat(STATE.settings.extraction?.consumables_deduction_pct) || 0;
    const chkExit = document.getElementById("setClearOnExit");
    const viewerSel = document.getElementById("setPdfViewer");
    const newConsPct = parseFloat(document.getElementById("setConsPct").value) || 0;
    STATE.settings = {
        gemini_key: document.getElementById("setGeminiKey").value.trim(),
        gemini_model: document.getElementById("setGeminiModel").value,
        mode: document.getElementById("setMode").value,
        pdf_viewer: viewerSel ? viewerSel.value : prevViewer,
        extraction: {
            description_column: document.getElementById("setDescCol").value.trim() || "الجهة",
            amount_column: document.getElementById("setAmtCol").value.trim() || "المبلغ",
            consumables_deduction_pct: newConsPct,
        },
        overhead_rate: parseFloat(document.getElementById("setOverhead").value) || 0,
        preprompt_count: parseInt(document.getElementById("setPreprompt").value, 10) || 0,
        always_deduct: document.getElementById("setAlwaysDeduct").value.split(",").map((x) => x.trim()).filter(Boolean),
        clear_on_exit: chkExit ? chkExit.checked : false,
    };
    persistSettings();
    applyModeUI();
    closeSettings();

    // If base Consumables % changed, assign fresh +/- 1% randomized percentages across loaded claims
    if (prevConsPct !== newConsPct && STATE.files.length > 0) {
        for (const f of STATE.files) {
            if (!f._manualConsPct) applyRandomizedConsumablesPct(f);
        }
        if (STATE.currentIndex >= 0) renderCurrentItemToEditor();
    }
    setStatus("⚙ Settings saved locally", "var(--success)");

    if (prevMode !== STATE.settings.mode && STATE.files.length > 0) {
        const cachedMap = await getAllCachedAnalysesForFolder(STATE.folderName, STATE.settings.mode);
        for (const f of STATE.files) {
            if (f.dotState !== "done") {
                const cached = cachedMap.get(makeCacheKey(f.name, STATE.settings.mode));
                f.dotState = cached ? "ready" : "idle";
            }
        }
        renderSidebarList();
        if (STATE.currentIndex >= 0) await selectFile(STATE.currentIndex);
    } else if (prevViewer !== STATE.settings.pdf_viewer && STATE.currentIndex >= 0) {
        await loadPdfViewer(STATE.files[STATE.currentIndex]);
    }
}

function exportCorrectionsJson() {
    const blob = new Blob([JSON.stringify(STATE.corrections, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "corrections.json";
    a.click();
    URL.revokeObjectURL(url);
}

function resetCorrectionsToDefault() {
    STATE.corrections = deepClone(window.BP_DEFAULT_CORRECTIONS || {});
    persistCorrections();
    setStatus("↺ Reset learned act corrections to built-in defaults", "var(--success)");
}

// ===== HTML / ATTR ESCAPING =====
function escapeHtml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function escapeAttr(str) {
    return String(str || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

// ===== PARENT BATCH FOLDER INDEXER (DEPTH 1..4, DIRECTORIES ONLY, LATEST -> OLDEST) =====
const MONTH_NAME_MAP = {
    january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3,
    april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7,
    august: 8, aug: 8, september: 9, sep: 9, sept: 9,
    october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

function extractBatchTokens(name) {
    return String(name || "").match(/\d{4,}/g) || [];
}

function parseBatchNumberFromName(name) {
    const tokens = extractBatchTokens(name);
    if (tokens.length > 0) {
        const n = parseInt(tokens[tokens.length - 1], 10);
        return Number.isNaN(n) ? -1 : n;
    }
    const nums = String(name || "").match(/\d+/g);
    if (nums && nums.length > 0) {
        const n = parseInt(nums[nums.length - 1], 10);
        return Number.isNaN(n) ? -1 : n;
    }
    return -1;
}

function parseMonthScore(name) {
    const lower = String(name || "").toLowerCase();
    for (const [mName, mNum] of Object.entries(MONTH_NAME_MAP)) {
        if (new RegExp(`\\b${mName}\\b`).test(lower)) return mNum;
    }
    return -1;
}

function compareFoldersLatestFirst(aName, bName) {
    // 1. Larger numeric batch / year / day / sequence first (e.g. 220893 > 219603, 2026 > 2025)
    const na = parseBatchNumberFromName(aName);
    const nb = parseBatchNumberFromName(bName);
    if (na !== nb) return nb - na;

    // 2. Named months latest-first (Dec > Nov > ... > Jan)
    const ma = parseMonthScore(aName);
    const mb = parseMonthScore(bName);
    if (ma !== mb) return mb - ma;

    // 3. Descending natural string compare
    return naturalCompare(bName, aName);
}

async function saveBatchIndexEntries(entries) {
    if (!entries || !entries.length) return;
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_BATCH_STORE, "readwrite");
            const store = tx.objectStore(IDB_BATCH_STORE);
            for (const e of entries) store.put(e);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error("IndexedDB write failed"));
        });
        db.close();
    } catch (e) {
        console.warn("Save batch index warning:", e);
        setStatus(`⚠ DB save error: ${e.message || e}`, "var(--danger)");
    }
    await refreshBatchDbCount();
    if (document.getElementById("batchDbModal")?.style.display === "flex") {
        renderBatchDbModalList();
    }
}

async function getAllBatchIndexEntries() {
    let dbRows = [];
    try {
        const db = await openCacheDB();
        dbRows = await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_BATCH_STORE, "readonly");
            const req = tx.objectStore(IDB_BATCH_STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
        db.close();
    } catch (e) {
        dbRows = [];
    }

    // Merge any in-flight live folders discovered during active scan
    if (STATE.liveIndexedFolders && STATE.liveIndexedFolders.size > 0) {
        const byPath = new Map(dbRows.map((r) => [r.relPath, r]));
        for (const [rp, rec] of STATE.liveIndexedFolders.entries()) {
            byPath.set(rp, rec);
        }
        dbRows = Array.from(byPath.values());
    }

    dbRows.sort((a, b) => {
        if ((a.batchNum ?? -1) !== (b.batchNum ?? -1)) return (b.batchNum ?? -1) - (a.batchNum ?? -1);
        return compareFoldersLatestFirst(a.relPath || a.name, b.relPath || b.name);
    });
    return dbRows;
}

async function clearBatchIndexDb({ silent = false } = {}) {
    STATE.liveIndexedFolders.clear();
    STATE.liveSearchTarget = "";
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_BATCH_STORE, "readwrite");
            tx.objectStore(IDB_BATCH_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) { /* ignore */ }
    await refreshBatchDbCount();
    if (document.getElementById("batchDbModal")?.style.display === "flex") {
        renderBatchDbModalList();
    }
    if (!silent) setStatus("🗑 Local Batch Folders DB cleared", "var(--success)");
}

async function refreshBatchDbCount() {
    const badge = document.getElementById("batchDbCount");
    if (!badge) return;
    const rows = await getAllBatchIndexEntries();
    badge.textContent = `DB: ${rows.length}`;
}

async function saveParentHandle(dirHandle) {
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_HANDLE_STORE, "readwrite");
            tx.objectStore(IDB_HANDLE_STORE).put({ id: "parent_dir", handle: dirHandle, name: dirHandle.name });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) { /* ignore */ }
}

async function loadParentHandle() {
    try {
        const db = await openCacheDB();
        const rec = await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_HANDLE_STORE, "readonly");
            const req = tx.objectStore(IDB_HANDLE_STORE).get("parent_dir");
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        db.close();
        return rec?.handle || null;
    } catch (e) {
        return null;
    }
}

function cancelDbIndex() {
    STATE.dbIndexCancelled = true;
    STATE.dirListCancelled = true;
    const stopBtn = document.getElementById("btnStopIndex");
    if (stopBtn) stopBtn.style.display = "none";
    setStatus("⏹ Stopping current scan (keeping items found so far)...", "var(--warning)");
}

function folderMatchesQuery(folderName, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return false;
    const l = String(folderName || "").toLowerCase();
    // Exact batch number token match first, or substring match
    const tokens = extractBatchTokens(l);
    if (tokens.includes(q)) return true;
    return l === q || l === `batch_${q}` || l.includes(q);
}

function extractDatePartsFromPath(relPath) {
    const segs = String(relPath || "").split("/").filter(Boolean);
    let year = null;
    let month = null;
    let day = null;

    for (const s of segs) {
        // YYYY-MM-DD or YYYY/MM/DD or DD-MM-YYYY
        let m = s.match(/\b(20\d{2})[-_.\/](\d{1,2})[-_.\/](\d{1,2})\b/);
        if (m) {
            year = parseInt(m[1], 10); month = parseInt(m[2], 10); day = parseInt(m[3], 10);
            continue;
        }
        m = s.match(/\b(\d{1,2})[-_.\/](\d{1,2})[-_.\/](20\d{2})\b/);
        if (m) {
            day = parseInt(m[1], 10); month = parseInt(m[2], 10); year = parseInt(m[3], 10);
            continue;
        }
        // Pure year folder e.g. "2026"
        m = s.match(/\b(20\d{2})\b/);
        if (m && year === null) year = parseInt(m[1], 10);

        // Named or numeric month folder e.g. "12" or "November"
        const mNamed = parseMonthScore(s);
        if (mNamed > 0) {
            month = mNamed;
        } else {
            const mNum = s.trim().match(/^(0?[1-9]|1[0-2])(?:\b|[-_\s])/);
            if (mNum && month === null && year !== null) month = parseInt(mNum[1], 10);
        }
    }
    return { year, month, day };
}

function isFolderOlderThanCutoff(relPath, cutoffDate) {
    if (!cutoffDate) return false;
    const { year, month, day } = extractDatePartsFromPath(relPath);
    if (year === null) return false;

    const cY = cutoffDate.getFullYear();
    const cM = cutoffDate.getMonth() + 1;
    const cD = cutoffDate.getDate();

    if (year < cY) return true;
    if (year > cY) return false;
    if (month !== null) {
        if (month < cM) return true;
        if (month > cM) return false;
        if (day !== null && day < cD) return true;
    }
    return false;
}

function computeIncrementalCutoff(existingRows) {
    let maxFolderMs = 0;
    let maxIndexedMs = 0;
    let maxBatchNum = -1;

    for (const r of existingRows) {
        if ((r.indexedAt || 0) > maxIndexedMs) maxIndexedMs = r.indexedAt;
        if ((r.batchNum || -1) > maxBatchNum) maxBatchNum = r.batchNum;
        const dp = extractDatePartsFromPath(r.relPath || r.name);
        if (dp.year !== null) {
            const d = new Date(dp.year, (dp.month ? dp.month - 1 : 11), dp.day || 28).getTime();
            if (d > maxFolderMs && d <= Date.now() + 7 * 86400 * 1000) {
                maxFolderMs = d;
            }
        }
    }

    const anchorMs = maxFolderMs || maxIndexedMs || Date.now();
    const cutoffDate = new Date(anchorMs - 7 * 24 * 60 * 60 * 1000);
    return { cutoffDate, maxBatchNum };
}

// Walks ONLY subdirectories up to depth 4, sorted newest -> oldest at every level, SKIPPING all files and folders older than 4 months (or 7d incremental cutoff)!
async function walkParentDirectoryLatestFirst(rootHandle, { maxDepth = 4, targetQuery = "", incrementalNewOnly = false, existingPaths = null, cutoffDate = null } = {}) {
    STATE.isDbIndexing = true;
    STATE.dbIndexCancelled = false;
    const stopBtn = document.getElementById("btnStopIndex");
    if (stopBtn) stopBtn.style.display = "inline-flex";

    if (incrementalNewOnly && (!existingPaths || !cutoffDate)) {
        const curRows = await getAllBatchIndexEntries();
        if (!existingPaths) existingPaths = new Set(curRows.map((r) => r.relPath));
        if (!cutoffDate) cutoffDate = computeIncrementalCutoff(curRows).cutoffDate;
    }

    // Hard floor: never index dated folders older than 4 months ago
    const fourMonthsAgo = new Date();
    fourMonthsAgo.setMonth(fourMonthsAgo.getMonth() - 4);
    const effectiveCutoffDate = (cutoffDate && cutoffDate > fourMonthsAgo) ? cutoffDate : fourMonthsAgo;

    let totalIndexed = 0;
    let newAdded = 0;
    let totalEntriesSeen = 0;
    let pendingFlush = [];
    let matchedRecord = null;

    const dirQueue = [{ dirHandle: rootHandle, parentRelPath: "", depth: 1, name: rootHandle.name }];
    const flushBatch = async (force = false) => {
        if (!pendingFlush.length || (!force && pendingFlush.length < 5)) return;
        const chunk = pendingFlush;
        pendingFlush = [];
        await saveBatchIndexEntries(chunk);
    };

    let activeWorkers = 0;
    const scanOneDir = async ({ dirHandle, parentRelPath, depth }) => {
        if (STATE.dbIndexCancelled || matchedRecord || depth > maxDepth) return;

        const childDirs = [];
        let localSeen = 0;
        const curLabel = parentRelPath || rootHandle.name;

        try {
            for await (const entry of dirHandle.values()) {
                if (STATE.dbIndexCancelled || matchedRecord) break;
                localSeen++;
                totalEntriesSeen++;

                if (entry.kind === "directory") {
                    const relPath = parentRelPath ? `${parentRelPath}/${entry.name}` : entry.name;
                    if (isFolderOlderThanCutoff(relPath, effectiveCutoffDate)) {
                        continue;
                    }
                    childDirs.push(entry);
                    const alreadyInDb = existingPaths && existingPaths.has(relPath);
                    const tokens = extractBatchTokens(entry.name);
                    const record = {
                        relPath,
                        name: entry.name,
                        parentName: rootHandle.name,
                        depth,
                        batchNums: tokens,
                        batchNum: parseBatchNumberFromName(entry.name),
                        handle: entry,
                        indexedAt: Date.now(),
                    };

                    if (!incrementalNewOnly || !alreadyInDb) {
                        pendingFlush.push(record);
                        newAdded++;
                    }
                    STATE.liveIndexedFolders.set(relPath, record);
                    totalIndexed++;

                    const activeTarget = targetQuery || STATE.liveSearchTarget;
                    if (activeTarget && folderMatchesQuery(entry.name, activeTarget)) {
                        matchedRecord = record;
                        await flushBatch(true);
                        if (!targetQuery && STATE.liveSearchTarget) {
                            STATE.liveSearchTarget = "";
                            setStatus(`🎯 Found "${entry.name}" while indexing — opening...`, "var(--success)");
                            openBatchDirectoryHandle(entry, entry.name).catch(() => {});
                        }
                        return;
                    }
                    if (pendingFlush.length >= 5) {
                        await flushBatch(true);
                    }
                }

                if (localSeen % 20 === 0) {
                    const verb = incrementalNewOnly
                        ? `🔄 New-only scan from ${effectiveCutoffDate.toISOString().slice(0, 10)}: "${curLabel}" (+${newAdded} new)`
                        : `⚡ 8x Indexing "${curLabel}" (>= ${effectiveCutoffDate.toISOString().slice(0, 10)}): ${localSeen} items | ${totalIndexed} folders`;
                    setStatus(verb, "var(--accent)");
                    await new Promise((r) => setTimeout(r, 0));
                }
            }
            await flushBatch(true);
        } catch (err) {
            console.warn(`Cannot read directory at ${curLabel}:`, err);
            return;
        }

        if (depth >= maxDepth || STATE.dbIndexCancelled || matchedRecord) return;

        // Enqueue subdirectories sorted newest -> oldest (skipping recursion into XXXXX 5+ digit batch folders)
        childDirs.sort((a, b) => compareFoldersLatestFirst(a.name, b.name));
        let consecutiveKnownBatches = 0;

        for (const subHandle of childDirs) {
            const relPath = parentRelPath ? `${parentRelPath}/${subHandle.name}` : subHandle.name;

            if (/\d{5,}/.test(subHandle.name)) {
                if (incrementalNewOnly && existingPaths && existingPaths.has(relPath)) {
                    consecutiveKnownBatches++;
                } else {
                    consecutiveKnownBatches = 0;
                }
                continue;
            }

            if (isFolderOlderThanCutoff(relPath, effectiveCutoffDate)) {
                continue;
            }
            if (incrementalNewOnly && consecutiveKnownBatches >= 15) {
                break; // Stop walking older folders once well past known recent sequence
            }

            dirQueue.push({ dirHandle: subHandle, parentRelPath: relPath, depth: depth + 1, name: subHandle.name });
        }
        // Keep queue ordered newest -> oldest so all 8 workers pull latest batches first
        if (dirQueue.length > 1) {
            dirQueue.sort((a, b) => compareFoldersLatestFirst(a.name, b.name));
        }
    };

    const WORKER_COUNT = 8;
    const workers = Array.from({ length: WORKER_COUNT }, async () => {
        while (!STATE.dbIndexCancelled && !matchedRecord) {
            const job = dirQueue.shift();
            if (!job) {
                if (activeWorkers === 0) break;
                await new Promise((r) => setTimeout(r, 15));
                continue;
            }
            activeWorkers++;
            try {
                await scanOneDir(job);
            } finally {
                activeWorkers--;
            }
        }
    });

    try {
        await Promise.all(workers);
        await flushBatch(true);
    } finally {
        STATE.isDbIndexing = false;
        if (stopBtn) stopBtn.style.display = "none";
    }

    return { totalIndexed, newAdded, totalEntriesSeen, matchedRecord, cancelled: STATE.dbIndexCancelled, cutoffDate };
}

async function updateNewFoldersOnly() {
    if (STATE.isDbIndexing) {
        setStatus("Folder indexing already running — click ⏹ Stop first", "var(--warning)");
        return;
    }
    let parentHandle = await loadParentHandle();
    if (!parentHandle) {
        if (window.location.protocol === "file:" || typeof window.showDirectoryPicker !== "function") {
            setStatus("Incremental update requires https:// (GitHub Pages) or re-running 📁", "var(--warning)");
            return;
        }
        try {
            parentHandle = await window.showDirectoryPicker({ mode: "read" });
            await saveParentHandle(parentHandle);
        } catch (err) {
            return;
        }
    }

    let perm = await parentHandle.queryPermission({ mode: "read" });
    if (perm !== "granted") {
        perm = await parentHandle.requestPermission({ mode: "read" });
    }
    if (perm !== "granted") {
        setStatus(`Read permission denied for "${parentHandle.name}"`, "var(--danger)");
        return;
    }

    const curRows = await getAllBatchIndexEntries();
    const existingPaths = new Set(curRows.map((r) => r.relPath));
    const { cutoffDate } = computeIncrementalCutoff(curRows);
    const cutoffStr = cutoffDate.toISOString().slice(0, 10);

    setStatus(`🔄 Scanning only folders from ${cutoffStr} onwards (latest + 1-week window)...`, "var(--accent)");
    const res = await walkParentDirectoryLatestFirst(parentHandle, { maxDepth: 4, incrementalNewOnly: true, existingPaths, cutoffDate });
    const allRows = await getAllBatchIndexEntries();
    if (res.cancelled) {
        setStatus(`⏹ Update stopped — +${res.newAdded} new folder(s) from ${cutoffStr} onwards. Total DB: ${allRows.length}`, "var(--warning)");
    } else {
        setStatus(`✅ Incremental update (>= ${cutoffStr}): +${res.newAdded} new folder(s)! Total DB: ${allRows.length}`, "var(--success)");
    }
    if (document.getElementById("batchDbModal")?.style.display === "flex") {
        renderBatchDbModalList();
    }
}

// ===== LINK PARENT WITHOUT SCANNING + 12-THREAD POWERSHELL IMPORT =====
async function linkParentFolderNoScan() {
    if (window.location.protocol === "file:" || typeof window.showDirectoryPicker !== "function") {
        setStatus("Directory linking requires https:// or http://localhost (e.g. GitHub Pages)", "var(--warning)");
        return;
    }
    try {
        const parentHandle = await window.showDirectoryPicker({ mode: "read" });
        await saveParentHandle(parentHandle);
        const inpRoot = document.getElementById("inpPsRootPath");
        if (inpRoot && (!inpRoot.value.trim() || inpRoot.value === "W:\\Scan-Cap")) {
            inpRoot.value = `W:\\${parentHandle.name}`;
        }
        setStatus(`🔗 Linked parent "${parentHandle.name}" instantly! Now copy PS command or Paste to DB`, "var(--success)");
    } catch (err) {
        if (err && err.name !== "AbortError") {
            setStatus(`Link failed: ${err.message || err}`, "var(--danger)");
        }
    }
}

async function copyPowerShellScanner() {
    const rawRoot = (document.getElementById("inpPsRootPath")?.value || "W:\\Scan-Cap").trim().replace(/\\+$/, "");
    const safeRoot = rawRoot.replace(/'/g, "''");
    const psCmd = `$r='${safeRoot}'; $q=[System.Collections.Concurrent.ConcurrentQueue[object]]::new(); $out=[System.Collections.Concurrent.ConcurrentBag[string]]::new(); $p=[ref]0; $a=[ref]0; $q.Enqueue(@($r,1)); [void][System.Threading.Interlocked]::Increment($p); $pool=[runspacefactory]::CreateRunspacePool(1,12); $pool.Open(); $sb={param($q,$out,$r,$p,$a) while($p.Value -gt 0 -or $a.Value -gt 0){$it=$null; if($q.TryDequeue([ref]$it)){[void][System.Threading.Interlocked]::Increment($a); try{$cur=$it[0];$d=$it[1];if($d -le 4){foreach($dir in [System.IO.Directory]::EnumerateDirectories($cur)){$n=[System.IO.Path]::GetFileName($dir);$out.Add($dir.Substring($r.Length).TrimStart('\\'));if($d -lt 4 -and $n -notmatch '\\d{5,}'){$q.Enqueue(@($dir,$d+1));[void][System.Threading.Interlocked]::Increment($p)}}}}catch{}finally{[void][System.Threading.Interlocked]::Decrement($p);[void][System.Threading.Interlocked]::Decrement($a)}}else{Start-Sleep -Milliseconds 10}}}; $jobs=1..12|ForEach-Object{$ps=[powershell]::Create().AddScript($sb).AddArgument($q).AddArgument($out).AddArgument($r).AddArgument($p).AddArgument($a);$ps.RunspacePool=$pool;@{P=$ps;H=$ps.BeginInvoke()}}; foreach($j in $jobs){$j.P.EndInvoke($j.H);$j.P.Dispose()}; $pool.Close(); $pool.Dispose(); $out | Set-Clipboard; Write-Host "✅ Copied $($out.Count) folders to clipboard! Click Paste to DB in the webapp." -ForegroundColor Green`;
    await copyTextToClipboard(psCmd);
    setStatus("📋 Copied 12-thread PowerShell command! Run it in PowerShell, then click 📥 Paste to DB", "var(--success)");
}

async function importBatchPathsFromClipboard() {
    try {
        const text = await navigator.clipboard.readText();
        if (!text || !text.trim()) {
            setStatus("Clipboard is empty — run the copied PowerShell script first!", "var(--warning)");
            return;
        }
        await importBatchPathsText(text);
    } catch (err) {
        setStatus(`Clipboard read blocked (${err.message || err}) — save to a .txt file and click 📄 Load .txt`, "var(--warning)");
    }
}

async function importBatchPathsText(rawText) {
    const parentHandle = await loadParentHandle();
    const parentName = parentHandle?.name || "";
    const rawRoot = (document.getElementById("inpPsRootPath")?.value || "").trim().replace(/\\+$/, "");
    const lines = String(rawText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    if (!lines.length) {
        setStatus("No folder lines found to import", "var(--warning)");
        return;
    }

    const records = [];
    for (const rawLine of lines) {
        let rel = rawLine;
        // Strip full root path prefix if user pasted full paths
        if (rawRoot && rel.toLowerCase().startsWith(rawRoot.toLowerCase())) {
            rel = rel.slice(rawRoot.length);
        }
        rel = rel.replace(/^[A-Za-z]:\\/, "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (!rel) continue;

        // Strip leading parent folder name if duplicated
        if (parentName && rel.toLowerCase().startsWith(parentName.toLowerCase() + "/")) {
            rel = rel.slice(parentName.length + 1);
        }

        const parts = rel.split("/").filter(Boolean);
        if (!parts.length) continue;
        const name = parts[parts.length - 1];
        records.push({
            relPath: rel,
            name,
            parentName: parentName || "Root",
            depth: parts.length,
            batchNums: extractBatchTokens(name),
            batchNum: parseBatchNumberFromName(name),
            handle: null,
            indexedAt: Date.now(),
        });
    }

    if (!records.length) {
        setStatus("No valid folder paths parsed from input", "var(--warning)");
        return;
    }

    // Save in batches of 500 to keep IndexedDB fast
    for (let i = 0; i < records.length; i += 500) {
        await saveBatchIndexEntries(records.slice(i, i + 500));
    }
    setStatus(`✅ Imported ${records.length} folders into Local DB in <1s!${parentHandle ? "" : " (Click 🔗 1. Link Parent to open folders)"}`, "var(--success)");
    await renderBatchDbModalList();
}

async function resolveBatchHandleByPath(parentHandle, relPath) {
    let cur = parentHandle;
    const parts = String(relPath || "").replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length && parts[0].toLowerCase() === cur.name.toLowerCase()) {
        parts.shift();
    }
    for (const seg of parts) {
        cur = await cur.getDirectoryHandle(seg, { create: false });
    }
    return cur;
}

async function openBatchRecord(rec) {
    if (rec.handle) {
        await openBatchDirectoryHandle(rec.handle, rec.name, rec.relPath);
        return true;
    }
    if (STATE.parentSubfolderFiles.has(rec.relPath)) {
        const files = STATE.parentSubfolderFiles.get(rec.relPath);
        closeBatchDbModal();
        await loadFolderFiles(rec.name, files.map((f) => ({ name: f.name, file: f, handle: null })), { dirHandle: null, relPath: rec.relPath });
        return true;
    }
    const parentHandle = await loadParentHandle();
    if (parentHandle) {
        let perm = await parentHandle.queryPermission({ mode: "read" });
        if (perm !== "granted") {
            perm = await parentHandle.requestPermission({ mode: "read" });
        }
        if (perm === "granted") {
            try {
                setStatus(`📂 Resolving "${rec.relPath}" directly...`, "var(--accent)");
                const resolved = await resolveBatchHandleByPath(parentHandle, rec.relPath);
                rec.handle = resolved;
                await saveBatchIndexEntries([rec]); // cache resolved handle for future
                await openBatchDirectoryHandle(resolved, rec.name, rec.relPath);
                return true;
            } catch (err) {
                setStatus(`Cannot resolve "${rec.relPath}" under "${parentHandle.name}": ${err.message || err}`, "var(--danger)");
                return false;
            }
        }
    }
    setStatus(`Click 🔗 1. Link Parent inside DB modal to grant read access to "${rec.relPath}"`, "var(--warning)");
    return false;
}

async function saveBatchFileListCache(cacheKey, fileNames) {
    if (!cacheKey || !Array.isArray(fileNames) || !fileNames.length) return;
    try {
        const db = await openCacheDB();
        await new Promise((resolve) => {
            const tx = db.transaction(IDB_HANDLE_STORE, "readwrite");
            tx.objectStore(IDB_HANDLE_STORE).put({ id: `batch_files:${cacheKey.toLowerCase()}`, fileNames });
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        });
        db.close();
    } catch (e) { /* ignore */ }
}

async function loadBatchFileListCache(cacheKey) {
    if (!cacheKey) return null;
    try {
        const db = await openCacheDB();
        const row = await new Promise((resolve) => {
            const tx = db.transaction(IDB_HANDLE_STORE, "readonly");
            const req = tx.objectStore(IDB_HANDLE_STORE).get(`batch_files:${cacheKey.toLowerCase()}`);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
        });
        db.close();
        return Array.isArray(row?.fileNames) ? row.fileNames : null;
    } catch (e) {
        return null;
    }
}

function syncBatchDirHandlesInBackground(dirHandle, displayName, cacheKey) {
    (async () => {
        try {
            const liveEntries = [];
            for await (const fEntry of dirHandle.values()) {
                if (STATE.activeDirHandle !== dirHandle) return;
                if (fEntry.kind === "file" && /\.pdf$/i.test(fEntry.name)) {
                    liveEntries.push(fEntry);
                }
            }
            if (STATE.activeDirHandle !== dirHandle) return;

            const existingByLower = new Map(STATE.files.map((f) => [f.name.toLowerCase(), f]));
            let added = false;
            const liveNames = [];
            for (const entry of liveEntries) {
                liveNames.push(entry.name);
                const existing = existingByLower.get(entry.name.toLowerCase());
                if (existing) {
                    existing.handle = entry;
                } else {
                    STATE.files.push(createEmptyFileState({ name: entry.name, handle: entry, file: null }));
                    added = true;
                }
            }
            await saveBatchFileListCache(cacheKey, liveNames);
            if (added) {
                STATE.files.sort((a, b) => naturalCompare(a.name, b.name));
                document.getElementById("folderNameLabel").textContent = `📁 ${displayName} (${STATE.files.length} PDFs)`;
                renderSidebarList();
            }
        } catch (e) {
            console.warn("Background handle sync warning:", e);
        }
    })();
}

function inferBatchPrefixFromName(displayName) {
    const clean = String(displayName || "").trim();
    const match = clean.match(/(\d{4,})/);
    return match ? match[1] : clean;
}

function updatePreLoadRangeInfo() {
    const infoEl = document.getElementById("preRangeMatchInfo");
    const prefix = (document.getElementById("preRangePrefix")?.value || "").trim() || "XXXXX";
    const fromRaw = (document.getElementById("preRangeFrom")?.value || "").trim();
    const toRaw = (document.getElementById("preRangeTo")?.value || "").trim() || fromRaw;
    if (!infoEl) return;
    if (!fromRaw) {
        infoEl.innerHTML = `Fetches only <code>${escapeHtml(prefix)}-YY.pdf</code> directly (skips full folder scan!)`;
        return;
    }
    const f = parseInt(fromRaw, 10);
    const t = parseInt(toRaw, 10);
    if (Number.isNaN(f) || Number.isNaN(t)) {
        infoEl.textContent = "Enter numbers for From / To (e.g. 735 → 745).";
        return;
    }
    const lo = Math.min(f, t);
    const hi = Math.max(f, t);
    const count = hi - lo + 1;
    infoEl.innerHTML = `Will fetch <b>${count}</b> file(s) directly: <code>${escapeHtml(prefix)}-${lo}.pdf</code> → <code>${escapeHtml(prefix)}-${hi}.pdf</code>`;
}

function closePreLoadBatchModal() {
    document.getElementById("preLoadBatchModal").style.display = "none";
}

function openPreLoadBatchModal(dirHandle, displayName, relPath = "", { appendMode = false } = {}) {
    closeBatchDbModal();
    STATE.pendingPreLoad = { dirHandle, displayName, relPath };
    document.getElementById("preLoadBatchSummary").innerHTML =
        `📁 <b>${escapeHtml(displayName)}</b>${relPath ? `<br><span style="font-size:11px; color:var(--text-muted);">${escapeHtml(relPath)}</span>` : ""}`;

    const prefixInp = document.getElementById("preRangePrefix");
    const fromInp = document.getElementById("preRangeFrom");
    const toInp = document.getElementById("preRangeTo");
    const appendRow = document.getElementById("preRangeAppendRow");
    const appendChk = document.getElementById("preRangeAppend");

    prefixInp.value = inferBatchPrefixFromName(displayName);
    if (!appendMode) {
        fromInp.value = "";
        toInp.value = "";
    }
    const canAppend = appendMode && STATE.files.length > 0 && STATE.activeDirHandle === dirHandle;
    if (appendRow) appendRow.style.display = canAppend ? "flex" : "none";
    if (appendChk) appendChk.checked = Boolean(canAppend);

    updatePreLoadRangeInfo();
    document.getElementById("preLoadBatchModal").style.display = "flex";
    setTimeout(() => fromInp.focus(), 30);
}

function openCurrentDirRangeModal() {
    if (!STATE.activeDirHandle) {
        setStatus("No active folder handle — open batch from DB or Batch Folder first", "var(--warning)");
        return;
    }
    openPreLoadBatchModal(STATE.activeDirHandle, STATE.folderName || STATE.activeDirHandle.name, STATE.activeBatchRelPath || "", { appendMode: true });
}

async function tryGetPdfHandleByNumber(dirHandle, prefix, num, padWidth) {
    const rawStr = String(num);
    const candidates = [];
    if (padWidth > 0 && rawStr.length < padWidth) {
        candidates.push(`${prefix}-${rawStr.padStart(padWidth, "0")}.pdf`);
    } else {
        candidates.push(`${prefix}-${rawStr}.pdf`);
        if (rawStr.length < 4) {
            candidates.push(`${prefix}-${rawStr.padStart(4, "0")}.pdf`);
        }
    }
    for (const filename of candidates) {
        try {
            const handle = await dirHandle.getFileHandle(filename);
            return { name: handle.name || filename, handle, file: null };
        } catch (err) {
            // Try next candidate
        }
    }
    return null;
}

async function confirmPreLoadRange() {
    const ctx = STATE.pendingPreLoad;
    if (!ctx || !ctx.dirHandle) return;

    const prefix = (document.getElementById("preRangePrefix")?.value || "").trim();
    const fromStr = (document.getElementById("preRangeFrom")?.value || "").trim();
    const toStr = (document.getElementById("preRangeTo")?.value || "").trim() || fromStr;
    const append = Boolean(document.getElementById("preRangeAppend")?.checked)
        && document.getElementById("preRangeAppendRow")?.style.display !== "none"
        && STATE.activeDirHandle === ctx.dirHandle;

    if (!prefix) {
        setStatus("Enter filename prefix (e.g. 220534)", "var(--warning)");
        return;
    }
    const fNum = parseInt(fromStr, 10);
    const tNum = parseInt(toStr, 10);
    if (Number.isNaN(fNum) || Number.isNaN(tNum)) {
        setStatus("Enter valid From / To numbers (e.g. 735 → 745)", "var(--warning)");
        return;
    }
    const lo = Math.min(fNum, tNum);
    const hi = Math.max(fNum, tNum);
    const total = hi - lo + 1;
    if (total > 2000) {
        setStatus(`Range ${lo} → ${hi} (${total} files) is too huge — pick <= 2000 or use Full Folder Scan`, "var(--warning)");
        return;
    }

    const padWidth = (/^0\d+/.test(fromStr) ? fromStr.length : 0);
    closePreLoadBatchModal();

    STATE.dirListCancelled = false;
    const stopBtn = document.getElementById("btnStopIndex");
    if (stopBtn) stopBtn.style.display = "inline-flex";

    const nums = [];
    for (let n = lo; n <= hi; n++) nums.push(n);

    const found = [];
    let nextIdx = 0;
    let checked = 0;
    const concurrency = Math.min(8, nums.length);

    setStatus(`🎯 Fetching ${prefix}-${lo}..${hi} directly from "${ctx.displayName}"...`, "var(--accent)");
    const workers = Array.from({ length: concurrency }, async () => {
        while (!STATE.dirListCancelled && nextIdx < nums.length) {
            const curN = nums[nextIdx++];
            const hit = await tryGetPdfHandleByNumber(ctx.dirHandle, prefix, curN, padWidth);
            checked++;
            if (hit) found.push(hit);
            if (checked % 5 === 0 || checked === nums.length) {
                setStatus(`🎯 Checking ${prefix}-${lo}..${hi}: ${checked}/${nums.length} (${found.length} found)...`, "var(--accent)");
            }
        }
    });

    try {
        await Promise.all(workers);
    } finally {
        if (stopBtn) stopBtn.style.display = "none";
    }

    if (!found.length) {
        setStatus(`No ${prefix}-YY.pdf files found between ${lo} and ${hi} in "${ctx.displayName}"`, "var(--warning)");
        return;
    }

    found.sort((a, b) => naturalCompare(a.name, b.name));

    if (append) {
        const existingLower = new Set(STATE.files.map((x) => x.name.toLowerCase()));
        const mode = STATE.settings.mode || "full_analysis";
        const [cachedBlobKeys, cachedAnalyses] = await Promise.all([
            refreshCacheStats(),
            getAllCachedAnalysesForFolder(STATE.folderName, mode),
        ]);
        let addedCount = 0;
        let firstNewName = null;
        for (const entry of found) {
            if (existingLower.has(entry.name.toLowerCase())) continue;
            const st = createEmptyFileState(entry);
            if (cachedBlobKeys.has(makePdfBlobKey(st.name))) st.cachedLocal = true;
            const cached = cachedAnalyses.get(makeCacheKey(st.name, mode));
            if (cached) {
                hydrateFileStateFromResult(st, cached);
                if (st.dotState !== "done") st.dotState = "ready";
            }
            if (!firstNewName) firstNewName = st.name;
            STATE.files.push(st);
            existingLower.add(entry.name.toLowerCase());
            addedCount++;
        }
        STATE.files.sort((a, b) => naturalCompare(a.name, b.name));
        document.getElementById("folderNameLabel").textContent = `📁 ${ctx.displayName} (${STATE.files.length} PDFs)`;
        renderSidebarList();
        if (firstNewName) {
            const openIdx = STATE.files.findIndex((x) => x.name === firstNewName);
            if (openIdx >= 0) await selectFile(openIdx);
        }
        setStatus(`✅ Added ${addedCount} PDF(s) (${prefix}-${lo}..${hi}) without scanning full folder`, "var(--success)");
        return;
    }

    await loadFolderFiles(ctx.displayName, found, { dirHandle: ctx.dirHandle, relPath: ctx.relPath });
    setStatus(`✅ Loaded ${found.length} PDF(s) directly (${prefix}-${lo} → ${prefix}-${hi})`, "var(--success)");
}

async function confirmPreLoadAll() {
    const ctx = STATE.pendingPreLoad;
    if (!ctx || !ctx.dirHandle) return;
    closePreLoadBatchModal();

    STATE.dirListCancelled = false;
    const stopBtn = document.getElementById("btnStopIndex");
    if (stopBtn) stopBtn.style.display = "inline-flex";

    setStatus(`📂 Listing PDFs in "${ctx.displayName}"... (click ⏹ Stop anytime)`, "var(--accent)");
    const pdfEntries = [];
    let hasSubdirs = false;
    try {
        for await (const fEntry of ctx.dirHandle.values()) {
            if (STATE.dirListCancelled) break;
            if (fEntry.kind === "file" && /\.pdf$/i.test(fEntry.name)) {
                pdfEntries.push({ name: fEntry.name, handle: fEntry, file: null });
                if (pdfEntries.length % 25 === 0) {
                    setStatus(`📂 Listing PDFs in "${ctx.displayName}"... ${pdfEntries.length} found`, "var(--accent)");
                }
            } else if (fEntry.kind === "directory") {
                hasSubdirs = true;
            }
        }
    } finally {
        if (stopBtn) stopBtn.style.display = "none";
    }

    if (!pdfEntries.length) {
        if (hasSubdirs && !ctx.relPath) {
            setStatus(`"${ctx.displayName}" contains subfolders — click 📁 (next to 🔍) to index folders`, "var(--warning)");
        } else {
            setStatus(`Folder "${ctx.displayName}" contains 0 PDF files directly`, "var(--warning)");
        }
        return;
    }

    const cacheKey = ctx.relPath || ctx.displayName;
    if (!STATE.dirListCancelled) {
        saveBatchFileListCache(cacheKey, pdfEntries.map((e) => e.name));
    }
    await loadFolderFiles(ctx.displayName, pdfEntries, { dirHandle: ctx.dirHandle, relPath: ctx.relPath });
    if (STATE.dirListCancelled) {
        setStatus(`⏹ Stopped folder scan — loaded ${pdfEntries.length} PDF(s) found so far`, "var(--warning)");
    }
}

async function openBatchDirectoryHandle(dirHandle, displayName, relPath = "") {
    let perm = await dirHandle.queryPermission({ mode: "read" });
    if (perm !== "granted") {
        perm = await dirHandle.requestPermission({ mode: "read" });
    }
    if (perm !== "granted") {
        setStatus(`Permission denied for "${displayName}"`, "var(--danger)");
        return;
    }

    const cacheKey = relPath || displayName;
    const cachedNames = await loadBatchFileListCache(cacheKey);
    if (cachedNames && cachedNames.length > 0) {
        closeBatchDbModal();
        await loadFolderFiles(
            displayName,
            cachedNames.map((n) => ({ name: n, handle: null, file: null })),
            { dirHandle, relPath }
        );
        syncBatchDirHandlesInBackground(dirHandle, displayName, cacheKey);
        return;
    }

    openPreLoadBatchModal(dirHandle, displayName, relPath);
}

async function setParentFolder() {
    if (STATE.isDbIndexing) {
        setStatus("Folder indexing already running — click ⏹ Stop first", "var(--warning)");
        return;
    }
    const canUsePicker = window.location.protocol !== "file:" && typeof window.showDirectoryPicker === "function";
    if (canUsePicker) {
        try {
            const parentHandle = await window.showDirectoryPicker({ mode: "read" });
            await saveParentHandle(parentHandle);
            setStatus(`📁 Indexing folders in "${parentHandle.name}" up to 4 levels deep (newest → oldest, skipping files)...`, "var(--accent)");
            const res = await walkParentDirectoryLatestFirst(parentHandle, { maxDepth: 4 });
            const allRows = await getAllBatchIndexEntries();
            if (res.cancelled) {
                setStatus(`⏹ Indexing stopped — ${allRows.length} folders saved in Local DB`, "var(--warning)");
            } else {
                setStatus(`✅ Indexed ${res.totalIndexed} folders (4 levels deep, files skipped). Total DB: ${allRows.length}`, "var(--success)");
            }
            if (document.getElementById("batchDbModal")?.style.display === "flex") {
                renderBatchDbModalList();
            }
            return;
        } catch (err) {
            if (err && err.name === "AbortError") {
                setStatus("Parent folder selection cancelled", "var(--text-muted)");
                return;
            }
            console.warn("Parent directory picker error:", err);
        }
    }
    setStatus("📁 Select Parent Batches folder (Note: on file:// Chrome scans tree; use HTTPS GitHub Pages for fast directory-only DB)", "var(--accent)");
    triggerFreshFileInput(
        { directory: true },
        (files) => handleParentFilesArray(files),
        () => setStatus("Parent folder selection cancelled", "var(--text-muted)")
    );
}

async function handleParentFilesArray(files) {
    if (!files || !files.length) return;

    const byRelFolder = new Map();
    let parentName = "Parent";
    for (const f of files) {
        if (!/\.pdf$/i.test(f.name)) continue;
        const rel = f.webkitRelativePath || "";
        const parts = rel.split("/").filter(Boolean);
        if (parts.length >= 1) parentName = parts[0];
        if (parts.length < 3) continue;
        // Parent/<subfolders up to depth 4>/<file.pdf>
        const depth = Math.min(4, parts.length - 2);
        const relPath = parts.slice(1, 1 + depth).join("/");
        const name = parts[depth];
        if (!byRelFolder.has(relPath)) byRelFolder.set(relPath, { name, depth, files: [] });
        if (parts.length - 2 <= 4) {
            byRelFolder.get(relPath).files.push(f);
        }
    }

    const sortedPaths = Array.from(byRelFolder.keys()).sort((a, b) => compareFoldersLatestFirst(a, b));
    STATE.parentSubfolderFiles = new Map();
    const dbRows = [];
    for (const relPath of sortedPaths) {
        const entry = byRelFolder.get(relPath);
        STATE.parentSubfolderFiles.set(relPath, entry.files);
        dbRows.push({
            relPath,
            name: entry.name,
            parentName,
            depth: entry.depth,
            batchNums: extractBatchTokens(entry.name),
            batchNum: parseBatchNumberFromName(entry.name),
            fileCount: entry.files.length,
            indexedAt: Date.now(),
        });
    }
    await saveBatchIndexEntries(dbRows);

    const query = document.getElementById("inpBatchSearch").value.trim();
    if (query) {
        await findBatchFolder();
    } else {
        setStatus(`✅ Indexed ${dbRows.length} batch folders in Local DB (latest: ${sortedPaths[0] || "none"})`, "var(--success)");
    }
}

async function findBatchFolder() {
    const query = (document.getElementById("inpBatchSearch")?.value || "").trim();
    if (!query) {
        await openBatchDbModal();
        return;
    }

    // 1. Search Local IndexedDB batch_index FIRST (zero VPN reads! already sorted newest -> oldest)
    const dbRows = await getAllBatchIndexEntries();
    const matches = dbRows.filter((r) => folderMatchesQuery(r.name, query) || folderMatchesQuery(r.relPath, query));

    // Exact XXXXX token matches rank above partial substring hits
    const qLower = query.toLowerCase();
    matches.sort((a, b) => {
        const aExact = (a.batchNums || []).some((t) => t.toLowerCase() === qLower) ? 1 : 0;
        const bExact = (b.batchNums || []).some((t) => t.toLowerCase() === qLower) ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
        return compareFoldersLatestFirst(a.name, b.name);
    });

    if (matches.length === 1) {
        const opened = await openBatchRecord(matches[0]);
        if (opened) return;
    }
    if (matches.length > 1) {
        await openBatchDbModal(query);
        setStatus(`Found ${matches.length} matching folders for "${query}" — click the one to open`, "var(--accent)");
        return;
    }

    // 2. Fallback for in-session webkitdirectory map (file://)
    if (STATE.parentSubfolderFiles.size > 0) {
        const paths = Array.from(STATE.parentSubfolderFiles.keys()).sort(compareFoldersLatestFirst);
        const hitPath = paths.find((p) => folderMatchesQuery(p, query));
        if (hitPath) {
            const files = STATE.parentSubfolderFiles.get(hitPath);
            const name = hitPath.split("/").pop() || hitPath;
            await loadFolderFiles(name, files.map((f) => ({ name: f.name, file: f, handle: null })));
            return;
        }
    }

    // 3. If background indexing is currently populating the DB, queue auto-open instead of starting a second scan!
    if (STATE.isDbIndexing) {
        STATE.liveSearchTarget = query;
        setStatus(`🔍 "${query}" not reached yet — watching active DB scan and will auto-open as soon as found...`, "var(--accent)");
        return;
    }

    // 4. Live search on persisted Parent Directory Handle (4 levels deep, newest -> oldest, skips files, stops on match!)
    const parentHandle = await loadParentHandle();
    if (parentHandle) {
        try {
            let perm = await parentHandle.queryPermission({ mode: "read" });
            if (perm !== "granted") {
                perm = await parentHandle.requestPermission({ mode: "read" });
            }
            if (perm === "granted") {
                setStatus(`🔍 Live searching "${parentHandle.name}" (4 levels, newest → oldest, skipping files) for "${query}"...`, "var(--accent)");
                const res = await walkParentDirectoryLatestFirst(parentHandle, { maxDepth: 4, targetQuery: query });
                if (res.matchedRecord && res.matchedRecord.handle) {
                    await openBatchDirectoryHandle(res.matchedRecord.handle, res.matchedRecord.name);
                    return;
                }
                setStatus(`Batch "${query}" not found (indexed ${res.totalIndexed} folders up to depth 4)`, "var(--warning)");
                return;
            }
        } catch (err) {
            console.warn("Parent handle live search failed:", err);
        }
    }

    if (matches.length > 0) {
        setStatus(`Found "${matches[0].relPath}" in DB, but browser needs 📁 Set Parent / 📂 Batch Folder access again`, "var(--warning)");
    } else {
        setStatus(`Batch "${query}" not in DB yet — click 📁 next to 🔍 to index your Parent folder`, "var(--warning)");
    }
}

async function openBatchDbModal(initialFilter = "") {
    const modal = document.getElementById("batchDbModal");
    const filterInp = document.getElementById("inpDbFilter");
    if (!modal || !filterInp) return;
    if (typeof initialFilter === "string") {
        filterInp.value = initialFilter;
    } else {
        filterInp.value = document.getElementById("inpBatchSearch")?.value.trim() || "";
    }
    modal.style.display = "flex";
    await renderBatchDbModalList();
    filterInp.focus();
}

function closeBatchDbModal() {
    const modal = document.getElementById("batchDbModal");
    if (modal) modal.style.display = "none";
}

async function renderBatchDbModalList() {
    const listEl = document.getElementById("batchDbList");
    if (!listEl) return;
    const q = (document.getElementById("inpDbFilter")?.value || "").trim().toLowerCase();
    const rows = await getAllBatchIndexEntries();
    const filtered = q
        ? rows.filter((r) => (r.name || "").toLowerCase().includes(q) || (r.relPath || "").toLowerCase().includes(q))
        : rows;

    if (filtered.length === 0) {
        listEl.innerHTML = `<div style="padding:24px; text-align:center; color:var(--text-muted); font-size:12px;">
            ${rows.length === 0 ? 'Local Batch DB is empty — click <b>📁 Re-Index Parent</b> above to scan 4 folder levels (skipping files).' : `No indexed folders match "${escapeHtml(q)}".`}
        </div>`;
        return;
    }

    listEl.innerHTML = "";
    const showRows = filtered.slice(0, 200);
    for (const rec of showRows) {
        const rowBtn = document.createElement("button");
        rowBtn.type = "button";
        rowBtn.style.cssText = "text-align:left; background:var(--bg-tertiary); border:1px solid var(--border); border-radius:6px; padding:8px 10px; cursor:pointer; display:flex; justify-content:space-between; align-items:center; gap:8px; color:var(--text-primary);";
        rowBtn.innerHTML = `<div style="min-width:0; flex:1;">
            <div style="font-weight:700; font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">📁 ${escapeHtml(rec.name)}</div>
            <div style="font-size:10px; color:var(--text-muted); font-family:'JetBrains Mono',monospace; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(rec.relPath || rec.name)}</div>
        </div>
        <span style="font-size:10px; color:var(--accent); flex-shrink:0;">Open →</span>`;

        rowBtn.addEventListener("click", () => openBatchRecord(rec));
        listEl.appendChild(rowBtn);
    }
    if (filtered.length > 200) {
        const note = document.createElement("div");
        note.style.cssText = "text-align:center; font-size:11px; color:var(--text-muted); padding:6px;";
        note.textContent = `Showing top 200 of ${filtered.length} folders — type XXXXX above to narrow results.`;
        listEl.appendChild(note);
    }
}

// ===== PANEL RESIZER & EVENT WIRING =====
function initResizer() {
    const handle = document.getElementById("resizeHandle");
    const rightPanel = document.getElementById("rightPanel");
    let dragging = false;

    try {
        const savedW = parseInt(localStorage.getItem(LS_RIGHT_PANEL_WIDTH_KEY) || "", 10);
        if (savedW >= 260 && savedW < window.innerWidth - 360) {
            rightPanel.style.width = `${savedW}px`;
            rightPanel.style.flex = "none";
        }
    } catch (e) { /* ignore */ }

    handle.addEventListener("mousedown", () => {
        dragging = true;
        document.body.classList.add("is-resizing");
        handle.classList.add("dragging");
        document.body.style.cursor = "col-resize";
    });
    window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        const w = Math.max(260, Math.min(window.innerWidth - 360, window.innerWidth - e.clientX));
        rightPanel.style.width = `${w}px`;
        rightPanel.style.flex = "none";
    });
    window.addEventListener("mouseup", () => {
        if (!dragging) return;
        dragging = false;
        document.body.classList.remove("is-resizing");
        handle.classList.remove("dragging");
        document.body.style.cursor = "";
        try {
            const curW = Math.round(rightPanel.getBoundingClientRect().width);
            if (curW >= 260) localStorage.setItem(LS_RIGHT_PANEL_WIDTH_KEY, String(curW));
        } catch (e) { /* ignore */ }
        if (STATE.activePdfDoc) {
            buildPdfPageSlots(STATE.activePdfDoc).catch(() => {});
        }
    });
}

window.addEventListener("pagehide", () => {
    if (STATE.settings.clear_on_exit) {
        try { localStorage.setItem(LS_PENDING_WIPE_KEY, "1"); } catch (e) { /* ignore */ }
        clearPdfBlobCache({ silent: true });
    }
});

let resizeTimer = null;
window.addEventListener("resize", () => {
    if (!STATE.activePdfDoc) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
        if (STATE.activePdfDoc) buildPdfPageSlots(STATE.activePdfDoc).catch(() => {});
    }, 180);
});

const AUTH_TARGET_HASH = 2163644215;

function fnv1a32(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
}

async function autoUpdateDbOnLaunch() {
    if (STATE.isDbIndexing) return;
    if (window.location.protocol === "file:" || typeof window.showDirectoryPicker !== "function") return;

    const parentHandle = await loadParentHandle();
    if (!parentHandle) return;
    const curRows = await getAllBatchIndexEntries();
    if (!curRows.length) return;

    try {
        let perm = await parentHandle.queryPermission({ mode: "read" });
        if (perm !== "granted") {
            perm = await parentHandle.requestPermission({ mode: "read" });
        }
        if (perm !== "granted") {
            setStatus(`Click 🔄 next to DB to check for new folders in "${parentHandle.name}"`, "var(--text-muted)");
            return;
        }
        await updateNewFoldersOnly();
    } catch (e) {
        console.warn("Launch auto-update skipped:", e);
    }
}

function initAuthGate() {
    const overlay = document.getElementById("authGateOverlay");
    const appRoot = document.getElementById("appRoot");
    const inp = document.getElementById("inpAuthPass");
    const btn = document.getElementById("btnAuthUnlock");
    const errEl = document.getElementById("authErrorMsg");
    if (!overlay || !appRoot || !inp || !btn) return;

    const tryUnlock = () => {
        const val = inp.value || "";
        if (val.length === 8 && fnv1a32(val) === AUTH_TARGET_HASH) {
            overlay.style.display = "none";
            appRoot.style.display = "flex";
            document.title = "Batch Processor V2 — Web Edition";
            inp.value = "";
            if (errEl) errEl.textContent = "";
            autoUpdateDbOnLaunch();
        } else {
            if (errEl) errEl.textContent = "Invalid password.";
            inp.select();
        }
    };

    btn.addEventListener("click", tryUnlock);
    inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            tryUnlock();
        }
    });
    inp.focus();
}

document.addEventListener("DOMContentLoaded", async () => {
    initAuthGate();
    applyModeUI();
    initResizer();

    document.addEventListener("keydown", (e) => {
        const tag = document.activeElement ? document.activeElement.tagName : "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        const openModals = ["settingsModal", "batchDbModal", "preLoadBatchModal", "batchActionModal", "deductionModal"]
            .some((id) => document.getElementById(id)?.style.display === "flex");
        if (openModals || document.getElementById("authGateOverlay")?.style.display !== "none") return;

        if (e.key === "ArrowRight") {
            e.preventDefault();
            if (STATE.currentIndex >= 0 && STATE.currentIndex + 1 < STATE.files.length) {
                selectFile(STATE.currentIndex + 1);
            }
        } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            if (STATE.currentIndex > 0) {
                selectFile(STATE.currentIndex - 1);
            }
        }
    });

    // Restore persistent NO CONS button visual state at startup
    updateNoConsButton();
    if (STATE.noConsActive) {
        const consInp = document.getElementById("inpConsPct");
        if (consInp) { consInp.value = "0"; consInp.disabled = true; }
    }

    // Sync live header / consumables edits back onto active claim state immediately
    document.getElementById("inpApproval")?.addEventListener("input", (e) => {
        if (STATE.currentIndex >= 0 && STATE.files[STATE.currentIndex]) {
            STATE.files[STATE.currentIndex].approval = e.target.value.trim();
        }
    });
    document.getElementById("inpIcd")?.addEventListener("input", (e) => {
        if (STATE.currentIndex >= 0 && STATE.files[STATE.currentIndex]) {
            STATE.files[STATE.currentIndex].icd = formatICDCode(e.target.value.trim());
        }
    });
    document.getElementById("inpServiceType")?.addEventListener("input", (e) => {
        if (STATE.currentIndex >= 0 && STATE.files[STATE.currentIndex]) {
            STATE.files[STATE.currentIndex].service_type = e.target.value.trim();
        }
    });
    document.getElementById("inpConsPct")?.addEventListener("input", (e) => {
        if (STATE.currentIndex >= 0 && STATE.files[STATE.currentIndex] && !STATE.noConsActive) {
            const v = parseFloat(e.target.value);
            STATE.files[STATE.currentIndex].consumables_pct = Number.isNaN(v) ? 0 : Math.max(0, v);
            STATE.files[STATE.currentIndex]._manualConsPct = true;
        }
    });

    // Finish any interrupted wipe-on-exit before showing cache stats
    try {
        if (localStorage.getItem(LS_PENDING_WIPE_KEY) === "1") {
            await clearPdfBlobCache({ silent: true });
        }
    } catch (e) { /* ignore */ }
    await refreshCacheStats();
    await refreshBatchDbCount();

    document.getElementById("btnSelectFolder").addEventListener("click", selectFolder);
    document.getElementById("btnPickFiles").addEventListener("click", selectPdfFilesDirect);
    document.getElementById("folderInput").addEventListener("change", handleFolderInputChange);
    document.getElementById("btnSetParentFolder").addEventListener("click", setParentFolder);
    document.getElementById("btnFindBatch").addEventListener("click", findBatchFolder);
    document.getElementById("inpDbFilter").addEventListener("input", renderBatchDbModalList);
    document.getElementById("inpImportBatchTxt").addEventListener("change", async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        await importBatchPathsText(await f.text());
        e.target.value = "";
    });
    document.getElementById("inpBatchSearch").addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); findBatchFolder(); }
    });
    document.getElementById("btnClearFolder").addEventListener("click", clearFolder);
    document.getElementById("btnOpenBatchModal").addEventListener("click", openBatchActionModal);

    // Batch modal events
    document.getElementById("modalRangeFrom").addEventListener("input", updateRangeMatchPreview);
    document.getElementById("modalRangeTo").addEventListener("input", updateRangeMatchPreview);
    ["preRangePrefix", "preRangeFrom", "preRangeTo"].forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener("input", updatePreLoadRangeInfo);
        el.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); confirmPreLoadRange(); }
        });
    });
    document.getElementById("btnModalSkip").addEventListener("click", () => {
        closeBatchActionModal();
        if (STATE.files.length > 0 && STATE.currentIndex < 0) {
            selectFile(0);
        }
    });
    document.getElementById("btnModalAnalyzeAll").addEventListener("click", () => {
        runBatchIndices(STATE.files.map((_, idx) => idx));
    });
    document.getElementById("btnModalAnalyzeRange").addEventListener("click", () => {
        const fromVal = document.getElementById("modalRangeFrom").value;
        const toVal = document.getElementById("modalRangeTo").value;
        const indices = getRangeIndices(fromVal, toVal);
        if (indices.length > 0) runBatchIndices(indices);
    });

    document.getElementById("btnBatchAnalyze").addEventListener("click", () => {
        runBatchIndices(STATE.files.map((_, idx) => idx));
    });

    // Viewer navigation & zoom
    document.getElementById("btnPrevPage").addEventListener("click", () => goToViewerPage(STATE.activePdfCurrentPage - 1));
    document.getElementById("btnNextPage").addEventListener("click", () => goToViewerPage(STATE.activePdfCurrentPage + 1));
    document.getElementById("btnZoomOut").addEventListener("click", () => setViewerZoom(STATE.activePdfZoom - 0.15, { fit: false }));
    document.getElementById("btnZoomIn").addEventListener("click", () => setViewerZoom(STATE.activePdfZoom + 0.15, { fit: false }));
    document.getElementById("btnZoomFit").addEventListener("click", () => setViewerZoom(1.0, { fit: true }));

    // Track current visible page on scroll
    const scrollEl = document.getElementById("pdfViewerScroll");
    scrollEl.addEventListener("scroll", () => {
        if (!STATE.activePdfPageCount) return;
        const slots = scrollEl.querySelectorAll(".page-slot");
        const midY = scrollEl.scrollTop + scrollEl.clientHeight / 2;
        for (const s of slots) {
            if (s.offsetTop <= midY && s.offsetTop + s.offsetHeight >= midY) {
                const p = parseInt(s.dataset.page, 10);
                if (p && p !== STATE.activePdfCurrentPage) {
                    STATE.activePdfCurrentPage = p;
                    document.getElementById("pageInfo").textContent = `${p} / ${STATE.activePdfPageCount}`;
                }
                break;
            }
        }
    });

    // Import corrections file handler
    document.getElementById("importCorrectionsInput").addEventListener("change", async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                STATE.corrections = { ...STATE.corrections, ...parsed };
                persistCorrections();
                setStatus(`⬆ Imported ${Object.keys(parsed).length} corrections`, "var(--success)");
            }
        } catch (err) {
            setStatus("Invalid corrections JSON file", "var(--danger)");
        }
        e.target.value = "";
    });

    // Close dropdown on outside click
    document.addEventListener("click", (e) => {
        const dd = document.getElementById("actDropdown");
        if (dd.style.display === "block" && !dd.contains(e.target) && !e.target.closest(".act-map-cell")) {
            dd.style.display = "none";
        }
    });

    // Prompt settings if no Gemini key saved yet
    if (!(STATE.settings.gemini_key || "").trim()) {
        setStatus("Tip: Click Settings & API Key in the bottom-left to add your Gemini API key", "var(--warning)");
    }
});
