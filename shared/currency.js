// ─── Currency Conversion ──────────────────────────────────────────
// Fetches live SGD exchange rates and converts prices for display.
// All prices stored internally are in SGD (scraped from airbnb.com.sg).
// Rates are cached for 6 hours in chrome.storage.local.

const RATES_STORAGE_KEY = 'exchangeRates';
const RATES_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const RATES_API = 'https://open.er-api.com/v6/latest/SGD';

// ─── Symbol lookup ───────────────────────────────────────────────

export function getCurrencySymbol(code) {
    const symbols = {
        SGD: 'S$', USD: '$', EUR: '€', GBP: '£', AUD: 'A$', CAD: 'C$',
        JPY: '¥', KRW: '₩', THB: '฿', MYR: 'RM', HKD: 'HK$', NZD: 'NZ$',
        CNY: '¥', INR: '₹', TWD: 'NT$', PHP: '₱', IDR: 'Rp',
    };
    return symbols[code] || '$';
}

// ─── Fetch & cache exchange rates ────────────────────────────────

async function fetchAndCacheRates() {
    try {
        const res = await fetch(RATES_API);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.result !== 'success') throw new Error('API error');

        const payload = { rates: data.rates, timestamp: Date.now() };
        await chrome.storage.local.set({ [RATES_STORAGE_KEY]: payload });
        console.log('[AT] Exchange rates refreshed (base: SGD)');
        return data.rates;
    } catch (err) {
        console.warn('[AT] Exchange rate fetch failed:', err.message);
        return null; // caller falls back to no conversion
    }
}

// ─── Get rates (from cache or fresh fetch) ───────────────────────

export async function getExchangeRates() {
    const result = await chrome.storage.local.get(RATES_STORAGE_KEY);
    const cached = result[RATES_STORAGE_KEY];

    if (cached && cached.rates && (Date.now() - cached.timestamp) < RATES_TTL_MS) {
        return cached.rates;
    }

    return fetchAndCacheRates();
}

// ─── Convert a SGD price to the target currency ──────────────────
// Returns the converted value rounded to a sensible number of digits.
// Falls back to the original SGD amount if rates are unavailable.

export function convertFromSGD(amountSGD, targetCurrency, rates) {
    if (amountSGD == null || !rates || targetCurrency === 'SGD') return amountSGD;
    const rate = rates[targetCurrency];
    if (!rate) return amountSGD;
    const converted = amountSGD * rate;
    return Math.round(converted);
}
