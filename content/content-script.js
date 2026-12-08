// ─── BnbRadar – Content Script ─────────────────────────────
// Injected on Airbnb pages:
//   - Listing pages (/rooms/*): extracts metadata, injects "Track" button
//   - Wishlist pages (/wishlists/*): detects listings, offers "Import All"

(function () {
    'use strict';

    if (window.__bnbRadarInjected) return;
    window.__bnbRadarInjected = true;

    // ─── Detect Page Type ────────────────────────────────────────

    function getPageType() {
        if (/\/rooms\/\d+/.test(location.pathname)) return 'listing';
        if (/\/wishlists\//.test(location.pathname)) return 'wishlist';
        return null;
    }

    // ─── Extract Listing ID from URL ─────────────────────────────

    function getListingIdFromUrl() {
        const match = location.pathname.match(/\/rooms\/(\d+)/);
        return match ? match[1] : null;
    }

    // ─── Extract Price from Rendered DOM ────────────────────────
    // Runs AFTER React has rendered the booking widget, so prices are live.

    function extractPriceFromPage() {
        // Currency pattern: S$, A$, HK$, NZ$, C$, or bare $€£¥₩฿₹₱
        const CUR = '(?:[A-Z]{1,2}\\$|[$€£¥₩฿₹₱])';
        // Matches "S$706 SGD for 4 nights" → [total, nights]
        const reTot = new RegExp(CUR + '\\s*([\\d,]+)\\s*(?:[A-Z]{3}\\s*)?for\\s+(\\d+)\\s*nights?', 'i');
        // Matches "S$177 per night" or "S$177/night"
        const rePn  = new RegExp(CUR + '\\s*([\\d,]+)\\s*(?:[A-Z]{3}\\s*)?(?:\\/|per)\\s*night', 'i');
        // Matches aria-label like "S$177 per night" on booking widget elements
        const reAria = new RegExp(CUR + '\\s*([\\d,]+).*?(?:per night|\\/night)', 'i');

        function tryParseTot(txt) {
            const m = txt.match(reTot);
            if (m) {
                const tot = parseInt(m[1].replace(/,/g, ''), 10);
                const nts = parseInt(m[2], 10);
                if (tot > 5 && nts > 0) return Math.round(tot / nts);
            }
            return null;
        }
        function tryParsePn(txt) {
            const m = txt.match(rePn);
            if (m) {
                const p = parseInt(m[1].replace(/,/g, ''), 10);
                if (p > 5) return p;
            }
            return null;
        }

        // 1. Targeted booking-widget selectors (most accurate — shows the dated price)
        const selectors = [
            '[data-testid="price-header"]',
            '[data-testid="structuredStayDisplayPrice"]',
            '[data-section-id="BOOK_IT_SIDEBAR"]',
            '[data-plugin-in-point-id="BOOK_IT_SIDEBAR"]',
            '[data-testid="book-it-default"]',
            '[data-testid="checkout-payment-details"]',
            '[data-testid="price-summary"]',
            'div[class*="BookItPrice"]',
            'div[class*="book-it"]',
            'div[class*="bookIt"]',
        ];
        for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (!el) continue;
            const txt = el.innerText || '';
            const p = tryParseTot(txt) || tryParsePn(txt);
            if (p) return p;
        }

        // 2. Scan aria-labels on all elements (Airbnb puts price in accessibility labels)
        const ariaEls = document.querySelectorAll('[aria-label]');
        for (const el of ariaEls) {
            const label = el.getAttribute('aria-label') || '';
            const p = tryParseTot(label) || tryParsePn(label);
            if (p) return p;
            const m = label.match(reAria);
            if (m) {
                const v = parseInt(m[1].replace(/,/g, ''), 10);
                if (v > 5) return v;
            }
        }

        // 3. Full page innerText — scan ALL matches and pick the one nearest
        //    the word "night" to avoid matching unrelated numbers (reviews, guests etc.)
        const body = document.body.innerText;

        // Total-stay matches: collect all, return the first valid one
        const allTot = [...body.matchAll(new RegExp(CUR + '\\s*([\\d,]+)\\s*(?:[A-Z]{3}\\s*)?for\\s+(\\d+)\\s*nights?', 'gi'))];
        for (const m of allTot) {
            const tot = parseInt(m[1].replace(/,/g, ''), 10);
            const nts = parseInt(m[2], 10);
            if (tot > 5 && nts > 0) return Math.round(tot / nts);
        }

        // Per-night matches
        const allPn = [...body.matchAll(new RegExp(CUR + '\\s*([\\d,]+)\\s*(?:[A-Z]{3}\\s*)?(?:\\/|per)\\s*night', 'gi'))];
        for (const m of allPn) {
            const p = parseInt(m[1].replace(/,/g, ''), 10);
            if (p > 5) return p;
        }

        return null;
    }

    // fallbackCheckIn / fallbackCheckOut: passed by EXTRACT_PRICE message when the
    // current URL might not include dates (e.g. user navigated away from the dated URL)
    function sendPriceToBackground(fallbackCheckIn, fallbackCheckOut) {
        const listingId = getListingIdFromUrl();
        if (!listingId) return;
        const params = new URLSearchParams(location.search);
        const checkIn  = params.get('check_in')  || fallbackCheckIn;
        const checkOut = params.get('check_out') || fallbackCheckOut;
        if (!checkIn || !checkOut) return;
        const pricePerNight = extractPriceFromPage();
        if (!pricePerNight) {
            console.log('[AT] extractPriceFromPage returned null — price not yet rendered?');
            return;
        }
        chrome.runtime.sendMessage({
            type: 'GET_LISTING_DATA',
            data: { listingId, pricePerNight, checkIn, checkOut },
        });
        console.log(`[AT] Content script sent price: ${pricePerNight}/night for ${checkIn}→${checkOut}`);
    }

    // ─── Extract Listing Metadata ────────────────────────────────

    function extractMetadata() {
        const listingId = getListingIdFromUrl();
        if (!listingId) return null;

        let title = null;
        const ogTitle = document.querySelector('meta[property="og:title"]');
        if (ogTitle) title = ogTitle.content;
        else title = document.title.replace(/ - Airbnb$/, '').trim();

        let image = null;
        const ogImage = document.querySelector('meta[property="og:image"]');
        if (ogImage) image = ogImage.content;

        let location_ = null;
        const breadcrumbs = document.querySelectorAll('[data-testid="breadcrumb"] a, nav[aria-label="Breadcrumb"] a');
        if (breadcrumbs.length > 0) {
            location_ = breadcrumbs[breadcrumbs.length - 1].textContent.trim();
        }
        if (!location_) {
            const scripts = document.querySelectorAll('script[type="application/ld+json"]');
            for (const script of scripts) {
                try {
                    const data = JSON.parse(script.textContent);
                    if (data.address) location_ = data.address.addressLocality || data.address.addressRegion;
                } catch (e) { /* non-critical */ }
            }
        }

        // Lat/Lng from page data
        let lat = null, lng = null;
        const pageSource = document.documentElement.innerHTML;
        const latMatch = pageSource.match(/"lat"\s*:\s*([-\d.]+)/);
        const lngMatch = pageSource.match(/"lng"\s*:\s*([-\d.]+)/);
        if (latMatch && lngMatch) {
            lat = parseFloat(latMatch[1]);
            lng = parseFloat(lngMatch[1]);
        }

        return { listingId, title, image, location: location_, lat, lng };
    }

    // ─── Full-page Loading Overlay ───────────────────────────────
    // Covers the Airbnb page while BnbRadar is fetching data.

    function showPageOverlay(title, subtitle) {
        hidePageOverlay(); // clear any stale overlay first
        const el = document.createElement('div');
        el.id = 'bnbradar-page-overlay';
        const iconUrl = chrome.runtime.getURL('icons/icon48.png');
        el.innerHTML = `
      <div class="bnbradar-overlay-inner">
        <div class="bnbradar-overlay-spinner">
          <div class="bnbradar-overlay-ring"></div>
          <div class="bnbradar-overlay-icon">
            <img src="${iconUrl}" width="32" height="32" alt="BnbRadar" style="border-radius:8px;">
          </div>
        </div>
        <p class="bnbradar-overlay-brand">BnbRadar</p>
        <p class="bnbradar-overlay-title">${title || 'Adding to tracking…'}</p>
        <p class="bnbradar-overlay-sub">${subtitle || 'Fetching availability and price data'}</p>
      </div>
    `;
        document.body.appendChild(el);
    }

    function hidePageOverlay() {
        document.getElementById('bnbradar-page-overlay')?.remove();
    }

    // ─── Inject "Track this Listing" Button ──────────────────────

    function setButtonTracked(btn) {
        btn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
        <path d="M20 6L9 17l-5-5"/>
      </svg>
      <span>Tracking this listing</span>
    `;
        btn.classList.add('bnbradar-btn--active');
    }

    function setButtonUntracked(btn) {
        const iconUrl = chrome.runtime.getURL('icons/icon48.png');
        btn.innerHTML = `
      <img src="${iconUrl}" width="18" height="18" alt="" style="border-radius:4px;display:block;">
      <span>Track with BnbRadar</span>
    `;
        btn.classList.remove('bnbradar-btn--active');
    }

    // ─── Sync button to current storage state ────────────────────
    // Called once on inject, and again whenever trackedListings changes in
    // storage (e.g. the user deletes this listing from the BnbRadar panel).
    function syncButtonState(btn, listingId) {
        chrome.storage.local.get('trackedListings', (result) => {
            const tracked = (result.trackedListings || []).some(l => l.id === listingId);
            if (tracked) setButtonTracked(btn);
            else setButtonUntracked(btn);
        });
    }

    function injectTrackButton() {
        const listingId = getListingIdFromUrl();
        if (!listingId) return;
        if (document.getElementById('bnbradar-btn')) return;

        const btn = document.createElement('button');
        btn.id = 'bnbradar-btn';
        // Initial state — will be overwritten by syncButtonState immediately
        btn.innerHTML = `<span>Track with BnbRadar</span>`;

        // Reflect current tracking state on inject
        syncButtonState(btn, listingId);

        // Re-sync whenever the tracked listings change in storage.
        // This handles: delete from panel, add from another tab, bulk delete, etc.
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !changes.trackedListings) return;
            const currentId = getListingIdFromUrl();
            if (!currentId) return;
            const currentBtn = document.getElementById('bnbradar-btn');
            if (!currentBtn) return;
            const tracked = (changes.trackedListings.newValue || []).some(l => l.id === currentId);
            if (tracked) setButtonTracked(currentBtn);
            else setButtonUntracked(currentBtn);
        });

        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            // If already tracked, open side panel and navigate to that listing
            if (btn.classList.contains('bnbradar-btn--active')) {
                const listingId = getListingIdFromUrl();
                if (listingId) {
                    chrome.storage.local.set({ bnbradarPendingNav: listingId });
                    chrome.runtime.sendMessage({ type: 'OPEN_PANEL_AT_LISTING', listingId });
                }
                return;
            }

            // Require dates in URL
            const params = new URLSearchParams(location.search);
            const checkIn  = params.get('check_in');
            const checkOut = params.get('check_out');
            if (!checkIn || !checkOut) {
                showTooltip(btn, '📅 Select your check-in & check-out dates on Airbnb first, then click again!');
                return;
            }

            // Show full-page overlay and disable button during fetch
            showPageOverlay('Adding to BnbRadar…', 'Fetching availability and price data');
            btn.disabled = true;

            const metadata = extractMetadata();
            const pricePerNight = extractPriceFromPage();

            try {
                const response = await new Promise((resolve) => {
                    chrome.runtime.sendMessage({
                        type: 'ADD_AND_TRACK',
                        data: {
                            listingId,
                            url: location.href,
                            title: metadata?.title,
                            image: metadata?.image,
                            location: metadata?.location,
                            lat: metadata?.lat,
                            lng: metadata?.lng,
                            checkIn,
                            checkOut,
                            pricePerNight,
                        },
                    }, resolve);
                });

                hidePageOverlay();
                btn.disabled = false;

                if (response?.success || response?.error === 'already_tracking') {
                    setButtonTracked(btn);
                    showTooltip(btn, response?.error === 'already_tracking'
                        ? '✓ Already tracking — open BnbRadar to view details.'
                        : '✓ Added! Open BnbRadar to see availability and price.');
                } else {
                    showTooltip(btn, '⚠️ Could not add listing. Please try again.');
                }
            } catch (e) {
                hidePageOverlay();
                btn.disabled = false;
                showTooltip(btn, '⚠️ Something went wrong. Please try again.');
            }
        });

        document.body.appendChild(btn);
    }

    // ─── Wishlist Import ─────────────────────────────────────────

    function injectWishlistImportButton() {
        if (document.getElementById('bnbradar-wishlist-btn')) return;

        const bar = document.createElement('div');
        bar.id = 'bnbradar-wishlist-bar';
        bar.innerHTML = `
      <div class="abt-wishlist-inner">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <circle cx="12" cy="12" r="10"/>
          <circle cx="12" cy="12" r="3"/>
          <line x1="12" y1="2" x2="12" y2="6"/>
          <line x1="12" y1="18" x2="12" y2="22"/>
          <line x1="2" y1="12" x2="6" y2="12"/>
          <line x1="18" y1="12" x2="22" y2="12"/>
        </svg>
        <div class="abt-wishlist-text">
          <strong>BnbRadar</strong>
          <span>Import all listings from this wishlist into your tracker</span>
        </div>
        <button id="bnbradar-wishlist-btn" class="abt-wishlist-import-btn">
          Import All
        </button>
      </div>
    `;

        document.body.prepend(bar);

        document.getElementById('bnbradar-wishlist-btn').addEventListener('click', async () => {
            const btn = document.getElementById('bnbradar-wishlist-btn');
            btn.textContent = 'Importing…';
            btn.disabled = true;

            const listings = extractWishlistListings();

            if (listings.length === 0) {
                btn.textContent = 'No listings found';
                setTimeout(() => { btn.textContent = 'Import All'; btn.disabled = false; }, 2000);
                return;
            }

            try {
                const response = await new Promise((resolve) => {
                    chrome.runtime.sendMessage(
                        { type: 'IMPORT_WISHLIST', listings },
                        resolve
                    );
                });

                if (response?.success) {
                    btn.textContent = `✓ Imported ${response.imported} listing${response.imported !== 1 ? 's' : ''}`;
                    if (response.skipped > 0) {
                        btn.textContent += ` (${response.skipped} already tracked)`;
                    }
                } else {
                    btn.textContent = 'Import failed';
                }
            } catch (e) {
                btn.textContent = 'Import failed';
            }

            setTimeout(() => { btn.textContent = 'Import All'; btn.disabled = false; }, 3000);
        });
    }

    function extractWishlistListings() {
        const listings = [];

        // Strategy 1: Find listing cards with links to /rooms/
        const links = document.querySelectorAll('a[href*="/rooms/"]');
        const seen = new Set();

        for (const link of links) {
            const idMatch = link.href.match(/\/rooms\/(\d+)/);
            if (!idMatch) continue;
            const id = idMatch[1];
            if (seen.has(id)) continue;
            seen.add(id);

            // Try to extract title and image from the card
            const card = link.closest('[data-testid], [class*="card"], [class*="Card"]') || link.parentElement;
            let title = null;
            let image = null;

            if (card) {
                const titleEl = card.querySelector('[data-testid="listing-card-title"], [id*="title"]');
                if (titleEl) title = titleEl.textContent.trim();

                const imgEl = card.querySelector('img[src*="muscache"], img[src*="airbnb"]');
                if (imgEl) image = imgEl.src;
            }

            if (!title) {
                title = link.textContent?.trim() || `Airbnb #${id}`;
            }

            listings.push({
                id,
                url: `https://www.airbnb.com/rooms/${id}`,
                title,
                image,
            });
        }

        return listings;
    }

    // ─── Tooltip ─────────────────────────────────────────────────

    function showTooltip(anchor, message) {
        const existing = document.getElementById('bnbradar-tooltip');
        if (existing) existing.remove();

        const tooltip = document.createElement('div');
        tooltip.id = 'bnbradar-tooltip';
        tooltip.textContent = message;
        document.body.appendChild(tooltip);

        const rect = anchor.getBoundingClientRect();
        tooltip.style.top = `${rect.top - tooltip.offsetHeight - 10 + window.scrollY}px`;
        tooltip.style.right = '20px';

        setTimeout(() => {
            tooltip.style.opacity = '0';
            setTimeout(() => tooltip.remove(), 300);
        }, 4000);
    }

    // ─── Send Metadata to Background ─────────────────────────────

    function sendMetadataToBackground() {
        const metadata = extractMetadata();
        if (metadata) {
            chrome.runtime.sendMessage({ type: 'GET_LISTING_DATA', data: metadata });
        }
    }

    // ─── Message Listener ────────────────────────────────────────
    // Background service worker sends EXTRACT_PRICE when it can't find a price
    // from the SSR HTML fetch (Airbnb renders prices client-side via React).
    // We respond immediately by reading the live DOM.

    chrome.runtime.onMessage.addListener((msg) => {
        if (msg.type === 'EXTRACT_PRICE') {
            // Background service worker couldn't get a price from SSR HTML.
            // Try immediately (in case React has already rendered the booking widget),
            // then retry once after 3s as a safety net.
            const ci = msg.checkIn;
            const co = msg.checkOut;
            sendPriceToBackground(ci, co);
            setTimeout(() => sendPriceToBackground(ci, co), 3000);
        }
    });

    // ─── Initialize ──────────────────────────────────────────────

    function init() {
        const pageType = getPageType();

        if (pageType === 'listing') {
            sendMetadataToBackground();
            injectTrackButton();
            setTimeout(sendPriceToBackground, 3000);
        } else if (pageType === 'wishlist') {
            injectWishlistImportButton();
        }

        // Watch for SPA navigation
        let lastUrl = location.href;
        let navDebounceTimer = null;
        const observer = new MutationObserver(() => {
            if (location.href !== lastUrl) {
                lastUrl = location.href;
                clearTimeout(navDebounceTimer);
                navDebounceTimer = setTimeout(() => {
                    // Clean up old injections
                    document.getElementById('bnbradar-btn')?.remove();
                    document.getElementById('bnbradar-tooltip')?.remove();
                    document.getElementById('bnbradar-wishlist-bar')?.remove();

                    const newPageType = getPageType();
                    if (newPageType === 'listing') {
                        sendMetadataToBackground();
                        injectTrackButton();
                        setTimeout(sendPriceToBackground, 3000);
                    } else if (newPageType === 'wishlist') {
                        injectWishlistImportButton();
                    }
                }, 2000);
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(init, 1500));
    } else {
        setTimeout(init, 1500);
    }
})();
