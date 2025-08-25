// Load header and footer from base.html
function loadBaseSection(selector, section) {
    fetch('/base.html')
        .then(response => response.text())
        .then(html => {
            // Create a temporary element to parse the HTML
            const temp = document.createElement('div');
            temp.innerHTML = html;
            const element = temp.querySelector(section);
            if (element) {
                document.querySelector(selector).innerHTML = element.outerHTML;
            }
            // Also load sidebar if present
            const sidebar = temp.querySelector('.sidebar');
            if (sidebar && !document.getElementById('sidebar')) {
                document.body.appendChild(sidebar);
            }
        });
}

// === Global Search Overlay (header magnifying glass) ===
(function(){
  let overlay, center, form, input, btn, resultsBox;
  const state = { q:'', timer:null, inflight:0, selectedIndex:-1, selectable:[] };

  function ensureOverlay() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.className = 'search-overlay';
    overlay.innerHTML = `
      <div class="search-center">
        <form class="search-bar" id="globalSearchForm" role="search">
          <input id="globalSearchInput" type="search" placeholder="Search ..." autocomplete="off" />
          <button type="submit" aria-label="Search"><i class="fa fa-magnifying-glass"></i></button>
        </form>
        <div id="globalSearchResults" class="search-results" style="display:none;"></div>
      </div>`;
    document.body.appendChild(overlay);
    center = overlay.querySelector('.search-center');
    form = overlay.querySelector('#globalSearchForm');
    input = overlay.querySelector('#globalSearchInput');
    btn = form.querySelector('button');
    resultsBox = overlay.querySelector('#globalSearchResults');

    overlay.addEventListener('click', (e)=>{ if (e.target === overlay) hideOverlay(); });
    document.addEventListener('keydown', (e)=>{ if (overlay.classList.contains('show') && e.key === 'Escape') hideOverlay(); });
    form.addEventListener('submit', (e)=>{ e.preventDefault(); handleEnterAction(); });
    input.addEventListener('input', ()=>{ debounceSearch(); });
    input.addEventListener('keydown', onKeyNav);
  }

  function showOverlay(prefill='') {
    ensureOverlay();
    overlay.classList.add('show');
    if (typeof prefill === 'string') input.value = prefill;
    setTimeout(()=> input.focus(), 10);
    // Optional blur
    document.querySelectorAll('header, main, #footer').forEach(el => el && el.classList.add('blur'));
    document.body.style.overflow = 'hidden';
    if (input.value) doSearch(input.value.trim()); else renderRecent();
  }
  function hideOverlay() {
    if (!overlay) return;
    overlay.classList.remove('show');
    document.querySelectorAll('header, main, #footer').forEach(el => el && el.classList.remove('blur'));
    document.body.style.overflow = '';
  }

  function clearResults() {
    if (!resultsBox) return;
    resultsBox.style.display = 'none';
    resultsBox.innerHTML = '';
  }

  function debounceSearch() {
    const q = input.value.trim();
    state.q = q;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(()=> doSearch(q), 250);
  }

  async function doSearch(q) {
    if (!q) { clearResults(); return; }
    ensureOverlay();
    const myTurn = ++state.inflight;
    try {
      btn.disabled = true;
      const params = new URLSearchParams({ q, limit: '12', page: '1', onlyLocal: '1' });
      const res = await fetch(`/api/shows/search?${params.toString()}`);
      const json = await res.json();
      if (myTurn !== state.inflight) return; // only render last
      const arr = Array.isArray(json.results)? json.results : [];
      renderResults(arr, q);
    } catch (_) {
      if (myTurn !== state.inflight) return;
      resultsBox.style.display = 'block';
      resultsBox.innerHTML = `<div class="result-item"><div></div><div class="title">Search failed</div><div></div></div>`;
    } finally {
      btn.disabled = false;
    }
  }

  function renderResults(items, q) {
    resultsBox.style.display = 'block';
    resultsBox.innerHTML = '';
    state.selectable = [];
    state.selectedIndex = -1;

    if (q) {
      // Suggestion row: "Search for \"q\""
      const s = document.createElement('div');
      s.className = 'result-item';
      s.dataset.type = 'suggest'; s.dataset.q = q;
      const icon = document.createElement('div'); icon.innerHTML = '<i class="fa fa-magnifying-glass"></i>';
      const body = document.createElement('div');
      const title = document.createElement('div'); title.className = 'title'; title.textContent = `Search for "${q}"`;
      const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = 'Press Enter';
      body.appendChild(title); body.appendChild(meta);
      s.appendChild(icon); s.appendChild(body); s.appendChild(document.createElement('div'));
      s.addEventListener('click', ()=> { addRecent(q); doSearch(q); });
      s.addEventListener('mouseenter', ()=> setSelectionIndex(0));
      resultsBox.appendChild(s);
      state.selectable.push(s);
    }

    if (Array.isArray(items) && items.length) {
      for (const it of items) {
        const row = document.createElement('div');
        row.className = 'result-item';
        row.dataset.type = 'show';
        if (it.id) row.dataset.id = String(it.id);
        const img = document.createElement('img');
        img.src = it.image_url || '/static/images/Anime.png';
        img.alt = it.title || '';
        const body = document.createElement('div');
        const title = document.createElement('div'); title.className = 'title'; title.textContent = it.title || 'Untitled';
        const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = it.release_year ? String(it.release_year) : '';
        body.appendChild(title); body.appendChild(meta);
        const aside = document.createElement('div');
        if (!it.id) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = 'TMDB'; aside.appendChild(b); }
        row.appendChild(img); row.appendChild(body); row.appendChild(aside);
        if (it.id) {
          row.addEventListener('click', ()=> { addRecent(title.textContent || ''); window.location.href = `/watch.html?showId=${encodeURIComponent(it.id)}`; });
        }
        row.addEventListener('mouseenter', ()=> setSelectionIndex(state.selectable.length));
        resultsBox.appendChild(row);
        state.selectable.push(row);
      }
    } else {
      const empty = document.createElement('div');
      empty.className = 'result-item';
      empty.innerHTML = '<div></div><div class="title">No results</div><div></div>';
      resultsBox.appendChild(empty);
    }
  }

  function renderRecent() {
    const recents = getRecent();
    resultsBox.style.display = 'block';
    resultsBox.innerHTML = '';
    state.selectable = [];
    state.selectedIndex = -1;
    if (!recents.length) { resultsBox.style.display = 'none'; return; }
    const label = document.createElement('div');
    label.className = 'section-label';
    label.textContent = 'Recent searches';
    resultsBox.appendChild(label);
    for (const q of recents) {
      const row = document.createElement('div');
      row.className = 'result-item';
      row.dataset.type = 'recent'; row.dataset.q = q;
      const icon = document.createElement('div'); icon.innerHTML = '<i class="fa fa-clock-rotate-left"></i>';
      const body = document.createElement('div');
      const title = document.createElement('div'); title.className = 'title'; title.textContent = q;
      const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = 'Press Enter to search again';
      body.appendChild(title); body.appendChild(meta);
      row.appendChild(icon); row.appendChild(body); row.appendChild(document.createElement('div'));
      row.addEventListener('click', ()=> { input.value = q; addRecent(q); doSearch(q); });
      row.addEventListener('mouseenter', ()=> setSelectionIndex(state.selectable.length));
      resultsBox.appendChild(row);
      state.selectable.push(row);
    }
  }

  function onKeyNav(e) {
    if (!overlay || !overlay.classList.contains('show')) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSelection(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveSelection(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); handleEnterAction(); }
  }

  function moveSelection(delta) {
    if (!state.selectable.length) return;
    const max = state.selectable.length - 1;
    let next = state.selectedIndex + delta;
    if (next < 0) next = max; else if (next > max) next = 0;
    setSelectionIndex(next);
  }

  function setSelectionIndex(idx) {
    state.selectable.forEach(el => el.classList.remove('selected'));
    state.selectedIndex = idx;
    if (idx >=0 && idx < state.selectable.length) {
      const el = state.selectable[idx];
      el.classList.add('selected');
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  function handleEnterAction() {
    // If a selectable row is highlighted, act on it; else act on current query
    if (state.selectedIndex >=0 && state.selectedIndex < state.selectable.length) {
      const el = state.selectable[state.selectedIndex];
      const type = el.dataset.type;
      if (type === 'show' && el.dataset.id) {
        addRecent(el.querySelector('.title')?.textContent || input.value.trim());
        window.location.href = `/watch.html?showId=${encodeURIComponent(el.dataset.id)}`;
        return;
      }
      if ((type === 'recent' || type === 'suggest') && el.dataset.q) {
        const q = el.dataset.q.trim();
        if (q) { addRecent(q); window.location.href = `/search.html?q=${encodeURIComponent(q)}`; }
        return;
      }
    }
    const q = input.value.trim();
    if (q) { addRecent(q); window.location.href = `/search.html?q=${encodeURIComponent(q)}`; }
  }

  function getRecent() {
    try {
      const raw = localStorage.getItem('search.recent');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  function saveRecent(arr) {
    try { localStorage.setItem('search.recent', JSON.stringify(arr.slice(0, 8))); } catch {}
  }
  function addRecent(q) {
    if (!q) return;
    const arr = getRecent().filter(x => x.toLowerCase() !== q.toLowerCase());
    arr.unshift(q);
    saveRecent(arr);
  }

  function bindHeaderButton() {
    const btn = document.querySelector('.search-btn');
    if (btn && !btn._globalSearchBound) {
      btn._globalSearchBound = true;
      btn.addEventListener('click', (e)=>{ e.preventDefault(); showOverlay(''); });
    }
  }

  // Observe DOM for header injection (some pages inject header asynchronously)
  const mo = new MutationObserver(()=> bindHeaderButton());
  if (document.body) mo.observe(document.body, { subtree: true, childList: true });
  if (document.readyState !== 'loading') bindHeaderButton();
  else document.addEventListener('DOMContentLoaded', bindHeaderButton);
})();

// Dynamic Modal System for Auth Forms
function setupAuthModals() {
    // Auto-open reset password modal if token in URL
    const params = new URLSearchParams(window.location.search);
    if (params.has('token')) {
        setTimeout(() => openModal('reset', params.get('token')), 200);
    }
    const overlay = document.getElementById('modalOverlay');
    const container = document.getElementById('modalContainer');
    let currentForm = null;

    function blurBg() {
        document.querySelectorAll('header, main, #footer').forEach(el => el.classList.add('blur'));
        document.body.style.overflow = 'hidden';
    }
    function unblurBg() {
        document.querySelectorAll('header, main, #footer').forEach(el => el.classList.remove('blur'));
        document.body.style.overflow = '';
    }
    function closeModal() {
        container.classList.add('hide');
        overlay.classList.add('hide');
        setTimeout(() => {
            container.style.display = 'none';
            overlay.style.display = 'none';
            container.innerHTML = '';
            unblurBg();
            currentForm = null;
        }, 200);
    }
    async function openModal(form) {
        if (currentForm === form) return;
        currentForm = form;
        let file = '';
        if (form === 'login') file = '/login.html';
        if (form === 'register') file = '/register.html';
        if (form === 'forgot') file = '/forgot_password.html';
        if (!file) return;
        // Hide any existing
        container.classList.add('hide');
        overlay.classList.add('hide');
        setTimeout(async () => {
            // Load form content
            const res = await fetch(file);
            container.innerHTML = await res.text();
            // Show
            overlay.style.display = 'block';
            container.style.display = 'block';
            setTimeout(() => {
                overlay.classList.remove('hide');
                container.classList.remove('hide');
            }, 10);
            blurBg();
            bindModalEvents();
        }, 200);
    }
    window.openModal = openModal;
    function bindModalEvents() {
        // --- Auth form AJAX logic ---
        const registerForm = container.querySelector('#registerForm');
        const loginForm = container.querySelector('#loginForm');
        function showMessage(form, msg, isError) {
            let msgDiv = form.querySelector('.form-msg');
            if (!msgDiv) {
                msgDiv = document.createElement('div');
                msgDiv.className = 'form-msg';
                msgDiv.style.margin = '0.8em 0 0.5em 0';
                msgDiv.style.fontSize = '1em';
                msgDiv.style.textAlign = 'center';
                form.insertBefore(msgDiv, form.firstChild);
            }
            msgDiv.textContent = msg;
            msgDiv.style.color = isError ? '#ff5252' : '#4caf50';
        }
        if (registerForm) {
            registerForm.addEventListener('submit', async function(e) {
                e.preventDefault();
                const username = registerForm.username.value.trim();
                const email = registerForm.email.value.trim();
                const password = registerForm.password.value;
                // Username: only letters, numbers, underscores
                if (!/^\w+$/.test(username)) {
                    showMessage(registerForm, 'Username can only contain letters, numbers, and underscores.', true);
                    return;
                }
                // Password: at least 6 chars
                if (password.length < 6) {
                    showMessage(registerForm, 'Password must be at least 6 characters.', true);
                    return;
                }
                showMessage(registerForm, 'Registering...', false);
                try {
                    const res = await fetch('/api/register', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ username, email, password })
                    });
                    const data = await res.json();
                    if (data.success) {
                        showMessage(registerForm, 'Registration successful! You can now log in.', false);
                        setTimeout(() => {
                            container.querySelector('#toLogin')?.click();
                        }, 800);
                    } else {
                        showMessage(registerForm, data.error || 'Registration failed.', true);
                    }
                } catch (err) {
                    showMessage(registerForm, 'Server error.', true);
                }
            });
        }
        if (loginForm) {
            loginForm.addEventListener('submit', async function(e) {
                e.preventDefault();
                const identifier = loginForm.identifier.value.trim();
                const password = loginForm.password.value;
                showMessage(loginForm, 'Signing in...', false);
                try {
                    const res = await fetch('/api/login', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ identifier, password }),
                        credentials: 'include'
                    });
                    const data = await res.json();
                    if (data.success) {
                        showMessage(loginForm, 'Login successful! Redirecting...', false);
                        setTimeout(() => {
                            window.location.reload();
                        }, 800);
                    } else {
                        // If not verified
                        if (data.error && data.error.toLowerCase().includes('verify')) {
                            showMessage(loginForm, 'Please verify your email before logging in. Check your inbox.', true);
                        } else {
                            showMessage(loginForm, data.error || 'Login failed.', true);
                        }
                    }
                } catch (err) {
                    showMessage(loginForm, 'Server error.', true);
                }
            });
        }
        // Forgot Password AJAX
        const forgotForm = container.querySelector('#forgotForm');
        if (forgotForm) {
            forgotForm.addEventListener('submit', async function(e) {
                e.preventDefault();
                const email = forgotForm.email.value.trim();
                const msgDiv = forgotForm.querySelector('#forgotPasswordMessage');
                if (msgDiv) msgDiv.textContent = 'Sending reset email...';
                try {
                    const res = await fetch('/api/forgot-password', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ email })
                    });
                    const data = await res.json();
                    if (msgDiv) {
                        if (data.success) {
                            msgDiv.textContent = 'Check your email for a reset link.';
                        } else {
                            msgDiv.textContent = data.error || 'Error.';
                        }
                    }
                } catch (err) {
                    if (msgDiv) msgDiv.textContent = 'Server error.';
                }
            });
        }
        // Reset Password AJAX
        const resetForm = container.querySelector('#resetPasswordForm');
        if (resetForm) {
            const msgDiv = resetForm.querySelector('#resetPasswordMsg');
            let token = null;
            // Try to get token from URL (if modal opened directly from ?token=...)
            const params = new URLSearchParams(window.location.search);
            if (params.has('token')) token = params.get('token');
            resetForm.onsubmit = async function(e) {
                e.preventDefault();
                msgDiv.textContent = '';
                const password = resetForm.password.value;
                const confirm = resetForm.confirm.value;
                if (password.length < 6) {
                    msgDiv.textContent = 'Password must be at least 6 characters.';
                    msgDiv.style.color = '#ff5252';
                    return;
                }
                if (password !== confirm) {
                    msgDiv.textContent = 'Passwords do not match.';
                    msgDiv.style.color = '#ff5252';
                    return;
                }
                msgDiv.textContent = 'Resetting password...';
                msgDiv.style.color = '#ffd54f';
                try {
                    const res = await fetch('/api/reset-password', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ token, password })
                    });
                    const data = await res.json();
                    if (data.success) {
                        msgDiv.textContent = 'Password reset successful! You can close this page now.';
                        msgDiv.style.color = '#4caf50';
                        Array.from(resetForm.elements).forEach(el => el.disabled = true);
                    } else {
                        msgDiv.textContent = data.error || 'Reset failed.';
                        msgDiv.style.color = '#ff5252';
                    }
                } catch (err) {
                    msgDiv.textContent = 'Server error.';
                    msgDiv.style.color = '#ff5252';
                }
            };
        }

        // Close modal on overlay click
        overlay.onclick = closeModal;
        // Close modal on Escape
        document.onkeydown = (e) => {
            if (e.key === 'Escape') closeModal();
        };
        // Add close button if not present
        if (!container.querySelector('.modal-close')) {
            const closeBtn = document.createElement('button');
            closeBtn.className = 'modal-close';
            closeBtn.innerHTML = '&times;';
            closeBtn.setAttribute('aria-label', 'Close modal');
            closeBtn.onclick = closeModal;
            container.prepend(closeBtn);
        } else {
            container.querySelector('.modal-close').onclick = closeModal;
        }
        // Navigation links
        const toRegister = container.querySelector('#toRegister');
        const toLogin = container.querySelector('#toLogin, #toLoginFromForgot');
        const toForgot = container.querySelector('#toForgot');
        if (toRegister) toRegister.onclick = (e) => { e.preventDefault(); openModal('register'); };
        if (toLogin) toLogin.onclick = (e) => { e.preventDefault(); openModal('login'); };
        if (toForgot) toForgot.onclick = (e) => { e.preventDefault(); openModal('forgot'); };
        const toLoginFromReset = container.querySelector('#toLoginFromReset');
        if (toLoginFromReset) toLoginFromReset.onclick = (e) => { e.preventDefault(); openModal('login'); };

        // Autofocus first input
        const firstInput = container.querySelector('input, select, textarea');
        if (firstInput) setTimeout(() => firstInput.focus(), 100);
    }
    // Public triggers
    document.getElementById('signInBtn')?.addEventListener('click', () => openModal('login'));
    document.getElementById('sidebarSignInBtn')?.addEventListener('click', () => openModal('login'));
}



    // --- Auth form AJAX logic ---
    const registerForm = document.getElementById('registerForm');
    const loginForm = document.getElementById('loginForm');
    function showMessage(form, msg, isError) {
        let msgDiv = form.querySelector('.form-msg');
        if (!msgDiv) {
            msgDiv = document.createElement('div');
            msgDiv.className = 'form-msg';
            msgDiv.style.margin = '0.8em 0 0.5em 0';
            msgDiv.style.fontSize = '1em';
            msgDiv.style.textAlign = 'center';
            form.insertBefore(msgDiv, form.firstChild);
        }
        msgDiv.textContent = msg;
        msgDiv.style.color = isError ? '#ff5252' : '#4caf50';
    }
    if (registerForm) {
        registerForm.addEventListener('submit', async function(e) {
            e.preventDefault();
            const username = registerForm.username.value.trim();
            const email = registerForm.email.value.trim();
            const password = registerForm.password.value;
            showMessage(registerForm, 'Registering...', false);
            try {
                const res = await fetch('/api/register', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, email, password })
                });
                const data = await res.json();
                if (data.success) {
                    showMessage(registerForm, 'Registration successful! You can now log in.', false);
                    setTimeout(() => {
                        document.getElementById('showLoginFromRegister').click();
                    }, 800);
                } else {
                    showMessage(registerForm, data.error || 'Registration failed.', true);
                }
            } catch (err) {
                showMessage(registerForm, 'Server error.', true);
            }
        });
    }
    if (loginForm) {
        loginForm.addEventListener('submit', async function(e) {
            e.preventDefault();
            const identifier = loginForm.identifier.value.trim();
            const password = loginForm.password.value;
            showMessage(loginForm, 'Signing in...', false);
            try {
                const res = await fetch('/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ identifier, password }),
                    credentials: 'include'
                });
                const data = await res.json();
                if (data.success) {
                    showMessage(loginForm, 'Login successful! Redirecting...', false);
                    setTimeout(() => {
                        window.location.reload();
                    }, 800);
                } else {
                    showMessage(loginForm, data.error || 'Login failed.', true);
                }
            } catch (err) {
                showMessage(loginForm, 'Server error.', true);
            }
        });
    }
    // Forgot Password Inline Logic
const forgotPasswordLink = document.getElementById('forgotPasswordLink');
const forgotPasswordForm = document.getElementById('forgotPasswordForm');
const backToLoginFromForgot = document.getElementById('backToLoginFromForgot');
const forgotPasswordMessage = document.getElementById('forgotPasswordMessage');

if (forgotPasswordLink && forgotPasswordForm && loginForm) {
    forgotPasswordLink.onclick = (e) => {
        e.preventDefault();
        loginForm.style.display = 'none';
        forgotPasswordForm.style.display = 'block';
    };
}
if (backToLoginFromForgot && loginForm && forgotPasswordForm) {
    backToLoginFromForgot.onclick = (e) => {
        e.preventDefault();
        loginForm.style.display = 'block';
        forgotPasswordForm.style.display = 'none';
        forgotPasswordMessage.textContent = '';
    };
}
if (forgotPasswordForm) {
    forgotPasswordForm.onsubmit = async function(e) {
        e.preventDefault();
        forgotPasswordMessage.textContent = 'Sending reset email...';
        try {
            const res = await fetch('/api/forgot-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: forgotPasswordForm.email.value })
            });
            const data = await res.json();
            if (data.success) {
                forgotPasswordMessage.textContent = 'Check your email for a reset link.';
            } else {
                forgotPasswordMessage.textContent = data.error || 'Error.';
            }
        } catch (err) {
            forgotPasswordMessage.textContent = 'Server error.';
        }
    };
}

// Reset Password by Token in URL
const resetSection = document.getElementById('resetPasswordSection');
const resetForm = document.getElementById('resetPasswordForm');
const resetMessage = document.getElementById('resetPasswordMessage');
const urlParams = new URLSearchParams(window.location.search);
const resetToken = urlParams.get('token');
if (resetToken && resetSection && resetForm) {
    resetSection.style.display = 'block';
    resetForm.onsubmit = async function(e) {
        e.preventDefault();
        resetMessage.textContent = 'Resetting password...';
        try {
            const res = await fetch('/api/reset-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: resetToken, password: resetForm.password.value })
            });
            const data = await res.json();
            if (data.success) {
                resetMessage.textContent = 'Password reset! You can now log in.';
            } else {
                resetMessage.textContent = data.error || 'Error.';
            }
        } catch (err) {
            resetMessage.textContent = 'Server error.';
        }
    };
}

// Resend Verification Modal Logic
const resendVerificationLink = document.getElementById('resendVerificationLink');
const resendVerificationModal = document.getElementById('resendVerificationModal');
const closeResendVerificationModal = document.getElementById('closeResendVerificationModal');
const resendVerificationForm = document.getElementById('resendVerificationForm');
const resendVerificationMessage = document.getElementById('resendVerificationMessage');
if (resendVerificationLink && resendVerificationModal && closeResendVerificationModal) {
    resendVerificationLink.onclick = (e) => { e.preventDefault(); resendVerificationModal.style.display = 'block'; };
    closeResendVerificationModal.onclick = () => { resendVerificationModal.style.display = 'none'; resendVerificationMessage.textContent = ''; };
}
if (resendVerificationForm) {
    resendVerificationForm.onsubmit = async function(e) {
        e.preventDefault();
        resendVerificationMessage.textContent = 'Resending...';
        try {
            const res = await fetch('/api/resend-verification', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: resendVerificationForm.email.value })
            });
            const data = await res.json();
            if (data.success) {
                resendVerificationMessage.textContent = 'Verification email resent!';
            } else {
                resendVerificationMessage.textContent = data.error || 'Error.';
            }
        } catch (err) {
            resendVerificationMessage.textContent = 'Server error.';
        }
    };
}
// --- End auth AJAX logic ---

    const registerModal = document.getElementById('registerModal');
    const loginModal = document.getElementById('loginModal');
    const registerOverlay = document.getElementById('registerOverlay');
    const closeRegisterBtn = document.getElementById('closeRegisterModal');
    const closeLoginBtn = document.getElementById('closeLoginModal');
    const signInBtn = document.getElementById('signInBtn');
    const sidebarSignInBtn = document.getElementById('sidebarSignInBtn');
    const showLoginFromRegister = document.getElementById('showLoginFromRegister');
    const showRegisterFromLogin = document.getElementById('showRegisterFromLogin');

    function blurBg() {
        document.querySelectorAll('header, main, #footer').forEach(el => {
            el && el.classList.add('blur');
        });
        document.body.style.overflow = 'hidden';
    }
    function unblurBg() {
        document.querySelectorAll('header, main, #footer').forEach(el => {
            el && el.classList.remove('blur');
        });
        document.body.style.overflow = '';
    }
    function openRegisterModal(e) {
        if (e) e.preventDefault();
        if (typeof openModal === 'function') {
            openModal('register');
        } else if (typeof setupAuthModals === 'function') {
            setupAuthModals();
            setTimeout(() => openModal('register'), 50);
        }
    }
    function openLoginModal(e) {
        if (e) e.preventDefault();
        if (typeof openModal === 'function') {
            openModal('login');
        } else if (typeof setupAuthModals === 'function') {
            setupAuthModals();
            setTimeout(() => openModal('login'), 50);
        }
    }
    function closeModals() {
        registerModal.classList.remove('show');
        loginModal.classList.remove('show');
        setTimeout(() => {
            registerModal.style.display = 'none';
            loginModal.style.display = 'none';
            registerOverlay.style.display = 'none';
        }, 300);
        unblurBg();
    }
    // (Old modal logic removed; replaced by new setupAuthModals)


function setupSidebar() {
    // Wait for sidebar to be loaded
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;
    // Add overlay
    let overlay = document.getElementById('sidebar-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'sidebar-overlay';
        document.body.appendChild(overlay);
    }
    function openSidebar() {
        sidebar.classList.add('open');
        overlay.style.display = 'block';
        // Blur background
        document.querySelectorAll('#header, main, #footer').forEach(el => {
            el && el.classList.add('blur');
        });
        // Avoid horizontal scroll when sidebar/flyouts are open on small screens
        document.body.style.overflowX = 'hidden';
        // Hide dark mode toggle button when sidebar is open
        const darkModeToggle = document.getElementById('darkModeToggle');
        if (darkModeToggle) darkModeToggle.style.display = 'none';
    }
    function closeSidebar() {
        sidebar.classList.remove('open');
        overlay.style.display = 'none';
        // Remove blur
        document.querySelectorAll('#header, main, #footer').forEach(el => {
            el && el.classList.remove('blur');
        });
        // Restore scroll behavior
        document.body.style.overflowX = '';
        // Show dark mode toggle button when sidebar is closed
        const darkModeToggle = document.getElementById('darkModeToggle');
        if (darkModeToggle) darkModeToggle.style.display = '';
    }
    // Hamburger click
    document.addEventListener('click', function(e) {
        if (e.target.closest('.hamburger')) {
            openSidebar();
        }
        if (e.target === overlay) {
            closeSidebar();
        }
        // Close sidebar for normal nav links, but NOT for the Genres button or links explicitly marked to keep sidebar
        const sidebarLink = e.target.closest('#sidebar a');
        if (sidebarLink) {
            const isGenresBtn = sidebarLink.id === 'sidebarGenreBtn';
            const keep = sidebarLink.hasAttribute('data-keep-sidebar') || sidebarLink.classList.contains('no-close');
            if (!isGenresBtn && !keep) closeSidebar();
        }
        if (e.target.closest('.sidebar-close-btn')) {
            closeSidebar();
        }
    });
    // Also bind directly in case event delegation fails
    const hamburger = document.querySelector('.hamburger');
    if (hamburger && !hamburger._sidebarBound) {
        hamburger._sidebarBound = true;
        hamburger.addEventListener('click', function(e){ e.preventDefault(); openSidebar(); });
    }
    // ESC key closes sidebar
    document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') {
            closeSidebar();
        }
    });

    // --- Genres flyout (integrated) ---
    const genreBtn = document.getElementById('sidebarGenreBtn');
    if (genreBtn && !genreBtn._flyoutInit) {
        genreBtn._flyoutInit = true;
        let flyout = document.getElementById('sidebarGenresFlyout');
        if (!flyout) {
            flyout = document.createElement('div');
            flyout.id = 'sidebarGenresFlyout';
            flyout.className = 'sidebar-flyout hidden';
            flyout.innerHTML = `
              <div class="sidebar-flyout-inner">
                <div class="sidebar-flyout-header">
                  <span>Genres</span>
                  <button class="flyout-close" aria-label="Close">&times;</button>
                </div>
                <div class="genre-grid" id="genreFlyoutGrid"></div>
              </div>`;
            sidebar.parentNode.insertBefore(flyout, sidebar.nextSibling);
        }
        const grid = flyout.querySelector('#genreFlyoutGrid');
        const closeBtn = flyout.querySelector('.flyout-close');
        let loaded = false;
        let open = false;
        async function loadGenres() {
            if (loaded) return;
            try {
                const res = await fetch('/api/genres', { credentials: 'include' });
                const items = await res.json();
                grid.innerHTML = '';
                // Optional client-side curation whitelist (backend already curated, this is defensive)
                const allow = new Set(['animation','action','adventure','comedy','drama','fantasy','family','kids','scifi','sci-fi','mystery','crime','superhero']);
                (items || []).filter(g => allow.size ? allow.has(g.slug) : true).forEach(g => {
                    const a = document.createElement('a');
                    a.className = 'genre-link';
                    a.href = `/genre/${g.slug}`;
                    a.setAttribute('data-keep-sidebar',''); // prevent sidebar close on click
                    a.textContent = g.name;
                    grid.appendChild(a);
                });
                loaded = true;
            } catch (e) {
                grid.innerHTML = '<div class="genre-empty">Failed to load genres.</div>';
            }
        }
        function positionFlyout() {
            const sbRect = sidebar.getBoundingClientRect();
            const btnRect = genreBtn.getBoundingClientRect();
            const margin = 8;
            // Place directly UNDER the Genre button, aligned with sidebar left, and fit sidebar width
            const top = btnRect.bottom + window.scrollY + margin;
            const left = sbRect.left + window.scrollX + margin;
            // Narrowest practical width on mobile: cap at 220px (down to 200px if sidebar is tighter)
            const width = Math.min(220, Math.max(200, sbRect.width - margin * 2));
            flyout.style.top = top + 'px';
            flyout.style.left = left + 'px';
            flyout.style.width = width + 'px';
            flyout.style.maxWidth = width + 'px';
            // Max height within viewport (taller for more items)
            flyout.style.maxHeight = Math.max(280, Math.min(0.8 * window.innerHeight, window.innerHeight - (btnRect.bottom + margin) - 12)) + 'px';
        }
        function openFlyout() {
            if (open) return;
            flyout.classList.remove('hidden');
            flyout.classList.add('show');
            open = true;
            loadGenres();
            setTimeout(() => {
                document.addEventListener('mousedown', outsideHandler);
                window.addEventListener('resize', positionFlyout);
                window.addEventListener('scroll', closeFlyout, true);
            }, 0);
            positionFlyout();
        }
        function closeFlyout() {
            if (!open) return;
            flyout.classList.remove('show');
            flyout.classList.add('hidden');
            open = false;
            document.removeEventListener('mousedown', outsideHandler);
            window.removeEventListener('resize', positionFlyout);
            window.removeEventListener('scroll', closeFlyout, true);
        }
        function outsideHandler(e) {
            if (!flyout.contains(e.target) && !genreBtn.contains(e.target)) {
                closeFlyout();
            }
        }
        genreBtn.addEventListener('click', function(e) {
            e.preventDefault();
            if (open) closeFlyout(); else openFlyout();
        });
        closeBtn.addEventListener('click', function(e) {
            e.preventDefault();
            closeFlyout();
        });
    }
}

function openDashboardModal() {
    console.log('[Dashboard Modal Debug] openDashboardModal called');
    let overlay = document.getElementById('modalOverlay');
    let container = document.getElementById('modalContainer');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'modalOverlay';
        overlay.className = 'modal-overlay';
        document.body.appendChild(overlay);
    }
    if (!container) {
        container = document.createElement('div');
        container.id = 'modalContainer';
        container.className = 'modal-container';
        document.body.appendChild(container);
    }
    overlay.style.display = 'block';
    container.style.display = 'block';
    overlay.classList.remove('hide');
    container.classList.remove('hide');
    // Blur background
    document.querySelectorAll('header, main, #footer').forEach(el => el.classList.add('blur'));
    document.body.style.overflow = 'hidden';
    // Load dashboard.html
    // Set hash to #dashboard/profile if not already a dashboard hash
    if (!/^#dashboard(\/\w+)?$/.test(window.location.hash)) {
        window.location.hash = 'dashboard/profile';
    }
    fetch('/dashboard.html').then(res => res.text()).then(html => {
        container.innerHTML = html;
        // Animate dashboard modal open
        container.classList.add('dashboard-modal-animate');
        container.addEventListener('animationend', function handler() {
            container.classList.remove('dashboard-modal-animate');
            container.removeEventListener('animationend', handler);
        });
        // Attach close event
        const closeBtn = container.querySelector('.dashboard-close');
        if (closeBtn) closeBtn.addEventListener('click', closeDashboardModal);
        overlay.onclick = closeDashboardModal;
        // Dashboard menu hash-based navigation
        const menuItems = container.querySelectorAll('.dashboard-list li');
        const contentArea = container.querySelector('.dashboard-section-content');
        function setActive(section) {
            menuItems.forEach(li => {
                if (li.getAttribute('data-section') === section) {
                    li.classList.add('active');
                } else {
                    li.classList.remove('active');
                }
            });
        }
        function loadSection(section) {
            setActive(section);
            // Placeholder: Replace with AJAX/API fetch for each section
            let html = '';
            if (section === 'profile') html = `
      <h2 class="dashboard-section-title">Profile Settings</h2>
      <div class="dashboard-card">
        <form id="profileForm" class="dashboard-profile-form" autocomplete="on" style="max-width:400px;padding-top:0.5em;margin:0 auto;">
          <div style="display:flex;align-items:center;gap:1.2em;margin-bottom:1.2em;justify-content:center;">
            <img id="profileAvatarPreview" src="/static/images/default-avatar.png" alt="Avatar" style="width:72px;height:72px;border-radius:50%;object-fit:cover;border:2.5px solid #ffd54f;">
            <div style="min-width:0;">
              <button type="button" id="changeAvatarBtn" class="btn" style="margin-bottom:0.35em;">Change Avatar</button>
              <div style="font-size:0.85em;color:var(--muted-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">JPG/PNG only from preset avatars</div>
            </div>
          </div>
          <div style="margin-bottom:1.1em;">
            <label for="profileUsername">Username</label>
            <input type="text" id="profileUsername" name="username" required style="width:100%;padding:0.5em;margin-top:0.3em;border-radius:6px;border:1.5px solid var(--input-border);background:var(--input-bg);color:var(--text-color);">
          </div>
          <div style="margin-bottom:1.1em;">
            <label for="profileEmail">Email</label>
            <input type="email" id="profileEmail" name="email" readonly style="width:100%;padding:0.5em;margin-top:0.3em;border-radius:6px;border:1.5px solid var(--input-border);background:var(--input-bg);color:var(--muted-text);opacity:0.7;">
          </div>
          <div class="profile-btn-group" style="display:flex;flex-direction:column;gap:0.6em;margin-top:0.6em;">
            <button type="submit" class="btn btn-accent btn-full" style="font-weight:bold;padding:0.8em 1.2em;border-radius:8px;font-size:1.05em;">Save Changes</button>
            <button type="button" id="dashboardLogoutBtn" class="btn-text" style="font-weight:600;">Log Out</button>
          </div>
          <div id="profileFormMsg" style="margin-top:0.8em;font-size:1em;"></div>
        </form>
      </div>
      <script>
        // This script block is inert; real logic is attached in JS below
      </script>
            `;
            else if (section === 'watching') html = '<h2 class="dashboard-section-title">Continue Watching</h2><div id="cwMount"></div>';
            else if (section === 'watchlist') html = '<h2 class="dashboard-section-title">Your Watchlist</h2><div id="wlMount"></div>';
            else if (section === 'settings') html = '<h2>Settings</h2><p>Account and app settings.</p>';
            else if (section === 'billing') html = '<h2 class="dashboard-section-title">Billing</h2><div id="billingMount" class="dashboard-card"><div style="padding:16px;text-align:center;opacity:.8;">Loading billing…</div></div>';
            else html = '<h2>Welcome</h2><p>Select a section from the menu.</p>';
            if (contentArea) {
                contentArea.innerHTML = html;
                setTimeout(() => contentArea.classList.add('active'), 10);
                if (section === 'watching') {
                  const mount = contentArea.querySelector('#cwMount') || contentArea;
                  // Load real continue watching immediately
                  try { window.requestAnimationFrame(() => { try { loadContinueSection(mount); } catch(_) { loadContinueSection(); } }); } catch(_) { loadContinueSection(mount); }
                }
                if (section === 'watchlist') {
                  const mount = contentArea.querySelector('#wlMount') || contentArea;
                  try { window.requestAnimationFrame(() => { try { loadWatchlistSection(mount); } catch(_) { loadWatchlistSection(); } }); } catch(_) { loadWatchlistSection(mount); }
                }
                if (section === 'billing') {
                  const mount = contentArea.querySelector('#billingMount') || contentArea;
                  try { window.requestAnimationFrame(() => { try { loadBillingSection(mount); } catch(_) { loadBillingSection(); } }); } catch(_) { loadBillingSection(mount); }
                }
                // Attach profile form logic if present
                if (section === 'profile') {
                  const dashboardLogoutBtn = contentArea.querySelector('#dashboardLogoutBtn');
                  if (dashboardLogoutBtn) {
                    dashboardLogoutBtn.addEventListener('click', async function() {
                      dashboardLogoutBtn.disabled = true;
                      dashboardLogoutBtn.textContent = 'Logging out...';
                      try {
                        const res = await fetch('/api/logout', { method: 'POST', credentials: 'include' });
                        const data = await res.json();
                        if (data.success) {
                          window.location.reload();
                        } else {
                          dashboardLogoutBtn.textContent = 'Log Out';
                          dashboardLogoutBtn.disabled = false;
                          alert('Logout failed.');
                        }
                      } catch {
                        dashboardLogoutBtn.textContent = 'Log Out';
                        dashboardLogoutBtn.disabled = false;
                        alert('Logout failed (server error).');
                      }
                    });
                  }
                  const profileForm = contentArea.querySelector('#profileForm');
                  const avatarImg = contentArea.querySelector('#profileAvatarPreview');
                  const changeAvatarBtn = contentArea.querySelector('#changeAvatarBtn');
                  const usernameInput = contentArea.querySelector('#profileUsername');
                  const emailInput = contentArea.querySelector('#profileEmail');
                  const msgDiv = contentArea.querySelector('#profileFormMsg');
                  // Avatar picker modal: create once globally if not already
                  if (!window._avatarPickerModal) {
                    window._avatarPickerModal = document.createElement('div');
                    window._avatarPickerModal.id = 'avatarPickerModal';
                    window._avatarPickerModal.style.display = 'none';
                    window._avatarPickerModal.style.position = 'fixed';
                    window._avatarPickerModal.style.top = '0';
                    window._avatarPickerModal.style.left = '0';
                    window._avatarPickerModal.style.width = '100vw';
                    window._avatarPickerModal.style.height = '100vh';
                    window._avatarPickerModal.style.background = 'rgba(30,30,40,0.82)';
                    window._avatarPickerModal.style.backdropFilter = 'blur(4px)';
                    window._avatarPickerModal.style.zIndex = '3000';
                    // window._avatarPickerModal.style.display = 'flex';
                    window._avatarPickerModal.style.alignItems = 'center';
                    window._avatarPickerModal.style.justifyContent = 'center';
                    window._avatarPickerModal.innerHTML = `
                       <div style="background:var(--cards);border-radius:20px;max-width:480px;width:99vw;height:260px;padding:2em 1.4em 1.4em 1.4em;box-shadow:0 8px 32px rgba(0,0,0,0.18);margin:auto;">
                          <div style="text-align:center;font-size:1.15em;font-weight:bold;margin-bottom:0.7em;color:var(--text-color);">Choose Avatar</div>
                          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:0.7em 0.7em;justify-items:center;margin-bottom:1.2em;max-height:180px;overflow-y:auto;" id="avatarGrid"></div>
                          <div style="display:flex;gap:0.7em;justify-content:center;margin-top:0.5em;">
                            <button id="confirmAvatarPicker" class="btn-accent" style="padding:0.45em 1.7em;border-radius:8px;font-size:1em;font-weight:bold;">Confirm</button>
                            <button id="closeAvatarPicker" class="btn-outline" style="padding:0.45em 1.7em;border-radius:8px;font-size:1em;">Close</button>
                          </div>
                        </div>
                     `;
                    document.body.appendChild(window._avatarPickerModal);
                    // Attach event listeners ONCE
                    window._avatarPickerModal.selectedAvatar = null;
                    window._avatarPickerModal.onPick = null;
                    var avatarGrid = window._avatarPickerModal.querySelector('#avatarGrid');
                    var confirmAvatarPicker = window._avatarPickerModal.querySelector('#confirmAvatarPicker');
                    var closeAvatarPicker = window._avatarPickerModal.querySelector('#closeAvatarPicker');
                    confirmAvatarPicker.addEventListener('click', function() {
                      if (window._avatarPickerModal.onPick && window._avatarPickerModal.selectedAvatar) {
                        window._avatarPickerModal.onPick(window._avatarPickerModal.selectedAvatar);
                        window._avatarPickerModal.style.display = 'none';
                      }
                    });
                    closeAvatarPicker.addEventListener('click', function() {
                      window._avatarPickerModal.style.display = 'none';
                    });
                  }
                  var avatarPickerModal = window._avatarPickerModal;
                  var avatarGrid = avatarPickerModal.querySelector('#avatarGrid');
                  var confirmAvatarPicker = avatarPickerModal.querySelector('#confirmAvatarPicker');
                  // List of avatars (should match server-side list)
                  const avatarList = [
                    'Aang-pfp.jpg',
                    'Katara-pfp.jpg',
                    'Sokka-pfp.jpg',
                    'Toph-pfp.jpg',
                    'Uncle-iroh-pfp.jpg',
                    'Zuko-pfp.jpg'
                  ];
                  let selectedAvatar = null;
                  // Avatar picker open logic
                  if (changeAvatarBtn) changeAvatarBtn.addEventListener('click', function() {
                    // Fill avatar picker grid and highlight current
                    avatarGrid.innerHTML = '';
                    avatarPickerModal.selectedAvatar = selectedAvatar;
                    avatarList.forEach(av => {
                      const img = document.createElement('img');
                      img.src = '/static/images/pfp/' + av;
                      img.alt = av;
                      img.style.width = '66px';
                      img.style.height = '66px';
                      img.style.borderRadius = '50%';
                      img.style.objectFit = 'cover';
                      img.style.cursor = 'pointer';
                      img.style.border = av === selectedAvatar ? '3px solid #ffd54f' : '2px solid #333';
                      img.style.background = '#23232b';
                      img.style.transition = 'transform 0.18s, border 0.18s';
                      if (av === selectedAvatar) img.style.transform = 'scale(1.09)';
                      img.addEventListener('click', function() {
                        avatarPickerModal.selectedAvatar = av;
                        Array.from(avatarGrid.children).forEach(child => {
                          child.style.border = '2px solid #333';
                          child.style.transform = '';
                        });
                        img.style.border = '3px solid #ffd54f';
                        img.style.transform = 'scale(1.09)';
                      });
                      avatarGrid.appendChild(img);
                    });
                    avatarPickerModal.onPick = function(av) {
                      selectedAvatar = av;
                      avatarImg.src = '/static/images/pfp/' + av;
                    };
                    avatarPickerModal.style.display = 'flex';
                  });
                  // Ensure modal never opens unless button is clicked
                  // Fetch user info
                  fetch('/api/me', { credentials: 'include' })
                    .then(res => res.json())
                    .then(data => {
                      if (data && data.loggedIn) {
                        usernameInput.value = data.username || '';
                        emailInput.value = data.email || '';
                        if (data.profile_image_url) avatarImg.src = '/static/images/pfp/' + data.profile_image_url;
                      } else {
                        msgDiv.textContent = 'Not logged in.';
                        msgDiv.style.color = '#ff5252';
                        profileForm.querySelectorAll('input,button').forEach(el => el.disabled = true);
                      }
                    });
                  // Save button logic
                  profileForm.addEventListener('submit', async function(e) {
                    e.preventDefault();
                    msgDiv.textContent = 'Saving...';
                    msgDiv.style.color = '#ffd54f';
                    const username = usernameInput.value.trim();
                    const avatarFilename = selectedAvatar || (avatarImg.src.split('/').pop() || '');
                    try {
                      const res = await fetch('/api/me', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        credentials: 'include',
                        body: JSON.stringify({ username, profile_image_url: avatarFilename })
                      });
                      const data = await res.json();
                      if (data.success) {
                        msgDiv.textContent = 'Profile updated!';
                        msgDiv.style.color = '#4caf50';
                        // Update nav avatars
                        updateAuthUI && updateAuthUI();
                      } else {
                        msgDiv.textContent = data.error || 'Update failed.';
                        msgDiv.style.color = '#ff5252';
                      }
                    } catch (err) {
                      msgDiv.textContent = 'Server error.';
                      msgDiv.style.color = '#ff5252';
                    }
                  });
                }
            }
        }
        menuItems.forEach(li => {
            li.addEventListener('click', function() {
                const section = li.getAttribute('data-section');
                window.location.hash = 'dashboard/' + section;
            });
        });
        // Handle hash navigation
        function handleHash() {
            const match = window.location.hash.match(/^#dashboard\/(\w+)/);
            const section = match ? match[1] : 'profile';
            // Fade out content before loading new section
            if (contentArea) contentArea.classList.remove('active');
            setTimeout(() => loadSection(section), 120);
        }
        window.addEventListener('hashchange', handleHash);
        handleHash(); // Initial load
    });
    function closeDashboardModal() {
        container.classList.add('hide');
        overlay.classList.add('hide');
        setTimeout(() => {
            container.style.display = 'none';
            overlay.style.display = 'none';
            container.innerHTML = '';
            document.querySelectorAll('header, main, #footer').forEach(el => el.classList.remove('blur'));
            document.body.style.overflow = '';
            // Remove #dashboard or #dashboard/section from hash
            if (/^#dashboard(\/\w+)?$/.test(window.location.hash)) {
                history.replaceState(null, '', window.location.pathname + window.location.search);
            }
        }, 200);
    }
}

window.openDashboardModal = openDashboardModal;

function updateAuthUI() {
  fetch('/api/me', { credentials: 'include' })
    .then(res => res.json())
    .then(data => {
      console.log('[updateAuthUI] /api/me response:', data);
      const headerProfileBtn = document.getElementById('headerProfileBtn');
      const signInBtn = document.getElementById('signInBtn');
      // Patreon CTA: appears only when logged in but not ad-free
      (function managePatreonCTA() {
        const existingBtn = document.getElementById('patreonCtaBtn');
        const existingItem = document.getElementById('patreonCtaItem');
        const ul = document.querySelector('#sidebar ul');
        const communityLink = document.querySelector('#sidebar ul a[href^="https://discord.gg/"]');
        const communityItem = communityLink ? communityLink.closest('li') : null;
        // Show when: not logged in (will prompt login) OR logged in but not ad-free (go to Patreon)
        if ((data && !data.loggedIn) || (data && data.loggedIn && !data.ad_free)) {
          let li = existingItem;
          let btn = existingBtn;
          if (!li) {
            li = document.createElement('li');
            li.id = 'patreonCtaItem';
          }
          if (!btn) {
            btn = document.createElement('a');
            btn.id = 'patreonCtaBtn';
            btn.href = '/api/auth/patreon/login';
            // Use Font Awesome crown icon
            btn.innerHTML = '<i class="fa fa-crown" aria-hidden="true"></i> Go Ad‑Free';
            btn.setAttribute('aria-label', 'Go Ad-Free with Patreon');
          }
          // Subtle styling: just gold text/icon, inherit other styles
          (function styleCTA(el){
            // Clear previous inline styles in case of re-renders
            el.removeAttribute('style');
            // Set only color to gold; keep layout consistent with other links
            el.style.color = '#ffd54f';
            const icon = el.querySelector('i.fa');
            if (icon) {
              icon.style.color = '#ffd54f';
            }
            // Remove custom hover handlers
            el.onmouseenter = null;
            el.onmouseleave = null;
          })(btn);
          // Behavior: if not logged in, open login modal; else go to Patreon connect
          if (!data.loggedIn) {
            btn.href = '#';
            btn.onclick = function(e){
              e.preventDefault();
              if (typeof openModal === 'function') {
                openModal('login');
              } else if (typeof setupAuthModals === 'function') {
                setupAuthModals();
                setTimeout(() => { if (typeof openModal === 'function') openModal('login'); }, 50);
              }
            };
          } else {
            btn.href = '/api/auth/patreon/login';
            btn.onclick = null;
          }
          // Ensure anchor is inside li
          if (btn.parentNode !== li) {
            li.innerHTML = '';
            li.appendChild(btn);
          }
          // Insert after Community item if possible, else append to ul
          if (ul) {
            const targetSibling = communityItem && communityItem.parentNode === ul ? communityItem.nextSibling : null;
            if (targetSibling) {
              ul.insertBefore(li, targetSibling);
            } else {
              ul.appendChild(li);
            }
          }
          // Make sure it's visible
          li.style.display = '';
        } else {
          // Hide if exists
          if (existingItem) existingItem.style.display = 'none';
          if (existingBtn && existingBtn.parentElement) existingBtn.parentElement.style.display = 'none';
        }
      })();

      // Premium Promo Modal
      (function maybeShowPremiumModal(){
        try {
          // Only show if logged out OR logged in but not ad-free
          const shouldShow = (!data.loggedIn) || (data.loggedIn && !data.ad_free);
          if (!shouldShow) return;
          // Throttle: once per 24h
          const key = 'premium.lastShownAt';
          const last = parseInt(localStorage.getItem(key) || '0', 10);
          const now = Date.now();
          if (last && (now - last) < 24*60*60*1000) return;
          // Delay to avoid immediate annoyance
          setTimeout(() => {
            // If auth modal already open, skip
            const authOverlay = document.getElementById('modalOverlay');
            const authVisible = authOverlay && authOverlay.style.display === 'block';
            if (authVisible) return;

            // Determine light/dark theme from page background
            function parseRGB(s){
              const m = /rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(s||'');
              return m ? [parseInt(m[1],10), parseInt(m[2],10), parseInt(m[3],10)] : [18,18,18];
            }
            const [r,g,b] = parseRGB(getComputedStyle(document.body).backgroundColor);
            const luma = (0.2126*(r/255)**2.2 + 0.7152*(g/255)**2.2 + 0.0722*(b/255)**2.2);
            const isDark = luma < 0.5;
            const overlayBg = isDark ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.6)';
            const modalBg = isDark ? '#1f1f1f' : '#ffffff';
            const textColor = isDark ? '#eaeaea' : '#222222';
            const borderInset = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)';
            const laterBg = isDark ? '#2a2a2a' : '#f3f3f3';
            const laterBorder = isDark ? '#3a3a3a' : '#e0e0e0';
            const laterText = isDark ? '#cfcfcf' : '#333333';
            // Primary button colors
            const primaryFrom = isDark ? '#ff6a6a' : '#ff5c5c';
            const primaryTo = isDark ? '#ff424d' : '#ff3d47';
            const primaryShadow = isDark ? '0 10px 24px rgba(255,66,77,0.35)' : '0 10px 24px rgba(255,61,71,0.25)';

            // Build overlay + modal if not exists
            let overlay = document.getElementById('premiumOverlay');
            let modal = document.getElementById('premiumModal');
            if (!overlay) {
              overlay = document.createElement('div');
              overlay.id = 'premiumOverlay';
              overlay.style.position = 'fixed';
              overlay.style.inset = '0';
              overlay.style.background = overlayBg;
              overlay.style.backdropFilter = 'blur(2px)';
              overlay.style.zIndex = '10000';
              overlay.style.display = 'none';
              document.body.appendChild(overlay);
            }
            if (!modal) {
              modal = document.createElement('div');
              modal.id = 'premiumModal';
              modal.setAttribute('role','dialog');
              modal.setAttribute('aria-modal','true');
              modal.style.position = 'fixed';
              modal.style.left = '50%';
              modal.style.top = '50%';
              modal.style.transform = 'translate(-50%, -50%)';
              modal.style.width = 'min(92vw, 420px)';
              modal.style.background = modalBg;
              modal.style.borderRadius = '16px';
              modal.style.boxShadow = `0 12px 40px rgba(0,0,0,0.18), 0 0 0 1px ${borderInset} inset`;
              modal.style.zIndex = '10001';
              modal.style.padding = '20px 18px 16px 18px';
              modal.style.textAlign = 'center';
              modal.style.color = textColor;
              modal.innerHTML = `
                <div style="font-weight:800;font-size:1.15rem;letter-spacing:.2px;margin-bottom:6px;">Go Ad‑Free</div>
                <div style="opacity:.8;font-size:.95rem;margin-bottom:12px;">Only $1.99 USD/month. No ads. Support Aangimation.</div>
                <div style="display:flex;justify-content:center;margin:8px 0 14px 0;">
                  <img src="/static/images/airbending-marble-trick-aang.gif" alt="Aang animation" style="max-width:200px;width:70%;height:auto;border-radius:8px;" />
                </div>
                <div style="display:flex;gap:10px;justify-content:center;margin-top:6px;">
                  <button id="premiumLaterBtn" class="btn" style="background:${laterBg};border:1px solid ${laterBorder};color:${laterText};padding:10px 14px;border-radius:10px;">Maybe Later</button>
                  <button id="premiumActionBtn" class="btn" aria-label="Get Ad-Free — $1.99 per month" style="
                    background: linear-gradient(135deg, ${primaryFrom}, ${primaryTo});
                    color:#fff;
                    padding:12px 18px;
                    border-radius:999px;
                    border:none;
                    font-weight:800;
                    letter-spacing:.2px;
                    box-shadow:${primaryShadow};
                  ">Get Ad‑Free — $1.99</button>
                </div>`;
              document.body.appendChild(modal);
            }

            function openPromo(){ overlay.style.display = 'block'; modal.style.display = 'block'; }
            function closePromo(){ overlay.style.display = 'none'; modal.style.display = 'none'; }

            // Wire actions
            const later = modal.querySelector('#premiumLaterBtn');
            const action = modal.querySelector('#premiumActionBtn');
            if (later && !later._bound) {
              later._bound = true;
              later.addEventListener('click', () => { localStorage.setItem(key, String(Date.now())); closePromo(); });
            }
            if (action && !action._bound) {
              action._bound = true;
              // Hover/focus polish
              action.onmouseenter = () => { action.style.transform = 'translateY(-1px)'; };
              action.onmouseleave = () => { action.style.transform = ''; };
              action.onfocus = () => { action.style.outline = '2px solid rgba(255,213,79,0.6)'; action.style.outlineOffset = '2px'; };
              action.onblur = () => { action.style.outline = ''; action.style.outlineOffset = ''; };
              action.addEventListener('click', (e) => {
                e.preventDefault();
                // If not logged in, open login modal; else go to Patreon
                if (!data.loggedIn) {
                  if (typeof openModal === 'function') {
                    openModal('login');
                  } else if (typeof setupAuthModals === 'function') {
                    setupAuthModals();
                    setTimeout(() => { if (typeof openModal === 'function') openModal('login'); }, 50);
                  }
                } else {
                  window.location.href = '/api/auth/patreon/login';
                }
                localStorage.setItem(key, String(Date.now()));
                closePromo();
              });
            }
            overlay.onclick = (ev) => { if (ev.target === overlay) { localStorage.setItem(key, String(Date.now())); closePromo(); } };

            openPromo();
          }, 2500);
        } catch {}
      })();
      // Replace Sign In button with avatar if logged in
      if (data.loggedIn && data.profile_image_url) {
        // Remove Sign In button if present
        if (signInBtn && signInBtn.parentNode) {
          signInBtn.parentNode.removeChild(signInBtn);
        }
        // If avatar not present, create it
        let avatarDiv = document.getElementById('headerProfileBtn');
        if (!avatarDiv) {
          avatarDiv = document.createElement('div');
          avatarDiv.id = 'headerProfileBtn';
          avatarDiv.className = 'profile-avatar-btn';
          avatarDiv.tabIndex = 0;
          document.querySelector('.header-right').prepend(avatarDiv);
        }
        // Set avatar image from database
        let avatarImg = avatarDiv.querySelector('img.profile-avatar-nav');
        if (!avatarImg) {
          avatarImg = document.createElement('img');
          avatarImg.className = 'profile-avatar-nav';
          avatarImg.alt = 'Profile';
          avatarDiv.appendChild(avatarImg);
        }
        avatarImg.src = '/static/images/pfp/' + data.profile_image_url;
        avatarDiv.style.display = '';
        // Attach dashboard modal logic if not already bound
        if (!avatarDiv.hasAttribute('data-dashboard-bound')) {
          avatarDiv.addEventListener('click', function(e) {
            e.preventDefault();
            openDashboardModal();
          });
          avatarDiv.setAttribute('data-dashboard-bound', 'true');
        }
      } else {
        // Not logged in: show Sign In button, hide avatar
        if (headerProfileBtn) headerProfileBtn.style.display = 'none';
        if (signInBtn) signInBtn.style.display = '';
      }

            const logoutBtn = document.getElementById('logoutBtn');
            const sidebarLogoutBtn = document.getElementById('sidebarLogoutBtn');
            if (data.loggedIn && data.profile_image_url) {
                // Show profile avatar and logout, hide sign-in buttons
                const avatarPath = '/static/images/pfp/' + data.profile_image_url;
                if (headerProfileBtn) {
                    headerProfileBtn.style.display = '';
                    const headerAvatar = headerProfileBtn.querySelector('img.profile-avatar-nav');
                    if (headerAvatar) headerAvatar.src = avatarPath;
                }
                if (signInBtn) signInBtn.style.display = 'none';
                if (logoutBtn) logoutBtn.style.display = '';
                if (sidebarLogoutBtn) sidebarLogoutBtn.style.display = '';
                // Attach logout handlers
                if (logoutBtn && !logoutBtn.hasAttribute('data-bound')) {
                    logoutBtn.addEventListener('click', async function() {
                        try {
                            await fetch('/api/logout', { method: 'POST', credentials: 'include' });
                        } catch {}
                        updateAuthUI();
                        window.location.reload();
                    });
                    logoutBtn.setAttribute('data-bound', 'true');
                }
                if (sidebarLogoutBtn && !sidebarLogoutBtn.hasAttribute('data-bound')) {
                    sidebarLogoutBtn.addEventListener('click', async function() {
                        try {
                            await fetch('/api/logout', { method: 'POST', credentials: 'include' });
                        } catch {}
                        updateAuthUI();
                        window.location.reload();
                    });
                    sidebarLogoutBtn.setAttribute('data-bound', 'true');
                }
            } else {
                // Hide profile avatar, show sign-in buttons
                if (headerProfileBtn) headerProfileBtn.style.display = 'none';
                
                if (signInBtn) signInBtn.style.display = '';
                
                if (logoutBtn) logoutBtn.style.display = 'none';
                if (sidebarLogoutBtn) sidebarLogoutBtn.style.display = 'none';
                // Attach dropdown event handlers (only once)
                const dropdown = document.getElementById('profileDropdown');
                if (headerProfileBtn && dropdown && !headerProfileBtn.hasAttribute('data-dropdown-bound')) {
    console.log('[Dropdown Debug] Attaching dropdown event handlers to headerProfileBtn');
                    let dropdownOpen = false;
                    function closeDropdown() {
                        dropdown.style.display = 'none';
                        dropdownOpen = false;
                    }
                    function openDropdown() {
                        dropdown.style.display = 'flex';
                        dropdownOpen = true;
                    }
                    async function openOrCloseDropdown(e) {
    console.log('[Dropdown Debug] headerProfileBtn clicked');
                        if (e) e.preventDefault && e.preventDefault();
                        if (dropdownOpen) {
        console.log('[Dropdown Debug] Closing dropdown');
                            closeDropdown();
                        } else {
                            // Only open if logged in
                            const res = await fetch('/api/me', { credentials: 'include' });
                            const data = await res.json();
                            if (data.loggedIn) {
                                document.getElementById('dropdownUserName').innerHTML = `<strong>${data.username || ''}</strong>`;
                                document.getElementById('dropdownUserEmail').textContent = data.email || '';
                                console.log('[Dropdown Debug] Opening dropdown for user', data.username, data.email);
                                openDropdown();
                            }
                        }
                    }
                    const headerAvatar = headerProfileBtn.querySelector('img.profile-avatar-nav');
if (headerAvatar && !headerAvatar.hasAttribute('data-dashboard-bound')) {
    headerAvatar.addEventListener('click', function(e) {
        console.log('[Dashboard Modal Debug] Avatar image clicked');
        e.preventDefault();
        openDashboardModal();
    });
    headerAvatar.setAttribute('data-dashboard-bound', 'true');
}
if (!headerProfileBtn.hasAttribute('data-dashboard-bound')) {
    headerProfileBtn.addEventListener('click', function(e) {
        console.log('[Dashboard Modal Debug] Avatar container clicked');
        e.preventDefault();
        openDashboardModal();
    });
    headerProfileBtn.setAttribute('data-dashboard-bound', 'true');
}



                    headerProfileBtn.addEventListener('keydown', function(e) {
                        if (e.key === 'Enter' || e.key === ' ') {
                            openOrCloseDropdown(e);
                        }
                    });
                    document.addEventListener('mousedown', (e) => {
                        if (dropdownOpen && !dropdown.contains(e.target) && !headerProfileBtn.contains(e.target)) {
                            closeDropdown();
                        }
                    });
                    dropdown.addEventListener('mousedown', (e) => { e.stopPropagation(); });
                    window.addEventListener('scroll', closeDropdown, true);
                    document.addEventListener('keydown', (e) => {
                        if (dropdownOpen && e.key === 'Escape') closeDropdown();
                    });
                    // Logout logic
                    const logoutBtn = dropdown.querySelector('#dropdownLogout');
                    if (logoutBtn) {
                        logoutBtn.addEventListener('click', async function(e) {
                            e.preventDefault();
                            await fetch('/api/logout', { method: 'POST', credentials: 'include' });
                            closeDropdown();
                            window.location.reload();
                        });
                    }
                    // Prevent navigation for other links (placeholder)
                    ['#dropdownProfile', '#dropdownContinue', '#dropdownWatchList'].forEach(sel => {
                        const link = dropdown.querySelector(sel);
                        if (link) link.addEventListener('click', function(e) { e.preventDefault(); closeDropdown(); });
                    });
                    headerProfileBtn.setAttribute('data-dropdown-bound', 'true');
                }
                // Attach click events to open login modal
                if (signInBtn && !signInBtn.hasAttribute('data-bound')) {
                    signInBtn.addEventListener('click', function() {
                        if (typeof openLoginModal === 'function') openLoginModal();
                        else if (typeof setupAuthModals === 'function') setupAuthModals();
                    });
                    signInBtn.setAttribute('data-bound', 'true');
                }
                if (sidebarSignInBtn && !sidebarSignInBtn.hasAttribute('data-bound')) {
                    sidebarSignInBtn.addEventListener('click', function() {
                        if (typeof openLoginModal === 'function') openLoginModal();
                        else if (typeof setupAuthModals === 'function') setupAuthModals();
                    });
                    sidebarSignInBtn.setAttribute('data-bound', 'true');
                }
            }
        }).catch((err) => {console.log('[updateAuthUI] Error:', err);});
    window.updateAuthUI = updateAuthUI;
}

// --- Profile Dropdown Logic ---
// Moved dropdown event handler attachment into updateAuthUI for reliable binding after avatar is visible


// Wait for header to load, then update auth UI (sidebar elements no longer required)
function afterHeaderSidebarLoaded(cb) {
    let tries = 0;
    function check() {
        const headerContainer = document.querySelector('.header-right');
        const signInExists = document.getElementById('signInBtn');
        // Fire when header container exists (and ideally the sign-in button too)
        if (headerContainer && (signInExists || tries >= 20)) {
            cb();
        } else if (++tries < 20) {
            setTimeout(check, 100);
        } else {
            // As a last resort, call the callback even if elements weren't found
            cb();
        }
    }
    check();
}

document.addEventListener('DOMContentLoaded', function() {
    loadBaseSection('#header', 'header');
    loadBaseSection('#footer', 'footer');
    // Wait a bit for sidebar to load
    setTimeout(setupSidebar, 300);
    setTimeout(setupAuthModals, 400); // Attach auth modal logic after header/sidebar

    afterHeaderSidebarLoaded(updateAuthUI);
 // Wait for header/sidebar to exist

    // Inject dark mode toggle if not present
    setTimeout(() => {
        if (!document.getElementById('darkModeToggle')) {
            const btn = document.createElement('button');
            btn.id = 'darkModeToggle';
            btn.className = 'dark-mode-toggle';
            btn.setAttribute('aria-label', 'Toggle dark mode');
            btn.innerHTML = '<img id="darkModeIcon" src="static/images/Dark-mode.png" alt="Toggle dark mode" />';
            const footer = document.getElementById('footer');
            if (footer && footer.parentNode) {
                footer.parentNode.insertBefore(btn, footer.nextSibling);
            } else {
                document.body.appendChild(btn);
            }
        }
    }, 400);
    const btn = document.getElementById('contactBtn');
    if (btn) {
        btn.addEventListener('click', function() {
            alert('Thank you for clicking!');
        });
    }
    // Dark mode toggle logic
    // --- Improved Dark Mode Logic ---
    const iconMap = {
        "Home.png": "Darkmode-Home.png",
    };
    function setDarkMode(enabled) {
        document.documentElement.classList.toggle('dark', enabled);
        // Animate logo
        const logo = document.querySelector('.logo');
        if (logo) {
            logo.style.transition = 'opacity 0.4s ease';
            logo.style.opacity = 0;
            setTimeout(() => {
                logo.src = enabled ? 'static/images/Blackmode-logo.png' : 'static/images/logo.png';
                logo.style.opacity = 1;
            }, 200);
        }
        // Animate all .icon images (future-proof)
        document.querySelectorAll('.icon').forEach(img => {
            for (const [light, dark] of Object.entries(iconMap)) {
                if (img.src.includes(light) || img.src.includes(dark)) {
                    const target = enabled
                        ? img.src.replace(light, dark)
                        : img.src.replace(dark, light);
                    img.style.transition = 'opacity 0.4s ease';
                    img.style.opacity = 0;
                    setTimeout(() => {
                        img.src = target;
                        img.style.opacity = 1;
                    }, 200);
                }
            }
        });
        // Animate dark mode toggle icon
        const darkModeIcon = document.getElementById('darkModeIcon');
        if (darkModeIcon) {
            darkModeIcon.style.opacity = 0;
            setTimeout(() => {
                darkModeIcon.src = enabled
                    ? 'static/images/Light-mode.png'
                    : 'static/images/Dark-mode.png';
                darkModeIcon.style.opacity = 1;
            }, 200);
        }
        localStorage.setItem('darkMode', enabled ? 'enabled' : 'disabled');
    }
    function getDarkModePref() {
        return localStorage.getItem('darkMode') === 'enabled';
    }
    function toggleDarkMode() {
        const enabled = !document.documentElement.classList.contains('dark');
        setDarkMode(enabled);
    }
    // Initial mode
    setTimeout(() => {
        setDarkMode(getDarkModePref());
        const toggleBtn = document.getElementById('darkModeToggle');
        if (toggleBtn) {
            toggleBtn.addEventListener('click', toggleDarkMode);
        }
    }, 400);
});


async function loadHomeRows() {
    const container = document.getElementById('homeRows');
    if (!container) return;
    try {
      const res = await fetch('/api/home/rows', { credentials: 'include' });
      const data = await res.json();
      if (!res.ok) throw new Error(data && data.error || 'Failed to load');
        // Render Spotlight hero if present
        try { renderHomeHero(data); } catch(_) {}
        container.innerHTML = '';
        const order = [
            { key: 'recommended', title: 'Recommended for You' },
            { key: 'continueWatching', title: 'Continue Watching' },
            { key: 'trending', title: 'Trending Now' },
            { key: 'newReleases', title: 'New Releases' }
        ];
        for (const row of order) {
            const items = data[row.key] || [];
            if (!items.length) {
                if (row.key === 'continueWatching') continue; // hide empty continue watching
                continue;
            }
            container.appendChild(buildHomeRow(row.title, items, row.key === 'continueWatching'));
        }
    } catch (e) {
        console.error('[HOME ROWS]', e);
    }
}

function renderHeroItem(item, index, total){
    const hero = document.getElementById('homeHero');
    if (!hero || !item) return;
    const title = item.title || 'Featured';
    const desc = (item.description || '').trim();
    const img = item.backdrop_url || item.image_url || 'static/images/placeholders/episode-missing.png';
    const season = 1, episode = 1;
    const watchHref = item.slug ? `/${encodeURIComponent(item.slug)}/${season}/${episode}` : `watch.html?showId=${item.id}&season=${season}&episode=${episode}`;

    hero.className = 'home-hero';
    hero.innerHTML = `
      <div class="home-hero-bg" style="background-image:url('${img.replace(/'/g, "%27")}')"></div>
      <div class="home-hero-shade"></div>
      <div class="home-hero-content">
        <div class="hero-eyebrow">${typeof index==='number'&&typeof total==='number' ? `Spotlight #${index+1}` : '#1 Spotlight'}</div>
        <h1 class="hero-title">${escapeHtml(title)}</h1>
        ${desc ? `<p class="hero-desc">${escapeHtml(desc).slice(0,240)}${desc.length>240?'…':''}</p>` : ''}
        <div class="hero-actions">
          <a href="${watchHref}" class="btn primary hero-watch">Watch Now</a>
        </div>
      </div>
    `;
    const watch = hero.querySelector('.hero-watch');
    if (watch) watch.addEventListener('click', (e)=>{ e.preventDefault(); window.location.href = watchHref; });
}

// Fallback hero using existing home rows payload
function renderHomeHero(data){
    const hero = document.getElementById('homeHero');
    if (!hero) return;
    if (window.__spotlightActive) return; // do not overwrite spotlight when active
    const pick = (arr)=> Array.isArray(arr) && arr.length ? arr[0] : null;
    const item = pick(data.trending) || pick(data.newReleases) || pick(data.recommended);
    if (!item) { hero.innerHTML = ''; return; }
    renderHeroItem(item, 0, 1);
}

// Spotlight carousel loader
async function loadSpotlight(){
    const hero = document.getElementById('homeHero');
    if (!hero) return;
    try {
        const r = await fetch('/api/home/spotlight', { credentials: 'include' });
        if (!r.ok) throw new Error('bad response');
        const items = await r.json();
        if (!Array.isArray(items) || !items.length) return; // let fallback handle
        window.__spotlightActive = true;
        let idx = 0;
        const total = Math.min(items.length, 10);
        let timer = null;
        const intervalMs = 7000;
        function renderControls(){
            // remove old controls
            hero.querySelectorAll('.hero-dots, .hero-next, .hero-prev, .hero-nav').forEach(el => el.remove());
            // dots
            const dots = document.createElement('div');
            dots.className = 'hero-dots';
            for (let i=0;i<total;i++){
                const d = document.createElement('button');
                d.className = 'dot' + (i===idx ? ' active' : '');
                d.setAttribute('aria-label', `Go to slide ${i+1}`);
                d.addEventListener('click', ()=> { 
                    stop(); 
                    const dir = i === idx ? 'next' : (i > idx ? 'next' : 'prev');
                    show(i, dir); 
                    start(); 
                });
                dots.appendChild(d);
            }
            hero.appendChild(dots);
            // nav chevrons container
            const nav = document.createElement('div');
            nav.className = 'hero-nav';
            const next = document.createElement('button');
            next.className = 'hero-next';
            next.setAttribute('aria-label','Next');
            next.innerHTML = '&#8250;'; // ›
            next.addEventListener('click', ()=> { stop(); show(idx+1, 'next'); start(); });
            const prev = document.createElement('button');
            prev.className = 'hero-prev';
            prev.setAttribute('aria-label','Previous');
            prev.innerHTML = '&#8249;'; // ‹
            prev.addEventListener('click', ()=> { stop(); show(idx-1, 'prev'); start(); });
            nav.appendChild(next);
            nav.appendChild(prev);
            hero.appendChild(nav);
        }
        function updateDotsActive(){
            const ds = hero.querySelectorAll('.hero-dots .dot');
            ds.forEach((el,i)=> el.classList.toggle('active', i===idx));
        }
        function clearAnim(){ hero.classList.remove('hero-out-next','hero-in-next','hero-out-prev','hero-in-prev'); }
        function show(i, direction='next'){
            const prevIdx = idx;
            idx = (i+total)%total;
            // add direction-aware slide-out
            clearAnim();
            hero.classList.add(direction==='prev' ? 'hero-out-prev' : 'hero-out-next');
            setTimeout(()=>{
                clearAnim();
                renderHeroItem(items[idx], idx, total);
                renderControls();
                updateDotsActive();
                // reflow then slide-in
                void hero.offsetWidth;
                hero.classList.add(direction==='prev' ? 'hero-in-prev' : 'hero-in-next');
            }, 140);
        }
        function start(){ if (timer) return; timer = setInterval(()=> show(idx+1, 'next'), intervalMs); }
        function stop(){ if (timer){ clearInterval(timer); timer = null; } }
        hero.addEventListener('mouseenter', stop);
        hero.addEventListener('mouseleave', start);
        // initial
        renderHeroItem(items[0], 0, total); // render immediately
        renderControls();
        updateDotsActive();
        // prime with small in animation
        void hero.offsetWidth; hero.classList.add('hero-in-next');
        start();
    } catch (_) {
        // ignore; fallback will render after rows load
    } finally {
        if (!window.__spotlightActive) window.__spotlightActive = false;
    }
}

function escapeHtml(s){
    return String(s||'').replace(/[&<>"]+/g, (m)=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[m]));
}

function buildHomeRow(title, items, showProgress) {
    const section = document.createElement('div');
    section.className = 'home-row';
    const h = document.createElement('div');
    h.className = 'home-row-title';
    h.textContent = title;
    const scroller = document.createElement('div');
    scroller.className = 'home-row-scroller';
    const placeholder = 'static/images/placeholders/episode-missing.png';
    for (const it of items) {
        const card = document.createElement('a');
        card.className = 'show-card';
        // Build target href (for Continue Watching, try to resume per-episode)
        const season = showProgress && (it.season_number || it.season_number === 0) ? (it.season_number || 1) : 1;
        const episode = showProgress && (it.episode_number || it.episode_number === 0) ? (it.episode_number || 1) : 1;
        if (it.slug) {
            card.href = `/${encodeURIComponent(it.slug)}/${season}/${episode}`;
        } else {
            card.href = `watch.html?showId=${it.id}&season=${season}&episode=${episode}`;
        }
        card.title = it.title || '';
        card.tabIndex = 0;
        card.addEventListener('click', function(e) {
            e.preventDefault();
            window.location.href = card.href;
        });
        // ...rest of card rendering logic (image, overlay, label, etc.)
        const img = document.createElement('img');
        img.src = it.image_url || placeholder;
        img.alt = it.title || 'Show';
        const overlay = document.createElement('div');
        overlay.className = 'card-overlay';
        const label = document.createElement('div');
        label.className = 'card-title';
        label.textContent = it.title || '';
        card.appendChild(img);
        card.appendChild(overlay);
        card.appendChild(label);
        if (showProgress && typeof it.position_seconds === 'number' && it.position_seconds > 0) {
            const prog = document.createElement('div');
            prog.className = 'progress';
            const span = document.createElement('span');
            let pct = 35;
            if (typeof it.duration_seconds === 'number' && it.duration_seconds > 0) {
                pct = Math.max(0, Math.min(100, Math.round((it.position_seconds / it.duration_seconds) * 100)));
            }
            span.style.width = pct + '%';
            prog.appendChild(span);
            card.appendChild(prog);
        }
        scroller.appendChild(card);
    }
    section.appendChild(h);
    section.appendChild(scroller);
    return section;
}

document.addEventListener('DOMContentLoaded', function(){
    // Load spotlight carousel then rows (rows also provide fallback hero)
    loadSpotlight();
    setTimeout(loadHomeRows, 500);
});

// --- Dashboard: Continue Watching Section ---
(function initDashboardContinueSection(){
  function bySel(root, sel){ return (root||document).querySelector(sel); }
  function bySelAll(root, sel){ return Array.from((root||document).querySelectorAll(sel)); }

  async function fetchContinueWatching(){
    const r = await fetch('/api/continue_watching', { credentials: 'include' });
    if (!r.ok) throw new Error('Failed to load continue watching');
    return await r.json();
  }

  function ensureContinueStyles(){
    if (document.getElementById('continueStyles')) return;
    const css = document.createElement('style');
    css.id = 'continueStyles';
    css.textContent = `
      .continue-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}
      .continue-card{background:var(--cards);border-radius:12px;overflow:hidden;box-shadow:0 6px 20px rgba(0,0,0,.18);display:flex;flex-direction:column}
      .continue-thumb{position:relative;width:100%;aspect-ratio:16/9;background:#1f1f24;object-fit:cover}
      .continue-body{padding:10px 12px 12px}
      .continue-title{font-weight:700;margin:2px 0 4px 0;color:var(--text-color)}
      .continue-sub{font-size:.85em;color:var(--muted-text);margin-bottom:8px}
      .continue-actions{display:flex;gap:8px;margin-top:auto}
      .continue-actions .btn{padding:.45em .8em;border-radius:8px}
      .continue-actions .btn.text{opacity:.8}
      .continue-progress{height:4px;background:#2b2b34;border-radius:6px;overflow:hidden;margin-top:6px}
      .continue-progress > span{display:block;height:100%;background:#ffd54f}
    `;
    document.head.appendChild(css);
  }

  function renderContinueList(container, items){
    ensureContinueStyles();
    const wrap = document.createElement('div');
    wrap.className = 'dashboard-card';
    if (!items.length) {
      wrap.innerHTML = '<div class="empty-state">Nothing to resume yet. Start watching from the homepage.</div>';
      container.innerHTML = '';
      container.appendChild(wrap);
      return;
    }
    const list = document.createElement('div');
    list.className = 'continue-grid';
    items.forEach(it => {
      const row = document.createElement('div');
      row.className = 'continue-card';
      const season = it.season_number || 1;
      const episode = it.episode_number || 1;
      const href = it.slug ? `/${encodeURIComponent(it.slug)}/${season}/${episode}` : `watch.html?showId=${it.id}&season=${season}&episode=${episode}`;
      const pct = (typeof it.position_seconds === 'number' && typeof it.duration_seconds === 'number' && it.duration_seconds > 0)
        ? Math.max(0, Math.min(100, Math.round((it.position_seconds / it.duration_seconds) * 100)))
        : null;
      row.innerHTML = `
        <img class=\"continue-thumb\" src=\"${it.image_url || 'static/images/placeholders/episode-missing.png'}\" alt=\"${it.title || ''}\"/>
        <div class=\"continue-body\">
          <div class=\"continue-title\">${it.title || 'Show'}</div>
          <div class=\"continue-sub\">S${season} · E${episode} • Updated ${new Date(it.last_watched_at).toLocaleString()}</div>
          ${pct !== null ? `<div class=\"continue-progress\"><span style=\"width:${pct}%\"></span></div>` : ''}
          <div class=\"continue-actions\" style=\"margin-top:10px\">\n            <a class=\"btn primary resume-btn\" href=\"${href}\">Resume</a>\n            <button class=\"btn text remove-btn\" data-id=\"${it.id}\">Remove</button>\n          </div>
        </div>`;
      list.appendChild(row);
    });
    wrap.appendChild(list);
    container.innerHTML = '';
    container.appendChild(wrap);

    // Bind removes
    bySelAll(wrap, '.remove-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        const id = parseInt(btn.getAttribute('data-id'), 10);
        if (!id) return;
        try {
          const r = await fetch(`/api/continue_watching/${id}`, { method: 'DELETE', credentials: 'include' });
          if (r.ok) {
            loadContinueSection();
          }
        } catch(_){}
      });
    });
  }

  async function loadContinueSection(targetContainer){
    const container = targetContainer || document.querySelector('.dashboard-section-content');
    if (!container) return;
    container.innerHTML = '<div class="dashboard-card">Loading…</div>';
    try {
      const res = await fetch('/api/continue-watching', { credentials: 'include' });
      const data = await res.json();
      renderContinueList(container, data.items || []);
    } catch (e) {
      container.innerHTML = '<div class="dashboard-card"><div class="empty-state">Failed to load. Please try again later.</div></div>';
    }
  }

  // Expose loader globally; navigation is handled by openDashboardModal
  window.loadContinueSection = loadContinueSection;
  // -------------------------------
  // Billing section
  // -------------------------------
  function formatDateUTC(d) {
    try {
      const dt = new Date(d);
      if (isNaN(dt.getTime())) return '';
      return dt.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch { return ''; }
  }

  function renderBillingState(mount, state) {
    if (!mount) return;
    const { provider, status, ad_free, current_period_end, manage_url } = state || {};
    const endStr = current_period_end ? formatDateUTC(current_period_end) : null;

    // Base card
    let html = '';
    if (!provider || status === 'none' || status === 'unknown') {
      // Not connected
      html = `
        <div class="dashboard-card" style="padding:16px;">
          <div style="display:flex;flex-direction:column;gap:10px;align-items:center;text-align:center;">
            <div style="font-weight:700;font-size:1.1em;">Get Ad‑Free — $1.99/month</div>
            <div style="opacity:.85;">Connect your Patreon to unlock ad‑free viewing and support Aangimation.</div>
            <div style="display:flex;gap:10px;margin-top:6px;">
              <a id="billingConnectBtn" class="btn btn-accent" style="padding:.6em 1.1em;border-radius:8px;font-weight:700;">Connect Patreon</a>
            </div>
          </div>
        </div>`;
    } else if (status === 'active') {
      html = `
        <div class="dashboard-card" style="padding:16px;">
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="status-pill success">Active</span>
              ${ad_free ? '<span class="status-pill">Ad‑Free Enabled</span>' : ''}
            </div>
            ${endStr ? `<div style="opacity:.9;">Renews/ends: <b>${endStr}</b></div>` : ''}
            <div style="display:flex;gap:10px;flex-wrap:wrap;">
              ${manage_url ? `<a href="${manage_url}" target="_blank" rel="noopener" class="btn btn-accent" style="padding:.6em 1.1em;border-radius:8px;font-weight:700;">Manage on ${provider === 'patreon' ? 'Patreon' : 'Portal'}</a>` : ''}
              <button id="billingDisconnectBtn" class="btn-text" style="font-weight:700;">Disconnect</button>
            </div>
          </div>
        </div>`;
    } else if (status === 'canceled') {
      html = `
        <div class="dashboard-card" style="padding:16px;">
          <div style="display:flex;flex-direction:column;gap:10px;align-items:flex-start;">
            <div><span class="status-pill warning">Canceled</span></div>
            <div style="opacity:.9;">Your ad‑free benefits may end soon. Reconnect to restore.</div>
            <div style="display:flex;gap:10px;">
              <a id="billingReconnectBtn" class="btn btn-accent" style="padding:.6em 1.1em;border-radius:8px;font-weight:700;">Reconnect Patreon</a>
            </div>
          </div>
        </div>`;
    } else {
      html = `<div class="dashboard-card" style="padding:16px;">Loading…</div>`;
    }
    mount.innerHTML = html;

    // Wire actions
    const connect = mount.querySelector('#billingConnectBtn');
    if (connect) {
      connect.addEventListener('click', (e) => {
        e.preventDefault();
        window.location.href = '/api/auth/patreon/login';
      });
    }
    const reconnect = mount.querySelector('#billingReconnectBtn');
    if (reconnect) {
      reconnect.addEventListener('click', (e) => {
        e.preventDefault();
        window.location.href = '/api/auth/patreon/login';
      });
    }
    const disconnect = mount.querySelector('#billingDisconnectBtn');
    if (disconnect) {
      disconnect.addEventListener('click', async () => {
        if (!confirm('Disconnect now? This will turn off ad‑free immediately.')) return;
        disconnect.disabled = true;
        disconnect.textContent = 'Disconnecting…';
        try {
          const res = await fetch('/api/billing/disconnect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ provider: state && state.provider ? state.provider : 'patreon' })
          });
          const data = await res.json();
          if (data && data.ok) {
            // Reload section
            loadBillingSection(mount);
            // Also refresh header auth UI to reflect ad_free flag
            try { updateAuthUI && updateAuthUI(); } catch {}
          } else {
            disconnect.textContent = 'Disconnect';
            disconnect.disabled = false;
            alert('Failed to disconnect.');
          }
        } catch (e) {
          disconnect.textContent = 'Disconnect';
          disconnect.disabled = false;
          alert('Server error.');
        }
      });
    }
  }

  async function loadBillingSection(targetMount){
    const mount = targetMount || document.querySelector('#billingMount') || document.querySelector('.dashboard-section-content');
    if (!mount) return;
    mount.innerHTML = '<div style="padding:16px;text-align:center;opacity:.8;">Loading billing…</div>';
    try {
      const res = await fetch('/api/billing', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed');
      const state = await res.json();
      renderBillingState(mount, state);
    } catch (e) {
      mount.innerHTML = '<div class="dashboard-card"><div class="empty-state">Could not load billing. Please try again.</div></div>';
    }
  }

  // Expose loader globally; navigation is handled by openDashboardModal
  window.loadContinueSection = loadContinueSection;
  window.loadBillingSection = loadBillingSection;
  // Disable legacy auto-binder to avoid double-loading; openDashboardModal owns navigation
  // (No MutationObserver here)
})();

// Dashboard Watchlist Section
(function initDashboardWatchlistSection(){
  function q(root, sel){ return (root||document).querySelector(sel); }
  function qa(root, sel){ return Array.from((root||document).querySelectorAll(sel)); }

  async function fetchWatchlist(){
    const r = await fetch('/api/watchlist', { credentials: 'include' });
    if (r.status === 401) throw new Error('Please sign in to view your watchlist.');
    if (!r.ok) throw new Error('Failed to load watchlist');
    return await r.json();
  }

  function ensureWatchlistStyles(){
    if (document.getElementById('watchlistStyles')) return;
    const css = document.createElement('style');
    css.id = 'watchlistStyles';
    css.textContent = `
      .watchlist-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}
      .watchlist-card{background:var(--cards);border-radius:12px;overflow:hidden;box-shadow:0 6px 20px rgba(0,0,0,.18);display:flex;flex-direction:column}
      .watchlist-thumb{position:relative;width:100%;aspect-ratio:16/9;background:#1f1f24;object-fit:cover}
      .watchlist-body{padding:10px 12px 12px}
      .watchlist-title{font-weight:700;margin:2px 0 4px 0;color:var(--text-color)}
      .watchlist-sub{font-size:.85em;color:var(--muted-text);margin-bottom:8px}
      .watchlist-actions{display:flex;gap:8px;margin-top:auto}
      .watchlist-actions .btn{padding:.45em .8em;border-radius:8px}
      .watchlist-actions .btn.text{opacity:.85}
    `;
    document.head.appendChild(css);
  }

  function renderWatchlistList(container, items){
    ensureWatchlistStyles();
    const wrap = document.createElement('div');
    wrap.className = 'dashboard-card';
    if (!items || !items.length) {
      wrap.innerHTML = '<div class="empty-state">Your watchlist is empty. Add shows from a Watch page.</div>';
      container.innerHTML = '';
      container.appendChild(wrap);
      return;
    }
    const list = document.createElement('div');
    list.className = 'watchlist-grid';
    items.forEach(it => {
      const row = document.createElement('div');
      row.className = 'watchlist-card';
      const href = it.slug ? `/${encodeURIComponent(it.slug)}/1/1` : `watch.html?showId=${it.id}`;
      const sub = [it.release_year, Array.isArray(it.genres) ? it.genres.join(', ') : (it.genres||'')].filter(Boolean).join(' • ');
      row.innerHTML = `
        <img class="watchlist-thumb" src="${it.image_url || 'static/images/placeholders/show-missing.png'}" alt="${it.title || ''}"/>
        <div class="watchlist-body">
          <div class="watchlist-title">${it.title || 'Show'}</div>
          <div class="watchlist-sub">${sub}</div>
          <div class="watchlist-actions" style="margin-top:10px">
            <a class="btn primary" href="${href}">Open</a>
            <button class="btn text remove-wl-btn" data-id="${it.id}">Remove</button>
          </div>
        </div>`;
      list.appendChild(row);
    });
    wrap.appendChild(list);
    container.innerHTML = '';
    container.appendChild(wrap);

    qa(wrap, '.remove-wl-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        const id = parseInt(btn.getAttribute('data-id'), 10);
        if (!id) return;
        btn.disabled = true;
        btn.textContent = 'Removing…';
        try {
          const r = await fetch(`/api/watchlist/${id}`, { method: 'DELETE', credentials: 'include' });
          if (r.ok) {
            loadWatchlistSection();
          } else {
            btn.disabled = false; btn.textContent = 'Remove';
          }
        } catch(_){ btn.disabled = false; btn.textContent = 'Remove'; }
      });
    });
  }

  async function loadWatchlistSection(targetContainer){
    const container = targetContainer || document.querySelector('.dashboard-section-content');
    if (!container) return;
    container.innerHTML = '<div class="dashboard-card">Loading…</div>';
    try {
      const items = await fetchWatchlist();
      renderWatchlistList(container, items);
    } catch (e) {
      container.innerHTML = `<div class="dashboard-card">${e.message}</div>`;
    }
  }

  window.loadWatchlistSection = loadWatchlistSection;
})();
