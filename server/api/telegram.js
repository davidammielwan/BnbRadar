// Webhook: Telegram calls this whenever someone messages the bot.
import { CODE_PATTERN, redis, sendTelegram } from '../lib/shared.js';

export default async function handler(req, res) {
    // Only accept calls carrying the secret we registered with Telegram
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret || req.headers['x-telegram-bot-api-secret-token'] !== secret) {
        return res.status(401).end();
    }

    const message = req.body?.message;
    const [command, code] = (message?.text || '').split(' ');

    if (command === '/start' && message.chat.type === 'private') {
        if (CODE_PATTERN.test(code || '')) {
            await redis('SET', `chat:${code}`, message.chat.id);
            await sendTelegram(message.chat.id, '✅ Connected to BnbRadar. Your alerts will arrive here.');
        } else {
            await sendTelegram(message.chat.id, 'To connect, tap "Connect Telegram" in the BnbRadar extension settings.');
        }
    }

    return res.status(200).end();
}
