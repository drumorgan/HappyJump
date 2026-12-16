import { supabase } from './supabaseClient.js';
import { fetchMarketPrices, updateConfig, adminUpdateStatus, getAvailability, adminUpdateClient, adminRejectAndBlock, testApiAccess, adminCheckEcstasy, adminCheckPayment, adminTestDrugCheck, adminTestOdVerify, adminDetectHappyItems, adminActiveConsumed, adminAutoDetect, adminListPartners, adminUpdatePartner, adminSetOperatorKey, adminTestOperatorKey, adminScanPartnerPayments, adminRecordPartnerPayment, adminCheckPackageTrade, adminConfirmPayouts } from './api.js';
import { esc, $, getStatusPillClass, formatStatus, showToast as _showToast } from './utils.js';

// --- DOM refs ---
const loginSection = document.getElementById('login-section');
const dashboard = document.getElementById('dashboard');
const loginForm = document.getElementById('login-form');
const logoutBtn = document.getElementById('logout-btn');
const statusFilter = document.getElementById('status-filter');
const refreshBtn = document.getElementById('refresh-btn');
const txnList = document.getElementById('txn-list');
const configForm = document.getElementById('config-form');
const configHeader = document.getElementById('config-header');
const configBody = document.getElementById('config-body');
const clientList = document.getElementById('client-list');
const clientTierFilter = document.getElementById('client-tier-filter');
const clientBlockedFilter = document.getElementById('client-blocked-filter');
const clientSearch = document.getElementById('client-search');
const refreshClientsBtn = document.getElementById('refresh-clients-btn');
const toastEl = document.getElementById('toast');

function showToast(msg, type) { _showToast(toastEl, msg, type); }

// --- Tab switching ---
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');

    if (btn.dataset.tab === 'clients') loadClients();
    if (btn.dataset.tab === 'partners') loadPartners();
  });
});

// --- Auth ---
async function checkSession() {
  const { data: { session } } = await supabase.auth.getSession();
  if (session) {
    showDashboard();
  } else {
    loginSection.classList.remove('hidden');
  }
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;

  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) {
    showToast(error.message, 'error');
    return;
  }
  showDashboard();
});

logoutBtn.addEventListener('click', async () => {
  await supabase.auth.signOut();
  dashboard.classList.add('hidden');
  loginSection.classList.remove('hidden');
  toastEl.classList.add('hidden');
});

// --- Dashboard ---
async function showDashboard() {
  loginSection.classList.add('hidden');
  dashboard.classList.remove('hidden');
  await autoCloseExpired();
  await Promise.all([loadStats(), loadTransactions(), loadConfig()]);
  await checkPayouts();
}

// --- OD payouts owed ---
// Banner of unpaid ODs, then a scan of Giro's Torn log that clears the ones
// already paid in cash. Anything the scan can't match stays listed.
const payoutsDue = document.getElementById('payouts-due');
let payoutCheckRunning = false;

async function checkPayouts(confirm) {
  if (payoutCheckRunning) return;
  payoutCheckRunning = true;
  try {
    let owed = await loadOwed();
    renderPayoutsDue(owed, { checking: true });
    if (owed.length === 0) return;

    let res;
    try {
      res = await adminConfirmPayouts(confirm?.txnId, confirm?.logId);
    } catch (err) {
      res = { settled: [], possible: [], error: err.message };
    }
    if (res.settled?.length) {
      showToast(`Payout confirmed: ${res.settled.map((s) => `${s.torn_name} ${$(s.amount)}`).join(', ')}`, 'success');
    }
    // The background check on page load may have cleared rows first, so compare
    // against the database rather than trusting res.settled alone.
    const before = owed.length;
    owed = await loadOwed();
    if (owed.length !== before) {
      await Promise.all([loadStats(), loadTransactions(), loadConfig()]);
    }
    renderPayoutsDue(owed, res);
  } catch (err) {
    showToast('Payout check failed: ' + err.message, 'error');
  } finally {
    payoutCheckRunning = false;
  }
}

async function loadOwed() {
  const { data, error } = await supabase
    .from('transactions')
    .select('id, torn_id, torn_name, status, payout_amount')
    .in('status', ['od_xanax', 'od_ecstasy'])
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

function renderPayoutsDue(owed, res) {
  payoutsDue.classList.toggle('hidden', owed.length === 0);
  if (owed.length === 0) {
    payoutsDue.innerHTML = '';
    return;
  }
  const sendsFor = new Map((res.possible || []).map((p) => [String(p.txn_id), p.sends || []]));
  const total = owed.reduce((sum, t) => sum + Number(t.payout_amount || 0), 0);
  payoutsDue.innerHTML = `
    <div class="payouts-due-head">${owed.length} OD payout${owed.length === 1 ? '' : 's'} owed: ${$(total)}</div>
    <ul>${owed.map((t) => `<li><strong>${esc(t.torn_name)}</strong> [${esc(t.torn_id)}]: ${$(t.payout_amount)} (${t.status === 'od_xanax' ? 'Xanax' : 'Ecstasy'} OD)
      ${(sendsFor.get(String(t.id)) || []).map((s) => `<div class="payouts-due-send">You sent ${$(s.amount)}${s.kind === 'trade' ? ' in a trade' : ''}, ${esc(new Date(s.at).toLocaleString())}
        <button class="btn-payout" data-confirm-txn="${esc(t.id)}" data-confirm-log="${esc(s.log_id)}">This was the payout</button></div>`).join('')}
    </li>`).join('')}</ul>
    <div class="items-used-msg">${res.checking ? 'Checking your Torn log for cash you already sent…'
      : res.error ? esc(res.error)
      : 'No matching cash send found yet. Send the full amount with Send Money, then tap Refresh.'}</div>`;
  payoutsDue.querySelectorAll('[data-confirm-txn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      btn.disabled = true;
      checkPayouts({ txnId: btn.dataset.confirmTxn, logId: btn.dataset.confirmLog });
    });
  });
}

// --- Auto-close expired transactions (triggers server-side via gateway) ---
async function autoCloseExpired() {
  try {
    await getAvailability();
  } catch (e) {
    // Non-critical; dashboard will still load
  }
}

// --- Stats ---
async function loadStats() {
  const { data: txns, error } = await supabase
    .from('transactions')
    .select('status, suggested_price, package_cost, payout_amount, xanax_payout, ecstasy_payout, consumed_items');

  if (error) {
    showToast('Failed to load stats: ' + error.message, 'error');
    return;
  }

  const active = txns.filter((t) => ['requested', 'purchased', 'od_xanax', 'od_ecstasy'].includes(t.status)).length;
  const clean = txns.filter((t) => t.status === 'closed_clean').length;

  // Count ODs including payout_sent transactions (status changed from od_* to payout_sent)
  let xanOd = txns.filter((t) => t.status === 'od_xanax').length;
  let ecsOd = txns.filter((t) => t.status === 'od_ecstasy').length;
  txns.filter((t) => t.status === 'payout_sent' && t.payout_amount).forEach((t) => {
    // New-style Ecstasy ODs carry a consumed_items breakdown (payout no longer
    // equals the ecstasy_payout snapshot, so we can't infer type by amount).
    // Fall back to the amount heuristic for legacy snapshot-based payouts.
    if (t.consumed_items) ecsOd++;
    else if (t.payout_amount === t.xanax_payout) xanOd++;
    else ecsOd++;
  });

  const closedStatuses = ['closed_clean', 'payout_sent'];
  const revenue = txns
    .filter((t) => closedStatuses.includes(t.status))
    .reduce((sum, t) => sum + Number(t.suggested_price || 0), 0);

  const paid = txns
    .filter((t) => t.status === 'payout_sent')
    .reduce((sum, t) => sum + Number(t.payout_amount || 0), 0);

  // Net profit = insurance margin (price - drug cost) minus payouts
  const margin = txns
    .filter((t) => closedStatuses.includes(t.status))
    .reduce((sum, t) => sum + (Number(t.suggested_price || 0) - Number(t.package_cost || 0)), 0);
  // Referral commissions come out of the margin on the same closed policies.
  // Separate query: the column only exists after migration 020, and a missing
  // column must not take the whole stats bar down with it.
  let commissions = 0;
  const { data: commRows, error: commErr } = await supabase
    .from('transactions')
    .select('commission_amount')
    .in('status', closedStatuses)
    .gt('commission_amount', 0);
  if (!commErr) commissions = (commRows || []).reduce((sum, t) => sum + Number(t.commission_amount || 0), 0);
  const net = margin - paid - commissions;

  const totalOd = xanOd + ecsOd;
  const totalCompleted = clean + totalOd;
  const expectedPct = 84.1;
  const actualPct = totalCompleted > 0 ? (clean / totalCompleted) * 100 : null;

  document.getElementById('stat-active').textContent = active;

  if (actualPct !== null) {
    document.getElementById('stat-clean').innerHTML =
      `<span style="color:${actualPct >= expectedPct ? '#6bff8e' : '#ff6b81'}">${actualPct.toFixed(1)}%</span>` +
      ` <span style="font-size:0.8rem;color:#888">/</span> ` +
      `<span style="font-size:0.9rem;color:#6bff8e">${expectedPct}%</span>`;
    document.getElementById('stat-success-detail').textContent =
      `${clean} clean · ${totalOd} OD · ${totalCompleted} total`;
  } else {
    document.getElementById('stat-clean').textContent = '—';
    document.getElementById('stat-success-detail').textContent = '';
  }

  const successCard = document.getElementById('stat-success-card');
  if (actualPct !== null && actualPct >= expectedPct) {
    successCard.style.borderColor = '#2a4a2e';
  } else if (actualPct !== null) {
    successCard.style.borderColor = '#4a2a2e';
  }
  document.getElementById('stat-revenue').textContent = $(revenue);
  document.getElementById('stat-paid').textContent = $(paid);
  document.getElementById('stat-net').textContent = $(net);
  document.getElementById('stat-net').style.color = net >= 0 ? '#6bff8e' : '#ff6b81';

  // Availability
  try {
    const avail = await getAvailability();
    // Two separate pools: a jump policy locks the full Ecstasy payout, La Scorta
    // only the Xanax payout, so the same reserve covers far more La Scorta.
    const row = (n, kind) => `<div class="avail-row"><span class="avail-num">${esc(String(n ?? '—'))}</span><span class="avail-kind">${kind}</span></div>`;
    document.getElementById('stat-available').innerHTML = avail.available_xanax_only != null
      ? row(avail.available, 'Jump') + row(avail.available_xanax_only, 'Scorta')
      : esc(String(avail.available ?? '—'));
  } catch {
    document.getElementById('stat-available').textContent = '—';
  }
}

// --- Transactions ---
async function loadTransactions() {
  const filter = statusFilter.value;
  let query = supabase
    .from('transactions')
    .select('*')
    .order('created_at', { ascending: false });

  if (filter === 'active') {
    query = query.in('status', ['requested', 'purchased', 'od_xanax', 'od_ecstasy']);
  } else if (filter !== 'all') {
    query = query.eq('status', filter);
  }

  const [{ data: txns, error }, { data: clients }] = await Promise.all([
    query,
    supabase.from('clients').select('torn_id, tier, is_blocked'),
  ]);
  if (error) {
    showToast('Failed to load transactions: ' + error.message, 'error');
    return;
  }

  const clientsByTornId = new Map((clients || []).map((c) => [String(c.torn_id), c]));

  // Hide blocked players' transactions from active view
  let filtered = txns || [];
  if (filter === 'active') {
    const blockedIds = new Set(
      (clients || []).filter((c) => c.is_blocked).map((c) => String(c.torn_id)),
    );
    if (blockedIds.size > 0) {
      filtered = filtered.filter((t) => !blockedIds.has(String(t.torn_id)));
    }
  }

  renderTransactions(filtered, clientsByTornId);
}

// --- Request expiry timers ---
let expiryTimerInterval = null;

function startExpiryTimers() {
  if (expiryTimerInterval) clearInterval(expiryTimerInterval);
  updateExpiryTimers();
  expiryTimerInterval = setInterval(updateExpiryTimers, 1000);
}

function updateExpiryTimers() {
  const timers = document.querySelectorAll('.request-expiry-timer');
  if (timers.length === 0 && expiryTimerInterval) {
    clearInterval(expiryTimerInterval);
    expiryTimerInterval = null;
    return;
  }
  const now = Date.now();
  timers.forEach((el) => {
    const expiresAt = new Date(el.dataset.expires).getTime();
    const remaining = expiresAt - now;
    if (remaining <= 0) {
      el.textContent = 'EXPIRED — auto-rejecting on next refresh';
      el.classList.add('expired');
      return;
    }
    const h = Math.floor(remaining / 3600000);
    const m = Math.floor((remaining % 3600000) / 60000);
    const s = Math.floor((remaining % 60000) / 1000);
    const parts = [];
    if (h > 0) parts.push(`${h}h`);
    parts.push(`${m}m`);
    parts.push(`${String(s).padStart(2, '0')}s`);
    el.textContent = `⏳ Expires in ${parts.join(' ')}`;
    if (remaining < 3600000) el.classList.add('urgent');
    else el.classList.remove('urgent');
  });
}

function renderTransactions(txns, clientsByTornId = new Map()) {
  if (txns.length === 0) {
    txnList.innerHTML = '<div style="color:#888;text-align:center;padding:2rem">No transactions found.</div>';
    return;
  }

  txnList.innerHTML = txns.map((t) => {
    const pillClass = getStatusPillClass(t.status);
    const label = formatStatus(t.status);
    const date = new Date(t.created_at).toLocaleDateString();
    const faction = t.torn_faction ? ` | ${esc(t.torn_faction)}` : '';
    const productBadge = t.product_type === 'ecstasy_only'
      ? '<span class="product-badge ecstasy-only">Ultimo Miglio</span>'
      : t.product_type === 'xanax_only'
      ? '<span class="product-badge xanax-only">La Scorta</span>'
      : t.product_type === 'insurance'
      ? '<span class="product-badge shield">Protezione</span>'
      : '<span class="product-badge package">Bella Vita</span>';

    const client = clientsByTornId.get(String(t.torn_id));
    const tier = client?.tier || 'new';
    const tierClass = getTierBadgeClass(tier);
    const tierName = getTierName(tier);
    const tierBadge = `<span class="tier-badge ${tierClass}">${esc(tierName)}</span>`;

    let actionsHtml = '';
    switch (t.status) {
      case 'requested': {
        const expiryHtml = t.expires_at ? `<div class="request-expiry-timer" data-expires="${t.expires_at}"></div>` : '';
        const credit = Number(t.credit_applied || 0);
        const cash = Math.max(0, Number(t.suggested_price || 0) - credit);
        actionsHtml = `<div class="collect-banner">Collect: ${$(cash)}${credit > 0
            ? ` <span style="opacity:0.8">(${$(credit)} referral credit applied${cash === 0 ? ' — just deliver' : ''})</span>` : ''}</div>
          ${expiryHtml}
          <button class="btn-purchase" data-id="${t.id}" data-torn-id="${esc(t.torn_id)}" data-product="${esc(t.product_type || 'package')}" data-action="purchased">Mark Purchased</button>
          <button class="btn-reject" data-id="${t.id}" data-torn-id="${esc(t.torn_id)}" data-action="rejected">Reject</button>
          <button class="btn-reject-block" data-id="${t.id}" data-torn-id="${esc(t.torn_id)}" data-reject-block="true">Reject &amp; Block</button>
          <div class="trade-check-result" id="trade-check-${t.id}"></div>`;
        break;
      }
      case 'purchased':
        actionsHtml = `
          <button class="btn-auto-detect" data-id="${t.id}">Check Status (OD / Clean Close)</button>
          <button class="btn-items-used" data-id="${t.id}">Items Used So Far</button>`;
        break;
      case 'od_xanax':
      case 'od_ecstasy':
        actionsHtml = `<button class="btn-payout" data-id="${t.id}" data-torn-id="${esc(t.torn_id)}" data-action="payout_sent">Payout Sent</button>
          <button class="btn-items-used" data-id="${t.id}">Drugs Taken</button>`;
        break;
      case 'payout_sent':
        actionsHtml = `<button class="btn-items-used" data-id="${t.id}">Drugs Taken</button>`;
        break;
    }

    // Rows that carry a payout also offer an on-demand scan of what the client
    // actually consumed inside the policy window — a Xanax OD never stores a
    // consumed_items breakdown (its payout is the flat 4x Xanax + rehab), and
    // pre-migration Ecstasy ODs don't have one either, so the log is the only
    // source. Scanned on click rather than on render: each one walks paginated
    // Torn log pages using the client's stored key.
    const showsPayout = t.status === 'od_xanax' || t.status === 'od_ecstasy' || t.status === 'payout_sent';

    const payoutInfo = t.payout_amount ? ` | Payout: ${$(t.payout_amount)}` : '';
    const closesInfo = t.closes_at ? ` | Closes: ${new Date(t.closes_at).toLocaleDateString()}` : '';

    // Ecstasy-OD payouts carry the exact consumed-item breakdown so the operator
    // knows what to send in-game (4x Xanax + the happiness items the client
    // actually used + 1x Ecstasy + rehab bonus), live-valued at payout time.
    let consumedHtml = '';
    const ci = t.consumed_items;
    if (ci && Array.isArray(ci.happy_items)) {
      const lines = [`<li>${ci.xanax?.qty ?? 4}x Xanax — ${$(ci.xanax?.line_value ?? 0)}</li>`];
      for (const it of ci.happy_items) {
        lines.push(`<li>${Number(it.qty)}x ${esc(it.name)} — ${$(it.line_value)}</li>`);
      }
      if (ci.happy_items.length === 0) {
        lines.push('<li style="color:#888">No happiness items found in policy window</li>');
      }
      lines.push(`<li>${ci.ecstasy?.qty ?? 1}x Ecstasy — ${$(ci.ecstasy?.line_value ?? 0)}</li>`);
      lines.push(`<li>Rehab bonus — ${$(ci.rehab_bonus ?? 0)}</li>`);
      if (Array.isArray(ci.excluded_items) && ci.excluded_items.length) {
        lines.push(`<li style="color:#ff6b81">Not replaced (non-transferable): ${ci.excluded_items.map((it) => `${Number(it.qty)}x ${esc(it.name)}`).join(', ')}</li>`);
      }
      consumedHtml = `<details class="txn-consumed"><summary>Replacement package to send — ${$(ci.total)}</summary><ul>${lines.join('')}</ul></details>`;
    }

    // Bella Vita (package) requests: the operator supplies the drugs, so show
    // the exact in-game items to send alongside the Collect amount. Legacy rows
    // with no product_type render as Bella Vita too (matches the badge logic).
    const isPackage = !['ecstasy_only', 'xanax_only', 'insurance'].includes(t.product_type);
    let sendItemsHtml = '';
    if (isPackage && t.status === 'requested') {
      const costInfo = t.package_cost ? ` — cost ${$(t.package_cost)}` : '';
      sendItemsHtml = `<details class="txn-consumed" open><summary>Items to send client${costInfo}</summary><ul>
        <li>4x Xanax</li>
        <li>5x Erotic DVD</li>
        <li>1x Ecstasy</li>
      </ul></details>`;
    }

    return `<div class="txn-card">
      <div class="txn-top">
        <div>
          <span class="txn-player">${esc(t.torn_name)}</span>
          <span class="txn-player-id">[${esc(t.torn_id)}]</span>
          ${productBadge}
        </div>
        <div style="display:flex;gap:0.5rem;align-items:center">
          ${tierBadge}
          <span class="status-pill ${pillClass}">${esc(label)}</span>
        </div>
      </div>
      <div class="txn-meta">
        <span>Lvl ${t.torn_level || '?'}${faction}</span>
        <span>Price: ${$(t.suggested_price)}${Number(t.credit_applied || 0) > 0 ? ` (${$(t.credit_applied)} credit)` : ''}</span>
        <span>${date}${closesInfo}${payoutInfo}</span>
      </div>
      ${consumedHtml}
      ${sendItemsHtml}
      ${actionsHtml ? `<div class="txn-actions">${actionsHtml}</div>` : ''}
      ${t.status === 'purchased' || showsPayout ? `<div class="items-used-result" id="items-used-${t.id}"></div>` : ''}
    </div>`;
  }).join('');

  // Bind action buttons
  txnList.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => handleAction(btn.dataset.id, btn.dataset.tornId, btn.dataset.action, btn));
  });

  // Bind reject & block buttons
  txnList.querySelectorAll('[data-reject-block]').forEach((btn) => {
    btn.addEventListener('click', () => handleRejectAndBlock(btn.dataset.tornId, btn));
  });

  // Bind "Items Used So Far" buttons (active-policy consumed-item tally)
  txnList.querySelectorAll('.btn-items-used').forEach((btn) => {
    btn.addEventListener('click', () => handleItemsUsed(btn.dataset.id, btn));
  });

  // Bind "Check Status" buttons — server-side auto-detect of OD / clean close
  txnList.querySelectorAll('.btn-auto-detect').forEach((btn) => {
    btn.addEventListener('click', () => handleAutoDetect(btn.dataset.id, btn));
  });

  // Start expiry countdown timers for requested transactions
  startExpiryTimers();
}

// Scan a policy's client log for the drugs / happiness items consumed inside
// its window and render the tally inline. On an active policy that's a running
// count plus the projected Ecstasy-OD liability; on a settled OD row the
// gateway caps the window at the OD event, so it's the definitive list of what
// they took — shown next to the payout that was actually registered.
async function handleItemsUsed(txnId, btn) {
  const resultEl = document.getElementById(`items-used-${txnId}`);
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Scanning…';
  if (resultEl) resultEl.innerHTML = '<div class="items-used-msg">Scanning client log…</div>';

  try {
    const res = await adminActiveConsumed(txnId);

    if (!res.has_key) {
      const reasons = {
        no_stored_key: 'Client has never signed in on the site, so there is no stored key to scan their log.',
        not_purchased: 'Policy is not in the purchased window yet.',
        decrypt_failed: 'Stored key could not be decrypted — ask the client to sign in again.',
      };
      if (resultEl) resultEl.innerHTML = `<div class="items-used-msg">${esc(reasons[res.reason] || 'No key available to scan.')}</div>`;
      return;
    }
    if (res.key_error) {
      if (resultEl) resultEl.innerHTML = `<div class="items-used-msg">Client key error: ${esc(res.key_error)}</div>`;
      return;
    }
    if (res.scan_failed) {
      if (resultEl) resultEl.innerHTML = '<div class="items-used-msg">Could not scan the client log right now (Torn API blip). Try again.</div>';
      return;
    }

    const ci = res.consumed;
    const lines = (ci.happy_items || []).map(
      (it) => `<li>${Number(it.qty)}x ${esc(it.name)} — ${$(it.line_value)}</li>`,
    );
    if (lines.length === 0) {
      lines.push(`<li class="items-used-none">No happiness items ${res.settled ? 'found in the policy window' : 'used yet'}</li>`);
    }

    const excluded = ci.excluded_items || [];
    const excludedHtml = excluded.length
      ? `<div class="items-used-excluded">Not replaced (non-transferable): ${excluded.map((it) => `${Number(it.qty)}x ${esc(it.name)}`).join(', ')}</div>`
      : '';

    if (resultEl) {
      // The OD pill itself is deliberately excluded from the "uses" count —
      // entryMatchesDrugUse drops any log entry mentioning "overdos" so an OD
      // never reads as a successful use. That's right for the covered-uses
      // rule (4 successful Xanax = policy consumed) but it made the panel
      // report "0 taken" for a client who OD'd on their first pill. Report the
      // successful uses AND the OD pill so the total matches reality.
      const odXanax = res.od_drug === 'xanax';
      const odEcstasy = res.od_drug === 'ecstasy';
      const xanaxUsed = res.xanax_used != null ? Number(res.xanax_used) : null;
      const xanaxLine = xanaxUsed == null
        ? ''
        : odXanax
        ? `<div class="items-used-xanax">Xanax taken: <strong>${xanaxUsed + 1}</strong> <span class="items-used-dim">— ${xanaxUsed} used successfully + the pill that caused the OD</span></div>`
        : xanaxUsed > 4
        ? `<div class="items-used-xanax">Xanax used: <strong>${xanaxUsed}</strong> <span class="items-used-dim">— all 4 covered + ${xanaxUsed - 4} beyond coverage</span></div>`
        : `<div class="items-used-xanax">Xanax used: <strong>${xanaxUsed}</strong> <span class="items-used-dim">of 4 covered</span></div>`;
      const ecstasyLine = odEcstasy
        ? '<div class="items-used-xanax">Ecstasy taken: <strong>1</strong> <span class="items-used-dim">— the pill that caused the OD</span></div>'
        : '';

      // A Torn log error returns an empty scan, which looks exactly like "they
      // took nothing". Say which one it is rather than showing a bare 0.
      const scan = res.scan || {};
      const scanWarning = scan.xanax_error
        ? `<div class="items-used-excluded">Log scan failed — ${esc(scan.xanax_error)}. The counts below are NOT reliable; the client's stored key probably can't read their log.</div>`
        : '';
      const diagHtml = scan.from_iso
        ? `<details class="items-used-diag"><summary>Scan diagnostics</summary>
            <ul>
              <li>Window: ${esc(new Date(scan.from_iso).toLocaleString())} → ${esc(new Date(scan.until_iso).toLocaleString())}</li>
              <li>Window end: ${esc(res.window_end || 'now')}${scan.od_event_timestamp ? ` (OD event ${esc(new Date(scan.od_event_timestamp * 1000).toLocaleString())})` : ''}</li>
              <li>Log pages scanned: ${Number(scan.xanax_pages || 0)} · entries seen: ${Number(scan.xanax_entries || 0)}</li>
              <li>Xanax scan error: ${scan.xanax_error ? esc(scan.xanax_error) : 'none'}</li>
            </ul>
          </details>`
        : '';
      // Settled rows report the OD-capped window and the payout that was
      // actually registered; live rows report the running "if they OD'd now".
      const windowLabel = res.window_end === 'od_event'
        ? 'Taken under this policy (purchase → OD)'
        : res.window_end === 'closed_at'
        ? 'Taken under this policy (purchase → close)'
        : 'Used since purchase';
      const odDrugLine = res.od_drug
        ? `<div class="items-used-xanax">OD drug: <strong>${res.od_drug === 'ecstasy' ? 'Ecstasy' : 'Xanax'}</strong></div>`
        : '';
      const footLine = res.settled
        ? `<div class="items-used-foot">Registered payout: <strong>${$(res.payout_amount || 0)}</strong>${
            res.od_drug === 'xanax' ? ' <span class="items-used-dim">(flat 4x Xanax + rehab — happiness items are not replaced on a Xanax OD)</span>' : ''
          }</div>`
        : res.product_type === 'xanax_only'
        ? `<div class="items-used-foot">If they OD'd on a covered Xanax now: <strong>${$(res.xanax_payout)}</strong> payout (flat 4x Xanax + rehab — La Scorta does not cover Ecstasy)</div>`
        : `<div class="items-used-foot">If they OD'd now: <strong>${$(res.projected_ecstasy_payout)}</strong> payout (incl. 4x Xanax + 1x Ecstasy + rehab)</div>`;
      resultEl.innerHTML = `
        <div class="items-used-box">
          <div class="items-used-head">${esc(windowLabel)}</div>
          ${scanWarning}
          ${odDrugLine}
          ${xanaxLine}
          ${ecstasyLine}
          <div class="items-used-subhead">Happiness items${res.settled ? '' : ' (replaceable)'} — ${$(ci.happy_value || 0)}</div>
          <ul>${lines.join('')}</ul>
          ${excludedHtml}
          ${footLine}
          ${diagHtml}
        </div>`;
    }
  } catch (e) {
    if (resultEl) resultEl.innerHTML = `<div class="items-used-msg">Error: ${esc(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

// Auto-detect a purchased policy's outcome by scanning the client's stored API
// log server-side — exactly what happens when the client logs in. Applies the
// result immediately: registers a verified OD (with payout + operator email) or
// auto-closes clean when the Ecstasy was taken successfully. Replaces the old
// manual "Xanax OD / Ecstasy OD / Close Clean" buttons so outcomes are always
// verified against the client's real Torn log rather than entered by hand.
async function handleAutoDetect(txnId, btn) {
  const resultEl = document.getElementById(`items-used-${txnId}`);
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  if (resultEl) resultEl.innerHTML = '<div class="items-used-msg">Scanning client log for OD / clean close…</div>';

  let res;
  try {
    res = await adminAutoDetect(txnId);
  } catch (e) {
    if (resultEl) resultEl.innerHTML = `<div class="items-used-msg">Error: ${esc(e.message)}</div>`;
    btn.disabled = false;
    btn.textContent = orig;
    return;
  }

  // A verified OD or a clean close changes the transaction's status — reload the
  // board so the row moves on (OD → "Payout Sent", clean → out of the active
  // list). Nothing changed yet means the policy is still running.
  if (res.verified || res.policy_closed) {
    const msg = res.verified
      ? `OD verified (${formatStatus(res.od_type)}) — payout registered, Giro emailed.`
      : (res.detail || 'Policy closed clean.');
    showToast(msg, 'success');
    await Promise.all([loadStats(), loadTransactions(), loadConfig()]);
    return;
  }

  // No status change — surface the reason inline and leave the policy open.
  if (resultEl) {
    resultEl.innerHTML = `<div class="items-used-msg">${esc(res.detail || 'No OD or clean close detected yet — policy still active.')}</div>`;
  }
  btn.disabled = false;
  btn.textContent = orig;
}

// La Bella Vita: before Mark Purchased, check Giro's log for the cash that
// came in from the client. Returns true to go ahead, false to stop and let the
// admin decide from the inline panel (which has a "Mark Purchased anyway").
async function checkPackageTradeFirst(txnId, tornId, btn) {
  const panel = document.getElementById(`trade-check-${txnId}`);
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Checking trade…';
  let res;
  try {
    res = await adminCheckPackageTrade(txnId);
  } catch (err) {
    res = { ok: false, enough: false, detail: `Trade check failed: ${err.message}` };
  }
  if (res.ok && res.enough) {
    showToast(res.detail || 'Trade verified', 'success');
    return true;
  }
  btn.disabled = false;
  btn.textContent = orig;
  if (!panel) {
    showToast(res.detail || 'Trade not verified', 'error');
    return false;
  }
  const rows = (list, withAmount) => (list || []).map((e) => `<li>${esc(new Date(e.at).toLocaleString())} — ${esc(e.title)}${withAmount ? ` — <strong>${$(e.amount)}</strong>` : ''}<br><span style="opacity:0.7;font-size:0.85em">${esc(e.data)}</span></li>`).join('');
  panel.innerHTML = `
    <div class="items-used-msg" style="color:#e8a735;margin-top:0.5rem">${esc(res.detail || 'Trade not verified')}</div>
    ${res.matched?.length ? `<details class="items-used-diag"><summary>Money counted (${res.matched.length})</summary><ul>${rows(res.matched, true)}</ul></details>` : ''}
    ${res.other_entries?.length ? `<details class="items-used-diag"><summary>Other log entries with this player (${res.other_entries.length})</summary><ul>${rows(res.other_entries, false)}</ul></details>` : ''}
    <button class="btn-purchase trade-check-force" style="margin-top:0.5rem">Mark Purchased anyway</button>`;
  panel.querySelector('.trade-check-force').onclick = (e) => {
    panel.innerHTML = '';
    handleAction(txnId, tornId, 'purchased', btn, { skipTradeCheck: true });
  };
  return false;
}

async function handleAction(txnId, tornId, newStatus, btn, opts = {}) {
  if (newStatus === 'purchased' && btn.dataset.product === 'package' && !opts.skipTradeCheck) {
    if (!(await checkPackageTradeFirst(txnId, tornId, btn))) return;
  }
  btn.disabled = true;
  btn.textContent = 'Updating...';

  try {
    await adminUpdateStatus(txnId, tornId, newStatus);
  } catch (err) {
    showToast('Update failed: ' + err.message, 'error');
    btn.disabled = false;
    btn.textContent = btn.dataset.action;
    return;
  }

  showToast(`Transaction updated to ${formatStatus(newStatus)}`, 'success');
  await Promise.all([loadStats(), loadTransactions(), loadConfig()]);
  await checkPayouts();
}

async function handleRejectAndBlock(tornId, btn) {
  btn.disabled = true;
  btn.textContent = 'Updating...';

  try {
    const result = await adminRejectAndBlock(tornId);
    showToast(`Rejected ${result.rejected_count || 0} transaction(s) and blocked player`, 'success');
  } catch (err) {
    showToast('Reject & block failed: ' + err.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Reject & Block';
    return;
  }

  await Promise.all([loadStats(), loadTransactions(), loadConfig()]);
}

// --- Clients tab ---
async function loadClients() {
  let query = supabase
    .from('clients')
    .select('*')
    .order('updated_at', { ascending: false });

  const tierFilter = clientTierFilter.value;
  if (tierFilter !== 'all') {
    query = query.eq('tier', tierFilter);
  }

  if (clientBlockedFilter.checked) {
    query = query.or('is_blocked.is.null,is_blocked.eq.false');
  }

  const { data: clients, error } = await query;
  if (error) {
    showToast('Failed to load clients: ' + error.message, 'error');
    return;
  }

  let filtered = clients || [];
  const searchTerm = (clientSearch.value || '').trim().toLowerCase();
  if (searchTerm) {
    filtered = filtered.filter((c) =>
      (c.torn_name || '').toLowerCase().includes(searchTerm) ||
      String(c.torn_id).includes(searchTerm)
    );
  }

  renderClients(filtered);
}

function getTierBadgeClass(tier) {
  const map = { new: 'straniero', safe: 'amico', road: 'braccio-destro', legend: 'famiglia' };
  return map[tier] || 'straniero';
}

function getTierName(tier) {
  const map = { new: 'Straniero', safe: 'Amico', road: 'Braccio Destro', legend: 'Famiglia' };
  return map[tier] || 'Straniero';
}

function renderClients(clients) {
  if (clients.length === 0) {
    clientList.innerHTML = '<div style="color:#888;text-align:center;padding:2rem">No clients found.</div>';
    return;
  }

  clientList.innerHTML = clients.map((c) => {
    const tierClass = getTierBadgeClass(c.tier);
    const tierName = getTierName(c.tier);
    const faction = c.torn_faction ? ` | ${esc(c.torn_faction)}` : '';
    const firstSeen = new Date(c.first_seen_at).toLocaleDateString();
    const blockedClass = c.is_blocked ? 'client-blocked' : '';
    const blockedBtnClass = c.is_blocked ? 'btn-unblock' : 'btn-block';
    const blockedBtnText = c.is_blocked ? 'Unblock' : 'Block';
    const notesValue = esc(c.admin_notes || '');

    return `<div class="client-card ${blockedClass}" data-torn-id="${esc(c.torn_id)}">
      <div class="client-top">
        <div>
          <span class="txn-player">${esc(c.torn_name)}</span>
          <span class="txn-player-id">[${esc(c.torn_id)}]</span>
          ${c.is_blocked ? '<span class="blocked-badge">BLOCKED</span>' : ''}
        </div>
        <span class="tier-badge ${tierClass}">${esc(tierName)}</span>${c.famiglia_permanent ? '<span class="famiglia-permanent-tag">Permanent</span>' : ''}
      </div>
      <div class="client-stats">
        <span>Lvl ${c.torn_level || '?'}${faction}</span>
        <span>Clean: ${c.clean_count}</span>
        <span>Deals: ${c.transaction_count}</span>
        <span>Spent: ${$(c.total_spent)}</span>
        <span>Payouts: ${$(c.total_payouts)}</span>
        <span>Since: ${firstSeen}</span>
      </div>
      <div class="client-notes-row">
        <input type="text" class="client-notes-input" placeholder="Admin notes..."
               value="${notesValue}" data-torn-id="${esc(c.torn_id)}" />
        <button class="btn-save-notes" data-torn-id="${esc(c.torn_id)}">Save</button>
        <button class="${blockedBtnClass}" data-torn-id="${esc(c.torn_id)}" data-blocked="${c.is_blocked}">${blockedBtnText}</button>
      </div>
    </div>`;
  }).join('');

  // Bind save-notes buttons
  clientList.querySelectorAll('.btn-save-notes').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tornId = btn.dataset.tornId;
      const input = clientList.querySelector(`.client-notes-input[data-torn-id="${tornId}"]`);
      const notes = input.value;

      btn.disabled = true;
      btn.textContent = 'Saving...';

      try {
        await adminUpdateClient(tornId, { admin_notes: notes });
        btn.disabled = false;
        btn.textContent = 'Save';
        showToast('Notes saved', 'success');
      } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Save';
        showToast('Failed to save notes: ' + err.message, 'error');
      }
    });
  });

  // Bind block/unblock buttons
  clientList.querySelectorAll('.btn-block, .btn-unblock').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tornId = btn.dataset.tornId;
      const isCurrentlyBlocked = btn.dataset.blocked === 'true';
      const newBlocked = !isCurrentlyBlocked;

      btn.disabled = true;
      btn.textContent = 'Updating...';

      try {
        await adminUpdateClient(tornId, { is_blocked: newBlocked });
        showToast(newBlocked ? 'Client blocked' : 'Client unblocked', 'success');
        await loadClients();
      } catch (err) {
        showToast('Failed to update: ' + err.message, 'error');
        btn.disabled = false;
        btn.textContent = isCurrentlyBlocked ? 'Unblock' : 'Block';
      }
    });
  });
}

// Client filters
clientTierFilter.addEventListener('change', loadClients);
clientBlockedFilter.addEventListener('change', loadClients);
clientSearch.addEventListener('input', loadClients);
refreshClientsBtn.addEventListener('click', loadClients);

// --- Config ---
async function loadConfig() {
  const { data, error } = await supabase
    .from('config')
    .select('*')
    .single();

  if (error) {
    showToast('Failed to load config: ' + error.message, 'error');
    return;
  }

  document.getElementById('cfg-xanax-price').value = '$' + Number(data.xanax_price).toLocaleString('en-US');
  document.getElementById('cfg-edvd-price').value = '$' + Number(data.edvd_price).toLocaleString('en-US');
  document.getElementById('cfg-ecstasy-price').value = '$' + Number(data.ecstasy_price).toLocaleString('en-US');
  document.getElementById('cfg-xanax-od').value = data.xanax_od_pct;
  document.getElementById('cfg-ecstasy-od').value = data.ecstasy_od_pct;
  document.getElementById('cfg-rehab').value = '$' + Number(data.rehab_bonus).toLocaleString('en-US');
  document.getElementById('cfg-margin-new').value = data.margin_new;
  document.getElementById('cfg-margin-safe').value = data.margin_safe;
  document.getElementById('cfg-margin-road').value = data.margin_road;
  document.getElementById('cfg-margin-legend').value = data.margin_legend;
  document.getElementById('cfg-reserve').value = '$' + Number(data.current_reserve).toLocaleString('en-US');
  // Reset dirty flag — reserve was just loaded from DB, not manually edited
  window._reserveManuallyEdited = false;
}

// Track manual edits to the reserve field so config saves don't overwrite
// reserve changes made automatically by transaction creates/closes
document.getElementById('cfg-reserve').addEventListener('input', () => {
  window._reserveManuallyEdited = true;
});

configForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const saveBtn = document.getElementById('config-save-btn');
  const statusEl = document.getElementById('config-status');
  saveBtn.disabled = true;
  statusEl.textContent = 'Saving...';
  statusEl.style.color = '#888';

  const updates = {
    xanax_price: Number(document.getElementById('cfg-xanax-price').value.replace(/[^0-9]/g, '')),
    edvd_price: Number(document.getElementById('cfg-edvd-price').value.replace(/[^0-9]/g, '')),
    ecstasy_price: Number(document.getElementById('cfg-ecstasy-price').value.replace(/[^0-9]/g, '')),
    xanax_od_pct: Number(document.getElementById('cfg-xanax-od').value),
    ecstasy_od_pct: Number(document.getElementById('cfg-ecstasy-od').value),
    rehab_bonus: Number(document.getElementById('cfg-rehab').value.replace(/[^0-9]/g, '')),
    margin_new: Number(document.getElementById('cfg-margin-new').value),
    margin_safe: Number(document.getElementById('cfg-margin-safe').value),
    margin_road: Number(document.getElementById('cfg-margin-road').value),
    margin_legend: Number(document.getElementById('cfg-margin-legend').value),
  };
  // Only include reserve if admin explicitly edited it — prevents stale form
  // values from overwriting reserve changes made by transaction locks/releases
  if (window._reserveManuallyEdited) {
    updates.current_reserve = Number(document.getElementById('cfg-reserve').value.replace(/[^0-9]/g, ''));
  }

  try {
    await updateConfig(updates);
    saveBtn.disabled = false;
    statusEl.textContent = 'Saved';
    statusEl.style.color = '#6bff8e';
    showToast('Config updated', 'success');
    window._reserveManuallyEdited = false;
    await loadStats();
  } catch (e) {
    saveBtn.disabled = false;
    statusEl.textContent = 'Save failed';
    statusEl.style.color = '#ff6b81';
    showToast('Config save failed: ' + e.message, 'error');
  }
});

// Test Email button
document.getElementById('test-email-btn')?.addEventListener('click', async () => {
  const btn = document.getElementById('test-email-btn');
  const statusEl = document.getElementById('config-status');
  btn.disabled = true;
  btn.textContent = 'Sending...';
  statusEl.textContent = '';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const { data, error } = await supabase.functions.invoke('gateway', {
      body: { action: 'test-email' },
      headers: session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {},
    });
    if (error) {
      const text = error.context?.body instanceof ReadableStream
        ? await new Response(error.context.body).text()
        : error.message;
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = { error: text }; }
      const envInfo = parsed.envStatus
        ? '\n\nEnv status:\n' + Object.entries(parsed.envStatus).map(([k,v]) => `  ${k}: ${v}`).join('\n')
        : '';
      statusEl.textContent = (parsed.error || 'Failed') + envInfo;
      statusEl.style.color = '#ff6b81';
      showToast('Test email failed: ' + (parsed.error || text), 'error');
    } else if (data?.error) {
      const envInfo = data.envStatus
        ? '\n\nEnv status:\n' + Object.entries(data.envStatus).map(([k,v]) => `  ${k}: ${v}`).join('\n')
        : '';
      statusEl.textContent = data.error + envInfo;
      statusEl.style.color = '#ff6b81';
      showToast('Test email failed: ' + data.error, 'error');
    } else {
      statusEl.textContent = 'Test email sent!';
      statusEl.style.color = '#6bff8e';
      showToast('Test email sent successfully', 'success');
    }
  } catch (e) {
    statusEl.textContent = 'Test email failed: ' + e.message;
    statusEl.style.color = '#ff6b81';
    showToast('Test email failed: ' + e.message, 'error');
  }

  btn.disabled = false;
  btn.textContent = 'Test Email';
});

// Client API Key Diagnostics
document.getElementById('diag-test-btn')?.addEventListener('click', async () => {
  const keyInput = document.getElementById('diag-api-key');
  const resultsEl = document.getElementById('diag-results');
  const btn = document.getElementById('diag-test-btn');
  const apiKey = keyInput.value.trim();

  if (!apiKey) {
    resultsEl.innerHTML = '<span style="color:#ff6b81">Enter a client API key first.</span>';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Testing...';
  resultsEl.textContent = '';

  try {
    const result = await testApiAccess(apiKey);
    const r = result.results;
    const icon = (ok) => ok ? '<span style="color:#6bff8e">✓</span>' : '<span style="color:#ff6b81">✗</span>';

    resultsEl.innerHTML = [
      `${icon(r.basic?.ok)} <strong>Basic/Profile:</strong> ${r.basic?.ok ? r.basic.detail : r.basic?.detail || 'Failed'}`,
      `${icon(r.events?.ok)} <strong>Events</strong> (OD reporting): ${r.events?.detail || 'Failed'}`,
      `${icon(r.log?.ok)} <strong>Log</strong> (payment verification): ${r.log?.detail || 'Failed'}`,
      result.ok
        ? '<span style="color:#6bff8e">All permissions OK</span>'
        : '<span style="color:#ff6b81">Key is missing required permissions</span>',
    ].join('<br>');
  } catch (e) {
    resultsEl.innerHTML = `<span style="color:#ff6b81">Test failed: ${e.message}</span>`;
  }

  btn.disabled = false;
  btn.textContent = 'Test Permissions';
});

// Check Ecstasy Usage (admin diagnostics)
document.getElementById('diag-ecstasy-btn')?.addEventListener('click', async () => {
  const keyInput = document.getElementById('diag-api-key');
  const resultsEl = document.getElementById('diag-results');
  const btn = document.getElementById('diag-ecstasy-btn');
  const apiKey = keyInput.value.trim();

  if (!apiKey) {
    resultsEl.innerHTML = '<span style="color:#ff6b81">Enter a client API key first.</span>';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Checking...';
  resultsEl.textContent = '';

  try {
    const result = await adminCheckEcstasy(apiKey);
    const lines = [`<strong>${esc(result.player)}</strong>`];

    if (result.ecstasy_events.length === 0) {
      lines.push('<span style="color:#888">No Ecstasy events found in recent history.</span>');
    } else {
      for (const evt of result.ecstasy_events) {
        const date = new Date(evt.timestamp * 1000).toLocaleString();
        const color = evt.type === 'od' ? '#ff6b81' : '#6bff8e';
        const label = evt.type === 'od' ? 'OD' : 'USED';
        lines.push(`<span style="color:${color}">[${label}]</span> ${date} — ${esc(evt.text)}`);
      }
    }

    if (result.has_usage) {
      lines.push('<br><span style="color:#e8a735;font-weight:bold">Ecstasy was taken — policy should auto-close if active.</span>');
    }

    // Debug info
    if (result.debug) {
      const d = result.debug;
      lines.push(`<br><span style="color:#666;font-size:0.8rem">DEBUG: ${d.total_combined} total (${d.events_count} events, ${d.log_count} log, ${d.log_pages_scanned} pages scanned)</span>`);
      lines.push(`<span style="color:#666;font-size:0.75rem">Ecstasy mentions: ${d.ecstasy_mentions?.length > 0 ? d.ecstasy_mentions.join(', ') : 'none'}</span>`);
      if (d.sample_log_entry) {
        lines.push(`<span style="color:#666;font-size:0.75rem">Sample log: ${esc(JSON.stringify(d.sample_log_entry).slice(0, 500))}</span>`);
      }
    }

    resultsEl.innerHTML = lines.join('<br>');
  } catch (e) {
    resultsEl.innerHTML = `<span style="color:#ff6b81">Check failed: ${esc(e.message)}</span>`;
  }

  btn.disabled = false;
  btn.textContent = 'Check Ecstasy Usage';
});

// Check Payment diagnostics — scans API key owner's events/log for outgoing payments
document.getElementById('diag-payment-btn')?.addEventListener('click', async () => {
  const keyInput = document.getElementById('diag-api-key');
  const recipientInput = document.getElementById('diag-recipient');
  const resultsEl = document.getElementById('diag-results');
  const btn = document.getElementById('diag-payment-btn');
  const apiKey = keyInput.value.trim();
  const recipient = recipientInput?.value.trim() || null;

  if (!apiKey) {
    resultsEl.innerHTML = '<span style="color:#ff6b81">Enter an API key first.</span>';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Checking...';
  resultsEl.textContent = '';

  try {
    const result = await adminCheckPayment(apiKey, recipient);
    if (result.error) {
      resultsEl.innerHTML = `<span style="color:#ff6b81">${esc(result.error)}</span>`;
      btn.disabled = false;
      btn.textContent = 'Check Payments';
      return;
    }

    const lines = [`<strong>${esc(result.player)}</strong>`];
    lines.push(`<span style="color:#888;font-size:0.8rem">Searching for payments to: <strong>${esc(result.recipient)}</strong> | ${result.total_entries} entries (${result.events_count} events, ${result.log_count} log, ${result.pages_scanned || 1} pages)</span>`);

    if (result.matched_payments && result.matched_payments.length > 0) {
      lines.push('<br><span style="color:#6bff8e;font-weight:bold">Matched payments:</span>');
      for (const m of result.matched_payments) {
        const date = m.timestamp ? new Date(m.timestamp * 1000).toLocaleString() : '?';
        lines.push(`<span style="color:#6bff8e">&#10003;</span> <strong>$${Number(m.amount).toLocaleString('en-US')}</strong> — ${date} [${m.source}] — ${esc(m.text)}`);
      }
      lines.push(`<br><span style="color:#6bff8e;font-weight:bold">Total: $${Number(result.total_matched).toLocaleString('en-US')}</span>`);
    } else {
      lines.push(`<br><span style="color:#ff6b81;font-weight:bold">No payments to ${esc(result.recipient)} found.</span>`);
    }

    if (result.money_log_entries && result.money_log_entries.length > 0) {
      lines.push('<br><span style="color:#e8a735">Money-related log entries (structured):</span>');
      for (const m of result.money_log_entries) {
        const date = m.timestamp ? new Date(m.timestamp * 1000).toLocaleString() : '?';
        lines.push(`<span style="color:#888;font-size:0.8rem">${date} — title: ${esc(m.title)} | data: ${esc(m.data)}</span>`);
      }
    }

    if (result.money_event_entries && result.money_event_entries.length > 0) {
      lines.push('<br><span style="color:#e8a735">Money-related event entries (text):</span>');
      for (const m of result.money_event_entries) {
        const date = m.timestamp ? new Date(m.timestamp * 1000).toLocaleString() : '?';
        lines.push(`<span style="color:#888;font-size:0.8rem">[event] ${date} — ${esc(m.text)}</span>`);
      }
    }

    if (!result.matched_payments || result.matched_payments.length === 0) {
      if (result.sample_log_entries && result.sample_log_entries.length > 0) {
        lines.push('<br><span style="color:#666">Sample log entries (first 5):</span>');
        for (const s of result.sample_log_entries) {
          const date = s.timestamp ? new Date(s.timestamp * 1000).toLocaleString() : '?';
          lines.push(`<span style="color:#666;font-size:0.75rem">${date} — title: ${esc(s.title)}${s.data ? ' | data: ' + esc(s.data) : ''}</span>`);
        }
      }
      if (result.sample_entries && result.sample_entries.length > 0) {
        lines.push('<br><span style="color:#666">Sample event entries (first 5):</span>');
        for (const s of result.sample_entries) {
          const date = s.timestamp ? new Date(s.timestamp * 1000).toLocaleString() : '?';
          lines.push(`<span style="color:#666;font-size:0.75rem">[event] ${date} — ${esc(s.text)}</span>`);
        }
      }
    }

    resultsEl.innerHTML = lines.join('<br>');
  } catch (e) {
    resultsEl.innerHTML = `<span style="color:#ff6b81">Check failed: ${esc(e.message)}</span>`;
  }

  btn.disabled = false;
  btn.textContent = 'Check Payments';
});

// Test Xanax/Ecstasy Count — operator runs the real detection against their
// own log with an arbitrary "simulated purchased_at" so we can reproduce
// what a client would see without needing a live transaction.
document.getElementById('diag-drug-btn')?.addEventListener('click', async () => {
  const keyInput = document.getElementById('diag-api-key');
  const fromInput = document.getElementById('diag-drug-from');
  const resultsEl = document.getElementById('diag-results');
  const btn = document.getElementById('diag-drug-btn');
  const apiKey = keyInput.value.trim();
  const fromValue = fromInput?.value;

  if (!apiKey) {
    resultsEl.innerHTML = '<span style="color:#ff6b81">Enter your Torn API key in the field above first.</span>';
    return;
  }

  // datetime-local gives "YYYY-MM-DDTHH:mm" in the browser's local tz.
  // Convert to unix seconds. If blank, send undefined (no cutoff).
  let fromTs;
  if (fromValue) {
    const ms = new Date(fromValue).getTime();
    if (!Number.isFinite(ms)) {
      resultsEl.innerHTML = '<span style="color:#ff6b81">Invalid date/time.</span>';
      return;
    }
    fromTs = Math.floor(ms / 1000);
  }

  btn.disabled = true;
  btn.textContent = 'Scanning...';
  resultsEl.textContent = '';

  try {
    const result = await adminTestDrugCheck(apiKey, fromTs);
    const lines = [];
    const xCount = result.xanax_count ?? 0;
    const eFound = !!result.ecstasy_found;
    const xColor = xCount >= 4 ? '#6bff8e' : (xCount > 0 ? '#e8a735' : '#ff6b81');
    const eColor = eFound ? '#6bff8e' : '#888';

    lines.push(`<strong>${esc(result.player?.name || '?')} [${esc(result.player?.id || '?')}]</strong>`);
    lines.push(
      `Xanax: <strong style="color:${xColor}">${xCount}/4</strong> &nbsp;·&nbsp; ` +
      `Ecstasy: <strong style="color:${eColor}">${eFound ? '1/1' : '0/1'}</strong>`,
    );
    lines.push(
      `<span style="color:#888;font-size:0.8rem">from_ts: ${result.from_ts ?? '(none)'} ` +
      `${result.from_iso ? `(${esc(result.from_iso)})` : ''} · ` +
      `pages: ${result.xanax_pages} · entries scanned: ${result.xanax_log_entries_scanned}</span>`,
    );

    if (result.xanax_details && result.xanax_details.length) {
      lines.push('<br><span style="color:#c8aa6e;font-weight:bold">Xanax matches:</span>');
      result.xanax_details.forEach((d, i) => {
        lines.push(`<span style="color:#ccc;font-size:0.8rem">${i + 1}. ${esc(d)}</span>`);
      });
    } else {
      lines.push('<br><span style="color:#ff6b81">No Xanax uses matched in the scanned window.</span>');
    }

    if (result.ecstasy_detail) {
      lines.push('<br><span style="color:#c8aa6e;font-weight:bold">Ecstasy match:</span>');
      lines.push(`<span style="color:#ccc;font-size:0.8rem">${esc(result.ecstasy_detail)}</span>`);
    }

    resultsEl.innerHTML = lines.join('<br>');
  } catch (e) {
    resultsEl.innerHTML = `<span style="color:#ff6b81">Test failed: ${esc(e.message)}</span>`;
  }

  btn.disabled = false;
  btn.textContent = 'Test Xanax/Ecstasy Count';
});

// Detect Happy Items — scans the API key's log for ANY happiness-boosting
// item use (EDVD, candy, etc.) in the window and values them live. Lets the
// operator ingest some items on their own account and confirm the Choco-Jump
// detector captures them before it drives real payouts.
document.getElementById('diag-happy-btn')?.addEventListener('click', async () => {
  const keyInput = document.getElementById('diag-api-key');
  const fromInput = document.getElementById('diag-drug-from');
  const resultsEl = document.getElementById('diag-results');
  const btn = document.getElementById('diag-happy-btn');
  const apiKey = keyInput.value.trim();
  const fromValue = fromInput?.value;

  if (!apiKey) {
    resultsEl.innerHTML = '<span style="color:#ff6b81">Enter your Torn API key in the field above first.</span>';
    return;
  }

  let fromTs;
  if (fromValue) {
    const ms = new Date(fromValue).getTime();
    if (!Number.isFinite(ms)) {
      resultsEl.innerHTML = '<span style="color:#ff6b81">Invalid date/time.</span>';
      return;
    }
    fromTs = Math.floor(ms / 1000);
  }

  btn.disabled = true;
  btn.textContent = 'Scanning...';
  resultsEl.textContent = '';

  try {
    const result = await adminDetectHappyItems({ apiKey, fromTs });
    const money = (n) => '$' + Number(n || 0).toLocaleString('en-US');
    const lines = [];

    lines.push(`<strong>${esc(result.player?.name || '?')} [${esc(result.player?.id || '?')}]</strong>`);
    lines.push(
      `<span style="color:#888;font-size:0.8rem">window: ${esc(result.from_iso || '?')}` +
      `${result.window_defaulted ? ' (defaulted to last 24h)' : ''}` +
      `${result.until_iso ? ` → ${esc(result.until_iso)}` : ''} · ` +
      `pages: ${result.scan?.pages} · in-window entries: ${result.scan?.in_window_total}` +
      `${result.prices_available ? '' : ' · ⚠ live prices unavailable (values shown as $0)'}</span>`,
    );

    if (result.items && result.items.length) {
      lines.push('<br><span style="color:#c8aa6e;font-weight:bold">Happy items detected:</span>');
      result.items.forEach((it) => {
        // Transferability badge: what we'll actually replace vs. what we can't.
        const tradeFlag = it.tradeable === false ? 'Torn: non-tradeable'
          : it.tradeable === true ? 'Torn: tradeable'
          : 'Torn: tradeable flag unknown';
        const badge = it.transferable
          ? `<span style="color:#6bff8e">&#10003; replaceable</span>`
          : `<span style="color:#ff6b81">&#10007; NOT replaced (non-transferable)</span>`;
        lines.push(
          `${badge} <strong>${it.qty}×</strong> ${esc(it.name)} ` +
          `<span style="color:#888">[id ${it.item_id}]</span> — ` +
          `${money(it.unit_value)} ea = <strong>${money(it.line_value)}</strong> ` +
          `<span style="color:#888;font-size:0.78rem">(${tradeFlag})</span>`,
        );
      });
      lines.push(
        `<br><span style="color:#c8aa6e;font-weight:bold">Replaceable: ${money(result.replaceable_value)}` +
        `${result.excluded_value ? ` · <span style="color:#ff6b81">Non-transferable (not paid): ${money(result.excluded_value)}</span>` : ''}</span>`,
      );
    } else {
      lines.push('<br><span style="color:#ff6b81">No happiness-boosting item uses matched in this window.</span>');
    }

    // Raw item-use samples — shows what was seen vs. matched, for tuning.
    if (result.item_use_samples && result.item_use_samples.length) {
      lines.push('<br><span style="color:#888;font-weight:bold;font-size:0.8rem">All item-use entries seen (for tuning):</span>');
      result.item_use_samples.forEach((s) => {
        const mark = s.matched
          ? '<span style="color:#6bff8e">match</span>'
          : `<span style="color:#e8a735">skip: ${esc(s.reason)}</span>`;
        const date = s.ts ? new Date(s.ts * 1000).toLocaleString() : '?';
        lines.push(
          `<span style="color:#aaa;font-size:0.78rem">[${mark}] ${esc(s.name)} (id ${s.itemId}) · ${date}<br>` +
          `&nbsp;&nbsp;title="${esc(s.title || '')}" · cat="${esc(s.category || '')}" · log=${esc(s.log_type || '')} · data=${esc(s.data_json || '')}</span>`,
        );
      });
    }

    resultsEl.innerHTML = lines.join('<br>');
  } catch (e) {
    resultsEl.innerHTML = `<span style="color:#ff6b81">Detection failed: ${esc(e.message)}</span>`;
  }

  btn.disabled = false;
  btn.textContent = 'Detect Happy Items';
});

// Test OD Verification — runs the full report-od logic (events scan + log
// OD scan + classification) dry against the API key + txn ID in the diag
// fields. Surfaces every signal the operator needs to see why a verify-OD
// did or didn't succeed without poking at function logs.
document.getElementById('diag-od-btn')?.addEventListener('click', async () => {
  const keyInput = document.getElementById('diag-api-key');
  const txnInput = document.getElementById('diag-od-txn');
  const fromInput = document.getElementById('diag-drug-from');
  const resultsEl = document.getElementById('diag-results');
  const btn = document.getElementById('diag-od-btn');
  const apiKey = keyInput.value.trim();
  const txnId = txnInput?.value.trim();
  const fromValue = fromInput?.value;

  if (!apiKey) {
    resultsEl.innerHTML = '<span style="color:#ff6b81">Enter the client\'s Torn API key in the field above first.</span>';
    return;
  }

  let fromTs;
  if (!txnId && fromValue) {
    const ms = new Date(fromValue).getTime();
    if (!Number.isFinite(ms)) {
      resultsEl.innerHTML = '<span style="color:#ff6b81">Invalid date/time.</span>';
      return;
    }
    fromTs = Math.floor(ms / 1000);
  }

  btn.disabled = true;
  btn.textContent = 'Scanning...';
  resultsEl.textContent = '';

  try {
    const r = await adminTestOdVerify({ apiKey, txnId, fromTs });
    if (r.error) {
      resultsEl.innerHTML = `<span style="color:#ff6b81">${esc(r.error)}</span>`;
      btn.disabled = false;
      btn.textContent = 'Test OD Verification';
      return;
    }

    const lines = [];
    const cls = r.classification || {};
    const clsColor = cls.drug ? '#6bff8e' : '#ff6b81';
    const clsLabel = cls.drug
      ? `${cls.drug.toUpperCase()} OD (source: ${cls.source}${cls.timestamp_iso ? ` @ ${cls.timestamp_iso}` : ''})`
      : 'NO OD DETECTED — verify-OD would return "Could not verify"';

    lines.push(`<strong>${esc(r.player?.name || '?')} [${esc(r.player?.id || '?')}]</strong>`);
    if (r.player?.status) lines.push(`<span style="color:#aaa;font-size:0.8rem">Status: ${esc(r.player.status)}</span>`);
    lines.push(`<strong style="color:${clsColor}">→ ${esc(clsLabel)}</strong>`);
    lines.push(`<span style="color:#888;font-size:0.8rem">from_ts: ${r.from_ts ?? '(none)'} ${r.from_iso ? `(${esc(r.from_iso)})` : ''}</span>`);

    if (r.transaction) {
      const t = r.transaction;
      lines.push(`<span style="color:#888;font-size:0.8rem">txn ${esc(t.id)} · status=${esc(t.status)} · purchased_at=${esc(t.purchased_at || '(null)')}</span>`);
    }

    lines.push('<br><span style="color:#c8aa6e;font-weight:bold">Events scan</span>');
    const ev = r.events_scan || {};
    if (ev.error) {
      lines.push(`<span style="color:#ff6b81">API error: ${esc(JSON.stringify(ev.error))}</span>`);
    } else {
      lines.push(`<span style="color:#ccc;font-size:0.8rem">total_events=${ev.total_events ?? 0} · in_window=${ev.in_window_count ?? 0} · regex_match=${ev.matched ? `${ev.matched.drug}@${ev.matched.ts}` : 'none'}</span>`);
      if (ev.overdose_narratives && ev.overdose_narratives.length > 0) {
        lines.push('<span style="color:#aaa;font-size:0.8rem">Overdose narratives (matched OR rejected by regex):</span>');
        ev.overdose_narratives.forEach((n, i) => {
          const date = n.ts ? new Date(n.ts * 1000).toLocaleString() : '?';
          lines.push(`<span style="color:#ccc;font-size:0.75rem">${i + 1}. [${esc(date)}] ${esc(n.text)}</span>`);
        });
      } else {
        lines.push('<span style="color:#888;font-size:0.8rem">No "overdose"-containing narratives in events feed.</span>');
      }
      if (ev.sample_narratives && ev.sample_narratives.length > 0 && (!ev.overdose_narratives || ev.overdose_narratives.length === 0)) {
        lines.push('<span style="color:#666;font-size:0.75rem">Sample narratives (first 5):</span>');
        ev.sample_narratives.forEach((s, i) => {
          const date = s.ts ? new Date(s.ts * 1000).toLocaleString() : '?';
          lines.push(`<span style="color:#666;font-size:0.7rem">${i + 1}. [${esc(date)}] ${esc(s.text)}</span>`);
        });
      }
    }

    lines.push('<br><span style="color:#c8aa6e;font-weight:bold">Log OD scan (fallback)</span>');
    const lo = r.log_od_scan || {};
    if (lo.found) {
      const date = lo.timestamp ? new Date(lo.timestamp * 1000).toLocaleString() : '?';
      lines.push(`<span style="color:#6bff8e;font-size:0.8rem">FOUND: ${esc(lo.drug)} @ ${esc(date)}</span>`);
      lines.push(`<span style="color:#ccc;font-size:0.75rem">${esc(lo.detail || '')}</span>`);
    } else {
      lines.push('<span style="color:#888;font-size:0.8rem">No OD entry in user log within window.</span>');
    }

    lines.push('<br><span style="color:#c8aa6e;font-weight:bold">Drug-use counts</span>');
    const xl = r.xanax_log || {};
    const el = r.ecstasy_log || {};
    lines.push(`<span style="color:#ccc;font-size:0.8rem">Xanax uses=${xl.count ?? 0} · pages=${xl.pages ?? 0} · entries=${xl.total_entries ?? 0}</span>`);
    lines.push(`<span style="color:#ccc;font-size:0.8rem">Ecstasy used=${el.used ? 'YES' : 'no'}${el.detail ? ` — ${esc(el.detail)}` : ''}</span>`);
    if (xl.details && xl.details.length > 0) {
      xl.details.forEach((d, i) => {
        lines.push(`<span style="color:#999;font-size:0.7rem">  X${i + 1}. ${esc(d)}</span>`);
      });
    }

    resultsEl.innerHTML = lines.join('<br>');
  } catch (e) {
    resultsEl.innerHTML = `<span style="color:#ff6b81">Test failed: ${esc(e.message)}</span>`;
  }

  btn.disabled = false;
  btn.textContent = 'Test OD Verification';
});

// Config panel toggle
configHeader.addEventListener('click', () => {
  configBody.classList.toggle('collapsed');
  configHeader.querySelector('.toggle').textContent =
    configBody.classList.contains('collapsed') ? '▸ show' : '▾ hide';
});

// Filter + refresh
statusFilter.addEventListener('change', loadTransactions);
refreshBtn.addEventListener('click', async () => {
  await autoCloseExpired();
  await Promise.all([loadStats(), loadTransactions(), loadConfig()]);
  await checkPayouts();
});


// --- Fetch Live Prices ---
document.getElementById('fetch-prices-btn').addEventListener('click', async () => {
  const apiKey = document.getElementById('cfg-api-key').value.trim();
  if (!apiKey) {
    showToast('Enter your Torn API key to fetch live prices', 'error');
    return;
  }

  const btn = document.getElementById('fetch-prices-btn');
  btn.disabled = true;
  btn.textContent = 'Fetching...';

  try {
    const prices = await fetchMarketPrices(apiKey);
    if (prices.xanax) document.getElementById('cfg-xanax-price').value = '$' + Number(prices.xanax.market_value).toLocaleString('en-US');
    if (prices.edvd) document.getElementById('cfg-edvd-price').value = '$' + Number(prices.edvd.market_value).toLocaleString('en-US');
    if (prices.ecstasy) document.getElementById('cfg-ecstasy-price').value = '$' + Number(prices.ecstasy.market_value).toLocaleString('en-US');
    showToast('Prices updated from Torn market — click Save Config to apply', 'success');
  } catch (err) {
    showToast('Failed to fetch prices: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Fetch Live Prices';
  }
});

// --- Init ---
checkSession();

// --- Partners (referral commissions) ---
const partnerList = document.getElementById('partner-list');
const partnerScanResult = document.getElementById('partner-scan-result');

async function loadPartners() {
  partnerList.innerHTML = '<div class="partner-hint">Loading partners…</div>';
  let res;
  try {
    res = await adminListPartners();
  } catch (err) {
    partnerList.innerHTML = `<div class="items-used-msg">Error: ${esc(err.message)}</div>`;
    return;
  }

  // One-line key status in the collapsed key bar.
  const op = res.operator_key;
  document.getElementById('operator-key-status').innerHTML = !op
    ? '<span style="color:#e8a735">⚠ No Torn key — open key settings</span>'
    : op.source === 'secret'
    ? '<span class="partner-key-ok">✓</span> Torn key: Supabase secret'
    : `<span class="partner-key-ok">✓</span> Torn key: saved here (${esc(op.torn_name)})`;
  if (!op) document.querySelector('.partner-keybar').open = true;

  partnersCache = res.partners || [];
  renderPartners();
}

// Filter / search / sort on the cached list — no refetch while typing.
function renderPartners() {
  const q = partnerSearch.value.trim().toLowerCase();
  const filter = partnerFilter.value;
  const all = partnersCache;

  const totalOwed = all.reduce((s, p) => s + Math.max(0, Number(p.balance || 0)), 0);
  const owingCount = all.filter((p) => p.balance > 0).length;
  document.getElementById('partner-summary').innerHTML = all.length
    ? `${all.length} partner${all.length !== 1 ? 's' : ''} · ${all.filter((p) => p.active).length} active · <strong class="${totalOwed > 0 ? 'partner-owed' : ''}">${$(totalOwed)} owed</strong>${owingCount ? ` to ${owingCount}` : ''}`
    : '';

  if (all.length === 0) {
    partnerList.innerHTML = '<div class="partner-hint">No partners yet. Anyone signed in on the storefront can press "Get my referral link".</div>';
    return;
  }

  const shown = all
    .filter((p) => filter === 'all'
      || (filter === 'active' && p.active)
      || (filter === 'inactive' && !p.active)
      || (filter === 'owed' && p.balance > 0))
    .filter((p) => !q || p.torn_name.toLowerCase().includes(q) || String(p.torn_id).includes(q))
    // Who you owe first, then biggest earners.
    .sort((a, b) => (b.balance - a.balance) || (b.earned - a.earned) || a.torn_name.localeCompare(b.torn_name));

  if (shown.length === 0) {
    partnerList.innerHTML = '<div class="partner-hint">No partners match.</div>';
    return;
  }

  const link = (id) => `https://happyjump.girovagabondo.com/?ref=${id}`;
  partnerList.innerHTML = shown.map((p) => {
    const pays = (p.payments || []).map((x) =>
      `<li>${esc(new Date(x.sent_at).toLocaleDateString())} — ${$(x.amount)} <span class="items-used-dim">(${esc(x.matched_by)})</span></li>`).join('');
    return `<details class="partner-row ${p.active ? '' : 'partner-inactive'}">
      <summary>
        <span class="partner-name">${esc(p.torn_name)} <span class="txn-player-id">[${esc(p.torn_id)}]</span>${p.active ? '' : ' <span class="blocked-badge">INACTIVE</span>'}</span>
        <span class="partner-cell"><span class="partner-cell-label">Clients</span>${Number(p.referred_clients)}</span>
        <span class="partner-cell"><span class="partner-cell-label">Earned</span>${$(p.earned)}</span>
        <span class="partner-cell ${p.balance > 0 ? 'partner-owed' : ''}"><span class="partner-cell-label">Owed</span>${$(p.balance)}</span>
      </summary>
      <div class="partner-row-body">
        <div class="client-stats">
          <span>Paid policies: ${p.paid_policies}</span>
          <span>Pending: ${$(p.pending)}</span>
          <span>Paid out: ${$(p.paid)}</span>
          ${Number(p.credit_used || 0) > 0 ? `<span>Credit spent on own policies: ${$(p.credit_used)}</span>` : ''}
          <span>Since: ${esc(new Date(p.created_at).toLocaleDateString())}</span>
        </div>
        <div class="partner-hint">Link: <code>${esc(link(p.torn_id))}</code></div>
        <div class="client-notes-row">
          <label class="partner-hint">Share %</label>
          <input type="number" min="0" max="100" step="1" class="client-notes-input partner-share-input" style="max-width:5rem"
                 value="${Math.round(p.margin_share * 100)}" data-torn-id="${esc(p.torn_id)}" />
          <button class="btn-save-notes partner-share-save" data-torn-id="${esc(p.torn_id)}">Save</button>
          <button class="${p.active ? 'btn-block' : 'btn-unblock'} partner-toggle" data-torn-id="${esc(p.torn_id)}" data-active="${p.active}">${p.active ? 'Deactivate' : 'Activate'}</button>
        </div>
        ${pays ? `<details class="items-used-diag"><summary>Payments (${p.payments.length})</summary><ul>${pays}</ul></details>` : '<div class="partner-hint">No payments yet.</div>'}
      </div>
    </details>`;
  }).join('');

  partnerList.querySelectorAll('.partner-share-save').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const input = partnerList.querySelector(`.partner-share-input[data-torn-id="${btn.dataset.tornId}"]`);
      const pct = Number(input.value);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) { showToast('Share must be 0–100%', 'error'); return; }
      btn.disabled = true;
      try {
        await adminUpdatePartner(btn.dataset.tornId, { margin_share: pct / 100 });
        const p = partnersCache.find((x) => String(x.torn_id) === btn.dataset.tornId);
        if (p) p.margin_share = pct / 100;
        showToast('Share saved — applies to new policies only', 'success');
      } catch (err) {
        showToast('Failed: ' + err.message, 'error');
      }
      btn.disabled = false;
    });
  });

  partnerList.querySelectorAll('.partner-toggle').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await adminUpdatePartner(btn.dataset.tornId, { active: btn.dataset.active !== 'true' });
        await loadPartners();
      } catch (err) {
        showToast('Failed: ' + err.message, 'error');
        btn.disabled = false;
      }
    });
  });
}

let partnersCache = [];
const partnerSearch = document.getElementById('partner-search');
const partnerFilter = document.getElementById('partner-filter');
partnerSearch.addEventListener('input', renderPartners);
partnerFilter.addEventListener('change', renderPartners);

document.getElementById('refresh-partners-btn').addEventListener('click', loadPartners);

document.getElementById('operator-key-test').addEventListener('click', async (e) => {
  const out = document.getElementById('operator-key-test-result');
  e.target.disabled = true;
  out.textContent = 'Testing…';
  try {
    const res = await adminTestOperatorKey();
    const src = res.source === 'secret' ? 'Supabase secret' : res.source === 'saved' ? 'key saved here' : '';
    out.innerHTML = res.ok
      ? `<span style="color:#4caf50">✓ Works — ${esc(res.torn_name)} [${esc(res.torn_id)}], log readable (${esc(src)}).</span>`
      : `<span style="color:#ff6b6b">✗ ${esc(res.detail)}</span>`;
  } catch (err) {
    out.innerHTML = `<span style="color:#ff6b6b">✗ ${esc(err.message)}</span>`;
  }
  e.target.disabled = false;
});

document.getElementById('operator-key-save').addEventListener('click', async (e) => {
  const input = document.getElementById('operator-key-input');
  const key = input.value.trim();
  if (!key) { showToast('Paste your Torn key first', 'error'); return; }
  e.target.disabled = true;
  try {
    const res = await adminSetOperatorKey(key);
    input.value = '';
    showToast(`Key saved for ${res.torn_name}`, 'success');
    await loadPartners();
  } catch (err) {
    showToast('Key not saved: ' + err.message, 'error');
  }
  e.target.disabled = false;
});

document.getElementById('scan-payments-btn').addEventListener('click', async (e) => {
  const btn = e.target;
  btn.disabled = true;
  btn.textContent = 'Scanning your log…';
  partnerScanResult.innerHTML = '';
  try {
    const res = await adminScanPartnerPayments();
    const recorded = res.recorded || [];
    const unmatched = res.unmatched || [];
    const row = (s) => `${esc(new Date(s.sent_at).toLocaleString())} — ${$(s.amount)} to ${esc(s.partner_name)} [${esc(s.partner_torn_id)}]`;
    partnerScanResult.innerHTML = `<div class="items-used-box">
      <div class="items-used-head">Scanned ${Number(res.scanned || 0)} log entries${res.scan_error ? ` — <span style="color:#ff6b6b">${esc(res.scan_error)}</span>` : ''}</div>
      <div>Recorded as commission: <strong>${recorded.length}</strong></div>
      ${recorded.length ? `<ul>${recorded.map((s) => `<li>${row(s)}</li>`).join('')}</ul>` : ''}
      ${unmatched.length ? `<div style="margin-top:0.5rem">Other sends to partners (no "commission" in the message):</div>
        <ul>${unmatched.map((s, i) => `<li>${row(s)} <button class="btn-save-notes count-send" data-i="${i}">Count as commission</button></li>`).join('')}</ul>` : ''}
    </div>`;
    partnerScanResult.querySelectorAll('.count-send').forEach((b) => {
      b.addEventListener('click', async () => {
        const s = unmatched[Number(b.dataset.i)];
        b.disabled = true;
        try {
          await adminRecordPartnerPayment({ log_id: s.log_id, partner_torn_id: s.partner_torn_id, amount: s.amount, sent_at: s.sent_at });
          b.replaceWith(Object.assign(document.createElement('span'), { textContent: '✓ counted', className: 'items-used-dim' }));
          await loadPartners();
        } catch (err) {
          showToast('Failed: ' + err.message, 'error');
          b.disabled = false;
        }
      });
    });
    if (recorded.length) await Promise.all([loadPartners(), loadConfig()]);
  } catch (err) {
    partnerScanResult.innerHTML = `<div class="items-used-msg">Error: ${esc(err.message)}</div>`;
  }
  btn.disabled = false;
  btn.textContent = 'Verify Payments';
});
