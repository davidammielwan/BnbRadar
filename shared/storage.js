// ─── Storage Layer ────────────────────────────────────────────────
// Abstraction over chrome.storage.local for tracked listings, folders & snapshots.

import { STORAGE_KEYS, MAX_SNAPSHOTS_PER_LISTING } from './constants.js';

// ─── Tracked Listings ────────────────────────────────────────────

export async function getTrackedListings() {
    const result = await chrome.storage.local.get(STORAGE_KEYS.TRACKED_LISTINGS);
    return result[STORAGE_KEYS.TRACKED_LISTINGS] || [];
}

export async function getListing(listingId) {
    const listings = await getTrackedListings();
    return listings.find(l => l.id === listingId) || null;
}

export async function getListingByTrackingId(trackingId) {
    const listings = await getTrackedListings();
    return listings.find(l => l.trackingId === trackingId) || null;
}

export async function addListing(listing) {
    const listings = await getTrackedListings();

    const exists = listings.find(
        l => l.id === listing.id && l.checkIn === listing.checkIn && l.checkOut === listing.checkOut
    );
    if (exists) {
        throw new Error(`Already tracking listing ${listing.id} for these dates.`);
    }

    const newListing = {
        ...listing,
        trackingId: `${listing.id}_${Date.now()}`,
        lastStatus: 'unknown',
        lastPrice: null,
        lastChecked: null,
        folder: listing.folder || null,
        checkInTime: listing.checkInTime || null,
        checkOutTime: listing.checkOutTime || null,
        addedAt: Date.now(),
    };

    listings.push(newListing);
    try {
        await chrome.storage.local.set({ [STORAGE_KEYS.TRACKED_LISTINGS]: listings });
    } catch (e) {
        console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
    }
    return newListing;
}

export async function updateListing(trackingId, updates) {
    const listings = await getTrackedListings();
    const idx = listings.findIndex(l => l.trackingId === trackingId);
    if (idx === -1) return null;

    listings[idx] = { ...listings[idx], ...updates };
    try {
        await chrome.storage.local.set({ [STORAGE_KEYS.TRACKED_LISTINGS]: listings });
    } catch (e) {
        console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
    }
    return listings[idx];
}

export async function removeListing(trackingId) {
    let listings = await getTrackedListings();
    const before = listings.length;
    listings = listings.filter(l => l.trackingId !== trackingId);
    await chrome.storage.local.set({ [STORAGE_KEYS.TRACKED_LISTINGS]: listings });
    await chrome.storage.local.remove(STORAGE_KEYS.SNAPSHOTS_PREFIX + trackingId);
    return listings.length < before;
}

// Atomically delete multiple listings in one storage write.
// Promise.all(removeListing) has a race condition — each call reads the same
// stale list and the last write wins. This reads once, filters all, writes once.
export async function bulkRemoveListings(trackingIds) {
    const idSet = new Set(trackingIds);
    let listings = await getTrackedListings();
    listings = listings.filter(l => !idSet.has(l.trackingId));
    await chrome.storage.local.set({ [STORAGE_KEYS.TRACKED_LISTINGS]: listings });
    // Remove snapshot keys in parallel (independent keys, no race condition)
    await Promise.all([...idSet].map(tid =>
        chrome.storage.local.remove(STORAGE_KEYS.SNAPSHOTS_PREFIX + tid)
    ));
}

// Atomically apply the same update object to multiple listings in one write.
export async function bulkUpdateListings(trackingIds, updates) {
    const idSet = new Set(trackingIds);
    const listings = await getTrackedListings();
    for (let i = 0; i < listings.length; i++) {
        if (idSet.has(listings[i].trackingId)) {
            listings[i] = { ...listings[i], ...updates };
        }
    }
    await chrome.storage.local.set({ [STORAGE_KEYS.TRACKED_LISTINGS]: listings });
}

// ─── Folders ─────────────────────────────────────────────────────

export async function getFolders() {
    const result = await chrome.storage.local.get(STORAGE_KEYS.FOLDERS);
    return result[STORAGE_KEYS.FOLDERS] || [];
}

export async function addFolder(name, emoji = '📍') {
    const folders = await getFolders();
    if (folders.find(f => f.name.toLowerCase() === name.toLowerCase())) {
        throw new Error(`Folder "${name}" already exists.`);
    }
    const folder = { id: `folder_${Date.now()}`, name, emoji, createdAt: Date.now() };
    folders.push(folder);
    try {
        await chrome.storage.local.set({ [STORAGE_KEYS.FOLDERS]: folders });
    } catch (e) {
        console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
    }
    return folder;
}

export async function removeFolder(folderId) {
    let folders = await getFolders();
    folders = folders.filter(f => f.id !== folderId);
    try {
        await chrome.storage.local.set({ [STORAGE_KEYS.FOLDERS]: folders });
    } catch (e) {
        console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
    }

    // Unset folder on listings that were in this folder
    const listings = await getTrackedListings();
    let changed = false;
    for (let i = 0; i < listings.length; i++) {
        if (listings[i].folder === folderId) {
            listings[i].folder = null;
            changed = true;
        }
    }
    if (changed) {
        try {
            await chrome.storage.local.set({ [STORAGE_KEYS.TRACKED_LISTINGS]: listings });
        } catch (e) {
            console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
        }
    }
}

export async function saveFolders(folders) {
    try {
        await chrome.storage.local.set({ [STORAGE_KEYS.FOLDERS]: folders });
    } catch (e) {
        console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
    }
}

// ─── Snapshots ───────────────────────────────────────────────────

export async function getSnapshots(trackingId) {
    const key = STORAGE_KEYS.SNAPSHOTS_PREFIX + trackingId;
    const result = await chrome.storage.local.get(key);
    return result[key] || [];
}

export async function addSnapshot(trackingId, snapshot) {
    const key = STORAGE_KEYS.SNAPSHOTS_PREFIX + trackingId;
    let snapshots = await getSnapshots(trackingId);

    snapshots.push({
        ...snapshot,
        timestamp: snapshot.timestamp || Date.now(),
    });

    if (snapshots.length > MAX_SNAPSHOTS_PER_LISTING) {
        snapshots = snapshots.slice(-MAX_SNAPSHOTS_PER_LISTING);
    }

    try {
        await chrome.storage.local.set({ [key]: snapshots });
    } catch (e) {
        console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
    }
    return snapshots;
}

// ─── Settings ────────────────────────────────────────────────────

export async function getSettings() {
    const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    return result[STORAGE_KEYS.SETTINGS] || {
        checkIntervalMinutes: 60,
        quietHoursStart: null,
        quietHoursEnd: null,
        notifyOnAvailability: true,
        notifyOnPriceDrop: true,
        priceDropThresholdPercent: 5,
    };
}

export async function saveSettings(settings) {
    try {
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: settings });
    } catch (e) {
        console.warn('[BnbRadar] Storage write failed (quota exceeded?):', e?.message);
    }
}
