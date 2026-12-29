import { getConfig, validatePlayer, createTransaction, getAvailability, getPlayerTransactions, fetchMarketPrices, reportOd, checkDrugUsage, verifyPayment, getPublicStats, setApiKey, autoLogin, revokeSession, partnerSignup, partnerStats } from './api.js';
import { esc, decodeEntities, $, getStatusPillClass, formatStatus, showToast as _showToast } from './utils.js';

// --- DOM refs ---
const toastEl = document.getElementById('toast');
const storefrontEl = document.getElementById('storefront');
const playerViewEl = document.getElementById('player-view');
const loadingEl = document.getElementById('loading');
const form = document.getElementById('api-form');
const input = document.getElementById('api-key');
const submitBtn = document.getElementById('submit-btn');
let currentApiKey = null;          // used during the manual-login session only
let currentSession = null;          // { player_id, session_token } after set-api-key/auto-login
let selectedProduct = 'insurance'; // 'package' | 'insurance' | 'ecstasy_only' | 'xanax_only'
const topForm = document.getElementById('api-form-top');
const topInput = document.getElementById('api-key-top');

// --- Referral code ---
// A ?ref=<torn_id> link is remembered so it still applies if the visitor buys
// later. The gateway decides whether it counts (new clients only, no self-referral).
const REF_STORAGE_KEY = 'happyjump_ref';
try {
  const ref = new URLSearchParams(location.search).get('ref');
  if (ref && /^\d+$/.test(ref)) localStorage.setItem(REF_STORAGE_KEY, ref);
} catch { /* storage blocked — the ref just won't persist */ }

function storedRefCode() {
  try { return localStorage.getItem(REF_STORAGE_KEY) || null; } catch { return null; }
}

// --- Session storage ---
// We store only { player_id, session_token } in localStorage. The raw Torn API
// key never touches the client beyond initial form entry — it's encrypted
// server-side (AES-256-GCM) and fetched on demand via session auth.
const SESSION_STORAGE = 'happyjump_session';
const LEGACY_KEY_STORAGE = 'happyjump_api_key';   // PR #150 cache — migrated on first load

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.player_id && parsed.session_token) return parsed;
  } catch {}
  return null;
}
function saveSession(session) {
  try { localStorage.setItem(SESSION_STORAGE, JSON.stringify(session)); } catch {}
}
function clearSession() {
  try { localStorage.removeItem(SESSION_STORAGE); } catch {}
}
function loadLegacyKey() {
  try { return localStorage.getItem(LEGACY_KEY_STORAGE) || ''; } catch { return ''; }
}
function clearLegacyKey() {
  try { localStorage.removeItem(LEGACY_KEY_STORAGE); } catch {}
}

// Any call that previously needed the raw API key now prefers a session.
// Falls back to the in-memory raw key (manual-login path).
function currentAuth() {
  if (currentSession) return currentSession;
  if (currentApiKey) return currentApiKey;
  return null;
}

function showToast(msg, type) { _showToast(toastEl, msg, type); }

// --- Tier definitions (margins loaded from config) ---
const TIERS = [
  { key: 'new', name: 'Straniero', min: 0, marginField: 'margin_new', margin: 0.18, css: 'straniero' },
  { key: 'safe', name: 'Amico', min: 1, marginField: 'margin_safe', margin: 0.15, css: 'amico' },
  { key: 'road', name: 'Braccio Destro', min: 3, marginField: 'margin_road', margin: 0.12, css: 'braccio-destro' },
  { key: 'legend', name: 'Famiglia', min: 5, marginField: 'margin_legend', margin: 0.10, css: 'famiglia' },
];

function loadTierMargins(config) {
  for (const tier of TIERS) {
    if (config[tier.marginField] !== undefined) {
      tier.margin = Number(config[tier.marginField]);
    }
  }
}

function getTier(cleanCount) {
  for (let i = TIERS.length - 1; i >= 0; i--) {
    if (cleanCount >= TIERS[i].min) return TIERS[i];
  }
  return TIERS[0];
}

// --- Price calculation ---
function calcPricing(config, margin) {
  const xanaxPrice = Number(config.xanax_price);
  const edvdPrice = Number(config.edvd_price);
  const ecstasyPrice = Number(config.ecstasy_price);
  const rehabBonus = Number(config.rehab_bonus);

  const packageCost = 4 * xanaxPrice + 5 * edvdPrice + ecstasyPrice;
  const xanaxPayout = 4 * xanaxPrice + rehabBonus;
  const ecstasyPayout = packageCost + rehabBonus;
  const pXanOd = 1 - Math.pow(1 - Number(config.xanax_od_pct), 4);
  const pEcsOd = Math.pow(1 - Number(config.xanax_od_pct), 4) * Number(config.ecstasy_od_pct);
  const expectedLiability = pXanOd * xanaxPayout + pEcsOd * ecstasyPayout;
  const trueCost = packageCost + expectedLiability;
  const suggestedPrice = Math.round(trueCost / (1 - margin));

  return { packageCost, xanaxPayout, ecstasyPayout, trueCost, suggestedPrice };
}

// Insurance-only: no drug cost, just expected liability + margin
function calcInsurancePricing(config, margin) {
  const xanaxPrice = Number(config.xanax_price);
  const edvdPrice = Number(config.edvd_price);
  const ecstasyPrice = Number(config.ecstasy_price);
  const rehabBonus = Number(config.rehab_bonus);

  const packageCost = 4 * xanaxPrice + 5 * edvdPrice + ecstasyPrice;
  const xanaxPayout = 4 * xanaxPrice + rehabBonus;
  const ecstasyPayout = packageCost + rehabBonus;
  const pXanOd = 1 - Math.pow(1 - Number(config.xanax_od_pct), 4);
  const pEcsOd = Math.pow(1 - Number(config.xanax_od_pct), 4) * Number(config.ecstasy_od_pct);
  const expectedLiability = pXanOd * xanaxPayout + pEcsOd * ecstasyPayout;
  const suggestedPrice = Math.round(expectedLiability / (1 - margin));

  return { packageCost: 0, xanaxPayout, ecstasyPayout, trueCost: expectedLiability, suggestedPrice };
}

// Ecstasy-only insurance: covers only the Ecstasy step (5% OD rate, flat)
function calcEcstasyOnlyPricing(config, margin) {
  const xanaxPrice = Number(config.xanax_price);
  const edvdPrice = Number(config.edvd_price);
  const ecstasyPrice = Number(config.ecstasy_price);
  const rehabBonus = Number(config.rehab_bonus);

  const packageCost = 4 * xanaxPrice + 5 * edvdPrice + ecstasyPrice;
  const ecstasyPayout = packageCost + rehabBonus;
  const expectedLiability = Number(config.ecstasy_od_pct) * ecstasyPayout;
  const suggestedPrice = Math.round(expectedLiability / (1 - margin));

  return { packageCost: 0, xanaxPayout: 0, ecstasyPayout, trueCost: expectedLiability, suggestedPrice };
}

// Xanax-only insurance: covers the first 4 Xanax after purchase (stacking / chaining)
function calcXanaxOnlyPricing(config, margin) {
  const xanaxPayout = 4 * Number(config.xanax_price) + Number(config.rehab_bonus);
  const pXanOd = 1 - Math.pow(1 - Number(config.xanax_od_pct), 4);
  const expectedLiability = pXanOd * xanaxPayout;
  const suggestedPrice = Math.round(expectedLiability / (1 - margin));

  return { packageCost: 0, xanaxPayout, ecstasyPayout: 0, trueCost: expectedLiability, suggestedPrice };
}

function getPricing(config, margin, product) {
  if (product === 'insurance') return calcInsurancePricing(config, margin);
  if (product === 'ecstasy_only') return calcEcstasyOnlyPricing(config, margin);
  if (product === 'xanax_only') return calcXanaxOnlyPricing(config, margin);
  return calcPricing(config, margin);
}

// --- Coverage breakdown HTML builder ---
function buildCoverageHTML(product, pricing, config) {
  const rehabBonus = $(Number(config.rehab_bonus));
  const xanPayout = `4x Xanax + ${rehabBonus} rehab bonus`;
  const ecsPayout = `4x Xanax + every happiness item you used (Erotic DVDs &mdash; up to 5, candy, etc.) + 1x Ecstasy + ${rehabBonus} rehab bonus`;

  let rows = '';

  if (product === 'xanax_only') {
    const rows = `
      <tr>
        <td class="cov-condition">OD on Xanax (pills 1-4)</td>
        <td class="cov-payout">${xanPayout}</td>
      </tr>
      <tr>
        <td class="cov-condition">OD on Ecstasy</td>
        <td class="cov-not-covered">NOT COVERED</td>
      </tr>
      <tr>
        <td class="cov-clean">All 4 Xanax taken, no OD</td>
        <td class="cov-clean">Policy closes clean on your 4th Xanax, or expires after 3 days (72 hours)</td>
      </tr>`;
    return `<table class="coverage-table">
      <thead><tr><th>Outcome</th><th>What You Get</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="coverage-note">Built for <strong style="color:#c8aa6e">stacking and chaining</strong> &mdash; no Happy Jump required. Covers the <strong>first 4 Xanax you take after purchase</strong>, max 3 days (72 hours). An OD on any of those 4 pays out ${xanPayout}. Your 5th Xanax onward is <strong>not covered</strong> &mdash; buy another La Scorta when this one closes to keep stacking protected.</p>
    <p class="coverage-note" style="opacity:0.85"><strong>Note:</strong> the payout replaces pills and covers rehab &mdash; it does not restore energy you had stacked when you OD'd.</p>`;
  }

  if (product === 'package') {
    rows = `
      <tr>
        <td class="cov-condition">OD on Xanax (pills 1-4)</td>
        <td class="cov-payout">${xanPayout}</td>
      </tr>
      <tr>
        <td class="cov-condition">OD on Ecstasy</td>
        <td class="cov-payout">${ecsPayout}</td>
      </tr>
      <tr>
        <td class="cov-clean">Clean jump (Ecstasy used, no OD)</td>
        <td class="cov-clean">Policy closes clean — you keep your Happy Jump profits</td>
      </tr>`;
  } else if (product === 'insurance') {
    rows = `
      <tr>
        <td class="cov-condition">OD on Xanax (pills 1-4)</td>
        <td class="cov-payout">${xanPayout}</td>
      </tr>
      <tr>
        <td class="cov-condition">OD on Ecstasy</td>
        <td class="cov-payout">${ecsPayout}</td>
      </tr>
      <tr>
        <td class="cov-clean">Clean jump (Ecstasy used, no OD)</td>
        <td class="cov-clean">Policy closes clean on Ecstasy use, or expires after 3 days (72 hours)</td>
      </tr>`;
  } else {
    // ecstasy_only
    rows = `
      <tr>
        <td class="cov-condition">OD on Ecstasy</td>
        <td class="cov-payout">${ecsPayout}</td>
      </tr>
      <tr>
        <td class="cov-condition">OD on Xanax</td>
        <td class="cov-not-covered">NOT COVERED</td>
      </tr>
      <tr>
        <td class="cov-clean">Clean jump (Ecstasy used, no OD)</td>
        <td class="cov-clean">Policy closes clean on Ecstasy use, or expires after 3 days (72 hours)</td>
      </tr>`;
  }

  let html = `<table class="coverage-table">
    <thead><tr><th>Outcome</th><th>What You Get</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;

  const xanaxClause = product === 'ecstasy_only'
    ? 'Xanax ODs are <strong>not covered</strong> by this policy.'
    : 'Any Xanax OD on pills 1&ndash;4 before the Ecstasy is covered too.';
  html += `<p class="coverage-note">Coverage is valid for <strong style="color:#c8aa6e">one Happy Jump only</strong>, max 3 days (72 hours) from purchase. <strong>Using your Ecstasy ends the policy</strong> &mdash; clean if you survive (you keep the profits), or paid out if you OD. ${xanaxClause} Report any covered OD within the 72-hour window and you're fully covered.</p>
    <p class="coverage-note">On an <strong>Ecstasy OD</strong> we replace the <strong>exact happiness-boosting items you actually used</strong> during the jump (Erotic DVDs, candy &mdash; whatever you consumed), valued at <strong>live Torn market prices</strong>, plus your 4 Xanax, 1 Ecstasy, and ${rehabBonus} rehab bonus. You're made whole for what you used &mdash; with one cap: <strong>Erotic DVDs are replaced up to a maximum of 5</strong> (the package amount). If you take more than 5 EDVDs before you jump, the extras above 5 are on you.</p>
    <p class="coverage-note" style="opacity:0.85"><strong>Note:</strong> non-transferable happy items <strong>cannot be replaced</strong> &mdash; anything we can't trade back to you (eggs, stock-benefit items, event/holiday items, and any item Torn marks non-tradeable) is <strong>not</strong> covered in the payout. Stick to Erotic DVDs for a fully-covered jump.</p>`;

  return html;
}


// --- Product tab switching (storefront) ---
let storefrontConfig = null;
let storefrontAvail = null;

function updateAnonPricing() {
  if (!storefrontConfig) return;
  const pricing = getPricing(storefrontConfig, TIERS[0].margin, selectedProduct);

  document.getElementById('anon-price').textContent = $(pricing.suggestedPrice);

  // Header, note, and contents per product
  const priceHeader = document.getElementById('anon-price-header');
  const priceNote = document.getElementById('anon-price-note');
  const contentsEl = document.getElementById('anon-contents');
  if (selectedProduct === 'ecstasy_only') {
    priceHeader.textContent = 'Premium';
    priceNote.textContent = 'Current premium — Straniero rate';
    contentsEl.textContent = 'Ecstasy OD insurance only — covers the final step';
  } else if (selectedProduct === 'xanax_only') {
    priceHeader.textContent = 'Premium';
    priceNote.textContent = 'Current premium — Straniero rate';
    contentsEl.textContent = 'Xanax OD insurance only — covers your next 4 Xanax (stacking & chaining)';
  } else if (selectedProduct === 'insurance') {
    priceHeader.textContent = 'Premium';
    priceNote.textContent = 'Current premium — Straniero rate';
    contentsEl.textContent = 'Full OD insurance — no items included';
  } else {
    priceHeader.textContent = 'Package Price';
    priceNote.textContent = 'Current package price — Straniero rate';
    contentsEl.textContent = '4x Xanax + 5x Erotic DVD + 1x Ecstasy';
  }

  // Update tier ladder prices for selected product
  const anonLadder = document.getElementById('anon-tier-ladder');
  if (anonLadder) {
    anonLadder.innerHTML = TIERS.map((t) => {
      const tierPricing = getPricing(storefrontConfig, t.margin, selectedProduct);
      return `<div class="tier-row" data-tier="${t.key}">
        <span class="tier-badge ${t.css}">${esc(t.name)}</span>
        <span class="tier-detail">${t.min}+ clean jumps</span>
        <span class="tier-price">${$(tierPricing.suggestedPrice)}</span>
      </div>`;
    }).join('');
  }

  // Update storefront coverage breakdown
  const anonCoverageBody = document.getElementById('anon-coverage-body');
  if (anonCoverageBody) {
    anonCoverageBody.innerHTML = buildCoverageHTML(selectedProduct, pricing, storefrontConfig);
  }

  renderAvailability();
}

// Xanax-only policies lock far less reserve than the jump products, so they
// have their own (larger) availability count.
function renderAvailability() {
  const avail = storefrontAvail;
  const availEl = document.getElementById('anon-availability');
  if (!avail || !availEl) return;
  const count = selectedProduct === 'xanax_only'
    ? Number(avail.available_xanax_only ?? avail.available)
    : Number(avail.available);
  availEl.classList.remove('sold-out');
  if (count > 0) {
    availEl.textContent = `Current Reserves: ${count}`;
    return;
  }
  let soldOutMsg = 'Sold out';
  if (avail.nextCloseAt) {
    const closeDate = new Date(avail.nextCloseAt);
    const now = new Date();
    const daysUntil = Math.max(0, Math.ceil((closeDate - now) / (1000 * 60 * 60 * 24)));
    if (daysUntil > 0) {
      soldOutMsg += ` — next stock expected in ~${daysUntil} day${daysUntil !== 1 ? 's' : ''}`;
    } else {
      soldOutMsg += ' — stock expected soon';
    }
  } else {
    soldOutMsg += ' — check back later';
  }
  availEl.textContent = soldOutMsg;
  availEl.classList.add('sold-out');
}

function switchProduct(product) {
  selectedProduct = product;

  // Update tab active states in both storefront and player view
  document.querySelectorAll('.product-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.product === product);
  });

  updateAnonPricing();
}

// Bind product tabs (both storefront and player view tabs)
document.querySelectorAll('.product-tabs').forEach((tabBar) => {
  tabBar.querySelectorAll('.product-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchProduct(tab.dataset.product));
  });
});

// --- Init: load anonymous storefront data ---
async function initStorefront() {
  try {
    const [config, avail] = await Promise.all([getConfig(), getAvailability()]);
    storefrontConfig = config;
    storefrontAvail = avail;
    // La Scorta needs the updated gateway — an older one doesn't know
    // 'xanax_only' and silently creates a full package request instead.
    // Only the new gateway reports available_xanax_only, so use it as the gate.
    if (avail.available_xanax_only == null) {
      document.querySelectorAll('.product-tab[data-product="xanax_only"]').forEach((tab) => tab.remove());
    }
    loadTierMargins(config);
    const pricing = calcPricing(config, TIERS[0].margin); // new client rate for anonymous view

    // Load public stats (non-blocking)
    getPublicStats().then((stats) => {
      document.getElementById('stat-customers').textContent = stats.happy_customers;
      document.getElementById('stat-jumps').textContent = stats.total_jumps;
      document.getElementById('stat-paid').textContent = $(stats.total_paid_out);

      // Dynamically apply best-seller badge
      if (stats.best_seller) {
        document.querySelectorAll('.product-tab').forEach(tab => {
          tab.classList.remove('best-seller');
          const existingTag = tab.querySelector('.best-seller-tag');
          if (existingTag) existingTag.remove();
        });
        document.querySelectorAll(`.product-tab[data-product="${stats.best_seller}"]`).forEach(tab => {
          tab.classList.add('best-seller');
          const tag = document.createElement('span');
          tag.className = 'best-seller-tag';
          tag.textContent = 'Best Seller';
          tab.prepend(tag);
        });
      }
    }).catch(() => {});

    // Populate all storefront pricing/coverage/tiers/availability via the shared updater
    updateAnonPricing();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

initStorefront();

// --- Auto-login for returning visitors ---
// Preferred path: use a stored session token (raw key never leaves the server).
// Migration path: if a legacy plaintext key from PR #150 is present, silently
// upgrade it to a session by calling set-api-key, then drop the legacy entry.
(async function tryAutoLogin() {
  const session = loadSession();
  if (session) {
    loadingEl.classList.remove('hidden');
    try {
      const [player, config] = await Promise.all([
        autoLogin(session.player_id, session.session_token),
        getConfig(),
      ]);
      loadTierMargins(config);

      let history = { transactions: [], clean_count: 0, has_active_deal: false };
      try {
        const [histResult, prices] = await Promise.all([
          getPlayerTransactions(player.torn_id),
          fetchMarketPrices(session).catch(() => null),
        ]);
        history = histResult;
        if (prices) {
          if (prices.xanax) config.xanax_price = prices.xanax.market_value;
          if (prices.edvd) config.edvd_price = prices.edvd.market_value;
          if (prices.ecstasy) config.ecstasy_price = prices.ecstasy.market_value;
        }
      } catch (histErr) {
        console.warn('History/prices fetch failed during auto-login:', histErr.message);
      }

      if (history.is_blocked) {
        loadingEl.classList.add('hidden');
        clearSession();
        currentSession = null;
        showToast('Your account has been blocked. Contact Giro for details.', 'error');
        return;
      }

      loadingEl.classList.add('hidden');
      currentSession = session;
      currentApiKey = null; // raw key lives server-side now
      showPlayerView(player, config, history, null);
    } catch (err) {
      // key_invalid / invalid_session / locked / not_found — drop the session
      // so the user sees the normal form and can re-enter their key.
      loadingEl.classList.add('hidden');
      clearSession();
      currentSession = null;
      console.warn('Auto-login failed, falling back to manual form:', err.message);
    }
    return;
  }

  // --- Legacy migration (from PR #150 plaintext cache) ---
  const legacy = loadLegacyKey();
  if (legacy) {
    input.value = legacy;
    topInput.value = legacy;
    // Normal submit flow will: validate, fire set-api-key, save session, and
    // clearLegacyKey() on success. If it fails, we clear the legacy here too.
    try {
      form.dispatchEvent(new Event('submit', { cancelable: true }));
    } catch {
      clearLegacyKey();
    }
  }
})();

// --- Form submit: validate player ---
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const key = input.value.trim();
  if (!key) return showToast('Please enter an API key.', 'error');

  submitBtn.disabled = true;
  loadingEl.classList.remove('hidden');
  toastEl.classList.add('hidden');

  try {
    const [player, config] = await Promise.all([validatePlayer(key), getConfig()]);
    loadTierMargins(config);

    // Fetch live prices and history in parallel — both non-critical
    let history = { transactions: [], clean_count: 0, has_active_deal: false };
    try {
      const [histResult, prices] = await Promise.all([
        getPlayerTransactions(player.torn_id),
        fetchMarketPrices(key).catch(() => null),
      ]);
      history = histResult;

      // Update config with live market prices if available
      if (prices) {
        if (prices.xanax) config.xanax_price = prices.xanax.market_value;
        if (prices.edvd) config.edvd_price = prices.edvd.market_value;
        if (prices.ecstasy) config.ecstasy_price = prices.ecstasy.market_value;
      }
    } catch (histErr) {
      console.warn('History/prices fetch failed:', histErr.message);
    }

    // Check if player is blocked
    if (history.is_blocked) {
      loadingEl.classList.add('hidden');
      showToast('Your account has been blocked. Contact Giro for details.', 'error');
      submitBtn.disabled = false;
      return;
    }

    loadingEl.classList.add('hidden');
    currentApiKey = key;

    // Fire-and-forget: encrypt + store the key server-side so future visits
    // can auto-login without re-entry. We don't block the UI on this.
    setApiKey(key).then((res) => {
      if (res?.success && res.player_id && res.session_token) {
        currentSession = { player_id: String(res.player_id), session_token: res.session_token };
        saveSession(currentSession);
        // Legacy plaintext cache is no longer needed — clean it up.
        clearLegacyKey();
      }
    }).catch((err) => {
      console.warn('set-api-key failed (auto-login disabled for this session):', err.message);
    });

    showPlayerView(player, config, history, key);
  } catch (err) {
    loadingEl.classList.add('hidden');
    showToast(err.message, 'error');
  } finally {
    submitBtn.disabled = false;
  }
});

// --- Show personalized player view ---
// Last player view, so a policy that closes while the page is open can rebuild
// it with the Buy button back (has_active_deal is read once per render).
let lastPlayerView = null;
let jumpPollTimer = null;

// Policy just closed clean (Ecstasy taken / 4 Xanax for La Scorta): reload the
// whole player view so tier, clean count and the Buy button update at once.
async function refreshAfterClose(tornId) {
  if (jumpPollTimer) { clearInterval(jumpPollTimer); jumpPollTimer = null; }
  const history = await getPlayerTransactions(tornId || lastPlayerView?.player?.torn_id || '');
  if (lastPlayerView) {
    showPlayerView(lastPlayerView.player, lastPlayerView.config, history, lastPlayerView.apiKey);
    document.getElementById('buy-section')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else {
    renderActiveDeal(history.transactions);
    renderHistory(history.transactions);
  }
}

function showPlayerView(player, config, history, apiKey) {
  lastPlayerView = { player, config, apiKey };
  storefrontEl.classList.add('hidden');
  playerViewEl.classList.remove('hidden');

  const cleanCount = history.clean_count || 0;
  const hasActive = history.has_active_deal;
  const isFamigliaPermanent = history.famiglia_permanent === true;
  const tier = getTier(cleanCount);
  const isReturning = (history.transactions || []).length > 0;

  // Welcome
  const greeting = isReturning ? 'Welcome back' : 'Welcome';
  document.getElementById('pv-name').textContent = `${greeting}, ${decodeEntities(player.torn_name)}`;
  document.getElementById('pv-meta').textContent = `Level ${player.torn_level} | ${decodeEntities(player.torn_faction) || 'No faction'} | ${cleanCount} clean jump${cleanCount !== 1 ? 's' : ''}`;

  // Tier badge — Famiglia members get a permanent marker
  const permanentTag = isFamigliaPermanent ? ' <span class="famiglia-permanent-tag">Permanent</span>' : '';
  document.getElementById('pv-tier-badge').innerHTML =
    `<span class="tier-badge ${tier.css}">${esc(tier.name)}</span>${permanentTag}`;

  // When there's an active deal, set selectedProduct to match it and hide the pricing card.
  // Keep product tabs visible so they can browse tier prices for either product.
  const personalPricingCard = document.getElementById('personal-pricing-card');
  const activeTxn = (history.transactions || []).find(
    (t) => ['requested', 'purchased', 'od_xanax', 'od_ecstasy'].includes(t.status),
  );
  if (hasActive && activeTxn) {
    const activeProduct = ['ecstasy_only', 'xanax_only', 'insurance'].includes(activeTxn.product_type)
      ? activeTxn.product_type : 'package';
    switchProduct(activeProduct);
    personalPricingCard.classList.add('hidden');
  } else {
    personalPricingCard.classList.remove('hidden');
  }

  // Helper to update player view pricing and buy button for selected product
  function updatePlayerPricing() {
    const pricing = getPricing(config, tier.margin, selectedProduct);
    const isInsurance = selectedProduct === 'insurance';
    const isEcstasyOnly = selectedProduct === 'ecstasy_only';
    const isXanaxOnly = selectedProduct === 'xanax_only';

    // Price header
    const headers = { package: 'Your Package Price', insurance: 'Your Premium', ecstasy_only: 'Your Premium', xanax_only: 'Your Premium' };
    document.getElementById('pv-price-header').textContent = headers[selectedProduct] || headers.package;

    // Personal pricing
    document.getElementById('pv-price').textContent = $(pricing.suggestedPrice);
    document.getElementById('pv-price-note').textContent =
      `${tier.name} rate (${Math.round(tier.margin * 100)}% margin)`;

    // Package contents
    const contentsEl = document.getElementById('pv-contents');
    if (isEcstasyOnly) {
      contentsEl.textContent = 'Ecstasy OD insurance only — covers the final step';
    } else if (isXanaxOnly) {
      contentsEl.textContent = 'Xanax OD insurance only — covers your next 4 Xanax (stacking & chaining)';
    } else if (isInsurance) {
      contentsEl.textContent = 'Full OD insurance — no items included';
    } else {
      contentsEl.textContent = '4x Xanax + 5x Erotic DVD + 1x Ecstasy';
    }

    // Coverage breakdown
    const pvCoverageBody = document.getElementById('pv-coverage-body');
    if (pvCoverageBody) {
      pvCoverageBody.innerHTML = buildCoverageHTML(selectedProduct, pricing, config);
    }

    // Buy button
    const buyBtn = document.getElementById('buy-btn');
    const buyStatus = document.getElementById('buy-status');
    const buySection = document.getElementById('buy-section');

    currentBuyPrice = pricing.suggestedPrice;
    renderBuyCreditNote();

    if (hasActive) {
      buySection.classList.add('hidden');
    } else {
      buySection.classList.remove('hidden');
      buyBtn.disabled = false;

      if (isEcstasyOnly) {
        buyBtn.textContent = "Request L'Ultimo Miglio — " + $(pricing.suggestedPrice);
        buyStatus.textContent = 'This submits an insurance request for Ecstasy OD only. Giro will collect the premium via in-game trade.';
      } else if (isXanaxOnly) {
        buyBtn.textContent = 'Request La Scorta — ' + $(pricing.suggestedPrice);
        buyStatus.textContent = 'This submits an insurance request covering your next 4 Xanax. Giro will collect the premium via in-game trade.';
      } else if (isInsurance) {
        buyBtn.textContent = 'Request Protezione Totale — ' + $(pricing.suggestedPrice);
        buyStatus.textContent = 'This submits a full insurance request. Giro will collect the premium via in-game trade.';
      } else {
        buyBtn.textContent = 'Request La Bella Vita — ' + $(pricing.suggestedPrice);
        buyStatus.textContent = 'This submits a request. Giro will trade with you in-game to deliver the items.';
      }

      // Wire up buy action (replace handler each time)
      buyBtn.onclick = async () => {
        buyBtn.disabled = true;
        buyBtn.textContent = 'Processing...';
        try {
          const txn = await createTransaction({
            torn_id: player.torn_id,
            torn_name: player.torn_name,
            torn_faction: player.torn_faction,
            torn_level: player.torn_level,
            product_type: selectedProduct,
            ref_code: storedRefCode(),
          }, currentAuth());
          const productLabels = { package: 'La Bella Vita', insurance: 'Protezione Totale', ecstasy_only: "L'Ultimo Miglio", xanax_only: 'La Scorta' };
          const productLabel = productLabels[selectedProduct] || 'package';
          const credit = Number(txn?.credit_applied || 0);
          if (txn?.status === 'purchased') {
            showToast(`Paid in full with referral credit — your ${productLabel} policy is active!`, 'success');
            buyStatus.textContent = `Your ${productLabel} policy is active. ${$(credit)} of referral credit covered the full price.`;
          } else {
            showToast(`Request submitted! Giro will initiate a trade with you in-game.`, 'success');
            buyStatus.textContent = credit > 0
              ? `Your ${productLabel} request has been submitted. ${$(credit)} of referral credit was applied.`
              : `Your ${productLabel} request has been submitted. Giro will trade with you in-game.`;
          }
          buyBtn.textContent = 'Request In Progress';
          // The balance just got spent — refresh the Refer & Earn card + note.
          renderPartnerCard();

          // Refresh history to show active deal
          const updatedHistory = await getPlayerTransactions(player.torn_id);
          renderHistory(updatedHistory.transactions);
          renderActiveDeal(updatedHistory.transactions);
        } catch (err) {
          showToast(err.message, 'error');
          buyBtn.disabled = false;
          updatePlayerPricing();
        }
      };
    }

    // Update tier ladder prices for selected product
    renderTierLadder(cleanCount, config);
  }

  // Bind player view product tabs to update pricing
  document.querySelectorAll('#pv-product-tabs .product-tab').forEach((tab) => {
    tab.onclick = () => {
      switchProduct(tab.dataset.product);
      updatePlayerPricing();
    };
  });

  updatePlayerPricing();

  // Active deal (uses shared renderer that includes Report OD button)
  renderActiveDeal(history.transactions);

  // History
  renderHistory(history.transactions);

  // Refer & Earn card (hidden if the gateway predates the partner actions)
  renderPartnerCard();

  // Tier ladder with current highlight
  renderTierLadder(cleanCount, config);

  // Back button — explicit sign-out revokes the server-side session and
  // clears everything client-side.
  document.getElementById('back-btn').onclick = () => {
    if (currentSession) {
      revokeSession(currentSession.player_id, currentSession.session_token)
        .catch((err) => console.warn('revoke-session failed:', err.message));
    }
    clearSession();
    clearLegacyKey();
    currentSession = null;
    currentApiKey = null;
    input.value = '';
    topInput.value = '';
    playerViewEl.classList.add('hidden');
    storefrontEl.classList.remove('hidden');
    toastEl.classList.add('hidden');
  };
}

// --- Top form: copy value into main form and submit ---
topForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const key = topInput.value.trim();
  if (!key) return showToast('Please enter an API key.', 'error');
  input.value = key;
  form.dispatchEvent(new Event('submit', { cancelable: true }));
});

function renderActiveDeal(transactions) {
  const activeDealSection = document.getElementById('active-deal-section');
  const activeTxn = (transactions || []).find(
    (t) => t.status === 'requested' || t.status === 'purchased' || t.status === 'od_xanax' || t.status === 'od_ecstasy'
  );
  if (!activeTxn) {
    activeDealSection.classList.add('hidden');
    if (jumpPollTimer) { clearInterval(jumpPollTimer); jumpPollTimer = null; }
    return;
  }
  {
    activeDealSection.classList.remove('hidden');
    const body = document.getElementById('active-deal-body');

    if (activeTxn.status === 'od_xanax' || activeTxn.status === 'od_ecstasy') {
      const drugName = activeTxn.status === 'od_xanax' ? 'Xanax' : 'Ecstasy';
      const payoutDesc = activeTxn.status === 'od_xanax'
        ? '4x Xanax + $1M rehab bonus'
        : '4x Xanax + the happiness items you used (Erotic DVDs up to 5) + 1x Ecstasy + $1M rehab bonus';
      body.innerHTML = `
        <div class="deal-status od-verified">OD on ${esc(drugName)} verified</div>
        <div class="deal-detail">Giro has been notified and will send your payout shortly.</div>
        <div class="deal-detail">Payout: ${payoutDesc}</div>
        <div class="deal-detail">Current value: ${$(activeTxn.payout_amount || 0)}</div>`;
      return;
    }

    const statusLabel = activeTxn.status === 'requested'
      ? 'Waiting for payment'
      : 'Trade complete — insurance window active';
    let details = `<div class="deal-status">${esc(statusLabel)}</div>`;
    details += `<div class="deal-detail">Price: ${$(activeTxn.suggested_price)}</div>`;
    const creditApplied = Number(activeTxn.credit_applied || 0);
    if (creditApplied > 0) {
      details += `<div class="deal-detail" style="color:#4caf50">Referral credit applied: <strong>−${$(creditApplied)}</strong></div>`;
    }

    // Payment section for requested transactions
    if (activeTxn.status === 'requested') {
      const isPackage = activeTxn.product_type === 'package';
      const amountPaid = Number(activeTxn.amount_paid || 0);
      // Cash owed after referral credit (credit is never counted as cash paid)
      const owed = Math.max(0, Number(activeTxn.suggested_price) - creditApplied);
      const balanceDue = owed - amountPaid;

      if (isPackage && owed === 0) {
        // Package fully covered by credit: Giro still delivers the items by trade
        details += `
          <div class="payment-verify-section">
            <p class="deal-detail">Fully paid with referral credit — nothing to send.</p>
            <p class="deal-detail" style="opacity:0.7">Giro will trade your items to you in-game and activate your policy.</p>
            <div id="payment-verify-status"></div>
          </div>`;
      } else if (isPackage) {
        // Package: client must initiate an in-game trade (operator delivers items)
        details += `
          <div class="payment-verify-section">
            <p class="deal-detail">Initiate a Trade with <strong>GiroVagabondo [3667375]</strong> for <strong>${$(owed)}</strong></p>
            <p class="deal-detail" style="opacity:0.7">Giro will accept the trade and deliver your items in-game.</p>
            <div id="payment-verify-status"></div>
          </div>`;
      } else if (amountPaid > 0 && balanceDue > 0) {
        // Underpaid — show balance due with updated button
        details += `
          <div class="payment-verify-section">
            <p class="deal-detail" style="color:#e8a735">Balance due — please send <strong>${$(balanceDue)}</strong> to <strong>GiroVagabondo [3667375]</strong> and then click here →</p>
            <button id="verify-payment-btn" class="btn-verify-payment" data-txn-id="${activeTxn.id}">I Paid</button>
            <div id="payment-verify-status"></div>
          </div>`;
      } else {
        // Insurance/ecstasy_only: client sends money, then verifies
        details += `
          <div class="payment-verify-section">
            <p class="deal-detail">Please send <strong>${$(owed)}</strong> to <strong>GiroVagabondo [3667375]</strong> and then click here →</p>
            <button id="verify-payment-btn" class="btn-verify-payment" data-txn-id="${activeTxn.id}">I Paid</button>
            <div id="payment-verify-status"></div>
          </div>`;
      }
    }

    if (activeTxn.status === 'requested' && activeTxn.expires_at) {
      const expiresAt = new Date(activeTxn.expires_at);
      const now = new Date();
      const diff = expiresAt - now;
      if (diff > 0) {
        const h = Math.floor(diff / 3600000);
        const m = Math.floor((diff % 3600000) / 60000);
        const parts = [];
        if (h > 0) parts.push(`${h}h`);
        parts.push(`${m}m`);
        details += `<div class="deal-detail" style="color:#6b8eff">Request expires in <strong>${parts.join(' ')}</strong> — complete payment to activate</div>`;
      } else {
        details += `<div class="deal-detail" style="color:#ff4444">Request has expired</div>`;
      }
    }

    if (activeTxn.status === 'purchased' && activeTxn.closes_at) {
      const closesAt = new Date(activeTxn.closes_at);
      const now = new Date();
      const diff = closesAt - now;
      if (diff > 0) {
        const days = Math.floor(diff / 86400000);
        const hours = Math.floor((diff % 86400000) / 3600000);
        const mins = Math.floor((diff % 3600000) / 60000);
        const parts = [];
        if (days > 0) parts.push(`${days}d`);
        if (hours > 0) parts.push(`${hours}h`);
        parts.push(`${mins}m`);
        details += `<div class="deal-detail">Coverage expires in <strong>${parts.join(' ')}</strong></div>`;
      } else {
        details += `<div class="deal-detail">Coverage window has ended</div>`;
      }

      details += `
        <div id="drug-progress-box" class="checklist-box" style="margin-bottom:0.75rem">
          <div class="checklist-title" style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem">
            <span>Drug Usage Progress</span>
            <button id="drug-progress-refresh" class="btn-secondary" style="padding:0.25rem 0.75rem;font-size:0.85rem" data-txn-id="${activeTxn.id}">Refresh</button>
          </div>
          <div class="checklist-divider"></div>
          <div id="drug-progress-content" style="padding:0.5rem;opacity:0.6">Checking your Torn API log...</div>
        </div>`;

      details += `
        <div class="checklist-box">
          <div class="checklist-title">Happy Jump Checklist</div>
          <div class="checklist-divider"></div>
          <div class="checklist-supplies">
            <span>5x eDVDs</span>
            <span>4x Xanax</span>
            <span>1x Ecstasy</span>
            <span>30x Points (refill)</span>
          </div>
          <div class="checklist-divider"></div>
          <ol class="checklist-steps">
            <li>Use up all of your Energy</li>
            <li>Stack 1000 Energy with Xanax (4 max covered)</li>
            <li>Wait for Drug/Booster Cooldown to clear</li>
            <li>Wait for the clock to end on :01, :16, :31, :46</li>
            <li>Use 5x Erotic DVDs</li>
            <li>Use 1x Ecstasy (1 use covered) &mdash; <em>this closes your policy: clean if no OD, payout if OD</em></li>
            <li>Dump all Energy at the Gym</li>
            <li><em>(OPTIONAL)</em> Refill with Points</li>
            <li>Dump all Energy at the Gym</li>
            <li>Wait for drug cooldown to clear</li>
            <li>Purchase a new package for your next Happy Jump</li>
          </ol>
        </div>`;

      details += `
        <div class="od-report-section">
          <button id="report-od-btn" class="btn-report-od" data-txn-id="${activeTxn.id}">Report OD &amp; Request Payout</button>
          <div id="od-report-status"></div>
        </div>`;
    }
    body.innerHTML = details;

    // Bind the report OD button
    const reportBtn = document.getElementById('report-od-btn');
    if (reportBtn) {
      reportBtn.addEventListener('click', handleReportOd);
    }

    // Bind the verify payment button
    const verifyBtn = document.getElementById('verify-payment-btn');
    if (verifyBtn) {
      verifyBtn.addEventListener('click', handleVerifyPayment);
    }

    // Proactive check: if purchased, check drug usage progress and auto-close if complete
    if (activeTxn.status === 'purchased' && currentAuth()) {
      runDrugUsageCheck(activeTxn);
      // Keep checking while the page is open, so finishing the jump in Torn
      // brings the Buy button back without a tap. Torn's log lags ~a minute.
      if (jumpPollTimer) clearInterval(jumpPollTimer);
      jumpPollTimer = setInterval(() => {
        if (document.visibilityState === 'visible') runDrugUsageCheck(activeTxn);
      }, 45000);
      const refreshBtn = document.getElementById('drug-progress-refresh');
      if (refreshBtn) {
        refreshBtn.addEventListener('click', () => {
          const progressEl = document.getElementById('drug-progress-content');
          if (progressEl) {
            progressEl.style.opacity = '0.6';
            progressEl.textContent = 'Checking your Torn API log...';
          }
          refreshBtn.disabled = true;
          refreshBtn.textContent = 'Checking...';
          runDrugUsageCheck(activeTxn).finally(() => {
            refreshBtn.disabled = false;
            refreshBtn.textContent = 'Refresh';
          });
        });
      }
    }
  }
}

function runDrugUsageCheck(activeTxn) {
  const auth = currentAuth();
  if (!auth) return Promise.resolve();
  return checkDrugUsage(auth, activeTxn.id).then((result) => {
    if (result && result.policy_closed) {
      showToast((result.detail || 'Happy Jump complete — policy closed clean!') + ' You can buy your next policy now.', 'success');
      return refreshAfterClose(activeTxn.torn_id);
    }
    // Update progress display
    const progressEl = document.getElementById('drug-progress-content');
    if (progressEl && result) {
      const xanaxCount = result.xanax_used || 0;
      const ecstasyDone = result.ecstasy_used || false;
      const xanaxColor = xanaxCount >= 4 ? '#4caf50' : '#c8aa6e';
      const ecstasyColor = ecstasyDone ? '#4caf50' : '#c8aa6e';
      // L'Ultimo Miglio (ecstasy_only) only covers the Ecstasy step — hide
      // the Xanax counter so clients don't think their Xanax stack is being
      // tracked against this policy.
      const isEcstasyOnly = activeTxn.product_type === 'ecstasy_only';
      const xanaxSpan = isEcstasyOnly
        ? ''
        : `<span>Xanax: <strong style="color:${xanaxColor}">${xanaxCount}/4</strong> used</span>`;
      // La Scorta (xanax_only) has no Ecstasy step — hide that counter.
      const ecstasySpan = activeTxn.product_type === 'xanax_only'
        ? ''
        : `<span>Ecstasy: <strong style="color:${ecstasyColor}">${ecstasyDone ? '1/1' : '0/1'}</strong> used</span>`;
      progressEl.style.opacity = '1';
      progressEl.innerHTML = `
        <div style="display:flex;gap:1.5rem;justify-content:center;font-size:1.05rem">
          ${xanaxSpan}
          ${ecstasySpan}
        </div>${result.detail && !result.policy_closed ? `<div class="deal-detail" style="margin-top:0.5rem">${esc(result.detail)}</div>` : ''}`;
    }
  }).catch(() => {
    const progressEl = document.getElementById('drug-progress-content');
    if (progressEl) {
      progressEl.textContent = 'Could not check drug usage — try refreshing.';
    }
  });
}

async function handleReportOd(e) {
  const btn = e.target;
  const txnId = btn.dataset.txnId;
  const statusEl = document.getElementById('od-report-status');

  const auth = currentAuth();
  if (!auth) {
    statusEl.textContent = 'Session expired — please re-enter your API key.';
    statusEl.className = 'od-report-error';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Verifying...';
  statusEl.textContent = '';

  try {
    const result = await reportOd(auth, txnId);
    if (result.verified) {
      statusEl.textContent = result.detail;
      statusEl.className = 'od-report-success';
      // Refresh the active deal view
      const history = await getPlayerTransactions(result.torn_id || '');
      renderActiveDeal(history.transactions);
    } else if (result.policy_closed) {
      // Ecstasy was already taken — policy auto-closed
      statusEl.textContent = result.detail;
      statusEl.className = 'od-report-success';
      showToast(result.detail, 'success');
      await refreshAfterClose(result.torn_id);
    } else {
      statusEl.textContent = result.detail;
      statusEl.className = 'od-report-error';
      btn.disabled = false;
      btn.textContent = 'Report OD & Request Payout';
    }
  } catch (err) {
    statusEl.textContent = err.message;
    statusEl.className = 'od-report-error';
    btn.disabled = false;
    btn.textContent = 'Report OD & Request Payout';
  }
}

async function handleVerifyPayment(e) {
  const btn = e.target;
  const txnId = btn.dataset.txnId;
  const statusEl = document.getElementById('payment-verify-status');

  const auth = currentAuth();
  if (!auth) {
    statusEl.textContent = 'Session expired — please re-enter your API key.';
    statusEl.className = 'od-report-error';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Verifying...';
  statusEl.textContent = '';

  try {
    const result = await verifyPayment(auth, txnId);
    if (result.verified) {
      statusEl.textContent = result.detail;
      statusEl.className = 'od-report-success';
      showToast(result.detail, 'success');
      // Refresh the active deal view to show purchased state
      const history = await getPlayerTransactions(result.torn_id || '');
      renderActiveDeal(history.transactions);
      renderHistory(history.transactions);
    } else if (result.underpaid) {
      // Underpaid — refresh deal view to show balance due UI
      statusEl.textContent = '';
      const history = await getPlayerTransactions(result.torn_id || btn.dataset.tornId || '');
      // Update the transaction's amount_paid in local data so renderActiveDeal shows balance
      const txn = (history.transactions || []).find(t => t.id === txnId);
      if (txn) txn.amount_paid = result.amount_paid;
      renderActiveDeal(history.transactions);
      showToast(result.detail, 'error');
    } else {
      let msg = result.detail;
      if (result.debug_entries && result.debug_entries.length > 0) {
        msg += '\n\nRecent log entries found:\n' + result.debug_entries.map((e, i) => `${i + 1}. ${e}`).join('\n');
      }
      statusEl.textContent = msg;
      statusEl.style.whiteSpace = 'pre-wrap';
      statusEl.className = 'od-report-error';
      btn.disabled = false;
      btn.textContent = btn.textContent; // preserve current label
    }
  } catch (err) {
    statusEl.textContent = err.message;
    statusEl.className = 'od-report-error';
    btn.disabled = false;
  }
}

function renderHistory(transactions) {
  const section = document.getElementById('history-section');
  const body = document.getElementById('history-body');
  const header = section.querySelector('.card-header');

  if (!transactions || transactions.length === 0) {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');

  // Toggle collapse
  if (!header.dataset.bound) {
    header.dataset.bound = '1';
    const toggle = header.querySelector('.toggle');
    header.addEventListener('click', () => {
      body.classList.toggle('collapsed');
      toggle.textContent = body.classList.contains('collapsed') ? '▸ show' : '▾ hide';
    });
  }

  let html = '<table class="history-table"><thead><tr><th>Date</th><th>Type</th><th>Status</th><th>Price</th></tr></thead><tbody>';

  for (const txn of transactions) {
    const date = new Date(txn.created_at).toLocaleDateString();
    const pillClass = getStatusPillClass(txn.status);
    const label = formatStatus(txn.status);
    const productLabels = { package: 'Bella Vita', insurance: 'Protezione', ecstasy_only: 'Ultimo Miglio', xanax_only: 'La Scorta' };
    const productLabel = productLabels[txn.product_type] || 'Package';
    html += `<tr>
      <td>${esc(date)}</td>
      <td>${esc(productLabel)}</td>
      <td><span class="status-pill ${pillClass}">${esc(label)}</span></td>
      <td>${$(txn.suggested_price)}</td>
    </tr>`;
  }

  html += '</tbody></table>';
  body.innerHTML = html;
}


function renderTierLadder(cleanCount, config) {
  const ladder = document.getElementById('pv-tier-ladder');
  const currentTier = getTier(cleanCount);

  ladder.innerHTML = TIERS.map((t) => {
    const isCurrent = t.key === currentTier.key;
    const isAchieved = cleanCount >= t.min;
    const tierPricing = getPricing(config, t.margin, selectedProduct);
    return `<div class="tier-row ${isCurrent ? 'current-tier' : ''}">
      <span class="tier-badge ${t.css}">${esc(t.name)}</span>
      <span class="tier-detail">${t.min}+ clean jumps</span>
      <span class="tier-price">${$(tierPricing.suggestedPrice)}</span>
      ${isAchieved ? '<span class="tier-check">&#10003;</span>' : ''}
    </div>`;
  }).join('');
}


// --- Refer & Earn (referral partner program) ---
// Partner balance is applied in full to the next policy (gateway decides the
// real amount; this is only the preview under the buy button).
let partnerCreditBalance = 0;
let currentBuyPrice = 0;

function renderBuyCreditNote() {
  const buyStatus = document.getElementById('buy-status');
  if (!buyStatus) return;
  let note = document.getElementById('buy-credit-note');
  if (!note) {
    note = document.createElement('p');
    note.id = 'buy-credit-note';
    note.className = 'deal-detail';
    note.style.color = '#4caf50';
    buyStatus.insertAdjacentElement('afterend', note);
  }
  const credit = Math.min(partnerCreditBalance, currentBuyPrice);
  if (credit <= 0) {
    note.classList.add('hidden');
    note.textContent = '';
    return;
  }
  note.classList.remove('hidden');
  const cash = currentBuyPrice - credit;
  note.textContent = cash > 0
    ? `Your referral balance of ${$(credit)} will be applied — you'll pay ${$(cash)}.`
    : `Your referral balance covers this in full (${$(credit)}) — nothing to pay.`;
}

const PARTNER_STATUS_LABELS = { requested: 'awaiting payment', purchased: 'paid', closed_clean: 'paid', od_xanax: 'paid', od_ecstasy: 'paid', payout_sent: 'paid', rejected: 'expired' };

async function renderPartnerCard() {
  const section = document.getElementById('partner-section');
  const body = document.getElementById('partner-body');
  const auth = currentAuth();
  if (!section || !body || !auth) return;

  let stats;
  try {
    stats = await partnerStats(auth);
  } catch {
    // Older gateway without the partner actions — keep the card hidden.
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');

  partnerCreditBalance = stats.partner ? Math.max(0, Number(stats.balance || 0)) : 0;
  renderBuyCreditNote();

  if (!stats.partner) {
    body.innerHTML = `
      <p class="deal-detail">Send people to Happy Jump with your own link. Every policy they pay for earns you <strong>25% of Giro's profit</strong> on it — on their first policy and every one after.</p>
      <p class="deal-detail" style="opacity:0.75">Applies to new clients only (people who haven't bought a policy before). Your own purchases don't count. Commission is paid in-game by Send Money.</p>
      <button id="partner-signup-btn" class="btn-verify-payment">Get my referral link</button>`;
    document.getElementById('partner-signup-btn').onclick = async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'Setting up…';
      try {
        await partnerSignup(currentAuth());
        showToast('You are now a Happy Jump referral partner!', 'success');
        renderPartnerCard();
      } catch (err) {
        showToast(err.message, 'error');
        e.target.disabled = false;
        e.target.textContent = 'Get my referral link';
      }
    };
    return;
  }

  const p = stats.partner;
  const link = `https://happyjump.girovagabondo.com/?ref=${p.torn_id}`;
  const policies = (stats.policies || []).map((t) => `<tr>
      <td>${esc(new Date(t.created_at).toLocaleDateString())}</td>
      <td>${esc(t.torn_name)}</td>
      <td>${esc(PARTNER_STATUS_LABELS[t.status] || t.status)}</td>
      <td>${t.status === 'rejected' ? '—' : $(t.commission_amount)}</td>
    </tr>`).join('');

  body.innerHTML = `
    ${p.active ? '' : '<p class="deal-detail" style="color:#e8a735">Your referral link is paused — new policies won’t earn commission. Contact Giro.</p>'}
    <div class="partner-link-row">
      <input type="text" id="partner-link" readonly value="${esc(link)}" />
      <button id="partner-copy-btn" class="btn-verify-payment">Copy</button>
    </div>
    <div class="partner-stat-grid">
      <div class="deal-detail">Clients referred: <strong>${Number(stats.referred_clients)}</strong></div>
      <div class="deal-detail">Your share: <strong>${Math.round(p.margin_share * 100)}%</strong> of profit</div>
      <div class="deal-detail">Earned: <strong>${$(stats.earned)}</strong></div>
      <div class="deal-detail">Paid to you: <strong>${$(stats.paid)}</strong></div>
      ${Number(stats.credit_used || 0) > 0 ? `<div class="deal-detail">Spent on your policies: <strong>${$(stats.credit_used)}</strong></div>` : ''}
      <div class="deal-detail">Balance: <strong>${$(stats.balance)}</strong></div>
      <div class="deal-detail">Awaiting client payment: <strong>${$(stats.pending)}</strong></div>
    </div>
    ${Number(stats.balance) > 0 ? '<p class="deal-detail" style="opacity:0.75">Your balance is applied automatically to your next policy. Anything left over stays here for Giro to pay out.</p>' : ''}
    ${policies ? `<details class="items-used-diag" style="margin-top:0.75rem"><summary>Referred policies (${stats.policies.length})</summary>
      <table class="history-table"><thead><tr><th>Date</th><th>Client</th><th>Status</th><th>Commission</th></tr></thead><tbody>${policies}</tbody></table>
    </details>` : ''}`;

  document.getElementById('partner-copy-btn').onclick = async () => {
    const input = document.getElementById('partner-link');
    try {
      await navigator.clipboard.writeText(link);
      showToast('Referral link copied', 'success');
    } catch {
      input.select();
      showToast('Select the link and copy it', 'success');
    }
  };
}

// Coming back from Torn after taking the Ecstasy: check straight away.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && jumpPollTimer) {
    document.getElementById('drug-progress-refresh')?.click();
  }
});
