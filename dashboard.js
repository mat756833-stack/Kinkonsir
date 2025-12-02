// dashboard.js
// Assumes firebase.js exports: auth, db
// Save in same folder as firebase.js and add <script type="module" src="./dashboard.js"></script>

import { auth, db } from "./firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.14.0/firebase-auth.js";
import {
  doc,
  onSnapshot,
  collection,
  query,
  orderBy,
  limit,
  onSnapshot as onCollSnapshot,
  getDocs
} from "https://www.gstatic.com/firebasejs/10.14.0/firebase-firestore.js";

/* --------------- Configuration --------------- */
// How many history items to show (change if you want)
const HISTORY_LIMIT = 50;

/* --------------- Internal state --------------- */
let unsubscribers = {
  userDoc: null,
  depositHistory: null,
  withdrawHistory: null
};

/* --------------- Utility helpers --------------- */
function $id(id) { return document.getElementById(id) || null; }

function safeTextSet(el, value) {
  if (!el) return;
  if (el.tagName === "TBODY") {
    el.innerHTML = value;
  } else {
    el.textContent = value;
  }
}

function formatCurrency(num) {
  const n = Number(num) || 0;
  return `৳${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

function formatDate(value) {
  try {
    if (!value) return "-";
    if (typeof value === "object" && "seconds" in value) {
      const d = new Date(value.seconds * 1000);
      return d.toISOString().split("T")[0];
    }
    const d = new Date(value);
    if (isNaN(d)) return "-";
    return d.toISOString().split("T")[0];
  } catch (e) {
    return "-";
  }
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[m]));
}

/* --------------- UI update functions --------------- */
function updateOverviewFields(data = {}) {
  const balanceEl = $id("dash-balance");
  const profitEl = $id("dash-profit");
  const activeEl = $id("dash-active");
  const depositsEl = $id("dash-deposits");
  const withdrawalsEl = $id("dash-withdrawals");

  const balance = data.balance ?? 0;
  const totalProfit = data.totalProfit ?? data.dailyProfit ?? 0;
  const totalDeposit = data.totalDeposit ?? data.totalDeposits ?? 0;
  const totalWithdraw = data.totalWithdraw ?? data.totalWithdrawals ?? 0;

  let plansArr = [];
  try {
    if (Array.isArray(data.plans)) plansArr = data.plans;
    else if (data.plans && typeof data.plans === "object") plansArr = Object.values(data.plans);
  } catch (e) {
    plansArr = [];
  }

  if (balanceEl) safeTextSet(balanceEl, formatCurrency(balance));
  else console.warn("Missing element: dash-balance");

  if (profitEl) safeTextSet(profitEl, formatCurrency(totalProfit));
  else console.warn("Missing element: dash-profit");

  if (activeEl) safeTextSet(activeEl, String(plansArr.length));
  else console.warn("Missing element: dash-active");

  if (depositsEl) safeTextSet(depositsEl, formatCurrency(totalDeposit));
  else console.warn("Missing element: dash-deposits");

  if (withdrawalsEl) safeTextSet(withdrawalsEl, formatCurrency(totalWithdraw));
  else console.warn("Missing element: dash-withdrawals");
}

function renderRecentActivityFromArrays(depositHistory = [], withdrawHistory = []) {
  const tbody = $id("recent-activity");
  if (!tbody) { console.warn("Missing element: recent-activity"); return; }

  const normalize = (item, type) => ({
    date: item?.date ?? item?.createdAt ?? item?.timestamp ?? item?.time ?? null,
    type,
    amount: item?.amount ?? item?.value ?? 0,
    status: item?.status ?? item?.state ?? "Unknown"
  });

  const combined = [
    ...(Array.isArray(depositHistory) ? depositHistory.map(i => normalize(i, "Deposit")) : []),
    ...(Array.isArray(withdrawHistory) ? withdrawHistory.map(i => normalize(i, "Withdraw")) : [])
  ];

  combined.sort((a, b) => {
    const da = (a.date && a.date.seconds) ? a.date.seconds * 1000 : (new Date(a.date).getTime() || 0);
    const db = (b.date && b.date.seconds) ? b.date.seconds * 1000 : (new Date(b.date).getTime() || 0);
    return db - da;
  });

  const rows = combined.slice(0, HISTORY_LIMIT).map(item => {
    return `<tr>
      <td>${escapeHtml(formatDate(item.date))}</td>
      <td>${escapeHtml(item.type)}</td>
      <td>${escapeHtml(formatCurrency(item.amount))}</td>
      <td>${escapeHtml(item.status)}</td>
    </tr>`;
  });

  tbody.innerHTML = rows.join("") || `<tr><td colspan="4">No recent activity</td></tr>`;
}

function renderPlans(plans) {
  const container = $id("user-plans");
  if (!container) { console.warn("Missing element: user-plans"); return; }

  let plansArr = [];
  if (Array.isArray(plans)) plansArr = plans;
  else if (plans && typeof plans === "object") plansArr = Object.values(plans);

  if (!plansArr.length) {
    container.innerHTML = `<div style="padding:12px">No plans</div>`;
    return;
  }

  container.innerHTML = plansArr.map(p => {
    const name = p?.name ?? p?.planName ?? "Plan";
    const amount = p?.amount ?? p?.investment ?? 0;
    const rate = p?.dailyRate ?? p?.perDay ?? p?.rate ?? 0;
    const status = p?.status ?? "Unknown";
    const days = p?.daysActive ?? p?.duration ?? p?.activeDays ?? null;

    return `<div class="plan-box">
      <h4>${escapeHtml(name)}</h4>
      <div class="plan-amount">${formatCurrency(amount)}</div>
      <div class="plan-rate">Per day: ${formatCurrency(rate)}</div>
      <div style="margin-top:8px">${escapeHtml(status)}${days ? ` • ${escapeHtml(String(days))} days` : ""}</div>
    </div>`;
  }).join("");
}

/* --------------- Firestore listeners --------------- */

function detachAllListeners() {
  // Call each unsubscribe if present
  Object.keys(unsubscribers).forEach(k => {
    const u = unsubscribers[k];
    if (typeof u === "function") {
      try { u(); } catch (e) { console.warn("Error unsubscribing", k, e); }
    }
    unsubscribers[k] = null;
  });
}

function listenUserDoc(uid) {
  if (!uid) return;
  // Unsubscribe first to avoid duplicates
  if (unsubscribers.userDoc) {
    try { unsubscribers.userDoc(); } catch (e) {}
    unsubscribers.userDoc = null;
  }

  const userDocRef = doc(db, "users", uid);
  try {
    unsubscribers.userDoc = onSnapshot(userDocRef, (snap) => {
      if (!snap.exists()) {
        console.warn(`users/${uid} does not exist`);
        updateOverviewFields({});
        renderRecentActivityFromArrays([], []);
        renderPlans([]);
        return;
      }
      const data = snap.data() || {};
      updateOverviewFields(data);

      // If deposit/withdraw histories are stored as arrays inside doc, use them:
      const depositInDoc = data.depositHistory ?? data.deposits ?? [];
      const withdrawInDoc = data.withdrawHistory ?? data.withdraws ?? [];
      // Render combined from doc arrays (kept as fallback)
      renderRecentActivityFromArrays(depositInDoc, withdrawInDoc);

      // Plans
      const plans = data.plans ?? data.userPlans ?? [];
      renderPlans(plans);

      // Also attempt to listen to subcollections (if you store histories as subcollections)
      // We'll attach separate listeners for subcollections (limited) and they will override doc-array rendering.
      attachHistorySubcollectionListeners(uid).catch(e => {
        // if subcollections don't exist or permission denied, we silently keep doc-array rendering
      });
    }, (error) => {
      console.error("userDoc onSnapshot error:", error);
      // permission denied or network error will show here
      // don't clear UI automatically; keep last known values or defaults
    });
  } catch (e) {
    console.error("listenUserDoc error:", e);
  }
}

async function attachHistorySubcollectionListeners(uid) {
  // detach existing history listeners first
  if (unsubscribers.depositHistory) { try { unsubscribers.depositHistory(); } catch(e){}; unsubscribers.depositHistory = null; }
  if (unsubscribers.withdrawHistory) { try { unsubscribers.withdrawHistory(); } catch(e){}; unsubscribers.withdrawHistory = null; }

  // depositHistory subcollection
  try {
    const depQ = query(collection(db, "users", uid, "depositHistory"), orderBy("date", "desc"), limit(HISTORY_LIMIT));
    unsubscribers.depositHistory = onCollSnapshot(depQ, (snap) => {
      const arr = [];
      snap.forEach(d => { arr.push(d.data()); });
      // combine with withdraws from subcoll if available (we'll render after both collected)
      // For simplicity render with whatever we have; withdraw listener will re-render on its update.
      // We'll fetch withdraw docs too below or rely on its listener.
      // Convert to array (already ordered desc)
      // Note: these items might have .date as Timestamp — formatDate handles it.
      // We will store temporarily on window to combine
      window.__dm_deposits = arr;
      const withdraws = window.__dm_withdraws || [];
      renderRecentActivityFromArrays(arr, withdraws);
    }, (err) => { console.warn("depositHistory subcollection snapshot error:", err); });
  } catch (e) {
    // maybe permission denied or collection not exist
    console.warn("attachHistorySubcollectionListeners deposit error:", e);
  }

  // withdrawHistory subcollection
  try {
    const wQ = query(collection(db, "users", uid, "withdrawHistory"), orderBy("date", "desc"), limit(HISTORY_LIMIT));
    unsubscribers.withdrawHistory = onCollSnapshot(wQ, (snap) => {
      const arr = [];
      snap.forEach(d => { arr.push(d.data()); });
      window.__dm_withdraws = arr;
      const deposits = window.__dm_deposits || [];
      renderRecentActivityFromArrays(deposits, arr);
    }, (err) => { console.warn("withdrawHistory subcollection snapshot error:", err); });
  } catch (e) {
    console.warn("attachHistorySubcollectionListeners withdraw error:", e);
  }

  // If you prefer one-time fetch instead of realtime for histories (to reduce reads), you could replace above onSnapshot with getDocs.
}

/* --------------- Auth watcher --------------- */
function clearUI() {
  const tbody = $id("recent-activity");
  if (tbody) tbody.innerHTML = `<tr><td colspan="4">No data</td></tr>`;
  safeTextSet($id("dash-balance"), "৳0");
  safeTextSet($id("dash-profit"), "৳0");
  safeTextSet($id("dash-active"), "0");
  safeTextSet($id("dash-deposits"), "৳0");
  safeTextSet($id("dash-withdrawals"), "৳0");
  safeTextSet($id("user-plans"), ""); // will show "No plans" if empty
}

function initAuth() {
  try {
    onAuthStateChanged(auth, (user) => {
      if (user) {
        console.log("Logged in as", user.uid);
        // Detach any previous listeners (safety)
        detachAllListeners();
        // Start listening only to this user's doc + subcollections
        listenUserDoc(user.uid);
      } else {
        console.log("No user logged in");
        // detach all listeners and clear UI
        detachAllListeners();
        clearUI();
      }
    }, (err) => {
      console.error("onAuthStateChanged error:", err);
    });
  } catch (e) {
    console.error("initAuth error:", e);
  }
}

/* --------------- Init on DOM ready --------------- */
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initAuth);
} else {
  initAuth();
}

/* --------------- Optional: cleanup on unload --------------- */
window.addEventListener("beforeunload", () => {
  detachAllListeners();
});
