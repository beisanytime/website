// =================================================================================
// Hasmo Beis - Application Logic
// =================================================================================

// --- Escaping helpers ---
// API, D1 and comment data is rendered with template strings, so escape at the sink.
// escapeAttr escapes quotes too, so it is safe for both attributes and text.
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
}[char]));

const escapeAttr = escapeHtml;

// --- Lazy Loading ---
const imageObserver = new IntersectionObserver((entries, observer) => {
    entries.forEach(entry => {
        if (entry.isIntersecting) {
            const img = entry.target;
            if (img.dataset.src) {
                img.src = img.dataset.src;
                img.removeAttribute('data-src');
                observer.unobserve(img);
            }
        }
    });
}, { rootMargin: '200px' });

// --- Google Auth ---
const GOOGLE_CLIENT_ID = '248585696121-67ecvsoqhtbpc0b2qt5f486864p0uvnq.apps.googleusercontent.com';

const decodeBase64Url = (value) => {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    return decodeURIComponent(atob(normalized).split('').map(char => `%${('00' + char.charCodeAt(0).toString(16)).slice(-2)}`).join(''));
};

window.handleCredentialResponse = (response) => {
    try {
        if (!response || !response.credential) throw new Error('Google returned no credential');
        const parts = response.credential.split('.');
        if (parts.length !== 3) throw new Error('Invalid Google credential');
        const payload = JSON.parse(decodeBase64Url(parts[1]));
        if (!payload.email || payload.email_verified === false) throw new Error('Google account email is not verified');

        const user = {
            name: payload.name || payload.email,
            email: payload.email,
            picture: payload.picture || ''
        };
        localStorage.setItem('googleUser', JSON.stringify(user));
        // The raw ID token is what the workers verify; the stored user object is display data only.
        localStorage.setItem('googleCredential', response.credential);
        // Google ID tokens last about an hour. Remember when it lapses so the app can renew
        // it silently instead of asking for a fresh sign-in on the next upload.
        localStorage.setItem('googleCredentialExp', String(
            typeof payload.exp === 'number' ? payload.exp * 1000 : 0
        ));
        window.dispatchEvent(new CustomEvent('google-signin-success', { detail: user }));
    } catch (error) {
        console.error('Google sign-in failed:', error);
        const message = error instanceof Error ? error.message : 'Unable to sign in with Google';
        window.dispatchEvent(new CustomEvent('google-signin-error', { detail: message }));
    }
};

let googleInitialized = false;
const initializeGoogleSignIn = () => {
    if (!window.google || !window.google.accounts || !window.google.accounts.id) return false;
    if (!googleInitialized) {
        window.google.accounts.id.initialize({
            client_id: GOOGLE_CLIENT_ID,
            callback: window.handleCredentialResponse,
            // Lets Google re-issue an ID token for an already-approved browser account
            // without a click, which keeps the session alive across visits.
            auto_select: true,
            cancel_on_tap_outside: true,
            itp_support: true
        });
        googleInitialized = true;
    }
    return true;
};

const closeSignInModal = () => {
    const overlay = document.getElementById('signinModalOverlay');
    if (overlay) overlay.remove();
};

const buildSignInOverlay = (innerHTML) => {
    closeSignInModal();
    const overlay = document.createElement('div');
    overlay.id = 'signinModalOverlay';
    overlay.className = 'share-modal-overlay';
    overlay.innerHTML = `<div class="share-modal signin-modal" role="dialog" aria-modal="true" aria-labelledby="signinModalTitle">${innerHTML}</div>`;
    document.body.appendChild(overlay);

    const close = () => {
        closeSignInModal();
        document.removeEventListener('keydown', onKey);
    };
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
    const cancel = overlay.querySelector('.signin-modal-cancel');
    if (cancel) cancel.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    return overlay;
};

const showSignInUnavailable = () => {
    buildSignInOverlay(`
        <h3 id="signinModalTitle">Sign in</h3>
        <p>Google Sign-In could not be loaded. Check your connection and reload the page.</p>
        <button type="button" class="btn btn-secondary signin-modal-cancel">Close</button>`);
};

// One Tap (google.accounts.id.prompt) is suppressed on iOS Safari and Chrome on iOS,
// and can be rate-limited or disabled per browser. Showing Google's rendered button
// in a dialog is the flow that works everywhere, including mobile.
const showSignInModal = () => {
    if (!initializeGoogleSignIn()) return false;

    const overlay = buildSignInOverlay(`
        <h3 id="signinModalTitle">Sign in</h3>
        <p>Use your Google account to post, comment and save shiurim.</p>
        <div id="signinModalButton" class="signin-modal-button"></div>
        <button type="button" class="btn btn-secondary signin-modal-cancel">Cancel</button>`);

    window.google.accounts.id.renderButton(overlay.querySelector('#signinModalButton'), {
        type: 'standard',
        shape: 'rectangular',
        theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'filled_black' : 'outline',
        size: 'large',
        text: 'signin_with',
        logo_alignment: 'left',
        width: 280
    });
    return true;
};

window.addEventListener('google-signin-success', closeSignInModal);

// --- Session renewal ---------------------------------------------------------------
// The signed-in profile lives in localStorage, but its ID token expires after about an
// hour. These helpers read the token's exp claim and ask Google for a new token without
// making the user sign in again (One Tap auto-select).
const credentialExpiryMs = (credential) => {
    try {
        const payload = JSON.parse(decodeBase64Url(credential.split('.')[1]));
        return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
    } catch (error) {
        return 0;
    }
};

const hasFreshCredential = () => {
    const credential = localStorage.getItem('googleCredential');
    if (!credential) return false;
    const exp = Number(localStorage.getItem('googleCredentialExp')) || credentialExpiryMs(credential);
    // Renew a minute early so a token cannot expire halfway through an upload.
    return !exp || exp - Date.now() > 60 * 1000;
};

let googleReadyPromise = null;
const whenGoogleReady = () => {
    if (!googleReadyPromise) {
        googleReadyPromise = new Promise((resolve) => {
            const startedAt = Date.now();
            const check = () => {
                if (initializeGoogleSignIn()) return resolve(true);
                if (Date.now() - startedAt > 5000) return resolve(false);
                setTimeout(check, 200);
            };
            check();
        });
    }
    return googleReadyPromise;
};

// The worker also trades a verified Google token for a session token that lasts weeks.
// Admin access is checked against that session, so it survives the hourly Google
// token expiring without another sign-in.
const SESSION_KEY = 'googleSession';
const SESSION_EXP_KEY = 'googleSessionExp';

const hasFreshSession = () => {
    const token = localStorage.getItem(SESSION_KEY);
    if (!token) return false;
    const exp = Number(localStorage.getItem(SESSION_EXP_KEY)) || 0;
    return !exp || exp - Date.now() > 60 * 1000;
};

let silentCredentialPromise = null;
// Resolves true once a fresh token is stored. False means Google has no session to renew
// from, so the user has to sign in explicitly.
const refreshGoogleCredential = () => {
    if (hasFreshCredential()) return Promise.resolve(true);
    if (silentCredentialPromise) return silentCredentialPromise;

    silentCredentialPromise = (async () => {
        if (!(await whenGoogleReady())) return false;

        return await new Promise((resolve) => {
            let settled = false;
            let timer = null;

            const finish = (ok) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                window.removeEventListener('google-signin-success', onSuccess);
                resolve(ok);
            };
            const onSuccess = () => finish(true);

            window.addEventListener('google-signin-success', onSuccess);
            timer = setTimeout(() => finish(false), 6000);

            try {
                window.google.accounts.id.prompt((notification) => {
                    if (notification.isNotDisplayed && notification.isNotDisplayed()) finish(false);
                    else if (notification.isSkippedMoment && notification.isSkippedMoment()) finish(false);
                    else if (notification.isDismissedMoment && notification.isDismissedMoment()) finish(false);
                });
            } catch (error) {
                finish(false);
            }
        });
    })().finally(() => { silentCredentialPromise = null; });

    return silentCredentialPromise;
};

const startGoogleSignIn = () => {
    const globalMenu = document.getElementById('globalMenu');
    if (globalMenu) globalMenu.classList.remove('active');

    if (showSignInModal()) return;

    // The GIS script loads asynchronously; wait for it instead of failing silently.
    let attempts = 0;
    const retry = setInterval(() => {
        attempts += 1;
        if (showSignInModal()) return clearInterval(retry);
        if (attempts >= 24) {
            clearInterval(retry);
            showSignInUnavailable();
        }
    }, 250);
};

document.addEventListener('DOMContentLoaded', () => {
    // --- Configuration ---
    // One API worker (deployed as beis-api) serves the library, the uploads, the
    // community feed and the per-shiur social data.
    const API_URL = 'https://api.beisanytime.com';
    const MAIN_API_URL = API_URL;      // library, media proxy, admin uploads
    const COMMUNITY_API_URL = API_URL; // community feed (D1)
    const VIDEO_API_URL = API_URL;     // views / likes / comments

    // Admin status is resolved from the worker (/api/admin/me), which checks the verified
    // Google identity against ADMIN_EMAILS and the admins appointed in the dashboard.
    // This only decides which UI to show; every admin route re-checks it server-side.
    let isAdmin = false;

    // --- State ---
    let allShiurimCache = [];
    let currentUser = null;
    let capturedThumbnailDataUrl = null;
    let activeShortcutHandler = null;

    // --- DOM ---
    const contentArea = document.getElementById('app-content');
    const navItems = document.querySelectorAll('.nav-item, .bottom-nav-item');
    const themeToggle = document.getElementById('theme-toggle');
    const mobileThemeToggle = document.getElementById('mobile-theme-toggle');

    // --- Helpers ---
    const applyTheme = (theme) => {
        document.documentElement.setAttribute('data-theme', theme);
        localStorage.setItem('theme', theme);
        if (themeToggle) themeToggle.querySelector('i').className = theme === 'dark' ? 'fas fa-sun' : 'fas fa-moon';
        if (mobileThemeToggle) mobileThemeToggle.querySelector('i').className = theme === 'dark' ? 'fas fa-sun' : 'fas fa-moon';
    };

    const formatRabbiName = (id) => {
        if (!id) return 'Unknown';
        if (id.toLowerCase() === 'guests') return 'Guest Speakers';
        if (id.toLowerCase() === 'time4mishna') return 'Time4Mishna';
        return id.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    };

    const timeAgo = (date) => {
        const seconds = Math.floor((new Date() - date) / 1000);
        if (seconds < 60) return 'Just now';
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) return `${minutes}m ago`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours}h ago`;
        const days = Math.floor(hours / 24);
        if (days < 7) return `${days}d ago`;
        return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: days > 365 ? 'numeric' : undefined });
    };

    const fetchMain = async (endpoint, options = {}) => {
        try {
            const res = await fetch(`${MAIN_API_URL}${endpoint}`, options);
            if (!res.ok) throw new Error('API Error');
            if (res.status === 204) return null;
            return await res.json();
        } catch (e) { console.error(e); return null; }
    };

    // Generic Fetcher for the two worker APIs
    const workerFetch = async (baseUrl, endpoint, options = {}) => {
        try {
            const res = await fetch(`${baseUrl}${endpoint}`, options);
            if (!res.ok) throw new Error('Worker Error');
            if (res.status === 204) return null;
            return await res.json();
        } catch (e) { return null; }
    };

    // Sent to the workers, which verify the signature before trusting the email.
    // A forged localStorage value gets a 401/403 rather than access.
    const getAuthHeaders = () => {
        if (hasFreshSession()) {
            return { Authorization: `Bearer ${localStorage.getItem(SESSION_KEY)}` };
        }
        const credential = localStorage.getItem('googleCredential');
        return credential ? { Authorization: `Bearer ${credential}` } : {};
    };

    const isAdminUser = () => isAdmin;

    // Exchanges the stored Google token for a worker session. Returns false when the
    // Google token is missing or lapsed, in which case a sign-in has to happen.
    const establishSession = async () => {
        if (hasFreshSession()) return true;
        const credential = localStorage.getItem('googleCredential');
        if (!credential) return false;
        try {
            const res = await fetch(`${MAIN_API_URL}/api/session`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${credential}` },
                cache: 'no-store'
            });
            if (!res.ok) return false;
            const data = await res.json().catch(() => null);
            if (!data || typeof data.token !== 'string' || !data.token) return false;
            localStorage.setItem(SESSION_KEY, data.token);
            localStorage.setItem(SESSION_EXP_KEY, String(Number(data.expiresAt) || 0));
            return true;
        } catch (error) {
            console.error('Unable to start a worker session:', error);
            return false;
        }
    };

    const clearSession = () => {
        localStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(SESSION_EXP_KEY);
    };

    // The stored profile outlives its Google ID token; renew before admin calls that need it.
    // `force` is for when the worker has just rejected the current session.
    const ensureAdminCredential = async (force = false) => {
        if (!currentUser) return false;
        if (force) clearSession();
        else if (hasFreshSession()) return true;
        if (hasFreshCredential() && await establishSession()) return true;
        if (!(await refreshGoogleCredential())) return false;
        return await establishSession();
    };

    const applyAdminNav = () => {
        const adminLink = document.getElementById('adminLink');
        const uploadLink = document.getElementById('uploadLink');
        if (adminLink) adminLink.style.display = isAdmin ? 'flex' : 'none';
        if (uploadLink) uploadLink.style.display = isAdmin ? 'flex' : 'none';
    };

    // Ask the worker whether the signed-in account is an admin (env allow-list or appointed).
    const refreshAdminStatus = async () => {
        if (!currentUser) {
            isAdmin = false;
            applyAdminNav();
            return false;
        }
        const check = async () => {
            const res = await fetch(`${MAIN_API_URL}/api/admin/me`, {
                headers: getAuthHeaders(),
                cache: 'no-store'
            });
            const data = res.ok ? await res.json().catch(() => null) : null;
            return { status: res.status, data };
        };
        try {
            let result = await check();
            // A lapsed token must not hide the admin UI: renew once, then retry.
            if (result.status === 401 && await ensureAdminCredential(true)) {
                result = await check();
            }
            isAdmin = !!(result.data && result.data.admin);
        } catch (error) {
            isAdmin = false;
        }
        applyAdminNav();
        return isAdmin;
    };

    // Admin mutation that keeps the server's message so the UI can explain a rejection.
    const adminRequest = async (endpoint, options = {}) => {
        const headers = { ...options.headers, ...getAuthHeaders() };
        if (currentUser) headers['X-User-Name'] = currentUser.name;
        try {
            const res = await fetch(`${MAIN_API_URL}${endpoint}`, { ...options, headers });
            const data = await res.json().catch(() => null);
            return { ok: res.ok, status: res.status, data };
        } catch (error) {
            console.error(error);
            return { ok: false, status: 0, data: null };
        }
    };

    // Authenticated fetch for admin endpoints (sends the Google ID token)
    // `silent` suppresses the 401/403 screens so a batch of parallel admin requests does
    // not each rewrite the page while the caller is still deciding what to show.
    const fetchAdmin = async (endpoint, options = {}, retried = false) => {
        const { silent = false, ...fetchOptions } = options;
        const headers = { ...fetchOptions.headers, ...getAuthHeaders() };
        if (currentUser) headers['X-User-Name'] = currentUser.name;
        try {
            const res = await fetch(`${MAIN_API_URL}${endpoint}`, { ...fetchOptions, headers });
            if (res.status === 401) {
                // The credential lapsed: renew it and retry instead of demanding a sign-in.
                if (!retried && await ensureAdminCredential(true)) {
                    return fetchAdmin(endpoint, options, true);
                }
                if (!silent) renderGoogleSignInPrompt('admin');
                return null;
            }
            if (res.status === 403) {
                if (!silent) renderAdminDenied();
                return null;
            }
            if (!res.ok) throw new Error('API Error');
            if (res.status === 204) return null;
            return await res.json();
        } catch (e) { console.error(e); return null; }
    };

    // Upload multipart chunks concurrently, but keep a bounded number of requests active.
    // R2 completion still requires every part in ascending part-number order.
    // Bigger parts mean fewer Worker invocations and round trips per gigabyte, and more
    // parts in flight keeps the uplink busy, so a long video spends its time transferring
    // instead of waiting. A part that fails is retried on its own rather than throwing away
    // the whole upload.
    const UPLOAD_CHUNK_SIZE = 25 * 1024 * 1024; // 25 MB; R2 parts must be >= 5 MB
    const UPLOAD_CONCURRENCY = 6;
    const UPLOAD_PART_RETRIES = 3;

    // XMLHttpRequest is the only browser API that reports upload progress; fetch cannot.
    const xhrSend = ({ url, method = 'PUT', body, headers = {}, onUploadProgress }) => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url);
        Object.entries(headers || {}).forEach(([name, value]) => {
            if (value == null || value === '') return;
            try { xhr.setRequestHeader(name, value); } catch { /* header values must be Latin-1 */ }
        });
        if (onUploadProgress) {
            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) onUploadProgress(event.loaded, event.total);
            };
        }
        xhr.onload = () => {
            let data = null;
            try { data = JSON.parse(xhr.responseText); } catch { /* empty or non-JSON body */ }
            resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, data });
        };
        xhr.onerror = () => reject(new Error('Network error while uploading'));
        xhr.ontimeout = () => reject(new Error('Upload timed out'));
        xhr.onabort = () => reject(new Error('Upload cancelled'));
        xhr.send(body);
    });

    const uploadMultipartParts = async ({ file, r2Key, uploadId, headers, partUrlFor, concurrency = UPLOAD_CONCURRENCY, onProgress, onPartProgress }) => {
        const totalParts = Math.max(1, Math.ceil(file.size / UPLOAD_CHUNK_SIZE));
        const uploadedParts = new Array(totalParts);
        const partBytes = new Array(totalParts).fill(0);
        let nextPartIndex = 0;
        let completedParts = 0;

        // Parts upload concurrently, so progress is counted in bytes rather than parts.
        const reportProgress = () => {
            if (!onProgress) return;
            const uploadedBytes = partBytes.reduce((total, bytes) => total + bytes, 0);
            onProgress(completedParts, totalParts, { uploadedBytes, totalBytes: file.size });
        };

        const uploadPart = async (partNumber, chunk) => {
            const partURL = partUrlFor
                ? partUrlFor(partNumber)
                : `${MAIN_API_URL}/api/admin/upload-part?key=${encodeURIComponent(r2Key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`;
            let lastError = null;

            for (let attempt = 0; attempt <= UPLOAD_PART_RETRIES; attempt += 1) {
                if (attempt > 0) {
                    await new Promise(resolve => setTimeout(resolve, 500 * attempt));
                }
                // Rebuild auth each attempt so a token renewed mid-upload is picked up.
                try {
                    const partResponse = await xhrSend({
                        url: partURL,
                        method: 'PUT',
                        body: chunk,
                        headers: { ...headers, ...getAuthHeaders() },
                        onUploadProgress: (loaded, total) => {
                            partBytes[partNumber - 1] = Math.min(loaded, chunk.size);
                            if (onPartProgress) onPartProgress(partNumber, loaded, total);
                            reportProgress();
                        }
                    });
                    const partData = partResponse.data;
                    const error = new Error(partData && partData.error
                        ? partData.error
                        : `Failed to upload part ${partNumber} (HTTP ${partResponse.status})`);

                    if (partResponse.status === 401) {
                        // The credential lapsed during a long upload: renew, then retry this part.
                        partBytes[partNumber - 1] = 0;
                        if (await ensureAdminCredential(true)) continue;
                        throw error;
                    }

                    if (partResponse.ok && partData && !partData.error && partData.etag) {
                        partBytes[partNumber - 1] = chunk.size;
                        reportProgress();
                        return { partNumber: partData.partNumber, etag: partData.etag };
                    }

                    // Only server/network-style failures are worth another attempt.
                    const retryable = partResponse.status >= 500
                        || partResponse.status === 408
                        || partResponse.status === 429;
                    if (!retryable) throw error;
                    lastError = error;
                } catch (error) {
                    partBytes[partNumber - 1] = 0;
                    lastError = error;
                }
            }

            throw lastError || new Error(`Failed to upload part ${partNumber}`);
        };

        const uploadNextPart = async () => {
            while (true) {
                const partIndex = nextPartIndex++;
                if (partIndex >= totalParts) return;

                const partNumber = partIndex + 1;
                const chunk = file.slice(
                    partIndex * UPLOAD_CHUNK_SIZE,
                    Math.min((partIndex + 1) * UPLOAD_CHUNK_SIZE, file.size)
                );

                uploadedParts[partIndex] = await uploadPart(partNumber, chunk);
                completedParts += 1;
                reportProgress();
            }
        };

        await Promise.all(
            Array.from({ length: Math.min(concurrency, totalParts) }, uploadNextPart)
        );

        return uploadedParts;
    };

    // Release a half-finished multipart upload so orphaned parts are not left in R2.
    const abortMultipartUpload = async ({ r2Key, uploadId, headers, endpoint = '/api/admin/abort-upload' }) => {
        try {
            await fetch(`${MAIN_API_URL}${endpoint}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...headers },
                body: JSON.stringify({ r2Key, uploadId })
            });
        } catch (error) {
            console.error('Failed to abort multipart upload:', error);
        }
    };

    // --- Toast Helper ---
    const captureFirstFrame = (videoUrl) => new Promise((resolve, reject) => {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.crossOrigin = 'anonymous';
        const timeout = setTimeout(() => { cleanup(); reject(new Error('Timed out loading video')); }, 10000);
        const cleanup = () => {
            clearTimeout(timeout);
            video.pause();
            video.removeAttribute('src');
            video.load();
        };
        video.onerror = () => {
            const code = video.error?.code;
            cleanup();
            reject(new Error(code ? `Video could not be loaded (media error ${code})` : 'Video could not be loaded'));
        };
        video.onloadeddata = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                if (!canvas.width || !canvas.height) throw new Error('Video has no dimensions');
                canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
                const frame = canvas.toDataURL('image/jpeg', 0.85);
                cleanup();
                resolve(frame);
            } catch (error) {
                cleanup();
                reject(error);
            }
        };
        video.src = videoUrl;
    });

    const showToast = (message, type = 'success') => {
        const container = document.getElementById('toast-container');
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.innerHTML = `
            <div class="toast-content">${escapeHtml(message)}</div>
        `;
        container.appendChild(toast);
        setTimeout(() => {
            toast.classList.add('hiding');
            setTimeout(() => toast.remove(), 300);
        }, 3000);
    };

    // --- Bookmark Logic ---
    const getBookmarks = () => JSON.parse(localStorage.getItem('bookmarks') || '[]');
    const isBookmarked = (id) => getBookmarks().includes(id);
    const toggleBookmark = (id, e) => {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        let marks = getBookmarks();
        if (marks.includes(id)) {
            marks = marks.filter(m => m !== id);
            showToast('Removed from Watch Later', 'success');
        } else {
            marks.push(id);
            showToast('Added to Watch Later', 'success');
        }
        localStorage.setItem('bookmarks', JSON.stringify(marks));
        // Refresh UI if on bookmarks page
        if (document.body.getAttribute('data-page-context') === 'bookmarks') loadPage('bookmarks');
        else if (e) {
            const btn = e.target.closest('.bookmark-btn');
            if (btn) btn.classList.toggle('active');
        }
    };

    const checkLatestPost = async () => {
        try {
            const posts = await workerFetch(COMMUNITY_API_URL, '/api/posts');
            if (posts && posts.length > 0) {
                const latest = posts[0];
                const lastId = localStorage.getItem('lastSeenPostId');
                if (lastId != latest.id.toString()) {
                    document.getElementById('community-badge').style.display = 'block';
                    document.getElementById('community-badge-mobile').style.display = 'block';
                    showPostNotification(latest);
                }
            }
        } catch (e) { console.error("Notif error:", e); }
    };

    // --- Search Logic ---
    const filterAllPage = (query) => {
        const grid = document.querySelector('.grid-videos');
        if (!grid) return;

        const filtered = allShiurimCache.filter(s => {
            const q = query.toLowerCase();
            return (s.title && s.title.toLowerCase().includes(q)) ||
                (s.rabbi && s.rabbi.toLowerCase().replace('_', ' ').includes(q)) ||
                (s.description && s.description.toLowerCase().includes(q));
        });

        if (filtered.length === 0) {
            grid.innerHTML = renderEmptyState(`No results for "${escapeHtml(query)}"`);
        } else {
            renderVideoGrid(filtered, grid);
        }
    };

    // --- Global Search Listener ---
    const searchInput = document.getElementById('globalSearch');
    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            const query = e.target.value.trim();
            // If user types, ensure we are on 'all' page or specific search view
            if (query.length > 0 && document.body.getAttribute('data-page-context') !== 'all') {
                loadPage('all');
            }
            // If on 'all' page, filter immediately
            if (document.body.getAttribute('data-page-context') === 'all') {
                // If query is empty, show all. If has text, filter.
                if (query.length === 0) {
                    renderVideoGrid(allShiurimCache, document.querySelector('.grid-videos'));
                } else {
                    filterAllPage(query);
                }
            }
        });
    }

    const showPostNotification = (post) => {
        const toast = document.createElement('div');
        toast.className = 'post-notification';
        toast.innerHTML = `
            <div class="notification-header">
                <img src="${escapeAttr(post.avatar_url)}" class="notif-avatar">
                <div class="notif-info">
                    <strong>Latest Announcement</strong>
                    <span>${escapeHtml(post.display_name)}</span>
                </div>
                <button class="notif-close">&times;</button>
            </div>
            <div class="notif-body">${escapeHtml(post.content.length > 100 ? post.content.substring(0, 97) + '...' : post.content)}</div>
            <button class="btn-notif" onclick="loadPage('community'); this.parentElement.classList.add('hide'); setTimeout(()=>this.parentElement.remove(), 300);">Read Full Post</button>
        `;
        document.body.appendChild(toast);
        toast.querySelector('.notif-close').onclick = () => {
            toast.classList.add('hide');
            setTimeout(() => toast.remove(), 300);
        };
        setTimeout(() => { if (toast.parentElement) { toast.classList.add('hide'); setTimeout(() => toast.remove(), 300); } }, 10000);
    };

    const getAllShiurim = async (force = false) => {
        if (!force) {
            if (allShiurimCache.length > 0) return allShiurimCache;
            const cached = sessionStorage.getItem('allShiurim');
            if (cached) {
                allShiurimCache = JSON.parse(cached);
                return allShiurimCache;
            }
        }

        try {
            const data = await fetchMain('/api/all-shiurim', { cache: 'no-store' });
            if (data) {
                data.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
                allShiurimCache = data;
                try { sessionStorage.setItem('allShiurim', JSON.stringify(data)); } catch (e) { }
            }
            return Array.isArray(data) ? data : [];
        } catch (e) { console.error('Failed to fetch shiurim', e); return []; }
    };

    // --- Components Renderers ---
    const renderEmptyState = (msg) => `
<div class="empty-state">
    <div class="empty-icon"><i class="fas fa-search"></i></div>
    <h3>No Items Found</h3>
    <p style="color:var(--text-muted);">${msg}</p>
</div>
`;

    const renderVideoGrid = (videos, container) => {
        if (!videos || videos.length === 0) {
            container.innerHTML = renderEmptyState("Try checking back later.");
            return;
        }
        const frag = document.createDocumentFragment();
        videos.forEach(v => {
            const card = document.createElement('a');
            card.href = '#';
            card.className = 'video-card';
            card.dataset.shiurId = v.id;
            if (v.rabbi) card.setAttribute('data-rabbi', v.rabbi);

            const isTime4Mishna = v.rabbi && v.rabbi.toLowerCase() === 'time4mishna';
            const thumb = isTime4Mishna
                ? 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&q=80&w=1000'
                : (v.thumbnailDataUrl || v.thumbnailUrl || 'images/placeholder-shiur.png');
            const progress = parseFloat(localStorage.getItem(`vid_progress_${v.id}`) || 0);
            const duration = parseFloat(localStorage.getItem(`vid_duration_${v.id}`) || 0);
            const percent = (progress && duration) ? (progress / duration) * 100 : 0;
            const bookmarked = isBookmarked(v.id);

            card.innerHTML = `
        <div class="thumb-wrapper">
            <img data-src="${escapeAttr(thumb)}" class="thumb-img" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 9' fill='%23f3f4f6'%3E%3C/svg%3E" alt="Thumbnail" loading="lazy">
            <div class="rabbi-badge">
                <span class="rabbi-dot"></span>
                ${escapeHtml(formatRabbiName(v.rabbi))}
            </div>
            ${percent > 0 ? `
                <div class="progress-bar-container">
                    <div class="progress-bar-fill" style="width: ${percent}%"></div>
                </div>
            ` : ''}
            <button class="bookmark-btn ${bookmarked ? 'active' : ''}" title="Watch Later">
                <i class="${bookmarked ? 'fas' : 'far'} fa-bookmark"></i>
            </button>
        </div>
        <div class="card-content">
            <h3 class="card-title">${escapeHtml(v.title)}</h3>
            ${v.tags ? v.tags.map(t => `<span class="tag-badge">${escapeHtml(t)}</span>`).join('') : ''}
            <span class="card-date">${v.date ? new Date(v.date).toLocaleDateString() : ''}</span>
        </div>
    `;
            const btn = card.querySelector('.bookmark-btn');
            if (btn) btn.onclick = (e) => toggleBookmark(v.id, e);
            frag.appendChild(card);
        });
        container.innerHTML = '';
        container.appendChild(frag);
        container.querySelectorAll('img[data-src]').forEach(img => imageObserver.observe(img));
    };

    // --- Albums ---
    const ALBUM_TOKENS_KEY = 'albumTokens';

    const getAlbumTokens = () => {
        try {
            const parsed = JSON.parse(localStorage.getItem(ALBUM_TOKENS_KEY) || '{}');
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (error) {
            return {};
        }
    };

    const getAlbumToken = (albumId) => getAlbumTokens()[albumId] || '';

    const setAlbumToken = (albumId, token) => {
        const tokens = getAlbumTokens();
        if (token) tokens[albumId] = token;
        else delete tokens[albumId];
        try { localStorage.setItem(ALBUM_TOKENS_KEY, JSON.stringify(tokens)); } catch (error) { }
    };

    // Album routes take the normal credential plus, for locked albums, the unlock token.
    const albumFetch = async (endpoint, options = {}, albumId) => {
        const headers = { ...options.headers, ...getAuthHeaders() };
        const token = albumId ? getAlbumToken(albumId) : '';
        if (token) headers['X-Album-Token'] = token;
        try {
            const res = await fetch(`${MAIN_API_URL}${endpoint}`, { ...options, headers, cache: 'no-store' });
            const data = await res.json().catch(() => null);
            return { ok: res.ok, status: res.status, data };
        } catch (error) {
            console.error(error);
            return { ok: false, status: 0, data: null };
        }
    };

    const renderAlbumLock = (album, albumId) => {
        contentArea.innerHTML = `
    <div class="album-lock-card">
        <div class="album-lock-icon"><i class="fas fa-lock"></i></div>
        <h1>${escapeHtml(album.title || 'Locked album')}</h1>
        ${album.description ? `<p class="album-lock-desc">${escapeHtml(album.description)}</p>` : ''}
        <p>This album is password protected.</p>
        <form id="albumUnlockForm" class="album-unlock-form">
            <input type="password" id="albumUnlockPassword" placeholder="Album password" autocomplete="current-password" required>
            <button type="submit" class="btn btn-primary" id="albumUnlockBtn">Unlock</button>
        </form>
        <p id="albumUnlockError" class="album-unlock-error" role="alert"></p>
    </div>`;

        const form = document.getElementById('albumUnlockForm');
        form.onsubmit = async (event) => {
            event.preventDefault();
            const input = document.getElementById('albumUnlockPassword');
            const error = document.getElementById('albumUnlockError');
            const button = document.getElementById('albumUnlockBtn');
            error.textContent = '';
            button.disabled = true;
            button.textContent = 'Checking…';

            const result = await albumFetch(`/api/albums/${encodeURIComponent(albumId)}/unlock`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: input.value })
            });

            if (result.ok && result.data && result.data.albumToken) {
                setAlbumToken(albumId, result.data.albumToken);
                loadPage('view_album', { id: albumId }, true);
                return;
            }

            button.disabled = false;
            button.textContent = 'Unlock';
            error.textContent = (result.data && result.data.error) || 'Unable to unlock this album';
            input.select();
        };
    };

    const formatFileSize = (bytes) => {
        const size = Number(bytes) || 0;
        if (size < 1024) return `${size} B`;
        if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
        if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
        return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    };

    const albumIsVideoFile = (file) => String(file.type || '').startsWith('video/')
        || /\.(mp4|m4v|mov|webm|ogv)$/i.test(file.name || '');

    const albumFileLimit = (file) => (albumIsVideoFile(file) ? 2 * 1024 * 1024 * 1024 : 20 * 1024 * 1024);

    const ALBUM_THUMB_MAX_SIDE = 480;

    const canvasToJpegBlob = (canvas) => new Promise((resolve) => {
        try { canvas.toBlob((blob) => resolve(blob || null), 'image/jpeg', 0.82); }
        catch (error) { resolve(null); }
    });

    const drawAlbumThumb = async (source, width, height, fill) => {
        const scale = Math.min(1, ALBUM_THUMB_MAX_SIDE / Math.max(width, height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext('2d');
        if (!context) return null;
        context.fillStyle = fill;
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        return await canvasToJpegBlob(canvas);
    };

    // Build a small JPEG preview in the browser so album grids do not download the
    // full-resolution original (or a whole video) for every tile.
    const createAlbumThumbnail = async (file) => {
        const objectUrl = URL.createObjectURL(file);
        try {
            if (albumIsVideoFile(file)) {
                const video = document.createElement('video');
                video.muted = true;
                video.playsInline = true;
                video.preload = 'auto';
                video.src = objectUrl;
                await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('Video preview timed out')), 10000);
                    video.onloadeddata = () => { clearTimeout(timer); resolve(); };
                    video.onerror = () => { clearTimeout(timer); reject(new Error('Video preview failed')); };
                });
                if (!video.videoWidth || !video.videoHeight) return null;
                const blob = await drawAlbumThumb(video, video.videoWidth, video.videoHeight, '#000000');
                video.removeAttribute('src');
                video.load();
                return blob;
            }
            const image = new Image();
            image.decoding = 'async';
            image.src = objectUrl;
            await image.decode();
            if (!image.naturalWidth || !image.naturalHeight) return null;
            return await drawAlbumThumb(image, image.naturalWidth, image.naturalHeight, '#ffffff');
        } catch (error) {
            return null;
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    };

    // Albums can hold dozens of large photos and videos. Loading each signed URL up
    // front pegs the network and the decoder, so media is attached only as it is about
    // to scroll into view; a shimmer covers the gap and the item fades in when ready.
    const setupAlbumMediaLoading = (root) => {
        if (!root) return;
        const pending = root.querySelectorAll('[data-album-src]');
        if (!pending.length) return;

        const load = (media) => {
            const src = media.getAttribute('data-album-src');
            if (!src) return;
            media.removeAttribute('data-album-src');

            const shell = media.closest('.album-photo, .album-manage-item');
            if (shell) shell.classList.add('is-loading');
            const settle = (className) => {
                if (!shell) return;
                shell.classList.remove('is-loading');
                shell.classList.add(className);
            };
            media.addEventListener('load', () => settle('is-loaded'), { once: true });
            media.addEventListener('loadeddata', () => settle('is-loaded'), { once: true });
            media.addEventListener('error', () => settle('is-error'), { once: true });

            if (media.tagName === 'VIDEO') {
                // Metadata alone paints a black square, so ask for a frame near the
                // start instead of downloading the whole video for a thumbnail.
                media.src = `${src}#t=0.1`;
                media.preload = 'metadata';
                media.load();
            } else {
                media.src = src;
                if (media.decode) media.decode().catch(() => {});
            }
        };

        if (!('IntersectionObserver' in window)) {
            pending.forEach(load);
            return;
        }

        const observer = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting) return;
                observer.unobserve(entry.target);
                load(entry.target);
            });
        }, { rootMargin: '400px 0px' });
        pending.forEach(media => observer.observe(media));
    };

    // Warm the neighbouring slides so stepping through the lightbox feels instant.
    const preloadAlbumNeighbours = (photos, index) => {
        [index - 1, index + 1].forEach((neighbour) => {
            const photo = photos[(neighbour + photos.length) % photos.length];
            if (!photo || String(photo.contentType || '').startsWith('video/')) return;
            const image = new Image();
            image.src = photo.url;
        });
    };

    const openAlbumLightbox = (photos, startIndex = 0, options = {}) => {
        if (!Array.isArray(photos) || !photos.length) return;
        let index = Math.max(0, Math.min(startIndex, photos.length - 1));
        const failed = new Set();
        let refreshing = false;

        const overlay = document.createElement('div');
        overlay.className = 'album-lightbox';
        overlay.innerHTML = `
            <button class="album-lightbox-close" aria-label="Close">&times;</button>
            <button class="album-lightbox-nav prev" aria-label="Previous item"><i class="fas fa-chevron-left"></i></button>
            <figure><img src="" alt=""><video controls playsinline preload="metadata"></video><figcaption></figcaption></figure>
            <button class="album-lightbox-nav next" aria-label="Next item"><i class="fas fa-chevron-right"></i></button>`;

        const image = overlay.querySelector('img');
        const video = overlay.querySelector('video');
        const caption = overlay.querySelector('figcaption');
        const navs = overlay.querySelectorAll('.album-lightbox-nav');
        const retryStale = (photoIndex) => {
            if (!options.refresh || failed.has(photoIndex) || refreshing) return;
            failed.add(photoIndex);
            refreshing = true;
            Promise.resolve(options.refresh())
                .then((ok) => {
                    refreshing = false;
                    if (ok !== false && index === photoIndex) show();
                })
                .catch(() => { refreshing = false; });
        };
        const show = () => {
            const photo = photos[index];
            const isVideo = String(photo.contentType || '').startsWith('video/');
            if (isVideo) {
                image.onerror = null;
                image.removeAttribute('src');
                image.style.display = 'none';
                video.style.display = '';
                video.onerror = () => retryStale(index);
                video.src = photo.url;
                video.load();
            } else {
                video.onerror = null;
                video.pause();
                video.removeAttribute('src');
                video.load();
                video.style.display = 'none';
                image.style.display = '';
                image.onerror = () => retryStale(index);
                image.src = photo.url;
                image.alt = photo.name || '';
            }
            caption.textContent = photos.length > 1
                ? `${index + 1} / ${photos.length}${isVideo ? ' · video' : ''}`
                : (isVideo ? 'Video' : '');
            if (photos.length > 1) preloadAlbumNeighbours(photos, index);
        };
        const close = () => {
            video.pause();
            document.removeEventListener('keydown', onKey);
            overlay.remove();
        };
        const step = (delta) => {
            index = (index + delta + photos.length) % photos.length;
            show();
        };
        const onKey = (event) => {
            if (event.key === 'Escape') close();
            else if (event.key === 'ArrowLeft') step(-1);
            else if (event.key === 'ArrowRight') step(1);
        };

        overlay.querySelector('.album-lightbox-close').onclick = close;
        overlay.querySelector('.prev').onclick = () => step(-1);
        overlay.querySelector('.next').onclick = () => step(1);
        overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
        if (photos.length < 2) navs.forEach(nav => { nav.style.display = 'none'; });

        document.addEventListener('keydown', onKey);
        document.body.appendChild(overlay);
        show();
    };

    // --- Page Logic ---
    const pages = {
        home: async () => {
            const data = await getAllShiurim();
            if (!data) return;
            const recent = data.slice(0, 8);

            // Calculate "Continue Watching"
            const continuing = data.filter(v => {
                const prog = parseFloat(localStorage.getItem(`vid_progress_${v.id}`) || 0);
                const dur = parseFloat(localStorage.getItem(`vid_duration_${v.id}`) || 0);
                return prog > 10 && (prog < dur - 10); // More than 10s watched, more than 10s left
            }).slice(0, 5);

            contentArea.innerHTML = `
        <section class="hero-card">
            <h1>Hasmo Beis, Anytime, Anywhere.</h1>
            <p style="max-width: 600px; font-size: 1.1rem; opacity: 0.8;">Explore a vast library of Shiurim from our esteemed Rabbis. Watch, listen, and grow.</p>
            <div class="hero-actions">
                <button class="btn btn-primary" onclick="loadPage('all')">Browse Library</button>
            </div>
        </section>

        ${continuing.length > 0 ? `
            <h2 style="margin-bottom: 24px;">Continue Watching</h2>
            <div class="continue-watching-tray" id="continueTray"></div>
        ` : ''}

        <h2 style="margin-bottom: 24px;">Latest Shiurim</h2>
        <div class="grid-videos"></div>
    `;
            if (continuing.length > 0) renderVideoGrid(continuing, contentArea.querySelector('#continueTray'));
            renderVideoGrid(recent, contentArea.querySelector('.grid-videos'));
        },

        all: async () => {
            const data = await getAllShiurim();
            contentArea.innerHTML = `
                <div class="mobile-search-container">
                    <div class="search-wrapper">
                        <i class="fas fa-search"></i>
                        <input type="text" id="mobileSearch" class="search-input" placeholder="Search shiurim..." value="${escapeAttr(document.getElementById('globalSearch')?.value || '')}">
                    </div>
                </div>
                <h1 style="margin-bottom:30px;">All Shiurim</h1>
                <div class="grid-videos"></div>
            `;

            // Link mobile search to global search
            const mSearch = document.getElementById('mobileSearch');
            if (mSearch) {
                mSearch.oninput = (e) => {
                    const val = e.target.value;
                    const gSearch = document.getElementById('globalSearch');
                    if (gSearch) gSearch.value = val;
                    filterAllPage(val);
                };
            }

            const searchVal = document.getElementById('globalSearch')?.value.trim();
            if (searchVal) {
                filterAllPage(searchVal);
            } else {
                renderVideoGrid(data, contentArea.querySelector('.grid-videos'));
            }
        },

        bookmarks: async () => {
            const marks = getBookmarks();
            const data = await getAllShiurim();
            const filtered = data.filter(s => marks.includes(s.id));
            contentArea.innerHTML = `<h1 style="margin-bottom:30px;">Watch Later</h1><div class="grid-videos"></div>`;
            renderVideoGrid(filtered, contentArea.querySelector('.grid-videos'));
        },

        albums: async () => {
            if (!currentUser) return renderGoogleSignInPrompt('albums');
            if (!(await ensureAdminCredential())) return renderGoogleSignInPrompt('albums');

            contentArea.innerHTML = `
                <div class="album-detail-head">
                    <div>
                        <h1>Albums</h1>
                        <p>Photo albums from the Beis.</p>
                    </div>
                </div>
                <div class="album-grid" id="albumGrid">
                    <div class="skeleton" style="height: 220px;"></div>
                    <div class="skeleton" style="height: 220px;"></div>
                    <div class="skeleton" style="height: 220px;"></div>
                </div>`;

            const result = await albumFetch('/api/albums');
            if (result.status === 401) return renderGoogleSignInPrompt('albums');

            const grid = document.getElementById('albumGrid');
            if (!grid) return;

            const albums = result.ok && result.data && Array.isArray(result.data.albums)
                ? result.data.albums
                : null;
            if (!albums) {
                grid.outerHTML = `<div class="empty-state"><div class="empty-icon"><i class="fas fa-images"></i></div><h3>Albums unavailable</h3><p style="color:var(--text-muted);">${escapeHtml((result.data && result.data.error) || 'Try again in a moment.')}</p></div>`;
                return;
            }
            if (!albums.length) {
                grid.outerHTML = `<div class="empty-state"><div class="empty-icon"><i class="fas fa-images"></i></div><h3>No albums yet</h3><p style="color:var(--text-muted);">Check back soon.</p></div>`;
                return;
            }

            grid.innerHTML = albums.map(album => {
                const bannerThumbUrl = album.bannerThumbUrl || '';
                const bannerUrl = bannerThumbUrl || album.bannerUrl || album.coverUrl;
                const bannerIsVideo = !bannerThumbUrl && String(album.bannerContentType || '').startsWith('video/');
                return `
                <a href="#" class="album-card" data-album-id="${escapeAttr(album.id)}">
                    <div class="album-cover">
                        ${bannerUrl
                            ? (bannerIsVideo
                                ? `<video data-album-src="${escapeAttr(bannerUrl)}" muted playsinline preload="none"></video><span class="album-play-badge"><i class="fas fa-play"></i></span>`
                                : `<img data-album-src="${escapeAttr(bannerUrl)}" alt="" loading="lazy" decoding="async">`)
                            : `<div class="album-cover-empty"><i class="fas fa-images"></i></div>`}
                        ${album.locked ? `<span class="album-lock-badge"><i class="fas fa-lock"></i> Locked</span>` : ''}
                    </div>
                    <div class="album-card-body">
                        <h3>${escapeHtml(album.title)}</h3>
                        <span>${album.photoCount} item${album.photoCount === 1 ? '' : 's'}</span>
                    </div>
                </a>`;
            }).join('');
            setupAlbumMediaLoading(grid);
        },

        view_album: async ({ id }) => {
            if (!id) return loadPage('albums');
            if (!currentUser) return renderGoogleSignInPrompt('view_album', { id });
            if (!(await ensureAdminCredential())) return renderGoogleSignInPrompt('view_album', { id });

            contentArea.innerHTML = `<div class="album-loading"><i class="fas fa-spinner fa-spin"></i></div>`;
            const result = await albumFetch(`/api/albums/${encodeURIComponent(id)}`, {}, id);

            if (result.status === 401) return renderGoogleSignInPrompt('view_album', { id });
            if (result.status === 403 && result.data && result.data.locked) {
                renderAlbumLock(result.data.album || { id }, id);
                return;
            }
            if (!result.ok || !result.data || !result.data.album) {
                contentArea.innerHTML = `
                    <div class="empty-state">
                        <div class="empty-icon"><i class="fas fa-images"></i></div>
                        <h3>Album unavailable</h3>
                        <p style="color:var(--text-muted);">${escapeHtml((result.data && result.data.error) || 'Try again in a moment.')}</p>
                        <button class="btn btn-secondary" onclick="loadPage('albums')">Back to albums</button>
                    </div>`;
                return;
            }

            const album = result.data.album;
            const photos = Array.isArray(album.photos) ? album.photos : [];
            const bannerThumbUrl = album.bannerThumbUrl || '';
            const bannerUrl = bannerThumbUrl || album.bannerUrl;
            const bannerIsVideo = !bannerThumbUrl && String(album.bannerContentType || '').startsWith('video/');
            contentArea.innerHTML = `
                ${bannerUrl ? `
                <div class="album-banner${bannerIsVideo ? ' is-video' : ''}">
                    ${bannerIsVideo
                        ? `<video src="${escapeAttr(bannerUrl)}#t=0.1" muted playsinline preload="metadata"></video>`
                        : `<img src="${escapeAttr(bannerUrl)}" alt="" decoding="async">`}
                    <div class="album-banner-shade"></div>
                    <div class="album-banner-body">
                        <button class="btn btn-secondary btn-sm" onclick="loadPage('albums')"><i class="fas fa-arrow-left"></i> Albums</button>
                        <h1>${escapeHtml(album.title)}</h1>
                        ${album.description ? `<p>${escapeHtml(album.description)}</p>` : ''}
                        <span class="album-count">${photos.length} item${photos.length === 1 ? '' : 's'}</span>
                    </div>
                </div>` : `
                <div class="album-detail-head">
                    <div>
                        <button class="btn btn-secondary btn-sm" onclick="loadPage('albums')"><i class="fas fa-arrow-left"></i> Albums</button>
                        <h1>${escapeHtml(album.title)}</h1>
                        ${album.description ? `<p>${escapeHtml(album.description)}</p>` : ''}
                        <span class="album-count">${photos.length} item${photos.length === 1 ? '' : 's'}</span>
                    </div>
                </div>`}
                ${photos.length
                    ? `<div class="album-photo-grid" id="albumPhotoGrid">${photos.map((photo, index) => {
                        const isVideo = String(photo.contentType || '').startsWith('video/');
                        const previewUrl = photo.thumbUrl || photo.url;
                        const previewIsVideo = isVideo && !photo.thumbUrl;
                        return `
                        <button class="album-photo${isVideo ? ' is-video' : ''}" data-photo-index="${index}" aria-label="Open ${isVideo ? 'video' : 'photo'} ${index + 1}">
                            ${previewIsVideo
                                ? `<video data-album-src="${escapeAttr(previewUrl)}" muted playsinline preload="none"></video><span class="album-play-badge"><i class="fas fa-play"></i></span>`
                                : `<img data-album-src="${escapeAttr(previewUrl)}" alt="${escapeAttr(photo.name || '')}" loading="lazy" decoding="async">${isVideo ? '<span class="album-play-badge"><i class="fas fa-play"></i></span>' : ''}`}
                        </button>`;
                    }).join('')}</div>`
                    : `<div class="empty-state"><div class="empty-icon"><i class="fas fa-images"></i></div><h3>No photos or videos yet</h3><p style="color:var(--text-muted);">This album is still empty.</p></div>`}`;

            // Signed media URLs expire; if a click hits a stale link, fetch the album
            // once more and retry with fresh URLs instead of showing a blank viewer.
            const refreshAlbumPhotos = async () => {
                const fresh = await albumFetch(`/api/albums/${encodeURIComponent(id)}`, {}, id);
                const list = fresh.ok && fresh.data && fresh.data.album && Array.isArray(fresh.data.album.photos)
                    ? fresh.data.album.photos
                    : null;
                if (!list) return false;
                let changed = false;
                list.forEach((freshPhoto) => {
                    const local = photos.find(item => item.id === freshPhoto.id);
                    if (!local) return;
                    if (freshPhoto.url && freshPhoto.url !== local.url) { local.url = freshPhoto.url; changed = true; }
                    const nextThumb = freshPhoto.thumbUrl || null;
                    if (nextThumb !== (local.thumbUrl || null)) { local.thumbUrl = nextThumb; changed = true; }
                });
                return changed;
            };
            const grid = document.getElementById('albumPhotoGrid');
            if (grid) {
                grid.addEventListener('click', (event) => {
                    const button = event.target.closest('.album-photo');
                    if (button) {
                        openAlbumLightbox(photos, Number(button.dataset.photoIndex) || 0, {
                            refresh: refreshAlbumPhotos
                        });
                    }
                });
                setupAlbumMediaLoading(grid);
            }
        },

        admin_albums: async () => {
            if (!currentUser) return renderGoogleSignInPrompt('admin_albums');
            if (!(await ensureAdminCredential())) return renderGoogleSignInPrompt('admin_albums');
            if (!(await refreshAdminStatus())) return renderAdminDenied();

            contentArea.innerHTML = `
                <div class="admin-hero">
                    <div>
                        <h1>Photo &amp; Video Albums</h1>
                        <p>Private albums for the Beis. Only signed-in members can open them.</p>
                    </div>
                    <div class="admin-hero-actions">
                        <button class="btn btn-secondary" id="albumAdminBack"><i class="fas fa-arrow-left"></i> Dashboard</button>
                    </div>
                </div>

                <section class="admin-panel">
                    <div class="admin-panel-head">
                        <div>
                            <h2>New album</h2>
                            <p class="admin-panel-sub">Create it, then add photos or videos.</p>
                        </div>
                    </div>
                    <form id="albumCreateForm" class="album-create-form">
                        <input type="text" id="albumTitle" placeholder="Album title" maxlength="120" required>
                        <input type="text" id="albumDescription" placeholder="Description (optional)" maxlength="200">
                        <input type="password" id="albumPassword" placeholder="Password (optional)" autocomplete="new-password">
                        <button type="submit" class="btn btn-primary"><i class="fas fa-plus"></i> Create album</button>
                    </form>
                </section>

                <section class="admin-panel">
                    <div class="admin-panel-head">
                        <div>
                            <h2>Albums</h2>
                            <p class="admin-panel-sub" id="albumAdminSub">Loading…</p>
                        </div>
                    </div>
                    <div id="albumAdminList" class="admin-panel-body">
                        <div class="admin-empty"><i class="fas fa-spinner fa-spin"></i> Loading albums…</div>
                    </div>
                </section>`;

            document.getElementById('albumAdminBack').onclick = () => loadPage('admin');

            document.getElementById('albumCreateForm').onsubmit = async (event) => {
                event.preventDefault();
                const title = document.getElementById('albumTitle').value.trim();
                if (!title) return;
                const result = await adminRequest('/api/admin/albums', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        title,
                        description: document.getElementById('albumDescription').value.trim(),
                        password: document.getElementById('albumPassword').value
                    })
                });
                if (!result.ok || !result.data || !result.data.album) {
                    return showToast((result.data && result.data.error) || 'Unable to create album', 'error');
                }
                showToast('Album created');
                loadPage('manage_album', { id: result.data.album.id });
            };

            const list = document.getElementById('albumAdminList');
            const sub = document.getElementById('albumAdminSub');
            const result = await adminRequest('/api/admin/albums');
            const albums = result.ok && result.data && Array.isArray(result.data.albums) ? result.data.albums : [];

            if (sub) sub.textContent = `${albums.length} album${albums.length === 1 ? '' : 's'}`;
            if (!list) return;
            if (!albums.length) {
                list.innerHTML = `<div class="admin-empty"><i class="fas fa-images"></i> No albums yet.</div>`;
                return;
            }

            list.innerHTML = albums.map(album => `
                <div class="admin-row">
                    ${album.coverUrl
                        ? `<img class="admin-row-thumb" src="${escapeAttr(album.coverUrl)}" alt="" loading="lazy">`
                        : `<div class="admin-row-thumb album-thumb-placeholder"><i class="fas fa-images"></i></div>`}
                    <div class="admin-row-main">
                        <div class="admin-row-title">${escapeHtml(album.title)}</div>
                        <div class="admin-row-meta">
                            <span>${album.photoCount} item${album.photoCount === 1 ? '' : 's'}</span>
                            <span>${album.viewerCount} viewer${album.viewerCount === 1 ? '' : 's'}</span>
                            ${album.locked ? '<span class="admin-badge"><i class="fas fa-lock"></i> Password</span>' : '<span class="admin-badge">Members only</span>'}
                        </div>
                    </div>
                    <div class="admin-row-actions">
                        <button class="btn btn-secondary btn-sm" data-manage-album="${escapeAttr(album.id)}"><i class="fas fa-pen"></i> Manage</button>
                        <button class="btn btn-secondary btn-sm" data-delete-album="${escapeAttr(album.id)}"><i class="fas fa-trash"></i> Delete</button>
                    </div>
                </div>`).join('');

            list.querySelectorAll('[data-manage-album]').forEach(button => {
                button.onclick = () => loadPage('manage_album', { id: button.dataset.manageAlbum });
            });
            list.querySelectorAll('[data-delete-album]').forEach(button => {
                button.onclick = async () => {
                    if (!confirm('Delete this album and all of its photos and videos?')) return;
                    const deleted = await adminRequest(`/api/admin/albums/${encodeURIComponent(button.dataset.deleteAlbum)}`, { method: 'DELETE' });
                    if (!deleted.ok) {
                        return showToast((deleted.data && deleted.data.error) || 'Unable to delete album', 'error');
                    }
                    showToast('Album deleted');
                    loadPage('admin_albums', {}, true);
                };
            });
        },

        manage_album: async ({ id }) => {
            if (!id) return loadPage('admin_albums');
            if (!currentUser) return renderGoogleSignInPrompt('manage_album', { id });
            if (!(await ensureAdminCredential())) return renderGoogleSignInPrompt('manage_album', { id });
            if (!(await refreshAdminStatus())) return renderAdminDenied();

            contentArea.innerHTML = `<div class="album-loading"><i class="fas fa-spinner fa-spin"></i></div>`;
            const [albumResult, viewsResult] = await Promise.all([
                albumFetch(`/api/albums/${encodeURIComponent(id)}`),
                adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/views`)
            ]);

            if (!albumResult.ok || !albumResult.data || !albumResult.data.album) {
                contentArea.innerHTML = `
                    <div class="empty-state">
                        <div class="empty-icon"><i class="fas fa-images"></i></div>
                        <h3>Album not found</h3>
                        <button class="btn btn-secondary" onclick="loadPage('admin_albums')">Back to albums</button>
                    </div>`;
                return;
            }

            const album = albumResult.data.album;
            const photos = Array.isArray(album.photos) ? album.photos : [];
            const viewers = viewsResult.ok && viewsResult.data && Array.isArray(viewsResult.data.viewers)
                ? viewsResult.data.viewers
                : [];
            const coverPhotoId = album.coverPhotoId
                || ((photos.find(photo => !String(photo.contentType || '').startsWith('video/'))) || {}).id
                || null;
            const bannerPhotoId = album.bannerPhotoId || null;
            const manageBannerThumbUrl = album.bannerThumbUrl || '';
            const manageBannerUrl = manageBannerThumbUrl || album.bannerUrl;
            const bannerIsVideo = !manageBannerThumbUrl && String(album.bannerContentType || '').startsWith('video/');

            contentArea.innerHTML = `
                <div class="admin-hero">
                    <div>
                        <h1>${escapeHtml(album.title)}</h1>
                        <p>${photos.length} item${photos.length === 1 ? '' : 's'} · ${viewers.length} viewer${viewers.length === 1 ? '' : 's'}</p>
                    </div>
                    <div class="admin-hero-actions">
                        <button class="btn btn-secondary" id="manageBack"><i class="fas fa-arrow-left"></i> Albums</button>
                        <button class="btn btn-secondary" id="manageView"><i class="fas fa-eye"></i> View album</button>
                    </div>
                </div>

                ${manageBannerUrl ? `
                <div class="album-manage-banner">
                    ${bannerIsVideo
                        ? `<video src="${escapeAttr(manageBannerUrl)}#t=0.1" muted playsinline preload="metadata"></video>`
                        : `<img src="${escapeAttr(manageBannerUrl)}" alt="">`}
                    <div class="album-manage-banner-info">
                        <span class="album-banner-label"><i class="fas fa-panorama"></i> Album banner</span>
                        <span class="admin-panel-sub">${album.bannerSet ? 'Custom banner' : 'Using the album thumbnail'}</span>
                    </div>
                    ${album.bannerSet ? `<button class="btn btn-secondary btn-sm" id="albumClearBanner"><i class="fas fa-rotate-left"></i> Use default</button>` : ''}
                </div>` : ''}

                <div class="admin-grid">
                    <section class="admin-panel">
                        <div class="admin-panel-head">
                            <div>
                                <h2>Details</h2>
                                <p class="admin-panel-sub">Rename it or change the password.</p>
                            </div>
                        </div>
                        <form id="albumEditForm" class="album-edit-form">
                            <label>Title
                                <input type="text" id="albumEditTitle" maxlength="120" value="${escapeAttr(album.title)}" required>
                            </label>
                            <label>Description
                                <textarea id="albumEditDescription" rows="3" maxlength="2000">${escapeHtml(album.description || '')}</textarea>
                            </label>
                            <label>Password
                                <input type="password" id="albumEditPassword" autocomplete="new-password" placeholder="${album.locked ? 'Leave blank to keep the current password' : 'Set a password (optional)'}">
                            </label>
                            <label class="album-check">
                                <input type="checkbox" id="albumRemovePassword" ${album.locked ? '' : 'disabled'}> Remove password
                            </label>
                            <button type="submit" class="btn btn-primary" id="albumEditSubmit"><i class="fas fa-save"></i> Save changes</button>
                        </form>
                    </section>

                    <section class="admin-panel">
                        <div class="admin-panel-head">
                            <div>
                                <h2>Add photos &amp; videos</h2>
                                <p class="admin-panel-sub">JPG, PNG, WebP or GIF up to 20 MB; MP4, M4V, MOV, WebM or OGV up to 2 GB (large videos upload in parts).</p>
                            </div>
                        </div>
                        <div class="album-upload-form">
                            <label class="album-dropzone" id="albumDropzone" for="albumPhotoInput">
                                <i class="fas fa-cloud-arrow-up"></i>
                                <span class="album-dropzone-title">Choose photos or videos</span>
                                <span class="album-dropzone-hint">or drop them here · JPG, PNG, WebP, GIF up to 20 MB · MP4, M4V, MOV, WebM, OGV up to 2 GB</span>
                                <input type="file" id="albumPhotoInput" accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime,video/webm,video/x-m4v,video/ogg" multiple>
                            </label>
                            <div class="album-upload-actions">
                                <button class="btn btn-primary" id="albumUploadBtn" disabled><i class="fas fa-cloud-arrow-up"></i> Upload</button>
                                <button class="btn btn-secondary btn-sm" id="albumUploadClear" hidden>Clear</button>
                            </div>
                        </div>
                        <div class="album-upload-progress" id="albumUploadPanel" role="status" hidden>
                            <div class="album-upload-summary">
                                <div class="album-upload-label-row">
                                    <span id="albumUploadLabel">Ready to upload</span>
                                    <span class="album-upload-percent" id="albumUploadPercent">0%</span>
                                </div>
                                <div class="album-upload-bar" id="albumUploadBarWrap" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Upload progress">
                                    <span class="album-upload-bar-fill" id="albumUploadBar"></span>
                                </div>
                                <span class="album-upload-bytes" id="albumUploadBytes"></span>
                            </div>
                            <ul class="album-upload-list" id="albumUploadList"></ul>
                        </div>
                    </section>
                </div>

                <section class="admin-panel">
                    <div class="admin-panel-head">
                        <div>
                            <h2>Photos &amp; videos</h2>
                            <p class="admin-panel-sub">Pick a photo to use as the album cover.</p>
                        </div>
                    </div>
                    <div class="album-manage-grid" id="albumManageGrid">
                        ${photos.length ? photos.map(photo => {
                            const isVideo = String(photo.contentType || '').startsWith('video/');
                            const previewUrl = photo.thumbUrl || photo.url;
                            const previewIsVideo = isVideo && !photo.thumbUrl;
                            return `
                            <div class="album-manage-item">
                                ${photo.id === coverPhotoId ? '<span class="album-cover-tag"><i class="fas fa-star"></i> Cover</span>' : ''}
                                ${photo.id === bannerPhotoId ? '<span class="album-cover-tag album-banner-tag"><i class="fas fa-panorama"></i> Banner</span>' : ''}
                                ${previewIsVideo
                                    ? `<video data-album-src="${escapeAttr(previewUrl)}" muted playsinline preload="none"></video>`
                                    : `<img data-album-src="${escapeAttr(previewUrl)}" alt="${escapeAttr(photo.name || '')}" loading="lazy" decoding="async">`}
                                <div class="album-manage-actions">
                                    <button class="btn btn-secondary btn-sm" data-banner-photo="${escapeAttr(photo.id)}"><i class="fas fa-panorama"></i> Banner</button>
                                    ${isVideo ? '' : `<button class="btn btn-secondary btn-sm" data-cover-photo="${escapeAttr(photo.id)}"><i class="fas fa-star"></i> Cover</button>`}
                                    <button class="btn btn-secondary btn-sm" data-delete-photo="${escapeAttr(photo.id)}" aria-label="Delete ${isVideo ? 'video' : 'photo'}"><i class="fas fa-trash"></i></button>
                                </div>
                            </div>`;
                        }).join('') : `<div class="admin-empty"><i class="fas fa-images"></i> No photos or videos uploaded yet.</div>`}
                    </div>
                </section>

                <section class="admin-panel">
                    <div class="admin-panel-head">
                        <div>
                            <h2>Viewers</h2>
                            <p class="admin-panel-sub">Who opened this album, most recent first.</p>
                        </div>
                    </div>
                    <div class="admin-panel-body album-viewers">
                        ${viewers.length ? viewers.map(viewer => `
                            <div class="admin-row">
                                <div class="admin-row-main">
                                    <div class="admin-row-title">${escapeHtml(viewer.name || viewer.email)}</div>
                                    <div class="admin-row-meta">
                                        <span>${escapeHtml(viewer.email)}</span>
                                        <span>First ${new Date(viewer.firstViewedAt).toLocaleDateString()}</span>
                                        <span>Last ${new Date(viewer.lastViewedAt).toLocaleString()}</span>
                                        <span>${viewer.viewCount} view${viewer.viewCount === 1 ? '' : 's'}</span>
                                    </div>
                                </div>
                            </div>`).join('') : `<div class="admin-empty"><i class="fas fa-eye-slash"></i> Nobody has viewed this album yet.</div>`}
                    </div>
                </section>`;

            document.getElementById('manageBack').onclick = () => loadPage('admin_albums');
            document.getElementById('manageView').onclick = () => loadPage('view_album', { id });

            document.getElementById('albumEditForm').onsubmit = async (event) => {
                event.preventDefault();
                const payload = {
                    title: document.getElementById('albumEditTitle').value.trim(),
                    description: document.getElementById('albumEditDescription').value.trim()
                };
                const removePassword = document.getElementById('albumRemovePassword').checked;
                const newPassword = document.getElementById('albumEditPassword').value;
                if (removePassword) payload.password = '';
                else if (newPassword) payload.password = newPassword;

                const button = document.getElementById('albumEditSubmit');
                button.disabled = true;
                const result = await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                button.disabled = false;
                if (!result.ok) {
                    return showToast((result.data && result.data.error) || 'Unable to save album', 'error');
                }
                // A password change invalidates the unlock token this browser holds.
                if (payload.password !== undefined) setAlbumToken(id, '');
                showToast('Album saved');
                loadPage('manage_album', { id }, true);
            };

            const albumUploadInput = document.getElementById('albumPhotoInput');
            const albumDropzone = document.getElementById('albumDropzone');
            const albumUploadPanel = document.getElementById('albumUploadPanel');
            const albumUploadList = document.getElementById('albumUploadList');
            const albumUploadButton = document.getElementById('albumUploadBtn');
            const albumUploadClear = document.getElementById('albumUploadClear');
            let queuedAlbumFiles = [];
            let albumUploadTotalBytes = 0;

            const updateOverallProgress = (bytes, label) => {
                const total = albumUploadTotalBytes;
                const percent = total ? Math.max(0, Math.min(100, Math.round((bytes / total) * 100))) : 0;
                const bar = document.getElementById('albumUploadBar');
                const barWrap = document.getElementById('albumUploadBarWrap');
                const percentEl = document.getElementById('albumUploadPercent');
                const labelEl = document.getElementById('albumUploadLabel');
                const bytesEl = document.getElementById('albumUploadBytes');
                if (bar) bar.style.width = `${percent}%`;
                if (percentEl) percentEl.textContent = `${percent}%`;
                if (barWrap) barWrap.setAttribute('aria-valuenow', String(percent));
                if (label && labelEl) labelEl.textContent = label;
                if (bytesEl) bytesEl.textContent = total
                    ? `${formatFileSize(Math.min(bytes, total))} of ${formatFileSize(total)}`
                    : '';
            };

            // Each queued file gets a row with its own bar, percentage and part counter.
            const updateQueueItem = (index, { percent, status, detail, tone = '' } = {}) => {
                const item = albumUploadList && albumUploadList.querySelector(`[data-upload-index="${index}"]`);
                if (!item) return;
                if (percent !== undefined) {
                    const fill = item.querySelector('.album-upload-item-fill');
                    if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
                }
                const statusEl = item.querySelector('.album-upload-item-status');
                const detailEl = item.querySelector('.album-upload-item-detail');
                if (status && statusEl) statusEl.textContent = status;
                if (detail && detailEl) detailEl.textContent = detail;
                item.classList.remove('is-active', 'is-done', 'is-error');
                if (tone) item.classList.add(tone);
            };

            const renderUploadQueue = () => {
                if (!albumUploadInput || !albumUploadPanel) return;
                albumUploadPanel.hidden = queuedAlbumFiles.length === 0;
                albumUploadButton.disabled = queuedAlbumFiles.length === 0;
                if (albumUploadClear) {
                    albumUploadClear.hidden = queuedAlbumFiles.length === 0;
                    albumUploadClear.disabled = false;
                }
                albumUploadTotalBytes = queuedAlbumFiles
                    .filter(file => file.size <= albumFileLimit(file))
                    .reduce((sum, file) => sum + file.size, 0);

                if (!queuedAlbumFiles.length) {
                    albumUploadList.innerHTML = '';
                    updateOverallProgress(0, 'Ready to upload');
                    return;
                }

                albumUploadList.innerHTML = queuedAlbumFiles.map((file, index) => {
                    const video = albumIsVideoFile(file);
                    const tooBig = file.size > albumFileLimit(file);
                    return `
                    <li class="album-upload-item${tooBig ? ' is-error' : ''}" data-upload-index="${index}">
                        <div class="album-upload-item-head">
                            <span class="album-upload-name"><i class="fas ${video ? 'fa-film' : 'fa-image'}"></i>${escapeHtml(file.name)}</span>
                            <span class="album-upload-item-status">${tooBig ? 'Too large' : formatFileSize(file.size)}</span>
                        </div>
                        <div class="album-upload-item-track"><span class="album-upload-item-fill"></span></div>
                        <div class="album-upload-item-detail">${tooBig ? `Over the ${video ? '2 GB' : '20 MB'} limit` : 'Waiting to upload'}</div>
                    </li>`;
                }).join('');
                updateOverallProgress(0, `${queuedAlbumFiles.length} file${queuedAlbumFiles.length === 1 ? '' : 's'} ready`);
            };

            albumUploadInput.addEventListener('change', () => {
                queuedAlbumFiles = Array.from(albumUploadInput.files || []);
                renderUploadQueue();
            });

            if (albumDropzone) {
                ['dragenter', 'dragover'].forEach(type => albumDropzone.addEventListener(type, (event) => {
                    event.preventDefault();
                    albumDropzone.classList.add('is-dragover');
                }));
                ['dragleave', 'drop'].forEach(type => albumDropzone.addEventListener(type, (event) => {
                    event.preventDefault();
                    albumDropzone.classList.remove('is-dragover');
                }));
                albumDropzone.addEventListener('drop', (event) => {
                    const dropped = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
                    if (!dropped.length) return;
                    queuedAlbumFiles = dropped;
                    renderUploadQueue();
                });
            }

            if (albumUploadClear) {
                albumUploadClear.onclick = () => {
                    queuedAlbumFiles = [];
                    albumUploadInput.value = '';
                    renderUploadQueue();
                };
            }

            albumUploadButton.onclick = async () => {
                if (!queuedAlbumFiles.length) return showToast('Choose photos or videos first', 'error');
                const files = queuedAlbumFiles.slice();
                const uploadable = files.filter(file => file.size <= albumFileLimit(file));
                if (!uploadable.length) return showToast('Those files are over the size limit', 'error');

                albumUploadButton.disabled = true;
                if (albumUploadClear) albumUploadClear.disabled = true;
                albumUploadInput.disabled = true;
                albumUploadTotalBytes = uploadable.reduce((sum, file) => sum + file.size, 0);

                let finishedBytes = 0;
                let uploaded = 0;

                updateOverallProgress(0, 'Starting upload');

                for (let i = 0; i < files.length; i += 1) {
                    const file = files[i];
                    if (file.size > albumFileLimit(file)) {
                        updateQueueItem(i, {
                            status: 'Too large',
                            detail: `Over the ${albumIsVideoFile(file) ? '2 GB' : '20 MB'} limit`,
                            tone: 'is-error'
                        });
                        continue;
                    }

                    const startBytes = finishedBytes;
                    let lastBytes = 0;
                    let uploadedPhotoId = null;
                    updateQueueItem(i, { percent: 0, status: '0%', detail: 'Starting…', tone: 'is-active' });
                    updateOverallProgress(startBytes, `Uploading ${i + 1} of ${files.length}: ${file.name}`);

                    const reportBytes = (loaded) => {
                        lastBytes = Math.max(lastBytes, Math.min(loaded, file.size));
                        const percent = Math.round((lastBytes / file.size) * 100);
                        updateQueueItem(i, { percent, status: `${percent}%` });
                        updateOverallProgress(startBytes + lastBytes);
                    };
                    const totalParts = Math.max(1, Math.ceil(file.size / UPLOAD_CHUNK_SIZE));

                    try {
                        // A single request cannot carry more than ~100 MB, so large videos
                        // go up in parts like the shiur uploader does.
                        if (file.size > 20 * 1024 * 1024) {
                            const prepared = await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/uploads`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ name: file.name })
                            });
                            if (!prepared.ok || !prepared.data || !prepared.data.uploadId) {
                                throw new Error((prepared.data && prepared.data.error) || 'Unable to start the upload');
                            }

                            const { r2Key, uploadId } = prepared.data;
                            let parts;
                            try {
                                parts = await uploadMultipartParts({
                                    file,
                                    r2Key,
                                    uploadId,
                                    headers: { 'Content-Type': 'application/octet-stream' },
                                    partUrlFor: (partNumber) => `${MAIN_API_URL}/api/admin/albums/${encodeURIComponent(id)}/uploads/part?key=${encodeURIComponent(r2Key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`,
                                    onProgress: (completedParts, total, detail) => {
                                        if (detail && detail.uploadedBytes !== undefined) reportBytes(detail.uploadedBytes);
                                        updateQueueItem(i, { detail: `Part ${Math.min(completedParts + 1, total)} of ${total}` });
                                    },
                                    onPartProgress: (partNumber, loaded, partSize) => {
                                        updateQueueItem(i, {
                                            detail: `Part ${partNumber} of ${totalParts} · ${Math.round((loaded / partSize) * 100)}%`
                                        });
                                    }
                                });
                            } catch (error) {
                                await abortMultipartUpload({
                                    r2Key,
                                    uploadId,
                                    endpoint: `/api/admin/albums/${encodeURIComponent(id)}/uploads/abort`
                                });
                                throw error;
                            }

                            const completed = await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/uploads/complete`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ key: r2Key, uploadId, parts })
                            });
                            if (!completed.ok) {
                                throw new Error((completed.data && completed.data.error) || 'Unable to finish the upload');
                            }
                            const completedPhoto = completed.data && completed.data.photo;
                            if (completedPhoto && completedPhoto.id) uploadedPhotoId = completedPhoto.id;
                        } else {
                            const send = () => xhrSend({
                                url: `${MAIN_API_URL}/api/admin/albums/${encodeURIComponent(id)}/photos?name=${encodeURIComponent(file.name)}`,
                                method: 'PUT',
                                body: file,
                                headers: {
                                    'Content-Type': file.type || 'application/octet-stream',
                                    ...getAuthHeaders()
                                },
                                onUploadProgress: reportBytes
                            });
                            let response = await send();
                            if (response.status === 401 && await ensureAdminCredential(true)) response = await send();
                            if (!response.ok) {
                                throw new Error((response.data && response.data.error) || `Upload failed (HTTP ${response.status})`);
                            }
                            const createdPhoto = response.data && response.data.photo;
                            if (createdPhoto && createdPhoto.id) uploadedPhotoId = createdPhoto.id;
                        }

                        // Best effort: attach a small preview so the album grid stays fast.
                        if (uploadedPhotoId) {
                            try {
                                const thumbBlob = await createAlbumThumbnail(file);
                                if (thumbBlob) {
                                    await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/photos/${encodeURIComponent(uploadedPhotoId)}/thumbnail`, {
                                        method: 'PUT',
                                        headers: { 'Content-Type': 'image/jpeg' },
                                        body: thumbBlob
                                    });
                                }
                            } catch (error) {
                                console.warn('Unable to upload preview thumbnail:', error);
                            }
                        }
                    } catch (error) {
                        finishedBytes += file.size;
                        updateQueueItem(i, { status: 'Failed', detail: error.message || 'Upload failed', tone: 'is-error' });
                        updateOverallProgress(finishedBytes);
                        continue;
                    }

                    uploaded += 1;
                    finishedBytes += file.size;
                    updateQueueItem(i, { percent: 100, status: 'Uploaded', detail: formatFileSize(file.size), tone: 'is-done' });
                    updateOverallProgress(finishedBytes);
                }

                albumUploadButton.disabled = false;
                if (albumUploadClear) albumUploadClear.disabled = false;
                albumUploadInput.disabled = false;
                albumUploadInput.value = '';

                if (uploaded) {
                    updateOverallProgress(albumUploadTotalBytes, `Uploaded ${uploaded} of ${files.length}`);
                    queuedAlbumFiles = [];
                    showToast(`Uploaded ${uploaded} item${uploaded === 1 ? '' : 's'}`);
                    loadPage('manage_album', { id }, true);
                } else {
                    updateOverallProgress(0, 'Nothing was uploaded');
                }
            };

            document.querySelectorAll('[data-cover-photo]').forEach(button => {
                button.onclick = async () => {
                    const result = await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/cover`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ photoId: button.dataset.coverPhoto })
                    });
                    if (!result.ok) {
                        return showToast((result.data && result.data.error) || 'Unable to set the cover', 'error');
                    }
                    showToast('Cover updated');
                    loadPage('manage_album', { id }, true);
                };
            });

            document.querySelectorAll('[data-banner-photo]').forEach(button => {
                button.onclick = async () => {
                    const result = await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/banner`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ photoId: button.dataset.bannerPhoto })
                    });
                    if (!result.ok) {
                        return showToast((result.data && result.data.error) || 'Unable to set the banner', 'error');
                    }
                    showToast('Album banner updated');
                    loadPage('manage_album', { id }, true);
                };
            });

            const clearBannerButton = document.getElementById('albumClearBanner');
            if (clearBannerButton) {
                clearBannerButton.onclick = async () => {
                    const result = await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/banner`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ photoId: '' })
                    });
                    if (!result.ok) {
                        return showToast((result.data && result.data.error) || 'Unable to reset the banner', 'error');
                    }
                    showToast('Banner reset to the album thumbnail');
                    loadPage('manage_album', { id }, true);
                };
            }

            document.querySelectorAll('[data-delete-photo]').forEach(button => {
                button.onclick = async () => {
                    if (!confirm('Delete this item?')) return;
                    const result = await adminRequest(`/api/admin/albums/${encodeURIComponent(id)}/photos/${encodeURIComponent(button.dataset.deletePhoto)}`, { method: 'DELETE' });
                    if (!result.ok) {
                        return showToast((result.data && result.data.error) || 'Unable to delete the item', 'error');
                    }
                    showToast('Item deleted');
                    loadPage('manage_album', { id }, true);
                };
            });

            setupAlbumMediaLoading(document.getElementById('albumManageGrid'));
        },

        community: async () => {
            const canModerate = isAdminUser();

            contentArea.innerHTML = `
        <div class="feed-container">
            <div class="feed-header">
                <div>
                    <h1>Community Feed</h1>
                    <p class="feed-subtitle">Official announcements and updates from the Hasmo Beis team</p>
                </div>
                <button class="btn btn-secondary feed-refresh-btn" onclick="loadPage('community')"><i class="fas fa-sync"></i> Refresh</button>
            </div>

            ${canModerate ? `
            <div class="post-composer">
                <div class="composer-header">
                    <img src="${escapeAttr(currentUser.picture)}" class="composer-avatar">
                    <span class="composer-label">Posting as admin</span>
                </div>
                <textarea id="postInput" class="composer-textarea" placeholder="Write an official announcement..." rows="3"></textarea>
                <div class="composer-footer">
                    <span class="composer-hint"><i class="fas fa-info-circle"></i> Visible to all community members</span>
                    <button id="postSubmitBtn" class="btn btn-primary"><i class="fas fa-paper-plane"></i> Post</button>
                </div>
            </div>
            ` : `
            <div class="feed-notice">
                <div class="feed-notice-icon"><i class="fas fa-bullhorn"></i></div>
                <div>
                    <strong>Official Announcements</strong>
                    <span>Updates and news from the Hasmo Beis team</span>
                </div>
            </div>
            `}

            <div id="postsList" class="posts-grid">
                <div class="skeleton-post"></div>
                <div class="skeleton-post"></div>
            </div>
        </div>
    `;

            if (canModerate) {
                document.getElementById('postSubmitBtn').onclick = async () => {
                    const txt = document.getElementById('postInput').value.trim();
                    if (!txt) return;

                    const btn = document.getElementById('postSubmitBtn');
                    btn.disabled = true;
                    btn.textContent = "Posting...";

                    const result = await workerFetch(COMMUNITY_API_URL, '/api/posts', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
                        body: JSON.stringify({ content: txt })
                    });

                    if (!result) {
                        showToast('Could not post. Please sign in again.', 'error');
                        btn.disabled = false;
                        btn.textContent = 'Post';
                        return;
                    }
                    loadPage('community');
                };
            }

            const fetchedPosts = await workerFetch(COMMUNITY_API_URL, '/api/posts');
            // Always show the newest announcement first (newest id breaks ties within the same second).
            const posts = Array.isArray(fetchedPosts)
                ? fetchedPosts.slice().sort((a, b) =>
                    (Number(b.created_at) || 0) - (Number(a.created_at) || 0) ||
                    (Number(b.id) || 0) - (Number(a.id) || 0))
                : fetchedPosts;
            const list = document.getElementById('postsList');

            if (posts && posts.length > 0) {
                localStorage.setItem('lastSeenPostId', posts[0].id.toString());
                document.getElementById('community-badge').style.display = 'none';
                document.getElementById('community-badge-mobile').style.display = 'none';
            }

            if (!posts || !posts.length) {
                list.innerHTML = renderEmptyState("No announcements yet.");
                return;
            }

            list.innerHTML = posts.map(p => `
        <div class="post-card">
            <div class="post-header">
                <img src="${escapeAttr(p.avatar_url)}" class="post-avatar">
                <div class="post-meta">
                    <span class="post-author">${escapeHtml(p.display_name)} <i class="fas fa-check-circle" style="color:var(--color-accent); font-size:0.75rem; margin-left:4px;" title="Verified Admin"></i></span>
                    <span class="post-time">${timeAgo(new Date(p.created_at * 1000))}</span>
                </div>
                ${canModerate ? `
                    <button class="post-delete-btn" data-delete-post="${escapeAttr(p.id)}" title="Delete post"><i class="fas fa-trash-alt"></i></button>
                ` : ''}
            </div>
            <div class="post-content">${escapeHtml(p.content)}</div>
        </div>
    `).join('');

            const deletePost = async (id) => {
                if (confirm('Delete post?')) {
                    const result = await workerFetch(COMMUNITY_API_URL, `/api/posts/${encodeURIComponent(id)}`, {
                        method: 'DELETE',
                        headers: getAuthHeaders()
                    });
                    if (!result) showToast('Could not delete the post. Please sign in again.', 'error');
                    loadPage('community');
                }
            };

            list.querySelectorAll('[data-delete-post]').forEach(btn => {
                btn.onclick = () => deletePost(btn.dataset.deletePost);
            });
        },

        speakers: async () => {
            const data = await getAllShiurim();
            const rabbisMap = new Map();

            data.forEach(s => {
                if (!s.rabbi) return;
                // Normalize key for grouping (e.g., "rabbi hartman" and "rabbi_hartman" group together)
                const normalized = s.rabbi.toLowerCase().replace(/_/g, ' ');
                if (!rabbisMap.has(normalized) && normalized !== 'time4mishna') {
                    rabbisMap.set(normalized, {
                        id: s.rabbi, // Keep original ID for the link
                        name: formatRabbiName(s.rabbi),
                        icon: normalized === 'guests' ? 'fa-users' : 'fa-user-tie'
                    });
                }
            });

            const speakers = Array.from(rabbisMap.values());
            speakers.sort((a, b) => {
                if (a.id.toLowerCase() === 'guests') return 1;
                if (b.id.toLowerCase() === 'guests') return -1;
                return a.name.localeCompare(b.name);
            });

            contentArea.innerHTML = `<h1 style="margin-bottom:30px;">Speakers</h1><div style="display:grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap:24px;" id="speakerGrid"></div>`;

            const grid = document.getElementById('speakerGrid');
            speakers.forEach(s => {
                const el = document.createElement('a');
                el.href = '#';
                el.className = 'video-card';
                el.style.alignItems = 'center';
                el.style.padding = '40px';
                el.style.textAlign = 'center';
                el.setAttribute('data-rabbi', s.id);
                el.innerHTML = `
            <div style="width:80px; height:80px; background:var(--bg-surface-hover); border-radius:50%; display:flex; align-items:center; justify-content:center; margin-bottom:16px; font-size:2rem; color:var(--text-muted);">
                <i class="fas ${s.icon}"></i>
            </div>
            <h3 style="margin:0;">${escapeHtml(s.name)}</h3>
        `;
                el.onclick = (e) => { e.preventDefault(); loadPage('speaker', { rabbi: s.id }); };
                grid.appendChild(el);
            });
        },

        time4mishna: async () => {
            const data = await getAllShiurim();
            const filtered = data.filter(s => s.rabbi && s.rabbi.toLowerCase() === 'time4mishna');

            // Check if user is authorized to upload
            const canUpload = isAdminUser();

            contentArea.innerHTML = `
                 <div class="flex-between" style="margin-bottom: 30px;">
                     <div>
                         <h1>Time4Mishna</h1>
                         <p>${filtered.length} Shiurim available</p>
                     </div>
                     ${canUpload ? `<button class="btn btn-primary" onclick="loadPage('upload_time4mishna')">
                        <i class="fas fa-upload"></i> Upload Mishna
                     </button>` : ''}
                 </div>
                 <div class="grid-videos"></div>
             `;
            renderVideoGrid(filtered, contentArea.querySelector('.grid-videos'));
        },

        speaker: async (params) => {
            const data = await getAllShiurim();
            const normalizedParam = params.rabbi.toLowerCase().replace(/_/g, ' ');
            const filtered = data.filter(s => s.rabbi && s.rabbi.toLowerCase().replace(/_/g, ' ') === normalizedParam);
            contentArea.innerHTML = `
        <div style="margin-bottom: 30px;">
            <h1>${escapeHtml(formatRabbiName(params.rabbi))}</h1>
            <p>${filtered.length} Shiurim available</p>
        </div>
        <div class="grid-videos"></div>
    `;
            renderVideoGrid(filtered, contentArea.querySelector('.grid-videos'));
        },

        view_shiur: async (params) => {
            // Reuse metadata already loaded by Up Next; fetch only when opened elsewhere.
            const shiur = params.preloadedShiur || await fetchMain(`/api/shiurim/id/${params.id}`);

            if (!shiur) {
                contentArea.innerHTML = renderEmptyState("Shiur unavailable.");
                return;
            }

            // Sync fresh data back to global cache
            const idx = allShiurimCache.findIndex(s => s.id === shiur.id);
            if (idx !== -1) allShiurimCache[idx] = shiur;
            else allShiurimCache.push(shiur);

            // 3. Render Player & Skeleton for 'Related'
            contentArea.innerHTML = `
        <div class="view-shiur-grid">
            <div class="main-video-column">
                <div class="flex-between" style="margin-bottom:20px;">
                    <button class="btn btn-secondary" onclick="window.history.back()">
                        <i class="fas fa-arrow-left"></i> Back
                    </button>
                    <div style="display:flex; gap:12px;">
                        <button class="btn btn-secondary" id="shareBtn" title="Share">
                            <i class="fas fa-share"></i> Share
                        </button>
                        ${!(shiur.rabbi && shiur.rabbi.toLowerCase() === 'time4mishna') ? `<button class="btn btn-secondary" id="cinemaToggle" title="Cinema Mode">
                            <i class="fas fa-expand"></i>
                        </button>` : ''}
                    </div>
                </div>

                <div class="video-container" id="player-container">
                    <div class="skeleton" style="width:100%; height:100%; position:absolute; top:0; left:0; z-index:0;"></div>
                    ${shiur.rabbi && shiur.rabbi.toLowerCase() === 'time4mishna'
                    ? `<div class="audio-player-card" id="audioCard" style="cursor:pointer; position:relative; z-index:1;" onclick="const a=document.getElementById('player-video'); a.paused ? a.play() : a.pause();">
                                <div class="audio-player-art">
                                    <i class="fas fa-headphones" id="audioPlayIcon"></i>
                                </div>
                                <div class="audio-player-info">
                                    <div class="audio-player-title">${escapeHtml(shiur.title)}</div>
                                    <div class="audio-player-rabbi">Time4Mishna</div>
                                </div>
                                <audio id="player-video" controls autoplay playsinline preload="auto" style="width:100%; margin-top:16px;"></audio>
                           </div>`
                    : `<div style="position:relative; z-index:1; width:100%; height:100%;">
                        <video id="player-video" controls playsinline preload="metadata" poster="${escapeAttr(shiur.thumbnailDataUrl || shiur.thumbnailUrl || '')}" style="width:100%; height:100%;"></video>
                        <button id="videoPlayButton" class="btn btn-primary" style="position:absolute; left:50%; top:50%; transform:translate(-50%, -50%); display:none;">
                            <i class="fas fa-play"></i> Play
                        </button>
                    </div>`
                }
                </div>

                <div class="video-details" id="vDetails">
                    <h1 class="video-title">${escapeHtml(shiur.title)}</h1>

                    <div class="video-meta-row">
                        <span class="rabbi-badge" style="position:static; margin:0;">
                            <span class="rabbi-dot"></span>${formatRabbiName(shiur.rabbi)}
                        </span>
                        <span style="color:var(--text-muted); font-size:0.95rem;">${new Date(shiur.date).toLocaleDateString()}</span>
                        <span id="views-count" style="color:var(--text-muted); font-size:0.95rem; margin-left:auto; display:none;">
                            <i class="fas fa-eye"></i> <span id="views-num">0</span>
                        </span>
                        <button id="likeBtn" class="btn btn-secondary" style="margin-left:12px;">
                            <i class="far fa-thumbs-up"></i> <span id="likes-count" style="margin-left:6px;">0</span>
                        </button>
                    </div>

                    <div class="video-description">${shiur.description ? escapeHtml(shiur.description).replace(/\n/g, '<br>') : 'No description provided.'}</div>

                    <div style="margin-top:24px; display:flex; flex-wrap:wrap; gap:8px;">
                        ${shiur.tags ? shiur.tags.map(t => `<span class="tag-badge">${escapeHtml(t)}</span>`).join('') : ''}
                    </div>

                    <div class="player-extra-controls" style="margin-top:30px; padding-top:20px; border-top:1px solid var(--border-light); display:flex; align-items:center; gap:12px;">
                        <span style="font-size:0.9rem; font-weight:600; color:var(--text-muted);">Playback Speed:</span>
                        <div class="speed-badge active" data-speed="1">1x</div>
                        <div class="speed-badge" data-speed="1.25">1.25x</div>
                        <div class="speed-badge" data-speed="1.5">1.5x</div>
                        <div class="speed-badge" data-speed="2">2x</div>
                    </div>
                </div>

                <div class="video-comments-area" id="vComments">
                    <h2 style="font-size:1.4rem; margin-bottom:24px; font-weight:700;">Comments</h2>

                    ${currentUser ? `
                    <div class="comment-composer">
                        <div style="display:flex; gap:16px;">
                            <img src="${escapeAttr(currentUser.picture)}" class="comment-avatar">
                            <div style="flex:1;">
                                <textarea id="commentInput" placeholder="Add a comment..." rows="2"></textarea>
                                <div style="text-align:right; margin-top:12px;">
                                    <button id="commentSubmitBtn" class="btn btn-primary">Post Comment</button>
                                </div>
                            </div>
                        </div>
                    </div>
                    ` : `
                    <div style="padding:30px; text-align:center; color:var(--text-muted); background:var(--bg-surface-hover); border-radius:var(--radius-lg); margin-bottom:30px;">
                        <p style="margin-bottom:12px;">Sign in to join the conversation.</p>
                        <button class="btn btn-primary js-google-sign-in">Sign In</button>
                    </div>
                    `}

                    <div id="commentsList">
                        <div class="skeleton" style="height:80px; margin-bottom:16px;"></div>
                        <div class="skeleton" style="height:80px; margin-bottom:16px;"></div>
                    </div>
                </div>
            </div>

            <aside class="related-column">
                <h3>Up Next</h3>
                <div id="relatedList" class="related-shiurim-container">
                    <div class="skeleton" style="height:100px;"></div>
                    <div class="skeleton" style="height:100px;"></div>
                    <div class="skeleton" style="height:100px;"></div>
                </div>
            </aside>
        </div>
    `;

            // --- Enhanced Video Player Logic ---
            const vid = document.getElementById('player-video');

            if (vid) {
                // 1. Attach error handler first
                vid.onerror = () => {
                    const error = vid.error;
                    console.error("Playback error details:", error);
                    let errorMsg = "Error loading audio/video source.";
                    if (error) {
                        if (error.code === 1) errorMsg = "Playback aborted.";
                        if (error.code === 2) errorMsg = "Network error.";
                        if (error.code === 3) errorMsg = "Decoding error.";
                        if (error.code === 4) errorMsg = "Resource not supported or found.";
                    }

                    showToast(errorMsg, "error");
                    document.getElementById('player-container').innerHTML = `
                        <div class="empty-state">
                            <i class="fas fa-exclamation-triangle" style="font-size:3rem; color:var(--color-danger); margin-bottom:16px;"></i>
                            <h3>Playback Error</h3>
                            <p>We couldn't load this shiur. Please try again later.</p>
                            <button class="btn btn-primary" onclick="window.location.reload()">Retry</button>
                        </div>
                    `;
                };

                // Load metadata first, then start playback when the browser has enough data.
                const playbackUrl = typeof shiur.playbackUrl === 'string' ? shiur.playbackUrl.trim() : '';
                if (!playbackUrl) {
                    showToast('This shiur has no playable media source.', 'error');
                    document.getElementById('player-container').innerHTML = `
                        <div class="empty-state">
                            <i class="fas fa-exclamation-triangle" style="font-size:3rem; color:var(--color-danger); margin-bottom:16px;"></i>
                            <h3>Playback Unavailable</h3>
                            <p>This shiur is missing a playable media source.</p>
                        </div>
                    `;
                    return;
                }
                vid.preload = 'metadata';
                vid.src = playbackUrl;
                vid.load();

                const playButton = document.getElementById('videoPlayButton');
                const tryPlay = () => {
                    vid.play().then(() => {
                        if (playButton) playButton.style.display = 'none';
                    }).catch(() => {
                        // Browsers may block autoplay after async navigation; expose an explicit control.
                        if (playButton) playButton.style.display = 'block';
                    });
                };
                vid.addEventListener('canplay', tryPlay, { once: true });
                if (playButton) playButton.onclick = tryPlay;
            }

            if (!vid) return;
            vid.onloadedmetadata = () => {
                localStorage.setItem(`vid_duration_${params.id}`, vid.duration);
                // Resume playback, unless a shared start time was requested.
                const savedTime = parseFloat(localStorage.getItem(`vid_progress_${params.id}`));
                if (hasStartTime) vid.currentTime = startTime;
                else if (Number.isFinite(savedTime) && savedTime > 0) vid.currentTime = savedTime;
            };

            vid.addEventListener('timeupdate', () => {
                localStorage.setItem(`vid_progress_${params.id}`, vid.currentTime);
            });

            // 1b. Playback Speed
            const speedBtns = document.querySelectorAll('.speed-badge');
            speedBtns.forEach(btn => {
                btn.onclick = () => {
                    speedBtns.forEach(b => b.classList.remove('active'));
                    btn.classList.add('active');
                    vid.playbackRate = parseFloat(btn.dataset.speed);
                };
            });

            // 2. Share
            document.getElementById('shareBtn').onclick = () => {
                const url = window.location.href;
                const shareModal = document.createElement('div');
                shareModal.className = 'share-modal-overlay';
                shareModal.innerHTML = `
                    <div class="share-modal">
                        <h3 style="margin-top:0;">Share Shiur</h3>
                        <p style="font-size:0.9rem; color:var(--text-muted);">Copy link to share this Torah.</p>
                        <input type="text" value="${escapeAttr(url)}" readonly style="margin-bottom:12px;">
                        <div style="display:flex; align-items:center; gap:8px; margin-bottom:20px;">
                            <input type="checkbox" id="shareAtTime" style="width:auto;">
                            <label for="shareAtTime" style="font-size:0.85rem;">Start at ${Math.floor(vid.currentTime)}s</label>
                        </div>
                        <div style="display:flex; justify-content:flex-end; gap:12px;">
                            <button class="btn btn-secondary" onclick="this.closest('.share-modal-overlay').remove()">Cancel</button>
                            <button class="btn btn-primary" id="copyShareLink">Copy Link</button>
                        </div>
                    </div>
                `;
                document.body.appendChild(shareModal);

                document.getElementById('copyShareLink').onclick = () => {
                    let finalUrl = url;
                    if (document.getElementById('shareAtTime').checked) {
                        const connector = finalUrl.includes('?') ? '&' : '?';
                        finalUrl += `${connector}t=${Math.floor(vid.currentTime)}`;
                    }
                    navigator.clipboard.writeText(finalUrl);
                    showToast('Link copied to clipboard');
                    shareModal.remove();
                };
            };

            // Check for timestamp in URL
            const urlParams = new URLSearchParams(window.location.search);
            const startTime = parseFloat(urlParams.get('t'));
            const hasStartTime = Number.isFinite(startTime) && startTime > 0;
            if (hasStartTime) vid.currentTime = startTime;

            // 3. Cinema Mode
            const cinemaBtn = document.getElementById('cinemaToggle');
            if (cinemaBtn) {
                cinemaBtn.onclick = () => {
                    document.body.classList.toggle('cinema-mode');
                    const isCinema = document.body.classList.contains('cinema-mode');
                    cinemaBtn.innerHTML = isCinema ? '<i class="fas fa-compress"></i>' : '<i class="fas fa-expand"></i>';
                };
            }

            // --- Background Data Loading (Non-blocking) ---

            // 4. Related & Up Next
            const loadRelated = async () => {
                const allData = await getAllShiurim();
                const related = allData
                    .filter(s => s.id !== params.id)
                    .sort((a, b) => Number(b.rabbi === shiur.rabbi) - Number(a.rabbi === shiur.rabbi))
                    .slice(0, 10);

                const rList = document.getElementById('relatedList');
                if (rList) {
                    rList.innerHTML = related.map(r => `
                    <a href="#" class="related-card" data-related-id="${escapeAttr(r.id)}">
                        <img data-src="${escapeAttr(r.thumbnailDataUrl || r.thumbnailUrl)}" class="related-thumb" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 9' fill='%23f3f4f6'%3E%3C/svg%3E">
                        <div class="related-info">
                            <h4>${escapeHtml(r.title)}</h4>
                            <span>${escapeHtml(formatRabbiName(r.rabbi))}</span>
                        </div>
                    </a>
                `).join('');
                    rList.querySelectorAll('img[data-src]').forEach(img => imageObserver.observe(img));
                    rList.querySelectorAll('[data-related-id]').forEach(card => {
                        card.onclick = event => {
                            event.preventDefault();
                            const related = allData.find(item => item.id === card.dataset.relatedId);
                            if (related) loadPage('view_shiur', { id: related.id, preloadedShiur: related });
                        };
                    });
                }
            };
            loadRelated();

            // 5. Shortcuts
            const handleShortcuts = (e) => {
                if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
                switch (e.key.toLowerCase()) {
                    case ' ': case 'k': e.preventDefault(); vid.paused ? vid.play() : vid.pause(); break;
                    case 'arrowright': case 'l': vid.currentTime += 5; break;
                    case 'arrowleft': case 'j': vid.currentTime -= 5; break;
                    case 'f': if (document.fullscreenElement) document.exitFullscreen(); else vid.requestFullscreen(); break;
                }
            };
            activeShortcutHandler = handleShortcuts;
            document.addEventListener('keydown', handleShortcuts);

            // 6. Views
            const loadViews = async () => {
                const getViews = async () => workerFetch(VIDEO_API_URL, `/api/views/${encodeURIComponent(params.id)}`);
                const viewRes = await getViews();
                if (viewRes && viewRes.count !== undefined) {
                    const el = document.getElementById('views-count');
                    if (el) el.style.display = 'inline-block';
                    const numEl = document.getElementById('views-num');
                    if (numEl) numEl.textContent = viewRes.count;
                }
            };
            loadViews();

            vid.addEventListener('play', () => {
                const icon = document.getElementById('audioPlayIcon');
                if (icon) icon.className = 'fas fa-pause';

                workerFetch(VIDEO_API_URL, '/api/views/increment', {
                    method: 'POST',
                    body: JSON.stringify({ id: params.id }),
                    headers: { 'Content-Type': 'application/json' }
                });
            }, { once: true });

            vid.addEventListener('pause', () => {
                const icon = document.getElementById('audioPlayIcon');
                if (icon) icon.className = 'fas fa-headphones';
            });

            vid.addEventListener('playing', () => {
                const icon = document.getElementById('audioPlayIcon');
                if (icon) icon.className = 'fas fa-pause';
            });

            // 7. Likes
            const loadLikes = async () => {
                const getLikes = async () => workerFetch(VIDEO_API_URL, `/api/likes/${encodeURIComponent(params.id)}`);
                const toggleLike = async () => {
                    if (!currentUser) return showToast('Please sign in', 'error');
                    await workerFetch(VIDEO_API_URL, `/api/likes/${encodeURIComponent(params.id)}`, {
                        method: 'POST',
                                                    headers: getAuthHeaders()
                    });
                };

                const refreshLikes = async () => {
                    const likeData = await getLikes();
                    if (likeData) {
                        const btn = document.getElementById('likeBtn');
                        const cnt = document.getElementById('likes-count');
                        if (cnt) cnt.textContent = likeData.count;
                        if (btn) {
                            if (likeData.userLiked) {
                                btn.style.color = 'var(--color-accent)';
                                btn.querySelector('i').className = 'fas fa-thumbs-up';
                            } else {
                                btn.style.color = 'inherit';
                                btn.querySelector('i').className = 'far fa-thumbs-up';
                            }
                        }
                    }
                };

                const likeBtn = document.getElementById('likeBtn');
                if (likeBtn) {
                    likeBtn.onclick = async function () {
                        await toggleLike();
                        refreshLikes();
                    };
                }
                refreshLikes();
            };
            loadLikes();

            // 8. Comments
            const loadComments = async () => {
                const getComments = async () => workerFetch(VIDEO_API_URL, `/api/comments/${encodeURIComponent(params.id)}`);

                const refreshComments = async () => {
                    const res = await getComments();
                    const list = document.getElementById('commentsList');
                    if (!list) return;
                    list.innerHTML = '';

                    if (!res || !res.comments || res.comments.length === 0) {
                        list.innerHTML = `<p style="color:var(--text-muted); font-size:0.9rem;">No comments yet.</p>`;
                        return;
                    }

                    list.innerHTML = res.comments.map(c => `
                <div class="comment-item" style="padding:16px;">
                    <div class="comment-header" style="margin-bottom:8px;">
                        <div style="font-weight:700; font-size:0.9rem; color:var(--text-main);">${escapeHtml(c.displayName || c.email)}</div>
                        <div style="font-size:0.75rem; color:var(--text-muted);">${new Date(c.createdAt).toLocaleDateString()}</div>
                    </div>
                    <div class="comment-text" style="font-size:0.95rem;">${escapeHtml(c.text)}</div>
                    ${isAdminUser() ? `
                        <button data-delete-comment="${escapeAttr(c.id)}" style="background:none; border:none; color:red; font-size:0.75rem; cursor:pointer; margin-top:8px;">Delete</button>
                    ` : ''}
                </div>
            `).join('');

                    list.querySelectorAll('[data-delete-comment]').forEach(btn => {
                        btn.onclick = () => window.deleteComment(btn.dataset.deleteComment);
                    });
                };

                if (currentUser) {
                    const submitBtn = document.getElementById('commentSubmitBtn');
                    if (submitBtn) {
                        submitBtn.onclick = async () => {
                            const inp = document.getElementById('commentInput');
                            const txt = inp.value.trim();
                            if (!txt) return;

                            await workerFetch(VIDEO_API_URL, `/api/comments/${encodeURIComponent(params.id)}`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
                                body: JSON.stringify({ text: txt })
                            });

                            inp.value = '';
                            refreshComments();
                        };
                    }
                }

                window.deleteComment = async (cid) => {
                    if (confirm('Delete comment?')) {
                        await workerFetch(VIDEO_API_URL, `/api/comments/${encodeURIComponent(params.id)}/${cid}`, {
                            method: 'DELETE',
                            headers: getAuthHeaders()
                        });
                        refreshComments();
                    }
                };

                refreshComments();
            };
            loadComments();
        },

        admin: async () => {
            if (!currentUser) return renderGoogleSignInPrompt('admin');
            if (!(await ensureAdminCredential())) return renderGoogleSignInPrompt('admin');
            // Start the panels alongside the admin check so the slowest one (the upload
            // log) is not queued behind it. The server re-checks admin access on each
            // request, and the denied screen below is the single verdict.
            const dashboardData = Promise.all([
                fetchAdmin('/api/admin/shiurim', { silent: true }),
                fetchAdmin('/api/admin/upload-logs?limit=200', { silent: true }),
                fetchAdmin('/api/admin/admins', { silent: true })
            ]);

            if (!(await refreshAdminStatus())) return renderAdminDenied();

            const statCard = (icon, label, statKey) => `
                <div class="admin-stat">
                    <div class="admin-stat-icon"><i class="fas ${icon}"></i></div>
                    <div>
                        <div class="admin-stat-value" data-stat="${statKey}">–</div>
                        <div class="admin-stat-label">${label}</div>
                    </div>
                </div>`;

            const loadingRow = (label) => `<div class="admin-empty"><i class="fas fa-spinner fa-spin"></i> Loading ${label}…</div>`;

            // Paint the shell first, then fill it in. Waiting for the library, team and
            // upload log before drawing anything made the page look frozen.
            contentArea.innerHTML = `
        <div class="admin-hero">
            <div>
                <h1>Admin Dashboard</h1>
                <p>Manage the library, your team and uploads from one place.</p>
            </div>
            <div class="admin-hero-actions">
                <button class="btn btn-secondary" onclick="loadPage('admin_albums')"><i class="fas fa-folder-open"></i> Albums</button>
                <button class="btn btn-secondary" id="refreshThumbnailsBtn"><i class="fas fa-images"></i> Refresh Thumbnails</button>
                <button class="btn btn-primary" onclick="loadPage('upload')"><i class="fas fa-upload"></i> Upload Shiur</button>
            </div>
        </div>

        <div class="admin-stats">
            ${statCard('fa-photo-film', 'Shiurim', 'shiurim')}
            ${statCard('fa-user-tie', 'Speakers', 'speakers')}
            ${statCard('fa-cloud-arrow-up', 'Uploads logged', 'logs')}
            ${statCard('fa-user-shield', 'Admins', 'admins')}
        </div>

        <div id="thumbnailRefreshStatus" class="admin-refresh-status" style="display:none;"></div>

        <div class="admin-grid">
            <section class="admin-panel">
                <div class="admin-panel-head">
                    <div>
                        <h2>Library</h2>
                        <p class="admin-panel-sub" id="adminLibrarySub">Loading library…</p>
                    </div>
                    <input type="search" id="adminLibrarySearch" class="admin-search" placeholder="Search title, speaker or file..." aria-label="Search shiurim">
                </div>
                <div id="adminLibraryList" class="admin-panel-body">${loadingRow('shiurim')}</div>
            </section>

            <section class="admin-panel">
                <div class="admin-panel-head">
                    <div>
                        <h2>Admin team</h2>
                        <p class="admin-panel-sub">Appoint an admin by their Google email.</p>
                    </div>
                </div>
                <form id="adminAddForm" class="admin-inline-form">
                    <input type="email" id="adminEmailInput" placeholder="name@example.com" aria-label="Admin email" required>
                    <button type="submit" class="btn btn-primary"><i class="fas fa-user-plus"></i> Appoint</button>
                </form>
                <div id="adminTeamList" class="admin-panel-body">${loadingRow('admins')}</div>
            </section>
        </div>

        <section class="admin-panel">
            <div class="admin-panel-head">
                <div>
                    <h2>Recent uploads</h2>
                    <p class="admin-panel-sub">The latest upload activity across the library.</p>
                </div>
            </div>
            <div id="adminLogList" class="admin-panel-body">${loadingRow('uploads')}</div>
        </section>
    `;

            const [shiurimData, logsData, adminsData] = await dashboardData;

            const shiurim = Array.isArray(shiurimData) ? shiurimData : [];
            const logs = Array.isArray(logsData) ? logsData : [];
            const admins = adminsData && Array.isArray(adminsData.admins) ? adminsData.admins : [];

            // Most recent upload per file, so library rows can show provenance.
            const uploaderMap = {};
            logs.forEach(log => {
                if (log.filename && !uploaderMap[log.filename]) uploaderMap[log.filename] = log;
            });

            const speakers = new Set(shiurim
                .map(s => (s.rabbi || '').toLowerCase().replace(/_/g, ' '))
                .filter(Boolean));
            const orderedLogs = logs.slice().sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            const editedCount = shiurim.filter(s => s.edited).length;
            const tagsOf = (shiur) => Array.isArray(shiur.tags) ? shiur.tags : [];

            const statValues = { shiurim: shiurim.length, speakers: speakers.size, logs: logs.length, admins: admins.length };
            contentArea.querySelectorAll('[data-stat]').forEach(el => {
                el.textContent = statValues[el.dataset.stat] ?? 0;
            });
            const librarySub = document.getElementById('adminLibrarySub');
            if (librarySub) librarySub.textContent = `${shiurim.length} shiurim${editedCount ? ` · ${editedCount} edited` : ''}`;

            const forgetShiurCache = () => {
                sessionStorage.removeItem('allShiurim');
                allShiurimCache = [];
            };

            const libraryRow = (s) => {
                const uploader = uploaderMap[s.id];
                const thumb = s.thumbnailDataUrl || s.thumbnailUrl || '';
                return `
                <div class="admin-row" data-shiur-row="${escapeAttr(s.id)}">
                    <img class="admin-row-thumb" src="${escapeAttr(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden';">
                    <div class="admin-row-main">
                        <div class="admin-row-title">${escapeHtml(s.title || 'Untitled')}</div>
                        <div class="admin-row-meta">
                            <span>${escapeHtml(formatRabbiName(s.rabbi))}</span>
                            <span>${s.date ? escapeHtml(new Date(s.date).toLocaleDateString()) : 'No date'}</span>
                            ${s.edited ? '<span class="admin-badge admin-badge-edit">Edited</span>' : ''}
                            ${uploader ? `<span>Uploaded by ${escapeHtml(uploader.name || uploader.email || 'unknown')}</span>` : ''}
                        </div>
                    </div>
                    <div class="admin-row-actions">
                        <button class="btn btn-secondary admin-action-btn" data-edit="${escapeAttr(s.id)}"><i class="fas fa-pen"></i> Edit</button>
                        <button class="btn btn-secondary admin-action-btn admin-danger" data-del="${escapeAttr(s.id)}" title="Delete shiur"><i class="fas fa-trash-alt"></i></button>
                    </div>
                </div>`;
            };

            const libraryList = document.getElementById('adminLibraryList');
            const teamList = document.getElementById('adminTeamList');
            const logList = document.getElementById('adminLogList');

            const renderLibrary = (query = '') => {
                const q = query.trim().toLowerCase();
                const filtered = shiurim.filter(s => !q || [s.title, s.rabbi, s.id]
                    .filter(Boolean)
                    .some(value => String(value).toLowerCase().includes(q)));
                const visible = filtered.slice(0, 200);

                libraryList.innerHTML = visible.length
                    ? visible.map(libraryRow).join('') + (filtered.length > visible.length
                        ? `<div class="admin-empty">Showing the first ${visible.length} of ${filtered.length} matches.</div>`
                        : '')
                    : '<div class="admin-empty">No shiurim match that search.</div>';

                libraryList.querySelectorAll('[data-edit]').forEach(btn => {
                    btn.onclick = () => {
                        const shiur = shiurim.find(s => String(s.id) === btn.dataset.edit);
                        if (shiur) openEditModal(shiur);
                    };
                });
                libraryList.querySelectorAll('[data-del]').forEach(btn => {
                    btn.onclick = async () => {
                        if (!confirm('Delete this shiur and its thumbnail? This cannot be undone.')) return;
                        const result = await adminRequest(`/api/admin/shiurim/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
                        if (!result.ok) return showToast((result.data && result.data.error) || 'Could not delete this shiur', 'error');
                        showToast('Shiur deleted');
                        forgetShiurCache();
                        loadPage('admin');
                    };
                });
            };

            const renderTeam = () => {
                teamList.innerHTML = admins.length ? admins.map(admin => `
                    <div class="admin-row admin-team-row">
                        <div class="admin-team-avatar"><i class="fas fa-user-shield"></i></div>
                        <div class="admin-row-main">
                            <div class="admin-row-title">${escapeHtml(admin.email)}</div>
                            <div class="admin-row-meta">
                                <span class="admin-badge ${admin.source === 'config' ? 'admin-badge-owner' : ''}">${admin.source === 'config' ? 'Primary' : 'Appointed'}</span>
                                ${admin.source === 'appointed' && admin.addedBy ? `<span>Added by ${escapeHtml(admin.addedBy)}</span>` : ''}
                            </div>
                        </div>
                        ${admin.source === 'appointed'
                            ? `<button class="btn btn-secondary admin-action-btn admin-danger" data-remove-admin="${escapeAttr(admin.email)}" title="Remove admin"><i class="fas fa-user-minus"></i></button>`
                            : ''}
                    </div>`).join('') : '<div class="admin-empty">No admins found.</div>';

                teamList.querySelectorAll('[data-remove-admin]').forEach(btn => {
                    btn.onclick = async () => {
                        const email = btn.dataset.removeAdmin;
                        if (!confirm(`Remove admin access for ${email}?`)) return;
                        const result = await adminRequest(`/api/admin/admins/${encodeURIComponent(email)}`, { method: 'DELETE' });
                        if (!result.ok) return showToast((result.data && result.data.error) || 'Could not remove this admin', 'error');
                        showToast(`${email} is no longer an admin`);
                        loadPage('admin');
                    };
                });
            };

            const openEditModal = (shiur) => {
                const overlay = document.createElement('div');
                overlay.className = 'share-modal-overlay';
                overlay.innerHTML = `
                    <div class="share-modal admin-edit-modal" role="dialog" aria-modal="true" aria-labelledby="editShiurTitle">
                        <h3 id="editShiurTitle">Edit shiur</h3>
                        <p class="admin-edit-id">${escapeHtml(shiur.id)}</p>
                        <form id="editShiurForm" class="admin-form">
                            <div><label for="editTitle">Title</label><input type="text" id="editTitle" maxlength="200" required value="${escapeAttr(shiur.title || '')}"></div>
                            <div><label for="editRabbi">Speaker</label><input type="text" id="editRabbi" maxlength="120" required value="${escapeAttr(shiur.rabbi || '')}"></div>
                            <div><label for="editDate">Date</label><input type="date" id="editDate" required value="${escapeAttr((shiur.date || '').slice(0, 10))}"></div>
                            <div><label for="editDescription">Description</label><textarea id="editDescription" rows="4" maxlength="5000">${escapeHtml(shiur.description || '')}</textarea></div>
                            <div><label for="editTags">Tags (comma separated)</label><input type="text" id="editTags" value="${escapeAttr(tagsOf(shiur).join(', '))}"></div>
                            <div class="admin-form-actions">
                                <button type="button" class="btn btn-secondary" data-cancel>Cancel</button>
                                <button type="submit" class="btn btn-primary" id="editSaveBtn">Save changes</button>
                            </div>
                        </form>
                    </div>`;
                document.body.appendChild(overlay);

                const close = () => overlay.remove();
                overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
                overlay.querySelector('[data-cancel]').onclick = close;
                const onKey = (event) => {
                    if (event.key === 'Escape') {
                        close();
                        document.removeEventListener('keydown', onKey);
                    }
                };
                document.addEventListener('keydown', onKey);

                overlay.querySelector('#editShiurForm').onsubmit = async (event) => {
                    event.preventDefault();
                    const saveBtn = overlay.querySelector('#editSaveBtn');
                    saveBtn.disabled = true;
                    saveBtn.textContent = 'Saving...';

                    const result = await adminRequest(`/api/admin/shiurim/${encodeURIComponent(shiur.id)}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            title: overlay.querySelector('#editTitle').value,
                            rabbi: overlay.querySelector('#editRabbi').value,
                            date: overlay.querySelector('#editDate').value,
                            description: overlay.querySelector('#editDescription').value,
                            tags: overlay.querySelector('#editTags').value.split(',').map(t => t.trim()).filter(Boolean)
                        })
                    });

                    if (!result.ok) {
                        saveBtn.disabled = false;
                        saveBtn.textContent = 'Save changes';
                        showToast((result.data && result.data.error) || 'Could not save changes', 'error');
                        return;
                    }

                    close();
                    showToast('Shiur updated');
                    forgetShiurCache();
                    loadPage('admin');
                };
            };

            logList.innerHTML = orderedLogs.length ? orderedLogs.slice(0, 8).map(log => `
                <div class="admin-row admin-log-row">
                    <div class="admin-team-avatar"><i class="fas fa-cloud-arrow-up"></i></div>
                    <div class="admin-row-main">
                        <div class="admin-row-title">${escapeHtml(log.filename || 'Unknown file')}</div>
                        <div class="admin-row-meta">
                            <span>${escapeHtml(log.name || log.email || 'Unknown')}</span>
                            <span>${log.timestamp ? escapeHtml(new Date(log.timestamp).toLocaleString()) : ''}</span>
                        </div>
                    </div>
                </div>`).join('') : '<div class="admin-empty">No uploads logged yet.</div>';

            document.getElementById('adminAddForm').onsubmit = async (event) => {
                event.preventDefault();
                const input = document.getElementById('adminEmailInput');
                const email = input.value.trim();
                if (!email) return;

                const result = await adminRequest('/api/admin/admins', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email })
                });
                if (!result.ok) {
                    showToast((result.data && result.data.error) || 'Could not appoint this admin', 'error');
                    return;
                }
                input.value = '';
                showToast(`${email} can now manage the library`);
                loadPage('admin');
            };

            const searchBox = document.getElementById('adminLibrarySearch');
            if (searchBox) searchBox.oninput = () => renderLibrary(searchBox.value);
            renderLibrary();
            renderTeam();

            const refreshButton = document.getElementById('refreshThumbnailsBtn');
            const refreshStatus = document.getElementById('thumbnailRefreshStatus');
            if (refreshButton) refreshButton.onclick = async () => {
                const allVideos = shiurim.filter(video => {
                    const key = video.id || '';
                    return video.playbackUrl && !key.toLowerCase().startsWith('thumbnails/') && /\.(mp4|mov|m4v)$/i.test(key);
                });
                if (!confirm(`Regenerate first-frame thumbnails for ${allVideos.length} videos? Existing thumbnails will be overwritten.`)) return;
                refreshButton.disabled = true;
                refreshStatus.style.display = 'block';
                let completed = 0;
                let failed = 0;
                const videos = allVideos;
                const concurrency = 3;
                let nextIndex = 0;

                const processNext = async () => {
                    while (nextIndex < videos.length) {
                        const video = videos[nextIndex++];
                        refreshStatus.textContent = `Refreshing thumbnail ${completed + failed + 1} of ${videos.length}...`;
                        try {
                            const frame = await captureFirstFrame(video.playbackUrl);
                            const response = await fetch(`${MAIN_API_URL}/api/admin/refresh-thumbnails`, {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json',
                                    ...getAuthHeaders(),
                                    'X-User-Name': currentUser.name
                                },
                                body: JSON.stringify({ key: video.id, thumbnail: frame })
                            });
                            if (response.status === 401) {
                                renderGoogleSignInPrompt('admin');
                                return;
                            }
                            const result = await response.json();
                            if (!response.ok || result.error) throw new Error(result.error || 'Upload failed');
                            completed++;
                        } catch (error) {
                            failed++;
                            console.error(`Thumbnail refresh failed for ${video.id}:`, error);
                        }
                        refreshStatus.textContent = `Refreshed ${completed + failed} of ${videos.length}...`;
                    }
                };

                await Promise.all(Array.from({ length: Math.min(concurrency, videos.length) }, processNext));
                refreshStatus.textContent = videos.length === 0
                    ? 'No supported video files were found.'
                    : `Finished: ${completed} refreshed${failed ? `, ${failed} skipped (unreadable or unavailable)` : ''}.`;
                refreshButton.disabled = false;
                forgetShiurCache();
                await loadPage('admin');
            };
        },

        upload: async () => {
            if (!currentUser) return renderGoogleSignInPrompt('upload');
            if (!isAdminUser()) return renderAdminDenied();
            if (!(await ensureAdminCredential())) return renderGoogleSignInPrompt('upload');

            // Speakers come from the existing library; only an admin may add a new one.
            const data = await getAllShiurim();
            const existingRabbis = [...new Set(data.map(s => s.rabbi).filter(r => r && r.toLowerCase() !== 'time4mishna'))];
            if (!existingRabbis.some(r => r.toLowerCase() === 'guests')) existingRabbis.push('guests');
            existingRabbis.sort((a, b) => formatRabbiName(a).localeCompare(formatRabbiName(b)));
            const canAddSpeaker = isAdminUser();

            contentArea.innerHTML = `
        <div style="max-width:600px; margin:0 auto; background:var(--bg-surface-solid); padding:32px; border-radius:var(--radius-lg); border:1px solid var(--border-light);">
            <h2 style="margin-bottom:24px;">Upload Shiur</h2>
            <form id="upForm" style="display:grid; gap:16px;">
                <div>
                    <label for="rabbi">Speaker</label>
                    <select id="rabbi" required>
                        ${existingRabbis.map(r => `<option value="${escapeAttr(r)}">${escapeHtml(formatRabbiName(r))}</option>`).join('')}
                        ${canAddSpeaker ? `<option value="__new__">+ Add a new speaker…</option>` : ''}
                    </select>
                    ${canAddSpeaker ? `
                    <div id="newRabbiWrap" class="hidden" style="margin-top:10px;">
                        <label for="newRabbi">New Speaker Name</label>
                        <input type="text" id="newRabbi" placeholder="e.g. Rabbi Hartman">
                    </div>` : ''}
                </div>
                <div><label>Title</label><input type="text" id="title" required></div>
                <div><label>Date</label><input type="date" id="date" required></div>
                <div><label>File</label><input type="file" id="fInput" accept="video/*,audio/*" required></div>
                <div id="prev" class="hidden"><video id="vidP" controls style="width:100%; border-radius:var(--radius-sm); margin-top:10px;"></video><button type="button" id="cap" class="btn btn-secondary" style="margin-top:8px;">Capture Thumb</button></div>
                <button type="submit" class="btn btn-primary" id="sBtn">Upload</button>
            </form>
        </div>
     `;
            const form = document.getElementById('upForm');
            const fInput = document.getElementById('fInput');
            const vidP = document.getElementById('vidP');
            const rabbiSelect = document.getElementById('rabbi');
            const newRabbiWrap = document.getElementById('newRabbiWrap');

            if (newRabbiWrap) {
                rabbiSelect.onchange = () => {
                    const adding = rabbiSelect.value === '__new__';
                    newRabbiWrap.classList.toggle('hidden', !adding);
                    if (!adding) document.getElementById('newRabbi').value = '';
                    if (adding) document.getElementById('newRabbi').focus();
                };
            }

            fInput.onchange = (e) => {
                if (e.target.files[0]) {
                    // A thumbnail captured for a previous file must not be reused.
                    capturedThumbnailDataUrl = null;
                    if (vidP.src) URL.revokeObjectURL(vidP.src);
                    vidP.src = URL.createObjectURL(e.target.files[0]);
                    document.getElementById('prev').classList.remove('hidden');
                }
            };

            document.getElementById('cap').onclick = () => {
                const c = document.createElement('canvas');
                c.width = vidP.videoWidth; c.height = vidP.videoHeight;
                c.getContext('2d').drawImage(vidP, 0, 0);
                capturedThumbnailDataUrl = c.toDataURL('image/jpeg', 0.8);
                alert('Thumbnail Captured');
            };

            form.onsubmit = async (e) => {
                e.preventDefault();
                const btn = document.getElementById('sBtn');
                btn.disabled = true; btn.textContent = 'Uploading...';

                try {
                    const file = fInput.files[0];
                    if (!capturedThumbnailDataUrl) throw new Error('Capture thumbnail first');

                    const speaker = rabbiSelect.value === '__new__'
                        ? (document.getElementById('newRabbi')?.value.trim() || '')
                        : rabbiSelect.value;
                    if (!speaker) throw new Error('Choose a speaker or enter a new one');
                    if (!(await ensureAdminCredential())) {
                        renderGoogleSignInPrompt('upload');
                        return;
                    }

                    const authHeaders = {
                        ...getAuthHeaders(),
                        'X-User-Email': currentUser.email,
                        'X-User-Name': currentUser.name
                    };

                    // Step 1: Prepare upload (starts multipart upload on worker)
                    const prep = await fetch(`${MAIN_API_URL}/api/admin/prepare-upload`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...authHeaders },
                        body: JSON.stringify({
                            title: document.getElementById('title').value,
                            rabbi: speaker,
                            date: document.getElementById('date').value,
                            fileName: file.name
                        })
                    });
                    if (prep.status === 401) {
                        renderGoogleSignInPrompt('upload');
                        return;
                    }
                    const { r2Key, uploadId, thumbnailUrl } = await prep.json();

                    // Step 2: Upload video parts concurrently (10MB each, up to 4 at a time).
                    let uploadedParts;
                    try {
                        uploadedParts = await uploadMultipartParts({
                            file,
                            r2Key,
                            uploadId,
                            headers: authHeaders,
                            onProgress: (completed, total) => {
                                btn.textContent = `Uploaded ${completed}/${total} parts...`;
                            }
                        });
                    } catch (uploadError) {
                        await abortMultipartUpload({ r2Key, uploadId, headers: authHeaders });
                        throw uploadError;
                    }

                    // Step 3: Complete the multipart upload
                    btn.textContent = 'Finalizing...';
                    const completeRes = await fetch(`${MAIN_API_URL}/api/admin/complete-upload`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...authHeaders },
                        body: JSON.stringify({ r2Key, uploadId, parts: uploadedParts })
                    });
                    const completeData = await completeRes.json();
                    if (completeData.error) throw new Error(completeData.error);

                    // Step 4: Upload thumbnail (small file, simple proxy)
                    if (thumbnailUrl && capturedThumbnailDataUrl) {
                        btn.textContent = 'Uploading thumbnail...';
                        const thumbBlob = await (await fetch(capturedThumbnailDataUrl)).blob();
                        await fetch(thumbnailUrl, {
                            method: 'PUT',
                            headers: { 'Content-Type': 'image/jpeg', ...authHeaders },
                            body: thumbBlob
                        });
                    }

                    // Clear cache
                    sessionStorage.removeItem('allShiurim');
                    allShiurimCache = [];

                    capturedThumbnailDataUrl = null;
                    alert('Uploaded successfully to R2!');
                    loadPage('home');
                } catch (err) { alert(err.message); btn.disabled = false; btn.textContent = 'Upload Shiur'; }
            };

        },

        upload_time4mishna: async () => {
            if (!currentUser) return renderGoogleSignInPrompt('upload_time4mishna');
            if (!isAdminUser()) return renderAdminDenied();
            if (!(await ensureAdminCredential())) return renderGoogleSignInPrompt('upload_time4mishna');
            contentArea.innerHTML = `
        <div style="max-width:600px; margin:0 auto; background:var(--bg-surface-solid); padding:32px; border-radius:var(--radius-lg); border:1px solid var(--border-light);">
            <div class="flex-between" style="margin-bottom:24px;">
                <h2 style="margin:0;">Upload to Time4Mishna (Audio)</h2>
                <button class="btn btn-secondary" onclick="loadPage('time4mishna')">Cancel</button>
            </div>
            <form id="upForm" style="display:grid; gap:16px;">
                <div style="display:none;"><input type="text" id="rabbi" value="time4mishna"></div>
                <div><label>Title</label><input type="text" id="title" required></div>
                <div><label>Date</label><input type="date" id="date" required></div>
                <div><label>Audio File</label><input type="file" id="fInput" accept="audio/*" required></div>
                <button type="submit" class="btn btn-primary" id="sBtn" style="margin-top:16px;">Upload Audio</button>
            </form>
        </div>
     `;
            const form = document.getElementById('upForm');
            const fInput = document.getElementById('fInput');

            form.onsubmit = async (e) => {
                e.preventDefault();
                const btn = document.getElementById('sBtn');
                btn.disabled = true; btn.textContent = 'Uploading...';

                try {
                    const file = fInput.files[0];
                    if (!file) throw new Error('No file selected');
                    if (!(await ensureAdminCredential())) {
                        renderGoogleSignInPrompt('upload_time4mishna');
                        return;
                    }

                    const authHeaders = {
                        ...getAuthHeaders(),
                        'X-User-Email': currentUser.email,
                        'X-User-Name': currentUser.name
                    };

                    const prep = await fetch(`${MAIN_API_URL}/api/admin/prepare-upload`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...authHeaders },
                        body: JSON.stringify({
                            title: document.getElementById('title').value,
                            rabbi: 'time4mishna',
                            date: document.getElementById('date').value,
                            fileName: file.name
                        })
                    });
                    if (prep.status === 401) {
                        renderGoogleSignInPrompt('upload_time4mishna');
                        return;
                    }
                    const { r2Key, uploadId } = await prep.json();

                    // Upload audio parts concurrently (10MB each, up to 4 at a time).
                    let uploadedParts;
                    try {
                        uploadedParts = await uploadMultipartParts({
                            file,
                            r2Key,
                            uploadId,
                            headers: authHeaders,
                            onProgress: (completed, total) => {
                                btn.textContent = `Uploaded ${completed}/${total} parts...`;
                            }
                        });
                    } catch (uploadError) {
                        await abortMultipartUpload({ r2Key, uploadId, headers: authHeaders });
                        throw uploadError;
                    }

                    btn.textContent = 'Finalizing...';
                    const completeRes = await fetch(`${MAIN_API_URL}/api/admin/complete-upload`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...authHeaders },
                        body: JSON.stringify({ r2Key, uploadId, parts: uploadedParts })
                    });
                    const completeData = await completeRes.json();
                    if (completeData.error) throw new Error(completeData.error);

                    // Clear cache
                    sessionStorage.removeItem('allShiurim');
                    allShiurimCache = [];

                    alert('Uploaded to R2!');
                    loadPage('time4mishna');
                } catch (err) { alert(err.message); btn.disabled = false; btn.textContent = 'Upload Audio'; }
            };
        },
    };

    function renderGoogleSignInPrompt(target, params) {
        // Albums are member content, not an admin feature, so they get their own wording.
        const albumTargets = ['albums', 'view_album'];
        const isAlbumTarget = albumTargets.includes(target);
        contentArea.innerHTML = `
    <div style="max-width:400px; margin:60px auto; background:var(--bg-surface-solid); padding:30px; border-radius:var(--radius-md); border:1px solid var(--border-light); text-align:center;">
        <h3>${isAlbumTarget ? 'Sign In to View Albums' : 'Sign In Required'}</h3>
        <p style="color:var(--text-muted); margin:12px 0 20px;">${isAlbumTarget
            ? 'Sign in with Google to view the albums. Anyone signed in can browse them; a password is only needed for albums that have one.'
            : 'Please sign in with Google to access admin features.'}</p>
        <div id="googleSignInModal" style="display:flex; justify-content:center;"></div>
    </div>
`;
        if (initializeGoogleSignIn()) {
            window.google.accounts.id.renderButton(
                document.getElementById('googleSignInModal'),
                { type: 'standard', theme: 'outline', size: 'large', text: 'signin_with' }
            );
            // Re-render the protected page as soon as sign-in succeeds; the global
            // callback stays the single initialized one.
            const onSuccess = () => {
                window.removeEventListener('google-signin-success', onSuccess);
                loadPage(target, params);
            };
            window.addEventListener('google-signin-success', onSuccess);
        } else {
            document.getElementById('googleSignInModal').innerHTML = '<button class="btn btn-primary js-google-sign-in">Sign In with Google</button>';
        }
    }

    function renderAdminDenied() {
        contentArea.innerHTML = `
    <div style="max-width:420px; margin:60px auto; background:var(--bg-surface-solid); padding:30px; border-radius:var(--radius-md); border:1px solid var(--border-light); text-align:center;">
        <h3>Admin Access Only</h3>
        <p style="color:var(--text-muted); margin:12px 0 20px;">${currentUser ? `Signed in as ${escapeHtml(currentUser.email)}. ` : ''}Uploading and the admin dashboard require an admin Google account.</p>
        <button class="btn btn-secondary" onclick="loadPage('home'); return false;">Back to Home</button>
    </div>
`;
    }

    // --- Routing & Transitions ---
    window.loadPage = (p, params, skipHistory = false) => {
        document.body.classList.remove('cinema-mode');
        document.getElementById('globalMenu')?.classList.remove('active');
        // Player shortcuts are page-scoped; drop the previous page's handler.
        if (activeShortcutHandler) {
            document.removeEventListener('keydown', activeShortcutHandler);
            activeShortcutHandler = null;
        }
        navItems.forEach(n => {
            n.classList.remove('active');
            if (n.dataset.page === p) n.classList.add('active');
        });

        const render = async () => {
            document.body.setAttribute('data-page-context', p);
            window.scrollTo(0, 0);
            if (pages[p]) await pages[p](params || {});
            else await pages.home();
        };

        // View Transition API can interfere with video initialization in some browsers
        if (document.startViewTransition && p !== 'view_shiur') {
            document.startViewTransition(() => render());
        } else {
            render();
        }

        if (!skipHistory) {
            const hash = `${p}${params && params.id ? '/' + params.id : ''}`;
            const url = `#${hash}`;
            if (window.location.hash !== url) {
                window.history.pushState({ p, params }, null, url);
            }
        }
    };

    window.onpopstate = (e) => {
        if (e.state) {
            loadPage(e.state.p, e.state.params, true);
        } else {
            const initialHash = window.location.hash.slice(1);
            const [page, param] = initialHash.split('/');
            loadPage(page || 'home', param ? { id: param } : {}, true);
        }
    };

    // --- Events & Init ---
    const toggleTheme = () => applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    if (themeToggle) themeToggle.addEventListener('click', toggleTheme);
    if (mobileThemeToggle) mobileThemeToggle.addEventListener('click', toggleTheme);

    document.addEventListener('click', (e) => {
        const link = e.target.closest('[data-page]');
        if (link && !e.target.closest('.nav-item') && !e.target.closest('.bottom-nav-item')) {
            e.preventDefault();
            loadPage(link.dataset.page);
        }

        const navItem = e.target.closest('.nav-item, .bottom-nav-item');
        if (navItem && navItem.dataset.page) {
            e.preventDefault();
            loadPage(navItem.dataset.page);
        }

        const card = e.target.closest('.video-card');
        if (card && card.dataset.shiurId) {
            e.preventDefault();
            loadPage('view_shiur', { id: card.dataset.shiurId });
        }

        const albumCard = e.target.closest('.album-card');
        if (albumCard && albumCard.dataset.albumId) {
            e.preventDefault();
            loadPage('view_album', { id: albumCard.dataset.albumId });
        }
    });

    // Initialize Google Identity Services after the async script is available.
    initializeGoogleSignIn();
    document.querySelectorAll('.js-google-sign-in').forEach(button => {
        button.addEventListener('click', startGoogleSignIn);
    });
    // Dynamic page content (comments and other sign-in prompts) is handled here.
    contentArea.addEventListener('click', event => {
        if (event.target.closest('.js-google-sign-in')) startGoogleSignIn();
    });
    window.addEventListener('google-signin-error', event => showToast(event.detail || 'Unable to sign in with Google', 'error'));

    // Profile Dropdown Logic
    const pToggle = document.getElementById('profileToggle'); // Desktop
    const mProfile = document.getElementById('mobileProfileToggle'); // Mobile Header
    const globalMenu = document.getElementById('globalMenu');
    const profileTriggers = [pToggle, mProfile].filter(Boolean);

    let menuOpenedAt = 0;

    const closeMenu = () => {
        if (!globalMenu.classList.contains('active')) return;
        globalMenu.classList.remove('active');
        profileTriggers.forEach(trigger => trigger.setAttribute('aria-expanded', 'false'));
    };

    const toggleMenu = (e) => {
        e.stopPropagation();
        e.preventDefault();
        const opening = !globalMenu.classList.contains('active');
        globalMenu.classList.toggle('active', opening);
        if (opening) menuOpenedAt = performance.now();
        profileTriggers.forEach(trigger => trigger.setAttribute('aria-expanded', String(opening)));
    };

    profileTriggers.forEach(trigger => {
        trigger.setAttribute('aria-haspopup', 'true');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.onclick = toggleMenu;
    });

    // Close on the next interaction outside the menu. Listening for pointerdown in the
    // capture phase, and ignoring the gesture that just opened it, prevents the menu from
    // closing itself when a click and its synthesized mouse/touch events both fire.
    document.addEventListener('pointerdown', (e) => {
        if (!globalMenu.classList.contains('active')) return;
        if (performance.now() - menuOpenedAt < 350) return;
        if (globalMenu.contains(e.target)) return;
        if (profileTriggers.some(trigger => trigger.contains(e.target))) return;
        closeMenu();
    }, true);

    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

    document.getElementById('signOutBtn').onclick = () => {
        const sessionToken = localStorage.getItem(SESSION_KEY);
        if (sessionToken) {
            // Revoke server-side too; keepalive lets this finish during the reload.
            fetch(`${MAIN_API_URL}/api/session`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${sessionToken}` },
                keepalive: true
            }).catch(() => { });
        }
        localStorage.removeItem('googleUser');
        localStorage.removeItem('googleCredential');
        localStorage.removeItem('googleCredentialExp');
        clearSession();
        currentUser = null;
        if (window.google?.accounts?.id) window.google.accounts.id.disableAutoSelect();
        window.location.reload();
    };

    // Auth UI Update
    window.addEventListener('google-signin-success', (e) => {
        currentUser = e.detail;

        const desktopAuth = document.getElementById('desktop-auth-container');
        if (desktopAuth) desktopAuth.style.display = 'none';
        document.getElementById('profileDropdown').style.display = 'block';
        document.getElementById('userAvatar').src = currentUser.picture;

        const mobileAuth = document.getElementById('mobile-auth-container');
        if (mobileAuth) mobileAuth.style.display = 'none';
        const mobileProfile = document.getElementById('mobileProfileDropdown');
        if (mobileProfile) mobileProfile.style.display = 'block';
        const mobileAvatar = document.getElementById('mobileUserAvatar');
        if (mobileAvatar) mobileAvatar.src = currentUser.picture;

        document.getElementById('menuLoggedOut').style.display = 'none';
        document.getElementById('menuLoggedIn').style.display = 'block';
        document.getElementById('menuUserName').textContent = currentUser.name;

        // The worker decides admin access; refresh the cached flag and the menu links.
        isAdmin = false;
        applyAdminNav();
        // Trade the fresh Google token for a worker session before the hourly token lapses.
        establishSession().then(refreshAdminStatus);
    });

    // Boot
    const storedUser = localStorage.getItem('googleUser');
    if (storedUser) {
        try {
            window.dispatchEvent(new CustomEvent('google-signin-success', { detail: JSON.parse(storedUser) }));
        } catch {
            localStorage.removeItem('googleUser');
        }
        // A worker session outlives the one-hour Google token; only renew the Google
        // token when there is no session to fall back on.
        if (!hasFreshSession() && !hasFreshCredential()) refreshGoogleCredential();
    }

    applyTheme(localStorage.getItem('theme') || 'light');

    const initialHash = window.location.hash.slice(1);
    const [page, param] = initialHash.split('/');
    loadPage(page || 'home', param ? { id: param } : {});

    // Check for new community posts
    checkLatestPost();
});
