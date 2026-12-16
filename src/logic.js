// logic.js — Pure business logic for Happy Jump Insurance.
// Shared between frontend, gateway, and tests.
// No external dependencies — all functions are pure computations.

// ── Tier System ──────────────────────────────────────────────────────

export function computeTier(cleanCount) {
  if (cleanCount >= 5) return 'legend';
  if (cleanCount >= 3) return 'road';
  if (cleanCount >= 1) return 'safe';
  return 'new';
}

/**
 * Count consecutive clean closes from most recent backward.
 * Streak resets on any OD (od_xanax, od_ecstasy, payout_sent).
 * Only considers completed transactions.
 */
export function computeCleanStreak(txns) {
  const completed = txns
    .filter((t) => ['closed_clean', 'od_xanax', 'od_ecstasy', 'payout_sent'].includes(t.status))
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  let streak = 0;
  for (const t of completed) {
    if (t.status === 'closed_clean') streak++;
    else break;
  }
  return streak;
}

// ── Pricing Calculations ─────────────────────────────────────────────

/**
 * Core price components from config values.
 * All config values must already be numbers (not strings).
 */
export function computePriceComponents(config) {
  const xanaxPrice = Number(config.xanax_price);
  const edvdPrice = Number(config.edvd_price);
  const ecstasyPrice = Number(config.ecstasy_price);
  const rehabBonus = Number(config.rehab_bonus);

  const packageCost = 4 * xanaxPrice + 5 * edvdPrice + ecstasyPrice;
  const xanaxPayout = 4 * xanaxPrice + rehabBonus;
  const ecstasyPayout = packageCost + rehabBonus;

  return { xanaxPrice, edvdPrice, ecstasyPrice, rehabBonus, packageCost, xanaxPayout, ecstasyPayout };
}

/**
 * OD probability calculations.
 */
export function computeOdProbabilities(config) {
  const xanaxOdPct = Number(config.xanax_od_pct);
  const ecstasyOdPct = Number(config.ecstasy_od_pct);

  const pXanaxOd = 1 - Math.pow(1 - xanaxOdPct, 4);
  const pEcstasyOd = Math.pow(1 - xanaxOdPct, 4) * ecstasyOdPct;

  return { xanaxOdPct, ecstasyOdPct, pXanaxOd, pEcstasyOd };
}

/**
 * Full package pricing: drugs + OD insurance.
 */
export function calcPricing(config, margin) {
  const { packageCost, xanaxPayout, ecstasyPayout } = computePriceComponents(config);
  const { pXanaxOd, pEcstasyOd } = computeOdProbabilities(config);

  const expectedLiability = pXanaxOd * xanaxPayout + pEcstasyOd * ecstasyPayout;
  const trueCost = packageCost + expectedLiability;
  const suggestedPrice = Math.round(trueCost / (1 - margin));

  return { packageCost, xanaxPayout, ecstasyPayout, expectedLiability, trueCost, suggestedPrice };
}

/**
 * Insurance-only pricing: no drug cost, full OD coverage.
 */
export function calcInsurancePricing(config, margin) {
  const { xanaxPayout, ecstasyPayout } = computePriceComponents(config);
  const { pXanaxOd, pEcstasyOd } = computeOdProbabilities(config);

  const expectedLiability = pXanaxOd * xanaxPayout + pEcstasyOd * ecstasyPayout;
  const suggestedPrice = Math.round(expectedLiability / (1 - margin));

  return { packageCost: 0, xanaxPayout, ecstasyPayout, expectedLiability, trueCost: expectedLiability, suggestedPrice };
}

/**
 * Ecstasy-only insurance: covers only the Ecstasy step (flat OD rate).
 */
export function calcEcstasyOnlyPricing(config, margin) {
  const { ecstasyPayout } = computePriceComponents(config);
  const ecstasyOdPct = Number(config.ecstasy_od_pct);

  const expectedLiability = ecstasyOdPct * ecstasyPayout;
  const suggestedPrice = Math.round(expectedLiability / (1 - margin));

  return { packageCost: 0, xanaxPayout: 0, ecstasyPayout, expectedLiability, trueCost: expectedLiability, suggestedPrice };
}

/**
 * Xanax-only insurance: covers the first 4 Xanax taken after purchase (no
 * Ecstasy coverage). Worst case is the flat Xanax payout, so that's also what
 * gets locked in the reserve.
 */
export function calcXanaxOnlyPricing(config, margin) {
  const { xanaxPayout } = computePriceComponents(config);
  const { pXanaxOd } = computeOdProbabilities(config);

  const expectedLiability = pXanaxOd * xanaxPayout;
  const suggestedPrice = Math.round(expectedLiability / (1 - margin));

  return { packageCost: 0, xanaxPayout, ecstasyPayout: 0, expectedLiability, trueCost: expectedLiability, suggestedPrice };
}

/**
 * Get pricing for any product type.
 */
export function getPricing(config, margin, productType) {
  if (productType === 'insurance') return calcInsurancePricing(config, margin);
  if (productType === 'ecstasy_only') return calcEcstasyOnlyPricing(config, margin);
  if (productType === 'xanax_only') return calcXanaxOnlyPricing(config, margin);
  return calcPricing(config, margin);
}

// ── OD Verification Logic ────────────────────────────────────────────

/**
 * Strip HTML tags from Torn API event text.
 */
export function stripHtml(s) {
  return s.replace(/<[^>]*>/g, '');
}

/**
 * Parse Torn events to find the most recent OD on Xanax or Ecstasy.
 * Returns { odDrug, odEventTimestamp } or { odDrug: null } if no OD found.
 *
 * Matches only first-person narratives ("You overdosed on X") to avoid picking
 * up faction-mate news, attack narratives, or other third-party events that
 * happen to contain "overdose" plus a drug name. Pass fromTs to defensively
 * exclude events older than the policy's purchased_at, in case the API's `from`
 * filter is fuzzy.
 *
 * @param {Object} eventsData - Raw Torn API events response
 * @param {number|null} fromTs - Optional Unix timestamp lower bound (seconds)
 * @returns {{ odDrug: string|null, odEventTimestamp: number|null, ecstasyUsedTimestamp: number|null }}
 */
export function parseOdFromEvents(eventsData, fromTs = null) {
  let odDrug = null;
  let odEventTimestamp = null;
  let ecstasyUsedTimestamp = null;

  const odNarrative = /\byou\s+overdosed?\s+on\s+(xanax|ecstasy)\b/;

  if (!eventsData?.error && eventsData?.events) {
    const events = Object.values(eventsData.events);
    // Sort by timestamp descending (most recent first)
    events.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    for (const evt of events) {
      if (fromTs && evt.timestamp && evt.timestamp < fromTs) continue;
      const evtText = stripHtml(evt.event || '').toLowerCase();
      const m = evtText.match(odNarrative);
      if (m) {
        odDrug = m[1];
        odEventTimestamp = evt.timestamp;
        break;
      }
    }

    // Scan for successful Ecstasy usage (e.g. "You used some Ecstasy gaining 15,850 happiness")
    // If found, the insured tab is consumed — policy should close.
    for (const evt of events) {
      if (fromTs && evt.timestamp && evt.timestamp < fromTs) continue;
      const evtText = stripHtml(evt.event || '').toLowerCase();
      if (evtText.includes('ecstasy') && evtText.includes('happ') && !evtText.includes('overdos')) {
        // Keep overwriting to find earliest (events sorted desc)
        ecstasyUsedTimestamp = evt.timestamp;
      }
    }
  }

  return { odDrug, odEventTimestamp, ecstasyUsedTimestamp };
}

/**
 * Validate that the detected OD is covered by the product type.
 * Returns { covered: true } or { covered: false, reason: string }.
 */
export function validateOdCoverage(productType, odDrug) {
  if (!odDrug) {
    return { covered: false, reason: 'No OD detected' };
  }

  if (odDrug !== 'xanax' && odDrug !== 'ecstasy') {
    return { covered: false, reason: `Overdose on ${odDrug} is not covered by Happy Jump insurance` };
  }

  if (productType === 'ecstasy_only' && odDrug === 'xanax') {
    return { covered: false, reason: 'Xanax OD not covered under ecstasy-only policy' };
  }

  if (productType === 'xanax_only' && odDrug === 'ecstasy') {
    return { covered: false, reason: 'Ecstasy OD not covered under xanax-only policy' };
  }

  return { covered: true };
}

/**
 * Determine payout amount based on OD type and transaction snapshots.
 */
export function computePayoutAmount(odDrug, txnSnapshots) {
  if (odDrug === 'xanax') return Number(txnSnapshots.xanax_payout);
  if (odDrug === 'ecstasy') return Number(txnSnapshots.ecstasy_payout);
  return 0;
}

// ── Reserve Management ───────────────────────────────────────────────

/**
 * Calculate availability from current reserve and worst-case payout.
 */
export function calcAvailability(currentReserve, ecstasyPayout) {
  return Math.max(0, Math.floor(Number(currentReserve) / Number(ecstasyPayout)));
}

/**
 * Worst-case liability a transaction locks in the reserve while active.
 * Xanax-only policies snapshot ecstasy_payout = 0, so this resolves to
 * xanax_payout for them and to ecstasy_payout for every other product.
 */
export function reserveLockFor(txn) {
  return Math.max(Number(txn.ecstasy_payout || 0), Number(txn.xanax_payout || 0));
}

/**
 * Calculate reserve change for a status transition.
 * Returns the delta to add to current_reserve (positive = release, negative = lock).
 */
export function calcReserveDelta(newStatus, ecstasyPayout, payoutAmount) {
  const ecsP = Number(ecstasyPayout || 0);
  const payAmt = Number(payoutAmount || 0);

  switch (newStatus) {
    case 'created':       return -ecsP;                  // Lock worst-case on creation
    case 'closed_clean':  return ecsP;                   // Full release
    case 'rejected':      return ecsP;                   // Full release
    case 'payout_sent':   return ecsP - payAmt;          // Net release (keep what was paid)
    default:              return 0;                       // No change for purchased, od_xanax, od_ecstasy
  }
}

// ── Status Transition Validation ─────────────────────────────────────

const VALID_TRANSITIONS = {
  'requested':   ['purchased', 'rejected'],
  'purchased':   ['closed_clean', 'od_xanax', 'od_ecstasy'],
  'od_xanax':    ['payout_sent'],
  'od_ecstasy':  ['payout_sent'],
  'closed_clean': [],
  'payout_sent':  [],
  'rejected':     [],
};

/**
 * Check if a status transition is valid.
 */
export function isValidTransition(currentStatus, newStatus) {
  const allowed = VALID_TRANSITIONS[currentStatus];
  return allowed ? allowed.includes(newStatus) : false;
}

// Match cash sends from the operator's log to unpaid OD payouts. Auto-settles
// only a Send Money to that client, after the OD, of at least the amount due
// and at most 10% over it (or any larger send whose message says "payout" or
// "happy jump"). Commission and bounty sends never count. Everything else is
// returned as `possible` for a one-tap confirm. Mirrored in the gateway.
export function matchPayoutSends(ods, sends) {
  const used = new Set();
  const settled = [];
  const possible = [];
  const pool = [...sends].sort((a, b) => a.ts - b.ts);
  for (const od of [...ods].sort((a, b) => a.od_ts - b.od_ts)) {
    const due = Number(od.payout_amount || 0);
    const mine = pool.filter((s) => !used.has(s.log_id)
      && String(s.receiver) === String(od.torn_id) && s.ts >= od.od_ts && s.amount > 0);
    const auto = od.ambiguous || due <= 0 ? undefined : mine.find((s) => {
      const msg = String(s.message || '').toLowerCase();
      if (s.kind !== 'send' || s.amount < due) return false;
      if (msg.includes('commission') || msg.includes('bounty')) return false;
      return s.amount <= due * 1.1 || /happy\s*jump|payout/.test(msg);
    });
    if (auto) {
      used.add(auto.log_id);
      settled.push({ txn_id: od.id, send: auto });
    } else {
      possible.push({ txn_id: od.id, sends: mine });
    }
  }
  // A send claimed by a later policy must not still be offered on an earlier one.
  for (const p of possible) p.sends = p.sends.filter((s) => !used.has(s.log_id));
  return { settled, possible };
}
