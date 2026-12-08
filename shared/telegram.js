// ─── Telegram alerts ─────────────────────────────────────────────
// Sends alerts through the BnbRadar server, which holds the bot token.
import { TELEGRAM_SERVER_URL } from './constants.js';

export function createTelegramCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export async function sendTelegramAlert(code, { type, listing, previousPrice, newPrice }) {
    const { title, url, checkIn, checkOut, currencySymbol } = listing || {};
    const response = await fetch(`${TELEGRAM_SERVER_URL}/api/notify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            code, type, previousPrice, newPrice,
            listing: { title, url, checkIn, checkOut, currencySymbol },
        }),
    });
    return response.ok;
}
