// ─── Price Analysis & Recommendation Engine ─────────────────────
// Categorizes prices, computes trends, and generates Book vs Wait recommendations.

import { PRICE_BANDS, RECOMMENDATION_ACTIONS, CONFIDENCE_LEVELS } from './constants.js';

/**
 * Categorize the current price relative to historical snapshots.
 * Low = bottom 30%, Medium = middle 40%, High = top 30%
 */
export function categorizePrice(currentPrice, snapshots) {
    const prices = snapshots
        .map(s => s.totalPrice || s.nightlyPrice)
        .filter(p => p != null && p > 0);

    if (prices.length < 2 || currentPrice == null) return PRICE_BANDS.UNKNOWN;

    const sorted = [...prices].sort((a, b) => a - b);
    const rank = sorted.filter(p => p <= currentPrice).length;
    const percentile = rank / sorted.length;

    if (percentile <= 0.30) return PRICE_BANDS.LOW;
    if (percentile <= 0.70) return PRICE_BANDS.MEDIUM;
    return PRICE_BANDS.HIGH;
}

/**
 * Compute price trend description.
 */
export function getPriceTrend(snapshots) {
    const prices = snapshots
        .filter(s => (s.totalPrice || s.nightlyPrice) != null)
        .map(s => ({
            price: s.totalPrice || s.nightlyPrice,
            timestamp: s.timestamp,
        }));

    if (prices.length < 2) {
        return { direction: 'stable', description: '', changePercent: 0 };
    }

    const current = prices[prices.length - 1];
    const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    let comparisonPrice = prices[0];
    for (const p of prices) {
        if (p.timestamp <= oneWeekAgo) comparisonPrice = p;
    }

    const diff = current.price - comparisonPrice.price;
    const changePercent = Math.round((diff / comparisonPrice.price) * 100);

    if (Math.abs(changePercent) < 2) {
        return { direction: 'stable', description: 'Price is stable', changePercent: 0 };
    }

    const allPrices = prices.map(p => p.price);
    const minPrice = Math.min(...allPrices);
    const maxPrice = Math.max(...allPrices);

    if (current.price <= minPrice) {
        return { direction: 'down', description: 'At lowest observed price', changePercent };
    }
    if (current.price >= maxPrice) {
        return { direction: 'up', description: 'At highest observed price', changePercent };
    }

    const direction = changePercent > 0 ? 'up' : 'down';
    const absChange = Math.abs(changePercent);
    const timePeriod = prices.length > 24 * 7 ? 'last week' : 'since tracking started';

    return { direction, description: `${direction === 'up' ? 'Up' : 'Down'} ${absChange}% ${timePeriod}`, changePercent };
}

/**
 * Generate a Book vs Wait recommendation.
 *
 * KEY RULE: Price is the MOST important factor.
 * - LOW price → always lean towards BOOK
 * - HIGH price → always lean towards WAIT (even if check-in is close)
 * - MEDIUM price → use other factors to decide
 */
export function getRecommendation(listing, snapshots) {
    const reasons = [];
    let bookScore = 0;

    const currentPrice = listing.lastPrice;
    const priceBand = categorizePrice(currentPrice, snapshots);
    const trend = getPriceTrend(snapshots);

    // Not enough data
    if (snapshots.length < 3) {
        return {
            action: RECOMMENDATION_ACTIONS.UNKNOWN,
            confidence: CONFIDENCE_LEVELS.LOW,
            reasons: ['Not enough data yet. Keep tracking to get a recommendation!'],
        };
    }

    // ─── Factor 1: Price Band (MOST IMPORTANT) ─────────
    if (priceBand === PRICE_BANDS.LOW) {
        bookScore += 4;
        reasons.push('Price is below average — good deal!');
    } else if (priceBand === PRICE_BANDS.HIGH) {
        bookScore -= 4;
        reasons.push('Price is above average — consider waiting for a drop.');
    } else if (priceBand === PRICE_BANDS.MEDIUM) {
        reasons.push('Price is around average for this listing.');
    }

    // ─── Factor 2: Days Until Check-in ─────────────────
    if (listing.checkIn) {
        const daysUntil = Math.ceil(
            (new Date(listing.checkIn).getTime() - Date.now()) / (1000 * 60 * 60 * 24)
        );

        if (daysUntil <= 3) {
            bookScore += 2;
            reasons.push(`Check-in is only ${daysUntil} day${daysUntil !== 1 ? 's' : ''} away!`);
        } else if (daysUntil <= 14) {
            bookScore += 1;
            reasons.push(`Check-in is ${daysUntil} days away.`);
        } else if (daysUntil > 45) {
            bookScore -= 1;
            reasons.push(`Check-in is ${daysUntil} days away — time to wait for better prices.`);
        }
    }

    // ─── Factor 3: Availability Volatility ─────────────
    const availChanges = countStateChanges(snapshots);
    if (availChanges >= 3) {
        bookScore += 1;
        reasons.push('This listing books up fast — availability keeps changing.');
    }

    // ─── Factor 4: Price Trend ─────────────────────────
    if (trend.direction === 'down' && Math.abs(trend.changePercent) > 5) {
        bookScore -= 1;
        reasons.push(`Price is dropping — might go even lower.`);
    } else if (trend.direction === 'up' && Math.abs(trend.changePercent) > 5) {
        bookScore += 1;
        reasons.push(`Price is rising — might get more expensive.`);
    }

    // ─── Factor 5: Just became available ───────────────
    if (listing.lastStatus === 'fully_available' && wasRecentlyUnavailable(snapshots)) {
        bookScore += 2;
        reasons.push('Just became available — could be taken quickly!');
    }

    // ─── Compute Result ────────────────────────────────
    let action, confidence;

    if (bookScore >= 4) {
        action = RECOMMENDATION_ACTIONS.BOOK_NOW;
        confidence = CONFIDENCE_LEVELS.HIGH;
    } else if (bookScore >= 2) {
        action = RECOMMENDATION_ACTIONS.BOOK_NOW;
        confidence = CONFIDENCE_LEVELS.MEDIUM;
    } else if (bookScore <= -3) {
        action = RECOMMENDATION_ACTIONS.WAIT;
        confidence = CONFIDENCE_LEVELS.HIGH;
    } else if (bookScore <= -1) {
        action = RECOMMENDATION_ACTIONS.WAIT;
        confidence = CONFIDENCE_LEVELS.MEDIUM;
    } else {
        // Score is 0 or 1 — not clear either way
        action = RECOMMENDATION_ACTIONS.WAIT;
        confidence = CONFIDENCE_LEVELS.LOW;
    }

    return { action, confidence, reasons };
}

// ─── Helpers ─────────────────────────────────────────────────────

function countStateChanges(snapshots) {
    let changes = 0;
    for (let i = 1; i < snapshots.length; i++) {
        if (snapshots[i].availabilityState !== snapshots[i - 1].availabilityState) changes++;
    }
    return changes;
}

function wasRecentlyUnavailable(snapshots) {
    return snapshots.slice(-5).some(s => s.availabilityState === 'unavailable');
}
