// The extension calls this to deliver an alert to its user's Telegram chat.
// The server writes the message itself, so callers can't send arbitrary text blocks.
import { CODE_PATTERN, redis, sendTelegram } from '../lib/shared.js';

const MAX_PER_HOUR = 30;
const AIRBNB_URL = /^https:\/\/www\.airbnb\.(com|co\.uk|ca|com\.au|co\.kr|co\.in|com\.sg)\/rooms\/\d+/;

const clean = (value, max = 100) => String(value ?? '').replace(/\s+/g, ' ').slice(0, max);

function buildMessage({ type, listing = {}, previousPrice, newPrice }) {
    const title = clean(listing.title) || 'Your listing';
    const symbol = clean(listing.currencySymbol, 5) || '$';
    const headlines = {
        available: `🏠 ${title} is available!`,
        unavailable: `❌ ${title} is no longer available`,
        priceDrop: `💰 Price dropped: ${title}\n${symbol}${Number(previousPrice)} → ${symbol}${Number(newPrice)}/night`,
        priceTarget: `🎯 ${title} hit your target\nNow ${symbol}${Number(newPrice)}/night`,
        test: '👋 Test alert from BnbRadar. Telegram is working.',
    };
    if (!Object.hasOwn(headlines, type)) return null;

    const lines = [headlines[type]];
    if (listing.checkIn && listing.checkOut) {
        lines.push(`📅 ${clean(listing.checkIn, 10)} → ${clean(listing.checkOut, 10)}`);
    }
    if (AIRBNB_URL.test(listing.url || '')) lines.push(clean(listing.url, 300));
    return lines.join('\n');
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).end();

    const { code } = req.body || {};
    if (!CODE_PATTERN.test(code || '')) return res.status(400).json({ error: 'Bad code' });

    const text = buildMessage(req.body);
    if (!text) return res.status(400).json({ error: 'Bad alert type' });

    const chatId = await redis('GET', `chat:${code}`);
    if (!chatId) return res.status(404).json({ error: 'Not connected' });

    const rateKey = `rate:${code}:${Math.floor(Date.now() / 3_600_000)}`;
    const count = await redis('INCR', rateKey);
    if (count === 1) await redis('EXPIRE', rateKey, 3600);
    if (count > MAX_PER_HOUR) return res.status(429).json({ error: 'Too many alerts' });

    const sent = await sendTelegram(chatId, text);
    return res.status(sent ? 200 : 502).json({ ok: sent });
}
