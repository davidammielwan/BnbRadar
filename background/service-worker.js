// ─── BnbRadar – Background Service Worker ─────────────────

import { getTrackedListings, addListing, updateListing, addSnapshot, getSnapshots, getSettings } from '../shared/storage.js';
import { categorizePrice, getPriceTrend } from '../shared/pricing.js';
import {
    DEFAULT_CHECK_INTERVAL_MINUTES,
    AVAILABILITY_STATES,
    AIRBNB_API_KEY,
    MAX_RETRIES,
    RETRY_BACKOFF_MS,
    DEBUG,
    INTER_LISTING_DELAY_MS,
    NOTIFICATION_CLEAR_MS,
    FETCH_TIMEOUT_MS,
    MAX_NOTIFICATION_COOLDOWN_MS,
} from '../shared/constants.js';

import { sendGmailEmail, buildAvailabilityEmail, buildPriceDropEmail } from '../shared/gmail.js';
import { sendTelegramAlert } from '../shared/telegram.js';

// Verbose logging helpers — silenced in production builds (DEBUG = false in constants.js)
const log  = (...a) => { if (DEBUG) console.log('[BnbRadar]', ...a); };
const warn = (...a) => console.warn('[BnbRadar]', ...a);
const err  = (...a) => console.error('[BnbRadar]', ...a);

const CALENDAR_HASH = 'b23335819df0dc391a338d665e2ee2f5d3bff19181d05c0b39bc6c5aac403914';
const ALARM_NAME = 'bnbradar-check';

// ─── Lifecycle ───────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
    log('Installed.');
    setupAlarm();
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
    log('Startup.');
    setupAlarm();
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

async function setupAlarm() {
    const settings = await getSettings();
    const interval = settings.checkIntervalMinutes || DEFAULT_CHECK_INTERVAL_MINUTES;
    await chrome.alarms.clear(ALARM_NAME);
    chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: interval });
    log(`Alarm: every ${interval} min.`);
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== ALARM_NAME) return;
    await checkAllListings();
});

// ─── Messages ────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'CHECK_NOW') {
        handleCheckNow(msg.trackingId).then(sendResponse);
        return true;
    }
    if (msg.type === 'GET_LISTING_DATA') {
        handleListingData(msg.data);
    }
    if (msg.type === 'IMPORT_WISHLIST') {
        handleWishlistImport(msg.listings).then(sendResponse);
        return true;
    }
    if (msg.type === 'RESCHEDULE_ALARM') {
        setupAlarm().then(() => sendResponse({ success: true }));
        return true;
    }
    if (msg.type === 'CHECK_ALL') {
        checkAllListings().then(() => sendResponse({ success: true }));
        return true;
    }
    if (msg.type === 'ADD_AND_TRACK') {
        handleAddAndTrack(msg.data).then(sendResponse);
        return true;
    }
    if (msg.type === 'OPEN_PANEL_AT_LISTING') {
        if (sender.tab?.id && chrome.sidePanel?.open) {
            chrome.sidePanel.open({ tabId: sender.tab.id }).catch(() => {});
        }
    }
});

// ─── Check All ───────────────────────────────────────────────────

async function checkAllListings() {
    const rlData = await chrome.storage.local.get('bnbradarRateLimitedUntil');
    if (rlData.bnbradarRateLimitedUntil && Date.now() < rlData.bnbradarRateLimitedUntil) {
        log('Rate limit pause active — skipping this cycle');
        return;
    }

    const listings = await getTrackedListings();
    if (listings.length === 0) return;

    const settings = await getSettings();
    if (isQuietHours(settings)) return;

    for (const listing of listings) {
        try {
            await checkSingleListing(listing.trackingId);
            await sleep(INTER_LISTING_DELAY_MS);
        } catch (fetchErr) {
            err(`Error checking ${listing.id}:`, fetchErr);
        }
    }
}

// ─── Check Single Listing ────────────────────────────────────────

async function checkSingleListing(trackingId) {
    const listings = await getTrackedListings();
    const listing = listings.find(l => l.trackingId === trackingId);
    if (!listing) return;

    log(`Checking listing ${listing.id}...`);

    let result;
    try {
        result = await fetchListingData(listing);
    } catch (fetchErr) {
        err(`Fetch failed for ${listing.id}:`, fetchErr);
        await addSnapshot(trackingId, {
            timestamp: Date.now(),
            availabilityState: AVAILABILITY_STATES.UNKNOWN,
            nightlyPrice: null,
            totalPrice: null,
        });
        throw fetchErr;
    }

    if (!result) return;

    const previousStatus = listing.lastStatus;
    const previousPrice = listing.lastPrice;

    await addSnapshot(trackingId, {
        timestamp: Date.now(),
        availabilityState: result.availabilityState,
        nightlyPrice: result.nightlyPrice,
        totalPrice: result.totalPrice,
    });

    const updates = {
        lastStatus: result.availabilityState,
        lastChecked: Date.now(),
    };

    if (result.nightlyPrice) updates.lastPrice = result.nightlyPrice;
    else if (result.totalPrice) updates.lastPrice = result.totalPrice;
    if (result.title && !/error|oops|unexpected/i.test(result.title)) updates.title = result.title;
    if (result.image && result.image.includes('muscache.com')) updates.image = result.image;
    if (result.location) updates.location = result.location;
    if (result.lat) updates.lat = result.lat;
    if (result.lng) updates.lng = result.lng;
    if (result.checkInTime) updates.checkInTime = result.checkInTime;
    if (result.checkOutTime) updates.checkOutTime = result.checkOutTime;

    await updateListing(trackingId, updates);
    log(`Updated listing ${listing.id}:`, JSON.stringify(updates));

    // If no price was found from the HTML/calendar fetch, ask any open browser tab
    // that shows this listing to extract it from the live React-rendered DOM.
    if (!updates.lastPrice && listing.checkIn && listing.checkOut) {
        await requestPriceFromOpenTab(listing);
    }

    // ─── Notifications ─────────────────────────
    const settings = await getSettings();
    const notifUpdates = {};
    const currencySymbolMap = {
        SGD: 'S$', USD: '$', EUR: '€', GBP: '£', AUD: 'A$', CAD: 'C$',
        JPY: '¥', KRW: '₩', THB: '฿', MYR: 'RM', HKD: 'HK$', NZD: 'NZ$',
        CNY: '¥', INR: '₹', TWD: 'NT$', PHP: '₱', IDR: 'Rp',
    };
    const currencySymbol = currencySymbolMap[settings.currency || 'SGD'] || '$';
    const updatedListing = { ...listing, ...updates, currencySymbol };

    const notifCooldownOk = !listing.lastNotifiedStatus ||
        listing.lastNotifiedStatus !== result.availabilityState ||
        !listing.lastNotifiedAt ||
        (Date.now() - listing.lastNotifiedAt) > MAX_NOTIFICATION_COOLDOWN_MS;

    // Only fire "now available" when it was previously in an explicitly
    // unavailable state. This prevents a notification on the very first check
    // after adding a listing (previousStatus starts as 'unknown').
    const wasUnavailable =
        previousStatus === AVAILABILITY_STATES.UNAVAILABLE ||
        previousStatus === AVAILABILITY_STATES.PARTIALLY_AVAILABLE ||
        previousStatus === AVAILABILITY_STATES.NOT_BOOKABLE;

    if (
        notifCooldownOk &&
        settings.notifyOnAvailability !== false &&
        result.availabilityState === AVAILABILITY_STATES.FULLY_AVAILABLE &&
        wasUnavailable
    ) {
        const t = `🏠 ${listing.title || 'Listing'} is available!`;
        const b = `Your dates (${listing.checkIn} → ${listing.checkOut}) opened up. Book now!`;
        sendNotification(t, b, listing.url);
        incrementBadge();
        notifUpdates.lastNotifiedStatus = result.availabilityState;
        notifUpdates.lastNotifiedAt = Date.now();
        notifyTelegram(settings, { type: 'available', listing: updatedListing });
        if (settings.emailEnabled && settings.emailAddress) {
            sendGmailEmail({
                to: settings.emailAddress,
                subject: t,
                htmlBody: buildAvailabilityEmail(updatedListing, 'available'),
            }).catch(e => warn('Gmail send failed:', e.message));
        }
    }

    if (
        notifCooldownOk &&
        settings.notifyOnAvailability !== false &&
        result.availabilityState === AVAILABILITY_STATES.UNAVAILABLE &&
        (previousStatus === AVAILABILITY_STATES.FULLY_AVAILABLE || previousStatus === AVAILABILITY_STATES.PARTIALLY_AVAILABLE)
    ) {
        const t = `❌ ${listing.title || 'Listing'} is no longer available`;
        const b = `Your dates (${listing.checkIn} → ${listing.checkOut}) are now blocked.`;
        sendNotification(t, b, listing.url);
        incrementBadge();
        notifUpdates.lastNotifiedStatus = result.availabilityState;
        notifUpdates.lastNotifiedAt = Date.now();
        notifyTelegram(settings, { type: 'unavailable', listing: updatedListing });
        if (settings.emailEnabled && settings.emailAddress) {
            sendGmailEmail({
                to: settings.emailAddress,
                subject: t,
                htmlBody: buildAvailabilityEmail(updatedListing, 'unavailable'),
            }).catch(e => warn('Gmail send failed:', e.message));
        }
    }

    // previousPrice guard ensures we never fire a price drop on the very first
    // check — there's no baseline to compare against until at least one prior
    // check has stored a price.
    if (
        settings.notifyOnPriceDrop !== false &&
        previousPrice && result.nightlyPrice &&
        result.nightlyPrice < previousPrice &&
        listing.lastChecked  // confirms this is not the first-ever check
    ) {
        const dropPct = Math.round(((previousPrice - result.nightlyPrice) / previousPrice) * 100);
        if (dropPct >= (settings.priceDropThresholdPercent || 5)) {
            const t = `💰 Price dropped ${dropPct}%!`;
            const b = `${listing.title}: $${previousPrice} → $${result.nightlyPrice}/night`;
            sendNotification(t, b, listing.url);
            incrementBadge();
            updates.lastNotifiedStatus = result.availabilityState;
            updates.lastNotifiedAt = Date.now();
            notifyTelegram(settings, { type: 'priceDrop', listing: updatedListing, previousPrice, newPrice: result.nightlyPrice });
            if (settings.emailEnabled && settings.emailAddress) {
                sendGmailEmail({
                    to: settings.emailAddress,
                    subject: t,
                    htmlBody: buildPriceDropEmail(updatedListing, previousPrice, result.nightlyPrice, dropPct),
                }).catch(e => warn('Gmail send failed:', e.message));
            }
        }
    }

    if (Object.keys(notifUpdates).length > 0) {
        await updateListing(trackingId, notifUpdates);
    }

    // Per-listing price alert
    const newPrice = updates.lastPrice || listing.lastPrice;
    if (listing.priceAlertTarget && newPrice && newPrice <= listing.priceAlertTarget) {
        const t = `🎯 Price alert! ${listing.title || 'Listing'} is below your target`;
        const b = `Now ${currencySymbol}${newPrice}/night — your target was ${currencySymbol}${listing.priceAlertTarget}`;
        sendNotification(t, b, listing.url);
        incrementBadge();
        notifyTelegram(settings, { type: 'priceTarget', listing: { ...listing, currencySymbol }, newPrice });
        await updateListing(trackingId, { priceAlertTarget: null }); // auto-clear after firing
    }
}

function notifyTelegram(settings, alert) {
    if (!settings.telegramEnabled || !settings.telegramCode) return;
    sendTelegramAlert(settings.telegramCode, alert)
        .then(ok => { if (!ok) warn('Telegram send failed'); })
        .catch(e => warn('Telegram send failed:', e.message));
}

async function handleCheckNow(trackingId) {
    try {
        await checkSingleListing(trackingId);
        return { success: true };
    } catch (fetchErr) {
        return { success: false, error: fetchErr.message };
    }
}

// ─── Fetch Listing Data ───────────────────────────────────────────
// Fetches the Airbnb SSR HTML directly from the service worker (no tabs, no windows).
// Chrome extension service workers bypass CORS for host_permissions domains, so
// this fetch is invisible to the user's browsing session and won't trigger rate-limiting.

async function fetchListingData(listing, attempt = 1) {
    try {
        const settings = await getSettings();
        const userCurrency = settings.currency || 'SGD';

        let baseUrl;
        try {
            const u = new URL(listing.url);
            baseUrl = `${u.origin}/rooms/${listing.id}`;
        } catch { baseUrl = `https://www.airbnb.com/rooms/${listing.id}`; }

        const params = [];
        if (listing.checkIn) params.push(`check_in=${listing.checkIn}`);
        if (listing.checkOut) params.push(`check_out=${listing.checkOut}`);
        if (userCurrency) params.push(`currency=${userCurrency}`);
        const url = params.length > 0 ? `${baseUrl}?${params.join('&')}` : baseUrl;

        log(`Fetching: ${url}`);
        const html = await fetchPageHtml(url);
        const data = parseHtml(html);
        log(' Parsed:', JSON.stringify({
            title: data.title?.substring(0, 40),
            perNightPrice: data.perNightPrice,
            totalPrice: data.totalPrice,
            hasImage: !!data.image,
            availabilityStatus: data.availabilityStatus,
        }));

        const nights = Math.max(1, Math.ceil(
            (new Date(listing.checkOut) - new Date(listing.checkIn)) / 86400000
        ));
        let nightlyPrice = null, totalPrice = null;
        if (data.totalPrice > 0) {
            totalPrice = data.totalPrice;
            nightlyPrice = Math.round(totalPrice / nights);
        } else if (data.perNightPrice > 0) {
            nightlyPrice = data.perNightPrice;
            totalPrice = nightlyPrice * nights;
        }

        let availabilityState =
            data.availabilityStatus === 'available' ? AVAILABILITY_STATES.FULLY_AVAILABLE :
            data.availabilityStatus === 'unavailable' ? AVAILABILITY_STATES.UNAVAILABLE :
            AVAILABILITY_STATES.UNKNOWN;

        if (listing.checkIn && listing.checkOut) {
            try {
                const calMonths = await fetchCalendar(listing.id, listing.checkIn, listing.checkOut, userCurrency);
                if (calMonths) {
                    const cal = analyzeCalendar(calMonths, listing.checkIn, listing.checkOut);
                    const totalDays = cal.available + cal.blocked;
                    if (totalDays > 0) {
                        if (cal.minStayIssue) availabilityState = AVAILABILITY_STATES.NOT_BOOKABLE;
                        else if (cal.blocked === 0) availabilityState = AVAILABILITY_STATES.FULLY_AVAILABLE;
                        else if (cal.available > 0) availabilityState = AVAILABILITY_STATES.PARTIALLY_AVAILABLE;
                        else availabilityState = AVAILABILITY_STATES.UNAVAILABLE;
                        log(`Calendar overrides: ${availabilityState}`);
                    }
                    // Calendar API uses the user's session — most reliable price source
                    if (cal.nightlyPrice && !nightlyPrice) {
                        nightlyPrice = cal.nightlyPrice;
                        totalPrice = nightlyPrice * nights;
                        log(`Price from calendar API: ${nightlyPrice}`);
                    }
                }
            } catch (fetchErr) {
                warn('Calendar override failed:', fetchErr.message);
            }
        }

        // Fallback 1: base page without dates → standing nightly rate
        if (!nightlyPrice && listing.id) {
            try {
                const basePriceUrl = `${baseUrl}?currency=${userCurrency}`;
                log(' Fetching base page for price:', basePriceUrl);
                const baseHtml = await fetchPageHtml(basePriceUrl);
                const baseData = parseHtml(baseHtml);
                if (baseData.perNightPrice > 0) nightlyPrice = baseData.perNightPrice;
                else if (baseData.totalPrice > 0) nightlyPrice = Math.round(baseData.totalPrice / nights);
                log(' Base page price:', nightlyPrice);
            } catch (e) {
                warn(' Base page price fetch failed:', e.message);
            }
        }

        // Fallback 2: shift the stay ±1 month and fetch both in parallel — average the results
        if (!nightlyPrice && listing.id && listing.checkIn && listing.checkOut) {
            try {
                const ci = new Date(listing.checkIn + 'T00:00:00');
                const durationMs = new Date(listing.checkOut + 'T00:00:00') - ci;
                const fmt = d => d.toISOString().split('T')[0];
                const altUrls = [-1, 1].map(m => {
                    const altCi = new Date(ci);
                    altCi.setMonth(altCi.getMonth() + m);
                    const altCo = new Date(altCi.getTime() + durationMs);
                    return `${baseUrl}?check_in=${fmt(altCi)}&check_out=${fmt(altCo)}&currency=${userCurrency}`;
                });
                log(' Alt-date price fetch (±1 month):', altUrls);
                const altResults = await Promise.all(
                    altUrls.map(u => fetchPageHtml(u).then(h => parseHtml(h)).catch(() => null))
                );
                const altPrices = altResults
                    .filter(d => d)
                    .map(d => d.perNightPrice > 0 ? d.perNightPrice : (d.totalPrice > 0 ? Math.round(d.totalPrice / nights) : null))
                    .filter(p => p > 0);
                if (altPrices.length > 0) {
                    nightlyPrice = Math.round(altPrices.reduce((a, b) => a + b, 0) / altPrices.length);
                    log(`Alt-date avg price: ${nightlyPrice} (${altPrices.length} result(s))`);
                }
            } catch (e) {
                warn(' Alt-date price fetch failed:', e.message);
            }
        }

        return {
            availabilityState, nightlyPrice, totalPrice,
            title: data.title || null,
            image: data.image || null,
            location: data.location || null,
            lat: data.lat || null,
            lng: data.lng || null,
            checkInTime: data.checkInTime || null,
            checkOutTime: data.checkOutTime || null,
        };

    } catch (fetchErr) {
        err(`Fetch attempt ${attempt} failed:`, fetchErr);
        if (attempt < MAX_RETRIES) {
            await sleep(RETRY_BACKOFF_MS * attempt);
            return fetchListingData(listing, attempt + 1);
        }
        throw fetchErr;
    }
}

// ─── HTML Fetch + Parse ───────────────────────────────────────────

async function fetchPageHtml(url) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const response = await fetch(url, {
            credentials: 'omit',
            headers: {
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.5',
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Cache-Control': 'no-cache',
            },
            signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (response.status === 429 || response.status === 403) {
            await chrome.storage.local.set({ bnbradarRateLimitedUntil: Date.now() + 10 * 60 * 1000 });
            warn(`Rate limited by Airbnb (${response.status}) — checks paused for 10 min`);
        }
        if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
        return response.text();
    } catch (fetchErr) {
        clearTimeout(timeoutId);
        if (fetchErr.name === 'AbortError') throw new Error('Fetch timed out after 15s');
        throw fetchErr;
    }
}

function parseHtml(html) {
    if (/<title[^>]*>[^<]*(500|404|503)[^<]*<\/title>/i.test(html)) {
        throw new Error('Airbnb returned an error page');
    }

    const result = {};

    // Title — try both attribute orders for og:title
    const ogTitle = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)
        || html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:title"/i);
    result.title = ogTitle ? decodeHtmlEntities(ogTitle[1]) : null;
    if (!result.title) {
        const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        result.title = titleTag ? decodeHtmlEntities(titleTag[1]).replace(/ - Airbnb$/, '').trim() : null;
    }
    if (!result.title || /error|oops|unexpected|not found/i.test(result.title)) {
        throw new Error('Bad page title: ' + result.title);
    }

    // Image — og:image or muscache CDN
    const ogImage = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)
        || html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/i);
    result.image = ogImage ? ogImage[1] : null;
    if (!result.image) {
        const cdnM = html.match(/https:\/\/a0\.muscache\.com\/im\/pictures\/[^"'\s]+\.(?:jpg|webp|jpeg)/i);
        result.image = cdnM ? cdnM[0] : null;
    }

    // Lat/Lng from embedded JSON
    const latM = html.match(/"lat"\s*:\s*([-\d.]+)/);
    const lngM = html.match(/"lng"\s*:\s*([-\d.]+)/);
    if (latM) result.lat = parseFloat(latM[1]);
    if (lngM) result.lng = parseFloat(lngM[1]);

    // Check-in/out times
    const ciM = html.match(/"checkInTime"\s*:\s*"([^"]+)"/i);
    const coM = html.match(/"checkOutTime"\s*:\s*"([^"]+)"/i);
    if (ciM) result.checkInTime = ciM[1];
    if (coM) result.checkOutTime = coM[1];

    // Location from ld+json structured data
    const ldM = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i);
    if (ldM) {
        try {
            const ld = JSON.parse(ldM[1]);
            result.location = ld.address?.addressLocality || ld.address?.addressRegion || null;
        } catch {}
    }

    // ── Price extraction ─────────────────────────────────────────────
    // Prices live in __NEXT_DATA__ JSON (inside <script> tags), NOT in visible HTML.
    // Strategies 1-4 scan raw HTML before tag-stripping so they find JSON-embedded prices.

    function px(str) {
        const n = Math.round(parseFloat((str || '').replace(/,/g, '')));
        return n >= 5 ? n : null;
    }

    // 0. Parse __NEXT_DATA__ JSON and do a targeted recursive search
    //    (must happen before script-stripping destroys the data)
    if (!result.perNightPrice && !result.totalPrice) {
        const ndM = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]+?)<\/script>/);
        if (ndM) {
            try {
                result._ndPrice = findPriceInJson(JSON.parse(ndM[1]));
                if (result._ndPrice?.perNight) result.perNightPrice = result._ndPrice.perNight;
                else if (result._ndPrice?.total) result.totalPrice = result._ndPrice.total;
            } catch {}
        }
    }

    // 1. og:description — SSR meta tag, often contains "S$142 per night"
    if (!result.perNightPrice) {
        const descM = html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]+)"/i)
            || html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:description"/i);
        if (descM) {
            const m = descM[1].match(/(?:[A-Z]{1,2}\$|[$€£¥₩])\s*([\d,]+(?:\.\d+)?)\s*(?:[A-Z]{3}\s*)?(?:per\s*night|\/\s*night)/i);
            if (m) result.perNightPrice = px(m[1]);
        }
    }

    // 2. Raw HTML per-night pattern — catches JSON strings like "S$142 per night" inside __NEXT_DATA__
    if (!result.perNightPrice) {
        const rawPn = html.match(/(?:[A-Z]{1,2}\$|[$€£¥₩])\s*([\d,]+(?:\.\d+)?)\s*(?:[A-Z]{3}\s*)?(?:\/|per\s*)night/i);
        if (rawPn) result.perNightPrice = px(rawPn[1]);
    }

    // 3. Raw HTML total-for-stay — catches "$285 SGD for 2 nights" in JSON or text
    if (!result.perNightPrice && !result.totalPrice) {
        const rawTot = html.match(/(?:[A-Z]{1,2}\$|[$€£¥₩])\s*([\d,]+(?:\.\d+)?)\s*(?:[A-Z]{3}\s*)?for\s+\d+\s*nights?/i);
        if (rawTot) result.totalPrice = px(rawTot[1]);
    }

    // 4. JSON amount fields: {"amount":142,"currency":"SGD"} or {"amount":142,"amountFormatted":"..."}
    if (!result.perNightPrice && !result.totalPrice) {
        const jAmt = html.match(/"amount"\s*:\s*(\d+(?:\.\d+)?)\s*,\s*"(?:currency|amountFormatted|amount_formatted|formattedAmount)"/i)
            || html.match(/"(?:currency|amountFormatted|amount_formatted|formattedAmount)"\s*:[^,}]{0,60},\s*"amount"\s*:\s*(\d+(?:\.\d+)?)/i);
        if (jAmt) result.perNightPrice = px(jAmt[1]);
    }

    // 5. Nested JSON price objects: {"displayPricePerNight":{"amount":142,...}} or {"rate":{"amount":142,"currency":...}}
    if (!result.perNightPrice && !result.totalPrice) {
        const jNested = html.match(/"(?:displayPricePerNight|pricePerNight|nightlyRate|nightly_rate|basePrice)"\s*:\s*\{[^}]{0,200}"amount"\s*:\s*(\d+(?:\.\d+)?)/i)
            || html.match(/"(?:rate|price)"\s*:\s*\{[^}]{0,200}"amount"\s*:\s*(\d+(?:\.\d+)?)[^}]{0,100}"currency"/i);
        if (jNested) result.perNightPrice = px(jNested[1]);
    }

    // 6. Visible text fallback — strip scripts last, only if all raw-HTML strategies failed
    const text = html
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ');

    if (!result.perNightPrice && !result.totalPrice) {
        const txtPn = text.match(/(?:[A-Z]{1,2}\$|[$€£¥₩])\s*([\d,]+)\s*(?:[A-Z]{3}\s*)?(?:\/|per)\s*night/i);
        if (txtPn) result.perNightPrice = px(txtPn[1]);
    }
    if (!result.perNightPrice && !result.totalPrice) {
        const txtTot = text.match(/(?:[A-Z]{1,2}\$|[$€£¥₩])\s*([\d,]+)\s*(?:[A-Z]{3}\s*)?for\s+\d+\s*nights?/i);
        if (txtTot) result.totalPrice = px(txtTot[1]);
    }

    // Availability from rendered text
    const lower = text.toLowerCase();
    if (lower.includes('these dates are unavailable') ||
        lower.includes('dates are not available') ||
        lower.includes('no longer available') ||
        lower.includes('this listing is unavailable')) {
        result.availabilityStatus = 'unavailable';
    } else if (text.includes('Reserve') || text.includes('Book now')) {
        result.availabilityStatus = 'available';
    } else {
        result.availabilityStatus = 'unknown';
    }

    return result;
}

// Recursively search parsed JSON for Airbnb price data
function findPriceInJson(obj, parentKey = '', depth = 0) {
    if (depth > 25 || !obj || typeof obj !== 'object') return null;

    // {amount: 142, currency: "SGD"} or {amount: 142, amountFormatted: "S$142"}
    if (typeof obj.amount === 'number' && obj.amount >= 5) {
        if (obj.currency || obj.amountFormatted || obj.amount_formatted || obj.formattedAmount) {
            const pkLower = parentKey.toLowerCase();
            if (pkLower.includes('night') || pkLower.includes('daily') || pkLower.includes('rate') || pkLower.includes('base')) {
                return { perNight: Math.round(obj.amount) };
            }
            return { perNight: Math.round(obj.amount) };
        }
    }

    // {price: "S$142", qualifier: "per night"} or {price: "S$142", label: "per night"}
    if (typeof obj.price === 'string' || typeof obj.formattedPrice === 'string') {
        const priceStr = obj.price || obj.formattedPrice || '';
        const qualifier = (obj.qualifier || obj.label || obj.accessibilityLabel || '').toLowerCase();
        const m = priceStr.match(/(?:[A-Z]{1,2}\$|[$€£¥₩])([\d,]+)/);
        if (m) {
            const p = Math.round(parseFloat(m[1].replace(/,/g, '')));
            if (p >= 5) {
                if (qualifier.includes('night')) return { perNight: p };
                if (qualifier.includes('total') || qualifier.includes('for')) return { total: p };
            }
        }
    }

    // {accessibilityLabel: "S$142 per night"}
    if (typeof obj.accessibilityLabel === 'string') {
        const al = obj.accessibilityLabel;
        const pnM = al.match(/(?:[A-Z]{1,2}\$|[$€£¥₩])([\d,]+)\s*per\s*night/i);
        if (pnM) return { perNight: Math.round(parseFloat(pnM[1].replace(/,/g, ''))) };
    }

    for (const [key, val] of Object.entries(obj)) {
        if (typeof val === 'object') {
            const found = findPriceInJson(val, key, depth + 1);
            if (found) return found;
        }
    }
    return null;
}

function decodeHtmlEntities(str) {
    return str
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}

// ─── Fetch Calendar (per-day availability) ───────────────────────

async function fetchCalendar(listingId, checkIn, checkOut, currency = 'SGD') {
    try {
        const startDate = new Date(checkIn);
        const endDate = new Date(checkOut);
        const monthCount = Math.max(
            1,
            (endDate.getFullYear() - startDate.getFullYear()) * 12 +
            endDate.getMonth() - startDate.getMonth() + 1
        );

        const variables = {
            request: {
                count: monthCount,
                listingId: String(listingId),
                month: startDate.getMonth() + 1,
                year: startDate.getFullYear(),
                returnPropertyLevelCalendarIfApplicable: false,
            }
        };

        const params = new URLSearchParams({
            operationName: 'PdpAvailabilityCalendar',
            locale: 'en-SG',
            currency,
            variables: JSON.stringify(variables),
            extensions: JSON.stringify({
                persistedQuery: { version: 1, sha256Hash: CALENDAR_HASH }
            }),
        });

        const calController = new AbortController();
        const calTimeoutId = setTimeout(() => calController.abort(), FETCH_TIMEOUT_MS);
        let response;
        try {
            response = await fetch(
                `https://www.airbnb.com/api/v3/PdpAvailabilityCalendar?${params}`,
                {
                    credentials: 'include',
                    headers: {
                        'Accept': 'application/json',
                        'X-Airbnb-API-Key': AIRBNB_API_KEY,
                    },
                    signal: calController.signal,
                }
            );
            clearTimeout(calTimeoutId);
        } catch (fetchErr) {
            clearTimeout(calTimeoutId);
            if (fetchErr.name === 'AbortError') throw new Error('Fetch timed out after 15s');
            throw fetchErr;
        }

        if (response.status === 400) {
            warn('Calendar API returned 400 — query hash may need updating (CALENDAR_HASH in service-worker.js)');
        }
        if (!response.ok) {
            warn('Calendar API HTTP', response.status);
            return null;
        }

        const data = await response.json();
        log(' Calendar raw keys:', JSON.stringify(Object.keys(data?.data || {})));

        return data?.data?.merlin?.pdpAvailabilityCalendar?.calendarMonths
            || data?.data?.presentation?.stayProductDetailPage?.sections?.availability?.calendarMonths
            || data?.data?.presentation?.pdpAvailabilityCalendar?.calendarMonths
            || null;

    } catch (fetchErr) {
        warn('Calendar fetch error:', fetchErr.message);
        return null;
    }
}

// ─── Analyze Calendar ────────────────────────────────────────────

function analyzeCalendar(calendarMonths, checkIn, checkOut) {
    const startDate = new Date(checkIn);
    const endDate = new Date(checkOut);
    let available = 0, blocked = 0, minStayIssue = false;
    const dayPrices = [];

    if (!Array.isArray(calendarMonths)) return { available: 0, blocked: 0, minStayIssue: false, nightlyPrice: null };

    for (const month of calendarMonths) {
        if (!month.days) continue;
        for (const day of month.days) {
            const d = new Date(day.calendarDate || day.date);
            if (d >= startDate && d < endDate) {
                // Extract per-day price from whichever field Airbnb uses
                const p = day.price?.price
                    || day.price?.amount
                    || day.localPrice
                    || day.nativePrice?.price
                    || null;
                if (p && p > 0) {
                    dayPrices.push(Math.round(p));
                } else if (day.price?.localPriceFormatted || day.price?.priceString) {
                    const fmt = day.price.localPriceFormatted || day.price.priceString || '';
                    const m = fmt.match(/([\d,]+)/);
                    if (m) dayPrices.push(parseInt(m[1].replace(/,/g, ''), 10));
                }

                if (day.available) {
                    available++;
                    if (day.minNights) {
                        const nights = Math.ceil((endDate - startDate) / 86400000);
                        if (nights < day.minNights) minStayIssue = true;
                    }
                } else {
                    blocked++;
                }
            }
        }
    }

    const nightlyPrice = dayPrices.length > 0
        ? Math.round(dayPrices.reduce((a, b) => a + b, 0) / dayPrices.length)
        : null;

    log(`Calendar analysis: ${available} avail, ${blocked} blocked, minStayIssue=${minStayIssue}, price=${nightlyPrice}`);
    return { available, blocked, minStayIssue, nightlyPrice };
}

// ─── Badge Counter ───────────────────────────────────────────────

async function incrementBadge() {
    const data = await chrome.storage.local.get('bnbradarBadgeCount');
    const count = (data.bnbradarBadgeCount || 0) + 1;
    await chrome.storage.local.set({ bnbradarBadgeCount: count });
    chrome.action.setBadgeText({ text: String(count) });
    chrome.action.setBadgeBackgroundColor({ color: '#FF385C' });
}

// ─── Chrome Notifications ────────────────────────────────────────

function sendNotification(title, message, url) {
    const notifId = `bnbradar-${Date.now()}`;
    chrome.notifications.create(notifId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title, message,
        priority: 2,
        requireInteraction: true,
    });

    if (url) {
        const handler = (clickedId) => {
            if (clickedId === notifId) {
                chrome.tabs.create({ url });
                chrome.notifications.onClicked.removeListener(handler);
            }
        };
        chrome.notifications.onClicked.addListener(handler);
    }

    setTimeout(() => chrome.notifications.clear(notifId), NOTIFICATION_CLEAR_MS);
}

// ─── Request Price From Open Tab ─────────────────────────────────
// When the service worker can't find a price from SSR HTML (Airbnb renders
// prices client-side via React), we ask any already-open browser tab that
// is showing this listing to extract the price from its live DOM and send it back.

async function requestPriceFromOpenTab(listing) {
    const domains = [
        'airbnb.com', 'airbnb.co.uk', 'airbnb.ca', 'airbnb.com.au',
        'airbnb.com.sg', 'airbnb.co.kr', 'airbnb.co.in',
    ];

    try {
        for (const domain of domains) {
            const tabs = await chrome.tabs.query({
                url: `*://www.${domain}/rooms/${listing.id}*`,
            });
            for (const tab of tabs) {
                try {
                    // Check whether this tab already shows the correct dates
                    const tabSearchParams = new URL(tab.url).searchParams;
                    const tabCi = tabSearchParams.get('check_in');
                    const tabCo = tabSearchParams.get('check_out');
                    const datesMatch = tabCi === listing.checkIn && tabCo === listing.checkOut;

                    if (datesMatch) {
                        // Tab is already on the right URL — ask content script to extract now
                        chrome.tabs.sendMessage(tab.id, {
                            type: 'EXTRACT_PRICE',
                            checkIn: listing.checkIn,
                            checkOut: listing.checkOut,
                        });
                        log(`Sent EXTRACT_PRICE to tab ${tab.id} (dates match)`);
                    }
                } catch { /* tab may not be accessible */ }
            }
        }
    } catch (fetchErr) {
        warn(' requestPriceFromOpenTab error:', fetchErr.message);
    }
}

// ─── Content Script Data ─────────────────────────────────────────

async function handleListingData(data) {
    if (!data?.listingId) return;
    const listings = await getTrackedListings();
    for (const listing of listings) {
        if (listing.id === data.listingId) {
            const updates = {};
            if (data.title) updates.title = data.title;
            if (data.image) updates.image = data.image;
            if (data.location) updates.location = data.location;
            if (data.lat) updates.lat = data.lat;
            if (data.lng) updates.lng = data.lng;
            // Accept price from content script when dates match the tracked listing
            if (data.pricePerNight && data.checkIn && data.checkOut) {
                if (listing.checkIn === data.checkIn && listing.checkOut === data.checkOut) {
                    updates.lastPrice = data.pricePerNight;
                    log(`Price from content script: ${data.pricePerNight}/night for ${data.checkIn}→${data.checkOut}`);
                }
            }
            if (Object.keys(updates).length > 0) {
                await updateListing(listing.trackingId, updates);
                log(`Updated from content script: ${listing.id}`);
            }
        }
    }
}

// ─── Add & Track (from content script button) ────────────────────

async function handleAddAndTrack(data) {
    if (!data?.listingId || !data?.checkIn || !data?.checkOut) {
        return { success: false, error: 'Missing listing ID or dates' };
    }
    try {
        const newListing = await addListing({
            id: data.listingId,
            url: data.url || `https://www.airbnb.com/rooms/${data.listingId}`,
            title: data.title || `Airbnb #${data.listingId}`,
            image: data.image || null,
            location: data.location || null,
            lat: data.lat || null,
            lng: data.lng || null,
            checkIn: data.checkIn,
            checkOut: data.checkOut,
            folder: null,
        });
        // Save price immediately if the content script captured it
        if (data.pricePerNight) {
            await updateListing(newListing.trackingId, { lastPrice: data.pricePerNight });
        }
        // Run the initial availability check
        await checkSingleListing(newListing.trackingId);
        return { success: true };
    } catch (addErr) {
        if (addErr.message?.includes('Already tracking')) {
            return { success: false, error: 'already_tracking' };
        }
        err('ADD_AND_TRACK failed:', addErr);
        return { success: false, error: addErr.message };
    }
}

// ─── Wishlist Import ─────────────────────────────────────────────

async function handleWishlistImport(wishlistListings) {
    if (!Array.isArray(wishlistListings)) return { success: false };
    let imported = 0, skipped = 0;
    for (const item of wishlistListings) {
        try {
            await addListing({
                id: item.id,
                url: item.url || `https://www.airbnb.com/rooms/${item.id}`,
                title: item.title || `Airbnb #${item.id}`,
                image: item.image || null,
                location: item.location || null,
                checkIn: item.checkIn || '',
                checkOut: item.checkOut || '',
            });
            imported++;
        } catch { skipped++; }
    }
    return { success: true, imported, skipped };
}

// ─── Utilities ───────────────────────────────────────────────────

function isQuietHours(settings) {
    if (!settings.quietHoursStart || !settings.quietHoursEnd) return false;
    const hour = new Date().getHours();
    const start = parseInt(settings.quietHoursStart, 10);
    const end = parseInt(settings.quietHoursEnd, 10);
    return start < end ? (hour >= start && hour < end) : (hour >= start || hour < end);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
