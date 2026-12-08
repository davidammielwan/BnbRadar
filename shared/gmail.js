// ─── Gmail API Integration ────────────────────────────────────────
// Handles OAuth authentication and sending emails via the Gmail API.
// The extension authenticates as the dedicated BnbRadar Gmail account.

const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

// ─── Email header text ────────────────────────────────────────────
// Plain text-only header — no image, no SVG. Renders identically in
// Gmail, Outlook, and Apple Mail without any asset-loading issues.
const EMAIL_LOGO_HTML = `
  <p style="margin:0;font-size:20px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;
            font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
    BnbRadar
  </p>
`;

// ─── RFC 2047 encode a header value containing non-ASCII / emoji ──
// Without this, emoji in Subject lines appear as garbled Ã°ÂŸÂ... text.
function encodeEmailHeader(str) {
    return `=?UTF-8?B?${btoa(unescape(encodeURIComponent(str)))}?=`;
}

// ─── Smart "Book Now" button block ───────────────────────────────
// Desktop: opens Airbnb web (https://). Mobile with app: Universal Links
// automatically redirect https:// into the native app on iOS/Android.
// For email clients that support CSS media queries (Gmail app, Apple Mail),
// the deep-link button (airbnb://) becomes visible on small screens so the
// native app opens even if Universal Links are disabled by the user's settings.
function buildBookNowButtons(bookUrl, listingId) {
    const deepUrl = `airbnb://rooms/${listingId}`;
    return `
<style>
  @media only screen and (max-width:600px) {
    .bnb-btn-web  { display:none   !important; }
    .bnb-btn-app  { display:inline-block !important; }
  }
</style>
<!--[if !mso]><!-->
<a class="bnb-btn-web" href="${bookUrl}"
   style="display:inline-block;background:#FF385C;color:#fff;font-size:14px;font-weight:700;
          text-decoration:none;padding:12px 28px;border-radius:8px;">
  Book Now →
</a>
<a class="bnb-btn-app" href="${deepUrl}"
   style="display:none;background:#FF385C;color:#fff;font-size:14px;font-weight:700;
          text-decoration:none;padding:12px 28px;border-radius:8px;">
  Book Now (Open App) →
</a>
<!--<![endif]-->`;
}

// ─── Get a valid access token ─────────────────────────────────────
// Chrome's identity API manages token caching and refresh internally.
// We call it non-interactively first; only show UI if interactive=true.

export function getGmailToken(interactive = false) {
    return new Promise((resolve, reject) => {
        chrome.identity.getAuthToken({ interactive }, (token) => {
            if (chrome.runtime.lastError || !token) {
                reject(new Error(chrome.runtime.lastError?.message || 'Not authenticated'));
                return;
            }
            resolve(token);
        });
    });
}

// ─── Send an email via Gmail API ─────────────────────────────────
// Encodes the email as RFC 2822 (required by Gmail API) and POSTs it.

export async function sendGmailEmail({ to, subject, htmlBody }) {
    let token;
    try {
        token = await getGmailToken(false);
    } catch {
        // Non-interactive failed — try interactive once (works from popup context)
        try {
            token = await getGmailToken(true);
        } catch (authErr) {
            const msg = authErr?.message || 'unknown auth error';
            console.warn('[BnbRadar] Gmail auth failed:', msg);
            throw new Error(msg);
        }
    }

    // Build RFC 2822 email string.
    // Note: Gmail API ignores the From: header and always sends from the authenticated user's
    // own Gmail address. We omit it here to avoid confusion.
    // Subject must be RFC 2047-encoded so emoji/non-ASCII don't garble in transit.
    const emailLines = [
        `To: ${to}`,
        `Subject: ${encodeEmailHeader(subject)}`,
        `MIME-Version: 1.0`,
        `Content-Type: text/html; charset=UTF-8`,
        ``,
        htmlBody,
    ].join('\r\n');

    // Base64url-encode (Gmail API requirement)
    const encoded = btoa(unescape(encodeURIComponent(emailLines)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

    const response = await fetch(GMAIL_SEND_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ raw: encoded }),
    });

    if (response.status === 401) {
        await new Promise(resolve => chrome.identity.removeCachedAuthToken({ token }, resolve));
        console.warn('[BnbRadar] Gmail token expired, cleared for retry');
        return false;
    }

    // Only log success/failure — never log the recipient address in production
    console.warn('[BnbRadar] Gmail send:', response.ok ? 'OK' : `FAILED (${response.status})`);
    return response.ok;
}

// ─── Date helpers ────────────────────────────────────────────────
// Matches the extension's card format: "Jun 5 → Jun 7, 2026"
// (year on the check-out date only, same as formatDateRange in popup.js)
// Appending T00:00:00 forces local midnight so dates never shift due to UTC.
function formatEmailSingleDate(iso, includeYear = false) {
    if (!iso) return '';
    const d = new Date(iso + 'T00:00:00');
    if (isNaN(d.getTime())) return iso;
    const opts = includeYear
        ? { month: 'short', day: 'numeric', year: 'numeric' }
        : { month: 'short', day: 'numeric' };
    return d.toLocaleDateString('en-US', opts);
}
function formatEmailDateRange(checkIn, checkOut) {
    if (!checkIn && !checkOut) return 'Dates not set';
    if (!checkOut) return formatEmailSingleDate(checkIn, true);
    if (!checkIn)  return formatEmailSingleDate(checkOut, true);
    return `${formatEmailSingleDate(checkIn)} → ${formatEmailSingleDate(checkOut, true)}`;
}

// ─── HTML-escape helper ───────────────────────────────────────────
// Prevents listing titles/locations with special characters from
// breaking the email HTML structure.
function esc(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ─── Build HTML email body ────────────────────────────────────────

export function buildAvailabilityEmail(listing, status) {
    const isAvailable = status === 'available';
    const isUnavailable = status === 'unavailable';
    const accentColor = isAvailable ? '#22c55e' : isUnavailable ? '#ef4444' : '#f59e0b';
    const statusText = isAvailable ? '✅ Now Available for Booking'
        : isUnavailable ? '❌ No Longer Available'
        : '⚠️ Partially Available';
    const statusSub = isAvailable
        ? `Great news — your dates are available for booking!`
        : isUnavailable
        ? `Your dates are no longer available for this listing.`
        : `Some of your dates are available. Check the listing for details.`;

    const dates = formatEmailDateRange(listing.checkIn, listing.checkOut);

    const bookUrl = (() => {
        try {
            const u = new URL(listing.url);
            let base = `${u.origin}/rooms/${listing.id}`;
            if (listing.checkIn) base += `?check_in=${listing.checkIn}`;
            if (listing.checkOut) base += `&check_out=${listing.checkOut}`;
            return base;
        } catch { return listing.url || `https://www.airbnb.com/rooms/${listing.id}`; }
    })();

    const priceHtml = listing.lastPrice
        ? `<p style="font-size:14px;color:#555;margin:0 0 16px;">
             Last known price: <strong>${listing.currencySymbol || '$'}${listing.lastPrice}/night</strong>
           </p>`
        : '';

    const safeTitle = esc(listing.title) || `Airbnb #${esc(listing.id)}`;
    const safeLocation = esc(listing.location);
    // Validate image URL — only allow Airbnb CDN images
    const safeImage = (listing.image && /^https:\/\/[^"<>]*muscache\.com\//.test(listing.image))
        ? listing.image : null;
    const imageHtml = safeImage
        ? `<img src="${safeImage}" alt="${safeTitle}"
               style="width:100%;max-height:220px;object-fit:cover;border-radius:8px;display:block;margin-bottom:16px;">`
        : '';

    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">

        <!-- Header -->
        <tr><td style="background:#FF385C;padding:16px 28px;">
          ${EMAIL_LOGO_HTML}
        </td></tr>

        <!-- Status banner -->
        <tr><td style="background:${accentColor}18;border-left:4px solid ${accentColor};padding:16px 28px;">
          <p style="margin:0;font-size:16px;font-weight:700;color:${accentColor};">${statusText}</p>
          <p style="margin:4px 0 0;font-size:13px;color:#555;">${statusSub}</p>
        </td></tr>

        <!-- Listing card -->
        <tr><td style="padding:24px 28px;">
          ${imageHtml}
          <h2 style="margin:0 0 4px;font-size:18px;font-weight:700;color:#222;">
            ${safeTitle}
          </h2>
          ${safeLocation ? `<p style="margin:0 0 16px;font-size:13px;color:#717171;">📍 ${safeLocation}</p>` : ''}

          <!-- Date pill -->
          <table cellpadding="0" cellspacing="0" style="margin-bottom:16px;">
            <tr>
              <td style="background:#f7f7f7;border-radius:8px;padding:10px 16px;">
                <p style="margin:0;font-size:11px;font-weight:600;color:#717171;text-transform:uppercase;letter-spacing:0.5px;">Your dates</p>
                <p style="margin:4px 0 0;font-size:14px;font-weight:600;color:#222;">${dates}</p>
              </td>
            </tr>
          </table>

          ${priceHtml}

          ${isAvailable
            ? buildBookNowButtons(bookUrl, listing.id)
            : `<a href="${bookUrl}"
                 style="display:inline-block;background:#f7f7f7;color:#222;font-size:14px;font-weight:600;
                        text-decoration:none;padding:12px 28px;border-radius:8px;border:1px solid #ddd;">
                View Listing →
               </a>`
          }
        </td></tr>

        <!-- Footer -->
        <tr><td style="background:#f7f7f7;padding:16px 28px;border-top:1px solid #eee;">
          <p style="margin:0;font-size:12px;color:#999;">
            Sent by BnbRadar Chrome Extension · You're receiving this because you enabled email notifications.
          </p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export function buildPriceDropEmail(listing, previousPrice, newPrice, dropPct) {
    const bookUrl = (() => {
        try {
            const u = new URL(listing.url);
            let base = `${u.origin}/rooms/${listing.id}`;
            if (listing.checkIn) base += `?check_in=${listing.checkIn}`;
            if (listing.checkOut) base += `&check_out=${listing.checkOut}`;
            return base;
        } catch { return listing.url || `https://www.airbnb.com/rooms/${listing.id}`; }
    })();

    const safeTitle2 = esc(listing.title) || `Airbnb #${esc(listing.id)}`;
    const safeLocation2 = esc(listing.location);
    const safeImage2 = (listing.image && /^https:\/\/[^"<>]*muscache\.com\//.test(listing.image))
        ? listing.image : null;
    const imageHtml = safeImage2
        ? `<img src="${safeImage2}" alt="${safeTitle2}"
               style="width:100%;max-height:220px;object-fit:cover;border-radius:8px;display:block;margin-bottom:16px;">`
        : '';

    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);">

        <tr><td style="background:#FF385C;padding:16px 28px;">
          ${EMAIL_LOGO_HTML}
        </td></tr>

        <tr><td style="background:#fef9c318;border-left:4px solid #f59e0b;padding:16px 28px;">
          <p style="margin:0;font-size:16px;font-weight:700;color:#d97706;">💰 Price dropped ${dropPct}%!</p>
          <p style="margin:4px 0 0;font-size:13px;color:#555;">The nightly rate just fell — consider booking soon.</p>
        </td></tr>

        <tr><td style="padding:24px 28px;">
          ${imageHtml}
          <h2 style="margin:0 0 4px;font-size:18px;font-weight:700;color:#222;">
            ${safeTitle2}
          </h2>
          ${safeLocation2 ? `<p style="margin:0 0 20px;font-size:13px;color:#717171;">📍 ${safeLocation2}</p>` : ''}

          <!-- Price comparison -->
          <table cellpadding="0" cellspacing="0" style="margin-bottom:20px;width:100%;">
            <tr>
              <td style="background:#fef2f2;border-radius:8px;padding:12px 16px;width:48%;">
                <p style="margin:0;font-size:11px;color:#999;text-transform:uppercase;letter-spacing:0.5px;">Was</p>
                <p style="margin:4px 0 0;font-size:20px;font-weight:700;color:#ef4444;text-decoration:line-through;">${listing.currencySymbol || '$'}${previousPrice}</p>
              </td>
              <td style="width:4%;text-align:center;font-size:18px;color:#999;">→</td>
              <td style="background:#f0fdf4;border-radius:8px;padding:12px 16px;width:48%;">
                <p style="margin:0;font-size:11px;color:#999;text-transform:uppercase;letter-spacing:0.5px;">Now</p>
                <p style="margin:4px 0 0;font-size:20px;font-weight:700;color:#22c55e;">${listing.currencySymbol || '$'}${newPrice}</p>
              </td>
            </tr>
          </table>

          ${(listing.checkIn && listing.checkOut) ? `
          <p style="font-size:13px;color:#717171;margin:0 0 20px;">
            📅 Your dates: <strong>${formatEmailDateRange(listing.checkIn, listing.checkOut)}</strong>
          </p>` : ''}

          ${buildBookNowButtons(bookUrl, listing.id)}
        </td></tr>

        <tr><td style="background:#f7f7f7;padding:16px 28px;border-top:1px solid #eee;">
          <p style="margin:0;font-size:12px;color:#999;">
            Sent by BnbRadar Chrome Extension · You're receiving this because you enabled email notifications.
          </p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
