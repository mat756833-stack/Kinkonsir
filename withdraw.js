// /js/withdraw.js
// Works with your firebase.js (v10) that exports { auth, db }

import { auth, db } from './firebase.js';
import {
  doc, collection, runTransaction, serverTimestamp,
  query, where, orderBy, getDocs, onSnapshot, getDoc,
  setDoc, updateDoc, arrayUnion
} from "https://www.gstatic.com/firebasejs/10.14.0/firebase-firestore.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.14.0/firebase-auth.js";

/* UI selectors - make sure IDs exist in your HTML */
const amountInput = document.getElementById('withdraw-amount');
const phoneInput = document.getElementById('withdraw-phone');
const submitBtn = document.getElementById('withdraw-submit');
const withdrawMsg = document.getElementById('withdraw-msg');
const withdrawTableBody = document.querySelector('#withdraw-table tbody');
const methodBtns = document.querySelectorAll('.method-btn');

let selectedMethod = 'bkash';
methodBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    methodBtns.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    selectedMethod = btn.dataset.method;
  });
});

function showMsg(text, isError = false) {
  if (!withdrawMsg) return;
  withdrawMsg.style.color = isError ? 'crimson' : 'green';
  withdrawMsg.textContent = text;
  setTimeout(() => { if (withdrawMsg) withdrawMsg.textContent = ''; }, 6000);
}
function validPhone(phone) { return /^01\d{9}$/.test(phone); }

/* Resolve user document reference:
   1) try users/{auth.uid}
   2) if not found try matching by email, then phone
   3) migrate found doc -> users/{auth.uid} (optional) or create new minimal doc
*/
async function resolveUserDocRef(user) {
  if (!user) throw new Error('No authenticated user');

  const uid = user.uid;
  const email = user.email || null;
  const phoneNumber = user.phoneNumber || null;
  const directRef = doc(db, 'users', uid);

  // 1) direct
  try {
    const directSnap = await getDoc(directRef);
    if (directSnap.exists()) return directRef;
  } catch (e) {
    console.warn('direct getDoc failed', e);
  }

  // 2) search by email
  const usersCol = collection(db, 'users');
  if (email) {
    try {
      const qEmail = query(usersCol, where('email','==', email), orderBy('createdAt'));
      const snap = await getDocs(qEmail);
      if (!snap.empty) {
        const found = snap.docs[0];
        const data = found.data();
        // migrate to users/{uid}
        try {
          await setDoc(directRef, { ...data, migratedFromId: found.id, migratedAt: serverTimestamp() });
        } catch (e) {
          console.warn('migration setDoc failed', e);
          return found.ref; // fallback
        }
        return directRef;
      }
    } catch (e) { console.warn('email query failed', e); }
  }

  // 3) search by phone
  if (phoneNumber) {
    try {
      const qPhone = query(usersCol, where('phone','==', phoneNumber), orderBy('createdAt'));
      const snap2 = await getDocs(qPhone);
      if (!snap2.empty) {
        const found = snap2.docs[0];
        const data = found.data();
        try {
          await setDoc(directRef, { ...data, migratedFromId: found.id, migratedAt: serverTimestamp() });
        } catch (e) {
          console.warn('migration setDoc failed', e);
          return found.ref;
        }
        return directRef;
      }
    } catch (e) { console.warn('phone query failed', e); }
  }

  // 4) create minimal doc
  await setDoc(directRef, { email: email || '', phone: phoneNumber || '', balance: 0, createdAt: serverTimestamp() });
  return directRef;
}

/* Main transactional withdraw:
   - decrement users/{uid}.balance
   - arrayUnion entry into users/{uid}.withdrawHistory (createdAt uses client timestamp)
   - create withdrawRequests/{autoId} for admin
*/
async function requestWithdraw(user, amount, phone, method) {
  if (!user) throw new Error('Not signed in');

  const userDocRef = await resolveUserDocRef(user);
  const withdrawRequestsRef = collection(db, 'withdrawRequests');
  const newReqRef = doc(withdrawRequestsRef);

  try {
    await runTransaction(db, async (tx) => {
      const userSnap = await tx.get(userDocRef);
      if (!userSnap.exists()) throw new Error('User doc not found');

      const curBal = Number(userSnap.data().balance || 0);
      if (isNaN(curBal)) throw new Error('Invalid server balance');
      if (curBal < amount) throw new Error('Insufficient balance');

      const newBal = +(curBal - amount).toFixed(2);

      // update balance (serverTimestamp allowed at top level)
      tx.update(userDocRef, { balance: newBal, updatedAt: serverTimestamp() });

      // prepare withdraw history entry - use client timestamp (Date.now()) because serverTimestamp() cannot go inside arrayUnion
      const entry = {
        amount,
        phone,
        method,
        status: 'pending',
        requestId: newReqRef.id,
        createdAt: Date.now()
      };

      // append to user's withdrawHistory
      tx.update(userDocRef, { withdrawHistory: arrayUnion(entry) });

      // create admin-visible withdraw request doc (top-level serverTimestamp OK)
      tx.set(newReqRef, {
        uid: user.uid,
        amount,
        phone,
        method,
        status: 'pending',
        refunded: false,
        createdAt: serverTimestamp()
      });
    });

    return { success: true, id: newReqRef.id };
  } catch (err) {
    console.error('requestWithdraw transaction error:', err);
    return { success: false, message: err.message || 'Transaction failed' };
  }
}

/* Load withdraw history preferentially from users/{uid}.withdrawHistory array (fast),
   fallback to withdrawRequests collection if needed.
*/
async function loadWithdrawHistory(uid) {
  if (!withdrawTableBody) return;
  withdrawTableBody.innerHTML = '<tr><td colspan="5">Loading...</td></tr>';

  try {
    const userRef = doc(db, 'users', uid);
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      const data = snap.data();
      const hist = data.withdrawHistory || [];
      if (!hist.length) {
        withdrawTableBody.innerHTML = '<tr><td colspan="5" style="color:var(--muted)">No history</td></tr>';
        return;
      }
      // sort descending by createdAt (client Date.now numeric)
      hist.sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
      withdrawTableBody.innerHTML = '';
      hist.forEach(d => {
        const date = d.createdAt ? new Date(d.createdAt).toLocaleString() : '-';
        const row = `<tr><td>${date}</td><td>${d.method||'-'}</td><td>${d.phone||'-'}</td><td>৳${d.amount}</td><td>${d.status||'pending'}</td></tr>`;
        withdrawTableBody.insertAdjacentHTML('beforeend', row);
      });
      return;
    } else {
      throw new Error('User doc missing when loading history');
    }
  } catch (err) {
    console.warn('loadWithdrawHistory primary failed:', err);
    // fallback to withdrawRequests collection
    try {
      const q = query(collection(db, 'withdrawRequests'), where('uid','==', uid), orderBy('createdAt','desc'));
      const snap = await getDocs(q);
      if (snap.empty) {
        withdrawTableBody.innerHTML = '<tr><td colspan="5" style="color:var(--muted)">No history</td></tr>';
        return;
      }
      withdrawTableBody.innerHTML = '';
      snap.forEach(s => {
        const d = s.data();
        const date = d.createdAt && d.createdAt.toDate ? d.createdAt.toDate().toLocaleString() : '-';
        const row = `<tr><td>${date}</td><td>${d.method||'-'}</td><td>${d.phone||'-'}</td><td>৳${d.amount}</td><td>${d.status||'pending'}</td></tr>`;
        withdrawTableBody.insertAdjacentHTML('beforeend', row);
      });
    } catch (e2) {
      console.error('fallback withdrawRequests read failed', e2);
      withdrawTableBody.innerHTML = '<tr><td colspan="5" style="color:crimson">Could not load history</td></tr>';
    }
  }
}

/* Refund listener: when admin rejects (status='rejected') and refunded==false
   we refund and append a refund entry to withdrawHistory.
*/
function startRefundListener(uid) {
  const q = query(collection(db, 'withdrawRequests'), where('uid','==', uid), where('status','==','rejected'), where('refunded','==', false));
  onSnapshot(q, (snapshot) => {
    snapshot.docChanges().forEach(async change => {
      if (change.type === 'added' || change.type === 'modified') {
        const reqDoc = change.doc;
        const data = reqDoc.data();
        try {
          await runTransaction(db, async (tx) => {
            const uRef = doc(db, 'users', uid);
            const uSnap = await tx.get(uRef);
            if (!uSnap.exists()) throw new Error('User missing for refund');
            const cur = Number(uSnap.data().balance || 0);
            const newBal = +(cur + Number(data.amount)).toFixed(2);
            tx.update(uRef, { balance: newBal, updatedAt: serverTimestamp() });

            // append refunded history (client timestamp)
            const refundEntry = { amount: data.amount, phone: data.phone, method: data.method, status: 'refunded', requestId: reqDoc.id, createdAt: Date.now() };
            tx.update(uRef, { withdrawHistory: arrayUnion(refundEntry) });

            tx.update(reqDoc.ref, { refunded: true, refundedAt: serverTimestamp() });
          });
          console.log('Auto-refund applied for', reqDoc.id);
          showMsg('Refund applied ৳' + data.amount);
          await loadWithdrawHistory(uid);
        } catch (err) {
          console.error('Refund transaction failed', err);
        }
      }
    });
  }, err => console.error('refund listener error', err));
}

/* UI submit handler */
submitBtn?.addEventListener('click', async () => {
  const amount = parseFloat(amountInput?.value || 0);
  const phone = (phoneInput?.value || '').trim();

  if (isNaN(amount) || amount < 500) { showMsg('Minimum ৳500 required', true); return; }
  if (!validPhone(phone)) { showMsg('Invalid phone number', true); return; }

  const user = auth.currentUser;
  if (!user) { showMsg('Sign in first', true); return; }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Processing...';

  const res = await requestWithdraw(user, amount, phone, selectedMethod);
  if (res.success) {
    showMsg('Withdraw request submitted!');
    amountInput.value = '';
    phoneInput.value = '';
    await loadWithdrawHistory(user.uid);
  } else {
    showMsg('Error: ' + res.message, true);
    console.error('withdraw failed:', res);
  }

  submitBtn.disabled = false;
  submitBtn.textContent = 'Withdraw Request';
});

/* Auth hookup */
onAuthStateChanged(auth, async (user) => {
  if (user) {
    console.log('Signed in UID=', user.uid);
    try {
      const r = await resolveUserDocRef(user);
      console.log('Resolved user doc path =', r.path);
    } catch (e) {
      console.warn('resolveUserDocRef failed', e);
    }
    await loadWithdrawHistory(user.uid);
    startRefundListener(user.uid);
  } else {
    if (withdrawTableBody) withdrawTableBody.innerHTML = '<tr><td colspan="5" style="color:var(--muted)">Sign in to see history</td></tr>';
  }
});
