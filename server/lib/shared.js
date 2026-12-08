// Helpers shared by both endpoints. Secrets come from environment variables only.

export const CODE_PATTERN = /^[a-f0-9]{32}$/;

// Upstash Redis over plain HTTPS: redis('SET', key, value)
export async function redis(...command) {
    const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
    const response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error(`Database error ${response.status}`);
    return (await response.json()).result;
}

export async function sendTelegram(chatId, text) {
    const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
    });
    return response.ok;
}
