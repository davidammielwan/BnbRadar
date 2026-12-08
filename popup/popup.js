// ─── BnbRadar – Popup Logic (v2) ──────────────────────────
// Dashboard, folders, detail view with map + price history, settings.

import {
    getTrackedListings, addListing, removeListing, updateListing,
    bulkRemoveListings, bulkUpdateListings,
    getSnapshots, getFolders, addFolder, removeFolder, saveFolders, getSettings, saveSettings,
} from '../shared/storage.js';
import { createTelegramCode, sendTelegramAlert } from '../shared/telegram.js';
import { categorizePrice, getPriceTrend } from '../shared/pricing.js';
import { AIRBNB_LISTING_URL_PATTERN, AVAILABILITY_LABELS, AVAILABILITY_STATES, TOAST_DURATION_MS, LOADING_OVERLAY_TIMEOUT_MS, TELEGRAM_BOT_USERNAME } from '../shared/constants.js';
import { sendGmailEmail, buildAvailabilityEmail, buildPriceDropEmail } from '../shared/gmail.js';
import { getCurrencySymbol, getExchangeRates, convertFromSGD } from '../shared/currency.js';

// ─── DOM ─────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

const dashboardView = $('dashboard-view');
const detailView = $('detail-view');
const settingsView = $('settings-view');
const emptyState = $('empty-state');
const listingsContainer = $('listings-container');
const footerBar = $('footer-bar');
const footerCount = $('footer-count');
const tabBar = $('tab-bar');

const addModal = $('add-modal');
const addForm = $('add-form');
const inputUrl = $('input-url');
const inputTitle = $('input-title');
const inputCheckin = $('input-checkin');
const inputCheckout = $('input-checkout');
const urlError = $('url-error');
const folderSelectWrap = $('folder-select-wrap');

const folderModal = $('folder-modal');
const folderForm = $('folder-form');
const inputFolderName = $('input-folder-name');
const folderEmojiPicker = $('folder-emoji-picker');

const toastContainer = $('toast-container');

// ─── State ───────────────────────────────────────────────────────
let currentTrackingId = null;
let activeFolder = 'all';
let selectedFolderId = null;
let selectedEmoji = '📍';
let currencySymbol = 'S$';
let selectedCurrency = 'SGD';
let exchangeRates = null; // live rates fetched from open.er-api.com (base: SGD)
let overlayTimeoutId = null;

// ─── Sort & Filter State ─────────────────────────────────────────
let sortBy = 'default';
let filterMinRating = null;       // null | number
let filterNightsRange = null;     // null | '1-3' | '4-7' | '8+'
let filterLocations = new Set();  // empty = all locations
// Pending state (inside filter modal, before Apply is tapped)
let _pendingRating = null;
let _pendingNights = null;
let _pendingLocations = new Set();

let selectMode = false;
let selectedTrackingIds = new Set();
let assignFolderTarget = null; // folderId chosen in assign-folder modal

let searchQuery = '';
let searchDebounceTimer = null;

let showPastTrips = false;

// ─── Currency helper ─────────────────────────────────────────────
// Converts a SGD price to the currently selected display currency.
// Falls back to the raw SGD value if rates haven't loaded yet.
function toDisplay(priceSGD) {
    return convertFromSGD(priceSGD, selectedCurrency, exchangeRates) ?? priceSGD;
}

// ─── Loading Overlay ─────────────────────────────────────────────
function showLoadingOverlay() {
    $('loading-overlay').classList.remove('hidden');
    overlayTimeoutId = setTimeout(() => hideLoadingOverlay(), LOADING_OVERLAY_TIMEOUT_MS);
}

function hideLoadingOverlay() {
    if (overlayTimeoutId) { clearTimeout(overlayTimeoutId); overlayTimeoutId = null; }
    $('loading-overlay').classList.add('hidden');
}

// ─── Storage Auto-Refresh ────────────────────────────────────────
// When the background or content script updates lastPrice or lastStatus,
// refresh the detail view live — no need to close/reopen the popup.
let storageRefreshTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
        if (changes.trackedListings) {
            clearTimeout(storageRefreshTimer);
            if (currentTrackingId) {
                // Detail view open — refresh the card live
                storageRefreshTimer = setTimeout(() => showDetail(currentTrackingId), 300);
            } else if (!dashboardView.classList.contains('hidden')) {
                // Dashboard visible — re-render so new listings appear immediately
                storageRefreshTimer = setTimeout(() => renderDashboard(), 300);
            }
        }
        if (changes.bnbradarPendingNav?.newValue) {
            const pendingId = changes.bnbradarPendingNav.newValue;
            chrome.storage.local.remove('bnbradarPendingNav');
            getTrackedListings().then(listings => {
                const match = listings.find(l => l.id === pendingId);
                if (match) showDetail(match.trackingId);
            });
        }
    }
});

// ─── Init ────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
    const today = new Date().toISOString().split('T')[0];
    inputCheckin.min = today;
    inputCheckout.min = today;
    inputCheckin.addEventListener('change', () => {
        inputCheckout.min = inputCheckin.value;
        if (inputCheckout.value && inputCheckout.value < inputCheckin.value) inputCheckout.value = inputCheckin.value;
    });

    // First-launch: show settings if email not configured yet
    const settings = await getSettings();
    selectedCurrency = settings.currency || 'SGD';
    currencySymbol = getCurrencySymbol(selectedCurrency);
    // Load exchange rates in the background — UI renders immediately, prices update once rates arrive
    getExchangeRates().then(rates => { exchangeRates = rates; });

    // Navigate directly to a listing if triggered from Airbnb page button
    const pendingData = await chrome.storage.local.get('bnbradarPendingNav');
    if (pendingData.bnbradarPendingNav) {
        const pendingId = pendingData.bnbradarPendingNav;
        await chrome.storage.local.remove('bnbradarPendingNav');
        const allListings = await getTrackedListings();
        const pendingMatch = allListings.find(l => l.id === pendingId);
        if (pendingMatch) { await showDetail(pendingMatch.trackingId); return; }
    }

    // Clear badge when panel is opened
    chrome.storage.local.set({ bnbradarBadgeCount: 0 });
    chrome.action.setBadgeText({ text: '' });

    renderDashboard();
});

// ─── Event Listeners ─────────────────────────────────────────────
$('btn-add').addEventListener('click', openAddModal);
$('btn-check-all').addEventListener('click', async () => {
    if (!navigator.onLine) { showToast('No internet connection', 'error'); return; }
    showLoadingOverlay();
    try {
        await chrome.runtime.sendMessage({ type: 'CHECK_ALL' });
        showToast('All listings refreshed!', 'success');
        await renderDashboard();
    } catch { showToast('Refresh failed', 'error'); }
    finally { hideLoadingOverlay(); }
});
$('btn-add-empty').addEventListener('click', openAddModal);
$('btn-cancel').addEventListener('click', closeAddModal);
addModal.addEventListener('click', (e) => { if (e.target === addModal) closeAddModal(); });
addForm.addEventListener('submit', handleAddListing);

$('btn-back').addEventListener('click', showDashboard);
$('btn-remove').addEventListener('click', handleRemoveListing);
$('btn-check-now').addEventListener('click', handleCheckNow);
$('btn-open-airbnb').addEventListener('click', handleOpenAirbnb);

$('btn-edit-dates').addEventListener('click', () => {
    getTrackedListings().then(listings => {
        const listing = listings.find(l => l.trackingId === currentTrackingId);
        if (!listing) return;
        $('edit-checkin').value = listing.checkIn || '';
        $('edit-checkout').value = listing.checkOut || '';
        const today = new Date().toISOString().split('T')[0];
        $('edit-checkin').min = today;
        $('edit-checkout').min = today;
        $('date-edit-section').classList.remove('hidden');
        $('btn-edit-dates').classList.add('hidden');
    });
});

$('edit-checkin').addEventListener('change', () => {
    $('edit-checkout').min = $('edit-checkin').value;
    if ($('edit-checkout').value && $('edit-checkout').value <= $('edit-checkin').value) {
        $('edit-checkout').value = '';
    }
});

$('btn-cancel-dates').addEventListener('click', () => {
    $('date-edit-section').classList.add('hidden');
    $('btn-edit-dates').classList.remove('hidden');
});

$('btn-save-dates').addEventListener('click', async () => {
    const checkIn = $('edit-checkin').value;
    const checkOut = $('edit-checkout').value;

    if (!checkIn || !checkOut) { showToast('Select both dates', 'error'); return; }
    if (new Date(checkOut) <= new Date(checkIn)) { showToast('Check-out must be after check-in', 'error'); return; }

    const btn = $('btn-save-dates');
    btn.textContent = 'Saving…';
    btn.disabled = true;

    await updateListing(currentTrackingId, { checkIn, checkOut, lastStatus: null, lastPrice: null });

    $('date-edit-section').classList.add('hidden');
    $('btn-edit-dates').classList.remove('hidden');
    showToast('Dates updated — re-checking now…', 'success');

    await showDetail(currentTrackingId);

    btn.textContent = 'Save & Re-check';
    btn.disabled = false;

    const availTextEl = $('avail-text');
    if (availTextEl) availTextEl.textContent = 'Re-checking…';

    chrome.runtime.sendMessage({ type: 'CHECK_NOW', trackingId: currentTrackingId }, async () => {
        await showDetail(currentTrackingId);
    });
});

$('btn-add-folder').addEventListener('click', openFolderModal);
$('btn-folder-cancel').addEventListener('click', closeFolderModal);
folderModal.addEventListener('click', (e) => { if (e.target === folderModal) closeFolderModal(); });
folderForm.addEventListener('submit', handleAddFolder);

$('btn-new-folder-inline').addEventListener('click', () => { closeAddModal(); setTimeout(openFolderModal, 200); });

$('btn-settings').addEventListener('click', showSettings);
$('btn-settings-back').addEventListener('click', showDashboard);
$('btn-save-settings').addEventListener('click', handleSaveSettings);

$('btn-test-email').addEventListener('click', async () => {
    const email = $('settings-email').value.trim();
    if (!isValidEmail(email)) {
        showToast('Enter a valid email address first', 'error');
        $('settings-email').focus();
        return;
    }
    const btn = $('btn-test-email');
    btn.textContent = 'Sending…';
    btn.disabled = true;
    try {
        const sampleListing = {
            id: '12345678',
            title: 'Cosy Studio in Tiong Bahru',
            location: 'Tiong Bahru, Singapore',
            image: 'https://a0.muscache.com/im/pictures/miso/Hosting-731146481264932333/original/c8fc7424-a224-4f67-b37e-957e05d6f887.jpeg',
            checkIn: '2026-05-19',
            checkOut: '2026-05-21',
            lastPrice: 148,
            url: 'https://www.airbnb.com.sg/rooms/12345678',
        };
        const ok = await sendGmailEmail({
            to: email,
            subject: '🏠 Test — BnbRadar email preview',
            htmlBody: buildAvailabilityEmail(sampleListing, 'available'),
        });
        showToast(ok ? 'Test email sent! Check your inbox.' : 'Send failed — is Gmail connected?', ok ? 'success' : 'error');
    } catch (err) {
        showToast('Error: ' + err.message, 'error');
    } finally {
        btn.textContent = 'Send test email';
        btn.disabled = false;
    }
});


// Toggle email fields visibility
$('toggle-email').addEventListener('click', () => {
    const toggle = $('toggle-email');
    toggle.classList.toggle('active');
    $('email-fields').classList.toggle('hidden', !toggle.classList.contains('active'));
    toggle.setAttribute('aria-checked', toggle.classList.contains('active') ? 'true' : 'false');
});

// Telegram: show fields, connect, test
$('toggle-telegram').addEventListener('click', () => {
    const toggle = $('toggle-telegram');
    toggle.classList.toggle('active');
    $('telegram-fields').classList.toggle('hidden', !toggle.classList.contains('active'));
    toggle.setAttribute('aria-checked', toggle.classList.contains('active') ? 'true' : 'false');
});

$('btn-connect-telegram').addEventListener('click', async () => {
    const settings = await getSettings();
    settings.telegramCode ||= createTelegramCode();
    settings.telegramEnabled = true;
    await saveSettings(settings);
    chrome.tabs.create({ url: `https://t.me/${TELEGRAM_BOT_USERNAME}?start=${settings.telegramCode}` });
});

$('btn-test-telegram').addEventListener('click', async () => {
    const { telegramCode } = await getSettings();
    const ok = telegramCode && await sendTelegramAlert(telegramCode, { type: 'test' }).catch(() => false);
    showToast(ok ? 'Test message sent!' : 'Not connected yet. Tap Connect, then Start in Telegram.', ok ? 'success' : 'error');
});

// Toggle switches
document.querySelectorAll('.toggle[data-key]').forEach(toggle => {
    if (toggle.id === 'toggle-email' || toggle.id === 'toggle-telegram') return; // handled separately
    toggle.addEventListener('click', () => {
        toggle.classList.toggle('active');
        toggle.setAttribute('aria-checked', toggle.classList.contains('active') ? 'true' : 'false');
    });
});

// Emoji picker
folderEmojiPicker.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-emoji]');
    if (!chip) return;
    folderEmojiPicker.querySelectorAll('.folder-chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    selectedEmoji = chip.dataset.emoji;
});

// Tab bar
tabBar.addEventListener('click', (e) => {
    const tab = e.target.closest('.tab-item');
    if (!tab) return;
    activeFolder = tab.dataset.folder;
    tabBar.querySelectorAll('.tab-item').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    renderListings();
});

// Sort & Filter
$('btn-sort').addEventListener('click', openSortModal);
$('btn-sort-close').addEventListener('click', closeSortModal);
$('sort-modal').addEventListener('click', (e) => { if (e.target === $('sort-modal')) closeSortModal(); });

$('btn-filter').addEventListener('click', openFilterModal);
$('btn-filter-apply').addEventListener('click', applyFilterModal);
$('btn-filter-reset').addEventListener('click', () => {
    filterMinRating = null; filterNightsRange = null; filterLocations = new Set();
    closeFilterModal(); renderListings();
});
$('filter-modal').addEventListener('click', (e) => { if (e.target === $('filter-modal')) closeFilterModal(); });
$('btn-clear-filters').addEventListener('click', clearAllFilters);

$('filter-rating-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.filter-chip');
    if (!chip) return;
    $('filter-rating-chips').querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    _pendingRating = chip.dataset.rating === '' ? null : parseFloat(chip.dataset.rating);
});

$('filter-nights-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.filter-chip');
    if (!chip) return;
    $('filter-nights-chips').querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    _pendingNights = chip.dataset.nights === '' ? null : chip.dataset.nights;
});

$('search-input').addEventListener('input', () => {
    searchQuery = $('search-input').value.trim().toLowerCase();
    $('btn-search-clear').classList.toggle('hidden', searchQuery === '');
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(renderListings, 150);
});
$('btn-search-clear').addEventListener('click', () => {
    $('search-input').value = '';
    searchQuery = '';
    $('btn-search-clear').classList.add('hidden');
    renderListings();
});

$('btn-select').addEventListener('click', () => {
    if (selectMode) exitSelectMode(); else enterSelectMode();
});
$('btn-cancel-select').addEventListener('click', exitSelectMode);
$('btn-select-all').addEventListener('click', async () => {
    const listings = await getTrackedListings();
    const filtered = activeFolder === 'all' ? listings : listings.filter(l => l.folder === activeFolder);
    if (selectedTrackingIds.size === filtered.length) {
        selectedTrackingIds.clear();
    } else {
        filtered.forEach(l => selectedTrackingIds.add(l.trackingId));
    }
    updateSelectBar();
    renderListings();
});
$('btn-bulk-move').addEventListener('click', openAssignFolderModal);
$('btn-bulk-delete').addEventListener('click', handleBulkDelete);
$('assign-folder-modal').addEventListener('click', (e) => { if (e.target === $('assign-folder-modal')) closeAssignFolderModal(); });
$('btn-assign-folder-cancel').addEventListener('click', closeAssignFolderModal);
$('btn-assign-folder-confirm').addEventListener('click', handleBulkMoveToFolder);

// ─── Select Mode ─────────────────────────────────────────────────
function enterSelectMode() {
    selectMode = true;
    selectedTrackingIds.clear();
    $('btn-select').textContent = 'Cancel';
    $('btn-select').classList.add('btn-select--active');
    $('select-action-bar').classList.remove('hidden');
    $('filter-bar').classList.add('hidden');
    $('search-bar').classList.add('hidden');
    renderListings();
    updateSelectBar();
}

function exitSelectMode() {
    selectMode = false;
    selectedTrackingIds.clear();
    $('btn-select').textContent = 'Select';
    $('btn-select').classList.remove('btn-select--active');
    $('select-action-bar').classList.add('hidden');
    renderListings();
}

function updateSelectBar() {
    const n = selectedTrackingIds.size;
    $('select-count-text').textContent = n === 0 ? 'Select listings' : `${n} selected`;
    $('btn-bulk-move').disabled = n === 0;
    $('btn-bulk-delete').disabled = n === 0;
}

async function openAssignFolderModal() {
    const folders = await getFolders();
    assignFolderTarget = null;
    const list = $('assign-folder-list');
    list.innerHTML = '';
    $('btn-assign-folder-confirm').disabled = true;

    // "No folder" option
    const noneChip = document.createElement('button');
    noneChip.type = 'button';
    noneChip.className = 'folder-chip';
    noneChip.dataset.folderId = '';
    noneChip.textContent = '🚫 No folder';
    noneChip.addEventListener('click', () => {
        list.querySelectorAll('.folder-chip').forEach(c => c.classList.remove('active'));
        noneChip.classList.add('active');
        assignFolderTarget = null;
        $('btn-assign-folder-confirm').disabled = false;
    });
    list.appendChild(noneChip);

    for (const f of folders) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'folder-chip';
        chip.dataset.folderId = f.id;
        chip.textContent = `${f.emoji || '📍'} ${f.name}`;
        chip.addEventListener('click', () => {
            list.querySelectorAll('.folder-chip').forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            assignFolderTarget = f.id;
            $('btn-assign-folder-confirm').disabled = false;
        });
        list.appendChild(chip);
    }

    $('assign-folder-modal').classList.remove('hidden');
}

function closeAssignFolderModal() {
    $('assign-folder-modal').classList.add('hidden');
    assignFolderTarget = null;
}

async function handleBulkMoveToFolder() {
    const folderId = assignFolderTarget || null;
    const ids = [...selectedTrackingIds];
    // Atomic single-write: read once, update all, write once — no race condition
    await bulkUpdateListings(ids, { folder: folderId });
    closeAssignFolderModal();
    exitSelectMode();
    showToast(`Moved ${ids.length} listing${ids.length !== 1 ? 's' : ''}`, 'success');
    renderDashboard();
}

async function handleBulkDelete() {
    const ids = [...selectedTrackingIds];
    if (ids.length === 0) return;

    const noun = ids.length === 1 ? '1 listing' : `${ids.length} listings`;
    if (!window.confirm(`Delete ${noun}? This removes all tracking data and price history. This cannot be undone.`)) return;

    // Atomic single-write: read once, filter all, write once — no race condition.
    // Also removes all snapshot keys for each deleted listing.
    // The service worker reads getTrackedListings() fresh each alarm cycle,
    // so deleted listings are never checked again and no emails fire for them.
    await bulkRemoveListings(ids);

    exitSelectMode();
    showToast(`Deleted ${noun}`, 'success');
    renderDashboard();
}

// ─── Sort & Filter Helpers ────────────────────────────────────────

const SORT_OPTIONS = [
    { value: 'default',     label: 'Default (date added)' },
    { value: 'price_asc',   label: 'Price: Low → High' },
    { value: 'price_desc',  label: 'Price: High → Low' },
    { value: 'nights_asc',  label: 'Nights: Fewest first' },
    { value: 'nights_desc', label: 'Nights: Most first' },
    { value: 'rating_desc', label: 'Rating: Highest first' },
    { value: 'rating_asc',  label: 'Rating: Lowest first' },
    { value: 'checkin_asc',  label: 'Check-in: Soonest first' },
    { value: 'checkin_desc', label: 'Check-in: Latest first' },
];

function extractRating(title) {
    if (!title) return null;
    const m = title.match(/★\s*([\d.]+)/);
    return m ? parseFloat(m[1]) : null;
}

function getNights(listing) {
    if (!listing.checkIn || !listing.checkOut) return null;
    return Math.round((new Date(listing.checkOut + 'T00:00:00') - new Date(listing.checkIn + 'T00:00:00')) / 86400000);
}

function applySort(arr) {
    const a = [...arr];
    if (sortBy === 'price_asc')   return a.sort((x, y) => (x.lastPrice || 0) - (y.lastPrice || 0));
    if (sortBy === 'price_desc')  return a.sort((x, y) => (y.lastPrice || 0) - (x.lastPrice || 0));
    if (sortBy === 'nights_asc')  return a.sort((x, y) => (getNights(x) || 0) - (getNights(y) || 0));
    if (sortBy === 'nights_desc') return a.sort((x, y) => (getNights(y) || 0) - (getNights(x) || 0));
    if (sortBy === 'rating_desc') return a.sort((x, y) => (extractRating(y.title) || 0) - (extractRating(x.title) || 0));
    if (sortBy === 'rating_asc')  return a.sort((x, y) => (extractRating(x.title) || 0) - (extractRating(y.title) || 0));
    if (sortBy === 'checkin_asc')  return a.sort((x, y) => (x.checkIn || '').localeCompare(y.checkIn || ''));
    if (sortBy === 'checkin_desc') return a.sort((x, y) => (y.checkIn || '').localeCompare(x.checkIn || ''));
    return a;
}

function applyFilters(arr) {
    return arr.filter(l => {
        if (filterMinRating !== null) {
            const r = extractRating(l.title);
            if (r === null || r < filterMinRating) return false;
        }
        if (filterNightsRange) {
            const n = getNights(l);
            if (n === null) return false;
            if (filterNightsRange === '1-3' && !(n >= 1 && n <= 3)) return false;
            if (filterNightsRange === '4-7' && !(n >= 4 && n <= 7)) return false;
            if (filterNightsRange === '8+' && n < 8) return false;
        }
        if (filterLocations.size > 0 && !filterLocations.has(l.location || '')) return false;
        return true;
    });
}

function hasActiveSortOrFilter() {
    return sortBy !== 'default' || filterMinRating !== null || filterNightsRange !== null || filterLocations.size > 0;
}

function updateFilterBar() {
    const sortLabels = {
        'default': 'Sort', 'price_asc': 'Price ↑', 'price_desc': 'Price ↓',
        'nights_asc': 'Nights ↑', 'nights_desc': 'Nights ↓',
        'rating_desc': 'Rating ↓', 'rating_asc': 'Rating ↑',
        'checkin_asc': 'Check-in ↑', 'checkin_desc': 'Check-in ↓',
    };
    $('sort-pill-label').textContent = sortLabels[sortBy] || 'Sort';
    $('btn-sort').classList.toggle('filter-pill--active', sortBy !== 'default');

    const fc = (filterMinRating !== null ? 1 : 0) + (filterNightsRange ? 1 : 0) + filterLocations.size;
    $('filter-pill-label').textContent = fc > 0 ? `Filter (${fc})` : 'Filter';
    $('btn-filter').classList.toggle('filter-pill--active', fc > 0);
    $('btn-clear-filters').classList.toggle('hidden', !hasActiveSortOrFilter());
}

// ─── Sort Modal ───────────────────────────────────────────────────

function openSortModal() {
    const container = $('sort-options');
    container.innerHTML = '';
    for (const opt of SORT_OPTIONS) {
        const row = document.createElement('button');
        row.className = 'sort-option' + (sortBy === opt.value ? ' active' : '');
        const checkSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M20 6L9 17l-5-5"/></svg>`;
        row.innerHTML = `<span>${opt.label}</span>${sortBy === opt.value ? checkSvg : ''}`;
        row.addEventListener('click', () => {
            sortBy = opt.value;
            closeSortModal();
            renderListings();
        });
        container.appendChild(row);
    }
    $('sort-modal').classList.remove('hidden');
}

function closeSortModal() { $('sort-modal').classList.add('hidden'); }

// ─── Filter Modal ─────────────────────────────────────────────────

async function openFilterModal() {
    _pendingRating = filterMinRating;
    _pendingNights = filterNightsRange;
    _pendingLocations = new Set(filterLocations);

    // Rating chips
    $('filter-rating-chips').querySelectorAll('.filter-chip').forEach(chip => {
        const val = chip.dataset.rating;
        chip.classList.toggle('active', val === '' ? filterMinRating === null : parseFloat(val) === filterMinRating);
    });

    // Nights chips
    $('filter-nights-chips').querySelectorAll('.filter-chip').forEach(chip => {
        chip.classList.toggle('active', chip.dataset.nights === (filterNightsRange || ''));
    });

    // Location chips — build from unique values
    const listings = await getTrackedListings();
    const locations = [...new Set(listings.map(l => l.location).filter(Boolean))].sort();
    const locWrap = $('filter-location-chips');
    locWrap.innerHTML = '';
    if (locations.length === 0) {
        locWrap.innerHTML = '<span style="font-size:0.78rem;color:var(--text-3);">No location data yet</span>';
    } else {
        for (const loc of locations) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'filter-chip' + (filterLocations.has(loc) ? ' active' : '');
            chip.textContent = loc;
            chip.addEventListener('click', () => {
                chip.classList.toggle('active');
                if (chip.classList.contains('active')) _pendingLocations.add(loc);
                else _pendingLocations.delete(loc);
            });
            locWrap.appendChild(chip);
        }
    }

    $('filter-modal').classList.remove('hidden');
}

function closeFilterModal() { $('filter-modal').classList.add('hidden'); }

function applyFilterModal() {
    filterMinRating = _pendingRating;
    filterNightsRange = _pendingNights;
    filterLocations = new Set(_pendingLocations);
    closeFilterModal();
    renderListings();
}

function clearAllFilters() {
    sortBy = 'default';
    filterMinRating = null;
    filterNightsRange = null;
    filterLocations = new Set();
    renderListings();
}

// ─── Dashboard ───────────────────────────────────────────────────
async function renderDashboard() {
    await renderFolderTabs();
    await renderListings();
}

async function renderFolderTabs() {
    const folders = await getFolders();
    const listings = await getTrackedListings();
    tabBar.querySelectorAll('.tab-item[data-folder]:not([data-folder="all"])').forEach(t => t.remove());
    $('tab-count-all').textContent = listings.length;
    const addBtn = $('btn-add-folder');
    for (const folder of folders) {
        const count = listings.filter(l => l.folder === folder.id).length;
        const tab = document.createElement('button');
        tab.className = `tab-item${activeFolder === folder.id ? ' active' : ''}`;
        tab.dataset.folder = folder.id;
        tab.innerHTML = `${folder.emoji || '📍'} ${esc(folder.name)} <span class="tab-count">${count}</span>`;
        tabBar.insertBefore(tab, addBtn);

        tab.setAttribute('draggable', 'true');
        tab.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', folder.id);
            setTimeout(() => tab.classList.add('tab-dragging'), 0);
        });
        tab.addEventListener('dragend', () => {
            tab.classList.remove('tab-dragging');
            tabBar.querySelectorAll('.tab-drag-over').forEach(t => t.classList.remove('tab-drag-over'));
        });
        tab.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            tabBar.querySelectorAll('.tab-drag-over').forEach(t => t.classList.remove('tab-drag-over'));
            tab.classList.add('tab-drag-over');
        });
        tab.addEventListener('dragleave', (e) => {
            if (!tab.contains(e.relatedTarget)) tab.classList.remove('tab-drag-over');
        });
        tab.addEventListener('drop', async (e) => {
            e.preventDefault();
            tab.classList.remove('tab-drag-over');
            const srcId = e.dataTransfer.getData('text/plain');
            if (srcId && srcId !== folder.id) {
                const allFolders = await getFolders();
                const srcIdx = allFolders.findIndex(f => f.id === srcId);
                const dstIdx = allFolders.findIndex(f => f.id === folder.id);
                if (srcIdx !== -1 && dstIdx !== -1) {
                    const [moved] = allFolders.splice(srcIdx, 1);
                    allFolders.splice(dstIdx, 0, moved);
                    await saveFolders(allFolders);
                    await renderFolderTabs();
                }
            }
        });
    }
}

async function renderListings() {
    const listings = await getTrackedListings();
    const filtered = activeFolder === 'all' ? listings : listings.filter(l => l.folder === activeFolder);

    $('filter-bar').classList.toggle('hidden', listings.length === 0 || selectMode);
    $('search-bar').classList.toggle('hidden', listings.length === 0 || selectMode);

    if (listings.length === 0) {
        emptyState.classList.remove('hidden');
        listingsContainer.classList.add('hidden');
        footerBar.classList.add('hidden');
        return;
    }

    emptyState.classList.add('hidden');
    updateFilterBar();
    listingsContainer.classList.remove('hidden');
    footerBar.classList.remove('hidden');

    const sortedFiltered = applySort(applyFilters(filtered));

    const displayListings = searchQuery
        ? sortedFiltered.filter(l =>
            (l.title || '').toLowerCase().includes(searchQuery) ||
            (l.location || '').toLowerCase().includes(searchQuery))
        : sortedFiltered;

    const today = new Date().toISOString().split('T')[0];
    const upcoming = displayListings.filter(l => !l.checkOut || l.checkOut >= today);
    const past = displayListings.filter(l => l.checkOut && l.checkOut < today);

    listingsContainer.innerHTML = '';

    if (displayListings.length === 0 && listings.length > 0) {
        if (filtered.length === 0 && activeFolder !== 'all') {
            listingsContainer.innerHTML = `<div class="empty-state" style="padding:30px;"><p style="color:var(--text-3);font-size:0.82rem;">No listings in this folder yet.</p></div>`;
        } else {
            listingsContainer.innerHTML = `<div class="empty-filter-state"><p>No listings match your filters.</p><button id="btn-empty-clear-filters" class="btn btn-ghost btn-sm" style="margin-top:8px;">Clear filters</button></div>`;
            document.getElementById('btn-empty-clear-filters')?.addEventListener('click', clearAllFilters);
        }
        footerCount.textContent = `0 of ${listings.length} listing${listings.length !== 1 ? 's' : ''}`;
        return;
    }

    const snapshotsUpcoming = await Promise.all(upcoming.map(l => getSnapshots(l.trackingId)));
    for (let i = 0; i < upcoming.length; i++) {
        listingsContainer.appendChild(createListingCard(upcoming[i], snapshotsUpcoming[i]));
    }

    if (past.length > 0) {
        const archiveToggle = document.createElement('button');
        archiveToggle.className = 'archive-toggle-btn';
        archiveToggle.innerHTML = showPastTrips
            ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="18 15 12 9 6 15"/></svg> Hide past trips`
            : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg> ${past.length} past trip${past.length !== 1 ? 's' : ''}`;
        archiveToggle.addEventListener('click', () => {
            showPastTrips = !showPastTrips;
            renderListings();
        });
        listingsContainer.appendChild(archiveToggle);

        if (showPastTrips) {
            const snapshotsPast = await Promise.all(past.map(l => getSnapshots(l.trackingId)));
            for (let i = 0; i < past.length; i++) {
                listingsContainer.appendChild(createListingCard(past[i], snapshotsPast[i]));
            }
        }
    }

    footerCount.textContent = `${upcoming.length} listing${upcoming.length !== 1 ? 's' : ''}${past.length > 0 ? ` · ${past.length} past` : ''}`;
}

function createListingCard(listing, snapshots) {
    const card = document.createElement('div');
    card.className = 'listing-card';

    if (selectMode) {
        card.classList.add('listing-card--selectable');
        if (selectedTrackingIds.has(listing.trackingId)) card.classList.add('listing-card--selected');
        card.addEventListener('click', () => {
            const cb = card.querySelector('.listing-card-checkbox');
            if (selectedTrackingIds.has(listing.trackingId)) {
                selectedTrackingIds.delete(listing.trackingId);
                card.classList.remove('listing-card--selected');
                if (cb) { cb.classList.remove('checked'); cb.innerHTML = ''; }
            } else {
                selectedTrackingIds.add(listing.trackingId);
                card.classList.add('listing-card--selected');
                if (cb) {
                    cb.classList.add('checked');
                    cb.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>`;
                }
            }
            updateSelectBar();
        });
    } else {
        card.addEventListener('click', () => showDetail(listing.trackingId));
    }

    const isPast = listing.checkOut && new Date(listing.checkOut + 'T00:00:00') < new Date();
    if (isPast) card.classList.add('listing-card--past');

    const statusClass = getStatusClass(listing.lastStatus);
    const statusLabel = AVAILABILITY_LABELS[listing.lastStatus] || 'Unknown';

    const imageHtml = listing.image
        ? `<img src="${esc(listing.image)}" alt="" class="listing-card-image" loading="lazy">`
        : `<div class="listing-card-image-placeholder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 12l9-8 9 8"/><rect x="5" y="12" width="14" height="10" rx="1"/><rect x="9" y="16" width="6" height="6" rx="0.5"/></svg></div>`;

    const priceTag = listing.lastPrice ? `<span class="listing-card-price-tag">${currencySymbol}${toDisplay(listing.lastPrice)}/night</span>` : '';

    let priceBadgeHtml = '';
    if (listing.lastPrice && snapshots.length > 1) {
        const label = getPriceVsAvgLabel(listing.lastPrice, snapshots);
        if (label) priceBadgeHtml = `<span class="pill pill-${label.class}">${label.text}</span>`;
    }

    // Availability dot
    const availDotClass = listing.lastStatus === AVAILABILITY_STATES.FULLY_AVAILABLE ? 'dot-green'
        : listing.lastStatus === AVAILABILITY_STATES.PARTIALLY_AVAILABLE ? 'dot-yellow'
        : listing.lastStatus === AVAILABILITY_STATES.UNAVAILABLE || listing.lastStatus === AVAILABILITY_STATES.NOT_BOOKABLE ? 'dot-red'
        : 'dot-gray';

    card.innerHTML = `
    <div class="listing-card-image-wrap">
      <span class="listing-card-avail-dot ${availDotClass}"></span>
      ${imageHtml}
      <div class="listing-card-badges"><span class="pill pill-${statusClass}">${statusLabel}</span>${priceBadgeHtml}</div>
      ${priceTag}
    </div>
    <div class="listing-card-body">
      <div class="listing-card-title">${esc(listing.title || `Airbnb #${listing.id}`)}</div>
      <div class="listing-card-location">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
        ${esc(listing.location || 'Location pending…')}
      </div>
      <div class="listing-card-meta">
        <span class="listing-card-dates">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
          ${formatDateRange(listing.checkIn, listing.checkOut)}
        </span>
      </div>
    </div>
  `;
    if (selectMode) {
        const cb = document.createElement('div');
        cb.className = 'listing-card-checkbox' + (selectedTrackingIds.has(listing.trackingId) ? ' checked' : '');
        cb.innerHTML = selectedTrackingIds.has(listing.trackingId)
            ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3" stroke-linecap="round"><path d="M20 6L9 17l-5-5"/></svg>`
            : '';
        card.querySelector('.listing-card-image-wrap').appendChild(cb);
    }
    return card;
}

// ─── Detail View ─────────────────────────────────────────────────
async function showDetail(trackingId) {
    const listings = await getTrackedListings();
    const listing = listings.find(l => l.trackingId === trackingId);
    if (!listing) return;

    currentTrackingId = trackingId;
    const snapshots = await getSnapshots(trackingId);

    $('detail-header-title').textContent = listing.title || `Airbnb #${listing.id}`;

    // Hero image
    const heroContainer = $('detail-hero-image-container');
    heroContainer.innerHTML = listing.image
        ? `<img src="${esc(listing.image)}" alt="" class="detail-hero-image">`
        : `<div class="detail-hero-placeholder"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 24L24 10l18 14"/><rect x="10" y="24" width="28" height="18" rx="2"/><rect x="18" y="30" width="12" height="12" rx="1"/></svg></div>`;

    // Badges
    const statusClass = getStatusClass(listing.lastStatus);
    const statusLabel = AVAILABILITY_LABELS[listing.lastStatus] || 'Unknown';
    let priceBadgeHtml = '';
    if (listing.lastPrice && snapshots.length > 1) {
        const label = getPriceVsAvgLabel(listing.lastPrice, snapshots);
        if (label) priceBadgeHtml = `<span class="pill pill-${label.class}">${label.text}</span>`;
    }
    $('detail-hero-badges').innerHTML = `<span class="pill pill-${statusClass}">${statusLabel}</span>${priceBadgeHtml}`;

    // Title & location
    $('detail-title').textContent = listing.title || `Airbnb #${listing.id}`;
    // Only show location text if we have a location AND no map
    const locationEl = $('detail-location');
    if (listing.location && !(listing.lat && listing.lng)) {
        locationEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg> ${esc(listing.location)}`;
        locationEl.classList.remove('hidden');
    } else {
        locationEl.classList.add('hidden');
    }

    // Map
    renderMap(listing);

    // Check-in/out
    renderCheckinCard(listing);

    // Availability banner
    renderAvailabilityBanner(listing);

    // Price comparison (below avg / average / above avg)
    renderPriceSection(listing, snapshots);

    // Price history sparkline
    renderSparkline(snapshots);

    // Price alert
    renderPriceAlert(listing);

    // Last checked
    $('detail-last-checked').textContent = listing.lastChecked
        ? `Last checked ${formatTimestamp(listing.lastChecked)}` : 'Not yet checked';

    dashboardView.classList.add('hidden');
    settingsView.classList.add('hidden');
    detailView.classList.remove('hidden');
}

// ─── Map Widget ──────────────────────────────────────────────────
function renderMap(listing) {
    const section = $('map-section');

    if (!listing.lat || !listing.lng) {
        section.classList.add('hidden');
        return;
    }

    section.classList.remove('hidden');

    const lat = listing.lat;
    const lng = listing.lng;
    const zoom = 15;

    const tileUrl = `https://staticmap.openstreetmap.de/staticmap.php?center=${lat},${lng}&zoom=${zoom}&size=400x160&maptype=mapnik`;
    const fallbackUrl = `https://tile.openstreetmap.org/${zoom}/${lonToTileX(lng, zoom)}/${latToTileY(lat, zoom)}.png`;
    const gmapsUrl = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

    // Build DOM without inline handlers (CSP compliance)
    section.innerHTML = '';

    const container = document.createElement('div');
    container.className = 'map-container';
    container.title = 'Open in Google Maps';
    container.addEventListener('click', () => { chrome.tabs.create({ url: gmapsUrl }); });

    const img = document.createElement('img');
    img.src = tileUrl;
    img.alt = 'Map';
    img.addEventListener('error', () => { img.src = fallbackUrl; });
    container.appendChild(img);

    const pin = document.createElement('div');
    pin.className = 'map-pin';
    pin.innerHTML = `<div class="map-pin-icon"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 0 1 0-5 2.5 2.5 0 0 1 0 5z"/></svg></div>`;
    container.appendChild(pin);

    const label = document.createElement('div');
    label.className = 'map-label';
    label.innerHTML = `<span>${esc(listing.location || 'View location')}</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
    container.appendChild(label);

    section.appendChild(container);
}

function lonToTileX(lon, zoom) { return Math.floor((lon + 180) / 360 * Math.pow(2, zoom)); }
function latToTileY(lat, zoom) { return Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * Math.pow(2, zoom)); }

// ─── Check-in/out Card ──────────────────────────────────────────
function renderCheckinCard(listing) {
    const ciDate = new Date(listing.checkIn + 'T00:00:00');
    const coDate = new Date(listing.checkOut + 'T00:00:00');
    const nights = Math.round((coDate - ciDate) / (1000 * 60 * 60 * 24));

    const ciFormatted = ciDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const coFormatted = coDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const ciDay = ciDate.toLocaleDateString('en-US', { weekday: 'short' });
    const coDay = coDate.toLocaleDateString('en-US', { weekday: 'short' });
    const ciTime = esc(listing.checkInTime || '') || '3:00 PM';
    const coTime = esc(listing.checkOutTime || '') || '11:00 AM';

    $('checkin-card').innerHTML = `
    <div class="checkin-card-item">
      <div class="checkin-card-label">Check-in</div>
      <div class="checkin-card-value">${ciFormatted}</div>
      <div class="checkin-card-sub">${ciDay} · ${ciTime}</div>
    </div>
    <div class="checkin-card-nights">
      <div class="checkin-card-nights-value">${nights}</div>
      <div class="checkin-card-nights-label">night${nights !== 1 ? 's' : ''}</div>
    </div>
    <div class="checkin-card-item">
      <div class="checkin-card-label">Check-out</div>
      <div class="checkin-card-value">${coFormatted}</div>
      <div class="checkin-card-sub">${coDay} · ${coTime}</div>
    </div>
  `;
}

// ─── Recommendation ──────────────────────────────────────────────
// Section removed from detail view — price section covers the same info
function renderRecommendation() { $('rec-section').classList.add('hidden'); }

// ─── Price Section ───────────────────────────────────────────────
function renderPriceSection(listing, snapshots) {
    const section = $('price-section');

    // Compute avg in SGD (raw storage currency), then convert for display
    const prices = snapshots.map(s => s.nightlyPrice || s.totalPrice).filter(p => p > 0);
    const avgSGD = prices.length > 0 ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length) : null;
    const avg = avgSGD != null ? toDisplay(avgSGD) : null;

    // Use lastPrice if available, otherwise fall back to snapshot average (both converted)
    const displayPrice = listing.lastPrice != null ? toDisplay(listing.lastPrice) : avg;
    if (displayPrice == null) {
        // No price yet — show the section with a hint rather than hiding it.
        // Price will appear automatically once the user opens the listing in Airbnb
        // (the content script reads the live DOM and the popup auto-refreshes via storage listener).
        section.classList.remove('hidden');
        $('price-hero-card').innerHTML = `
            <div style="padding:6px 2px;width:100%;">
                <div style="font-size:0.75rem;font-weight:600;color:var(--text-2,#888);text-transform:uppercase;letter-spacing:.04em;margin-bottom:4px;">Price per night</div>
                <div style="font-size:0.82rem;color:var(--text-2,#888);line-height:1.55;">
                    Price not yet fetched for these dates.<br>
                    Click <strong style="color:var(--text-1,#333);">Book Now</strong> or <strong style="color:var(--text-1,#333);">Open in Airbnb</strong> to load it — the price will appear here automatically.
                </div>
            </div>`;
        return;
    }
    section.classList.remove('hidden');

    const usingAvgFallback = listing.lastPrice == null && avg != null;
    const trend = getPriceTrend(snapshots);

    let vsAvgHtml = '';
    if (avg && !usingAvgFallback) {
        const diff = displayPrice - avg;
        const diffPct = Math.round((diff / avg) * 100);
        if (diffPct <= -5) vsAvgHtml = `<div class="price-vs-avg below">↓ ${currencySymbol}${Math.abs(diff)} below avg</div>`;
        else if (diffPct >= 5) vsAvgHtml = `<div class="price-vs-avg above">↑ ${currencySymbol}${Math.abs(diff)} above avg</div>`;
        else vsAvgHtml = `<div class="price-vs-avg average">≈ Near average</div>`;
    }

    let trendHtml = trend.description && (trend.direction !== 'stable' || snapshots.length > 2)
        ? `<div class="price-trend">${trend.description}</div>` : '';

    const isUnavailable = listing.lastStatus === AVAILABILITY_STATES.UNAVAILABLE || listing.lastStatus === AVAILABILITY_STATES.NOT_BOOKABLE;
    const isPartial = listing.lastStatus === AVAILABILITY_STATES.PARTIALLY_AVAILABLE;
    const priceNote = usingAvgFallback ? ' · historical avg'
        : (isUnavailable || isPartial) ? ' · base rate'
        : (avg ? ` · avg ${currencySymbol}${avg}` : '');

    $('price-hero-card').innerHTML = `
    <div>
      <div class="price-hero-amount">${currencySymbol}${displayPrice}</div>
      <div class="price-hero-label">per night${priceNote}</div>
    </div>
    <div class="price-hero-right">${vsAvgHtml}${trendHtml}</div>
  `;
}

// ─── Price Alert ─────────────────────────────────────────────────
function renderPriceAlert(listing) {
    const section = $('price-alert-section');
    const content = $('price-alert-content');
    section.classList.remove('hidden');

    const current = listing.priceAlertTarget || '';
    content.innerHTML = `
        <div class="price-alert-row">
          <div class="price-alert-label">
            <span>Notify me when price drops below</span>
          </div>
          <div class="price-alert-input-wrap">
            <span class="price-alert-sym">${currencySymbol}</span>
            <input id="price-alert-input" type="number" min="1" step="1"
              class="price-alert-input" placeholder="e.g. 150"
              value="${current ? toDisplay(current) : ''}">
            <button id="btn-save-price-alert" class="btn btn-primary btn-sm">Set</button>
            ${current ? `<button id="btn-clear-price-alert" class="btn btn-ghost btn-sm">Clear</button>` : ''}
          </div>
        </div>
        ${current ? `<p class="price-alert-active">🔔 Alert set: below ${currencySymbol}${toDisplay(current)}/night</p>` : ''}
    `;

    $('btn-save-price-alert').addEventListener('click', async () => {
        const val = parseFloat($('price-alert-input').value);
        if (!val || val <= 0) { showToast('Enter a valid price', 'error'); return; }
        await updateListing(currentTrackingId, { priceAlertTarget: val });
        showToast(`Alert set: below ${currencySymbol}${val}/night`, 'success');
        const listings = await getTrackedListings();
        const updated = listings.find(l => l.trackingId === currentTrackingId);
        if (updated) renderPriceAlert(updated);
    });

    document.getElementById('btn-clear-price-alert')?.addEventListener('click', async () => {
        await updateListing(currentTrackingId, { priceAlertTarget: null });
        showToast('Price alert cleared', 'success');
        const listings = await getTrackedListings();
        const updated = listings.find(l => l.trackingId === currentTrackingId);
        if (updated) renderPriceAlert(updated);
    });
}

// ─── Sparkline ───────────────────────────────────────────────────
function renderSparkline(snapshots) {
    const section = $('sparkline-section');
    const wrap = $('sparkline-wrap');

    const pts = snapshots
        .map(s => ({ price: s.nightlyPrice || s.totalPrice || 0, ts: s.timestamp }))
        .filter(p => p.price > 0)
        .slice(-30);

    if (pts.length < 2) { section.classList.add('hidden'); return; }
    section.classList.remove('hidden');

    const prices = pts.map(p => p.price);
    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    const range = maxP - minP || 1;
    const W = 260, H = 52, PAD = 4;

    const points = pts.map((p, i) => {
        const x = PAD + (i / (pts.length - 1)) * (W - PAD * 2);
        const y = PAD + (1 - (p.price - minP) / range) * (H - PAD * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

    const lastPrice = prices[prices.length - 1];
    const firstPrice = prices[0];
    const trend = lastPrice < firstPrice ? '#22c55e' : lastPrice > firstPrice ? '#ef4444' : '#94a3b8';
    const lastX = PAD + (W - PAD * 2);
    const lastY = PAD + (1 - (lastPrice - minP) / range) * (H - PAD * 2);

    const firstDate = new Date(pts[0].ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const lastDate  = new Date(pts[pts.length - 1].ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

    wrap.innerHTML = `
        <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" style="display:block;">
            <defs>
                <linearGradient id="spkGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="${trend}" stop-opacity="0.15"/>
                    <stop offset="100%" stop-color="${trend}" stop-opacity="0"/>
                </linearGradient>
            </defs>
            <polyline points="${points} ${lastX.toFixed(1)},${H} ${PAD},${H}"
                fill="url(#spkGrad)" stroke="none"/>
            <polyline points="${points}" fill="none" stroke="${trend}" stroke-width="1.8"
                stroke-linecap="round" stroke-linejoin="round"/>
            <circle cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="3" fill="${trend}"/>
        </svg>
        <div class="sparkline-meta">
            <span>${firstDate}</span>
            <span>${pts.length} data points</span>
            <span>${lastDate}</span>
        </div>
    `;
}

// ─── Availability Banner ─────────────────────────────────────────
function renderAvailabilityBanner(listing) {
    const banner = $('avail-banner');
    const dot = $('avail-dot');
    const text = $('avail-text');
    const bookBtn = $('avail-book-link');

    banner.classList.remove('hidden', 'avail-yes', 'avail-no', 'avail-partial', 'avail-unknown');
    dot.classList.remove('dot-green', 'dot-yellow', 'dot-red', 'dot-gray');
    bookBtn.classList.add('hidden');

    // Remove any previous click listener by cloning
    const freshBtn = bookBtn.cloneNode(true);
    bookBtn.parentNode.replaceChild(freshBtn, bookBtn);

    const status = listing.lastStatus;

    function getBookUrl() {
        let base;
        try {
            const u = new URL(listing.url);
            base = `${u.origin}/rooms/${listing.id}`;
        } catch { base = `https://www.airbnb.com/rooms/${listing.id}`; }
        const p = [];
        if (listing.checkIn) p.push(`check_in=${listing.checkIn}`);
        if (listing.checkOut) p.push(`check_out=${listing.checkOut}`);
        return p.length > 0 ? `${base}?${p.join('&')}` : base;
    }

    function showBookBtn() {
        freshBtn.classList.remove('hidden');
        freshBtn.addEventListener('click', (e) => {
            e.preventDefault();
            chrome.tabs.create({ url: getBookUrl() });
        });
    }

    if (status === AVAILABILITY_STATES.FULLY_AVAILABLE) {
        banner.classList.add('avail-yes');
        dot.classList.add('dot-green');
        text.textContent = '✓ Available for Booking';
        showBookBtn();
    } else if (status === AVAILABILITY_STATES.PARTIALLY_AVAILABLE) {
        banner.classList.add('avail-partial');
        dot.classList.add('dot-yellow');
        text.textContent = '◐ Partially Available — some dates blocked';
        showBookBtn();
    } else if (status === AVAILABILITY_STATES.UNAVAILABLE || status === AVAILABILITY_STATES.NOT_BOOKABLE) {
        banner.classList.add('avail-no');
        dot.classList.add('dot-red');
        text.textContent = '✗ Not Available for Your Dates';
    } else {
        banner.classList.add('avail-unknown');
        dot.classList.add('dot-gray');
        text.textContent = 'Availability unknown — click Check Now';
    }
}

// ─── Settings View ───────────────────────────────────────────────
async function showSettings() {
    const settings = await getSettings();

    // Set toggle states
    setToggle('toggle-avail', settings.notifyOnAvailability !== false);
    setToggle('toggle-price', settings.notifyOnPriceDrop !== false);
    setToggle('toggle-email', !!settings.emailEnabled);

    // Show/hide email fields
    $('email-fields').classList.toggle('hidden', !settings.emailEnabled);

    setToggle('toggle-telegram', !!settings.telegramEnabled);
    $('telegram-fields').classList.toggle('hidden', !settings.telegramEnabled);

    // Populate fields
    $('settings-email').value = settings.emailAddress || '';
    $('settings-currency').value = settings.currency || 'SGD';
    $('settings-interval').value = String(settings.checkIntervalMinutes || 60);

    dashboardView.classList.add('hidden');
    detailView.classList.add('hidden');
    settingsView.classList.remove('hidden');
}


function setToggle(id, active) {
    const el = $(id);
    if (active) el.classList.add('active');
    else el.classList.remove('active');
}

async function handleSaveSettings() {
    const settings = await getSettings();

    settings.notifyOnAvailability = $('toggle-avail').classList.contains('active');
    settings.notifyOnPriceDrop = $('toggle-price').classList.contains('active');
    settings.emailEnabled = $('toggle-email').classList.contains('active');

    settings.telegramEnabled = $('toggle-telegram').classList.contains('active');

    const emailInput = $('settings-email').value.trim();
    if (settings.emailEnabled) {
        if (!isValidEmail(emailInput)) {
            showToast('Enter a valid email address', 'error');
            $('settings-email').focus();
            return;
        }
    }
    settings.emailAddress = emailInput;
    settings.currency = $('settings-currency').value;
    settings.checkIntervalMinutes = parseInt($('settings-interval').value, 10);

    await saveSettings(settings);

    // Update live currency state so dashboard re-renders with the new currency
    selectedCurrency = settings.currency;
    currencySymbol = getCurrencySymbol(selectedCurrency);

    chrome.runtime.sendMessage({ type: 'RESCHEDULE_ALARM' });

    showToast('Settings saved!', 'success');
    showDashboard();
}

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

// ─── Navigation ──────────────────────────────────────────────────
function showDashboard() {
    detailView.classList.add('hidden');
    settingsView.classList.add('hidden');
    dashboardView.classList.remove('hidden');
    currentTrackingId = null;
    renderDashboard();
}

// ─── Add Listing ─────────────────────────────────────────────────
async function openAddModal() {
    addForm.reset();
    urlError.classList.add('hidden');
    inputUrl.classList.remove('error');
    selectedFolderId = null;

    const folders = await getFolders();
    folderSelectWrap.innerHTML = '';
    for (const f of folders) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'folder-chip';
        chip.dataset.folderId = f.id;
        chip.textContent = `${f.emoji || '📍'} ${f.name}`;
        chip.addEventListener('click', () => {
            folderSelectWrap.querySelectorAll('.folder-chip').forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            selectedFolderId = f.id;
        });
        folderSelectWrap.appendChild(chip);
    }
    const addChip = document.createElement('button');
    addChip.type = 'button';
    addChip.className = 'folder-chip folder-chip-add';
    addChip.textContent = '+ New folder';
    addChip.addEventListener('click', () => { closeAddModal(); setTimeout(openFolderModal, 200); });
    folderSelectWrap.appendChild(addChip);

    addModal.classList.remove('hidden');
    inputUrl.focus();
}

function closeAddModal() { addModal.classList.add('hidden'); }

async function handleAddListing(e) {
    e.preventDefault();
    const url = inputUrl.value.trim();
    const match = url.match(AIRBNB_LISTING_URL_PATTERN);

    if (!match) {
        urlError.textContent = 'Enter a valid Airbnb listing URL';
        urlError.classList.remove('hidden');
        inputUrl.classList.add('error');
        return;
    }

    const listingId = match[1];
    const checkIn = inputCheckin.value;
    const checkOut = inputCheckout.value;

    if (!checkIn || !checkOut) { showToast('Select check-in and check-out dates', 'error'); return; }
    if (new Date(checkOut) <= new Date(checkIn)) { showToast('Check-out must be after check-in', 'error'); return; }

    try {
        const newListing = await addListing({
            id: listingId, url,
            title: inputTitle.value.trim() || `Airbnb #${listingId}`,
            image: null, location: null,
            checkIn, checkOut,
            folder: selectedFolderId,
        });

        closeAddModal();
        showToast('Listing added! Checking availability…', 'success');
        renderDashboard();
        showLoadingOverlay();
        chrome.runtime.sendMessage({ type: 'CHECK_NOW', trackingId: newListing.trackingId }, () => {
            hideLoadingOverlay();
            renderDashboard();
        });
    } catch (err) {
        if (err.message.includes('Already tracking')) showToast('Already tracking this listing for these dates.', 'error');
        else { showToast('Failed to add. Please try again.', 'error'); console.error(err); }
    }
}

// ─── Folders ─────────────────────────────────────────────────────
function openFolderModal() {
    folderForm.reset();
    selectedEmoji = '📍';
    folderEmojiPicker.querySelectorAll('.folder-chip').forEach(c => c.classList.remove('active'));
    folderEmojiPicker.querySelector('[data-emoji="📍"]')?.classList.add('active');
    folderModal.classList.remove('hidden');
    inputFolderName.focus();
}

function closeFolderModal() { folderModal.classList.add('hidden'); }

async function handleAddFolder(e) {
    e.preventDefault();
    const name = inputFolderName.value.trim();
    if (!name) return;
    try {
        await addFolder(name, selectedEmoji);
        closeFolderModal();
        showToast(`Folder "${name}" created`, 'success');
        renderDashboard();
    } catch (err) { showToast(err.message, 'error'); }
}

// ─── Actions ─────────────────────────────────────────────────────
async function handleRemoveListing() {
    if (!currentTrackingId) return;
    if (confirm('Remove this listing from tracking?')) {
        await removeListing(currentTrackingId);
        showDashboard();
        showToast('Listing removed', 'success');
    }
}

async function handleCheckNow() {
    if (!currentTrackingId) return;
    if (!navigator.onLine) {
        showToast('No internet connection — please check your network', 'error');
        return;
    }
    showLoadingOverlay();

    try {
        const resp = await chrome.runtime.sendMessage({ type: 'CHECK_NOW', trackingId: currentTrackingId });
        if (resp?.success) {
            showToast('Check complete!', 'success');
            await showDetail(currentTrackingId);
        } else {
            showToast(resp?.error || 'Check failed — are you logged into Airbnb?', 'error');
        }
    } catch { showToast('Could not reach background service.', 'error'); }
    finally { hideLoadingOverlay(); }
}

function handleOpenAirbnb() {
    if (!currentTrackingId) return;
    getTrackedListings().then(listings => {
        const listing = listings.find(l => l.trackingId === currentTrackingId);
        if (listing) {
            // Always build a clean URL from the listing ID to avoid 500 errors
            let url = `https://www.airbnb.com/rooms/${listing.id}`;
            if (listing.checkIn && listing.checkOut) {
                url += `?check_in=${listing.checkIn}&check_out=${listing.checkOut}`;
            }
            chrome.tabs.create({ url });
        }
    });
}

// ─── Toast ───────────────────────────────────────────────────────
function showToast(msg, type = 'info') {
    const t = document.createElement('div');
    t.className = `toast ${type}`;
    t.textContent = msg;
    toastContainer.appendChild(t);
    setTimeout(() => t.remove(), TOAST_DURATION_MS);
}

// ─── Helpers ─────────────────────────────────────────────────────
function getStatusClass(status) {
    switch (status) {
        case AVAILABILITY_STATES.FULLY_AVAILABLE: return 'available';
        case AVAILABILITY_STATES.PARTIALLY_AVAILABLE: return 'partial';
        case AVAILABILITY_STATES.UNAVAILABLE: return 'unavailable';
        case AVAILABILITY_STATES.NOT_BOOKABLE: return 'unavailable';
        default: return 'unknown';
    }
}

function getPriceVsAvgLabel(price, snapshots) {
    const prices = snapshots.map(s => s.nightlyPrice || s.totalPrice).filter(p => p > 0);
    if (prices.length < 2) return null;
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
    const diffPct = ((price - avg) / avg) * 100;
    if (diffPct <= -5) return { text: 'Below avg', class: 'low' };
    if (diffPct >= 5) return { text: 'Above avg', class: 'high' };
    return { text: 'Average', class: 'medium' };
}

function formatDateRange(checkIn, checkOut) {
    if (!checkIn || !checkOut) return 'No dates set';
    const opts = { month: 'short', day: 'numeric' };
    const ci = new Date(checkIn + 'T00:00:00').toLocaleDateString('en-US', opts);
    const co = new Date(checkOut + 'T00:00:00').toLocaleDateString('en-US', { ...opts, year: 'numeric' });
    const nights = Math.round((new Date(checkOut) - new Date(checkIn)) / 86400000);
    return `${ci} → ${co} · ${nights}n`;
}

function formatTimestamp(ts) {
    const d = new Date(ts);
    const diff = Date.now() - d;
    const min = Math.floor(diff / 60000);
    if (min < 1) return 'Just now';
    if (min < 60) return `${min}m ago`;
    const hrs = Math.floor(diff / 3600000);
    if (hrs < 24) return `${hrs}h ago`;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function esc(str) {
    if (!str) return '';
    const d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
}

// getCurrencySymbol is imported from shared/currency.js
