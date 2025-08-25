// genre.js: client for genre.html
(async function(){
  // Inject site shell (header/sidebar/footer/modals) from base.html
  async function injectBaseShell(){
    try {
      const res = await fetch('/base.html', { cache: 'no-cache' });
      const html = await res.text();
      const tpl = document.createElement('template');
      tpl.innerHTML = html;
      const doc = tpl.content;
      const header = doc.querySelector('header.site-header');
      const sidebar = doc.querySelector('nav#sidebar');
      const footer = doc.querySelector('footer');
      const modalOverlay = doc.querySelector('#modalOverlay');
      const modalContainer = doc.querySelector('#modalContainer');
      const darkToggle = doc.querySelector('#darkModeToggle');

      const app = document.getElementById('genreApp');
      if (header) document.body.insertBefore(header, document.body.firstChild);
      if (darkToggle) document.body.insertBefore(darkToggle, document.body.firstChild.nextSibling);
      if (sidebar) document.body.insertBefore(sidebar, app);
      if (app && footer) document.body.appendChild(footer);
      if (modalOverlay) document.body.appendChild(modalOverlay);
      if (modalContainer) document.body.appendChild(modalContainer);

      await loadScriptOnce('/static/script.js');
      if (typeof window.updateAuthUI === 'function') {
        try { window.updateAuthUI(); } catch (_) {}
      }
      // Ensure sidebar (including Genres flyout) is initialized on this page
      if (typeof window.setupSidebar === 'function') {
        try { window.setupSidebar(); } catch (_) {}
      }
      bootstrapHeaderInteractions();
    } catch (e) {
      console.warn('[genre] base shell inject failed:', e);
    }
  }

  function loadScriptOnce(src){
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = (e) => reject(e);
      document.body.appendChild(s);
    });
  }

  function qs(sel, root){ return (root||document).querySelector(sel); }

  function updateLogoForTheme() {
    const logo = document.querySelector('.logo');
    if (!logo) return;
    const dark = document.documentElement.classList.contains('dark');
    const target = dark ? '/static/images/Blackmode-logo.png' : '/static/images/logo.png';
    if (logo.src && (logo.src.endsWith('/Blackmode-logo.png') || logo.src.endsWith('/logo.png'))) {
      if (!logo.src.endsWith(target)) logo.src = target;
    } else {
      logo.src = target;
    }
  }

  function bootstrapHeaderInteractions() {
    // Sidebar open/close
    const hamburger = document.querySelector('.hamburger');
    const sidebar = document.getElementById('sidebar');
    const closeBtn = document.querySelector('#sidebar .sidebar-close-btn');
    if (hamburger && sidebar && !hamburger._bound) {
      hamburger._bound = true;
      hamburger.addEventListener('click', () => {
        // Prefer global sidebar handlers (adds overlay, blur, overflow fixes)
        if (typeof window.openSidebar === 'function') return window.openSidebar();
        const nowOpen = !sidebar.classList.contains('open');
        sidebar.classList.toggle('open');
        // Fallback: prevent horizontal scroll when open
        document.body.style.overflowX = nowOpen ? 'hidden' : '';
      });
    }
    if (closeBtn && sidebar && !closeBtn._bound) {
      closeBtn._bound = true;
      closeBtn.addEventListener('click', () => {
        if (typeof window.closeSidebar === 'function') return window.closeSidebar();
        sidebar.classList.remove('open');
        document.body.style.overflowX = '';
      });
    }

    // Sign in button -> open login modal
    const signInBtn = document.getElementById('signInBtn');
    if (signInBtn && !signInBtn._bound) {
      signInBtn._bound = true;
      signInBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof window.openModal === 'function') {
          window.openModal('login');
        } else if (typeof window.setupAuthModals === 'function') {
          window.setupAuthModals();
          setTimeout(() => window.openModal && window.openModal('login'), 50);
        }
      });
    }

    // Dark mode toggle
    const darkToggle = document.getElementById('darkModeToggle');
    if (darkToggle && !darkToggle._bound) {
      darkToggle._bound = true;
      darkToggle.addEventListener('click', () => {
        if (typeof window.toggleDarkMode === 'function') {
          try { window.toggleDarkMode(); return; } catch (_) {}
        }
        const root = document.documentElement;
        const enable = !root.classList.contains('dark');
        root.classList.toggle('dark', enable);
        try { localStorage.setItem('darkMode', enable ? 'enabled' : 'disabled'); } catch (_) {}
        const darkModeIcon = document.getElementById('darkModeIcon');
        if (darkModeIcon) {
          darkModeIcon.src = enable ? '/static/images/Light-mode.png' : '/static/images/Dark-mode.png';
        }
        updateLogoForTheme();
      });
      // Apply persisted theme if main script didn't
      try {
        const stored = localStorage.getItem('darkMode');
        const enable = stored === 'enabled';
        document.documentElement.classList.toggle('dark', enable);
        const darkModeIcon = document.getElementById('darkModeIcon');
        if (darkModeIcon) {
          darkModeIcon.src = enable ? '/static/images/Light-mode.png' : '/static/images/Dark-mode.png';
        }
        updateLogoForTheme();
        const root = document.documentElement;
        const mo = new MutationObserver(() => updateLogoForTheme());
        mo.observe(root, { attributes: true, attributeFilter: ['class'] });
      } catch (_) {}
    }
  }

  function getSlug(){
    const m = location.pathname.match(/^\/genre\/([^\/]+)\/?$/);
    return m ? decodeURIComponent(m[1]) : null;
  }

  async function fetchGenreShows(slug, { sort='new', order='desc', page=1, limit=24 }={}){
    const params = new URLSearchParams({ sort, order, page, limit });
    const r = await fetch(`/api/genres/${encodeURIComponent(slug)}/shows?${params.toString()}`);
    if (!r.ok) throw new Error('Failed to load genre');
    return await r.json();
  }

  function buildCard(show){
    const a = document.createElement('a');
    a.className = 'show-card';
    if (show.slug) a.href = `/${encodeURIComponent(show.slug)}/1/1`;
    else a.href = `watch.html?showId=${show.id}`;
    a.innerHTML = `
      <img src="${show.image_url || 'static/images/placeholders/episode-missing.png'}" alt="${show.title || 'Show'}" />
      <div class="card-overlay"></div>
      <div class="card-title">${show.title || ''}</div>
    `;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      if (show.slug) window.location.href = `/${encodeURIComponent(show.slug)}/1/1`;
      else window.location.href = `watch.html?showId=${show.id}`;
    });
    return a;
  }

  async function render(){
    await injectBaseShell();
    const slug = getSlug();
    if (!slug) return;

    const sortSel = qs('#sortSel');
    const grid = qs('#genreGrid');
    const titleEl = qs('#genreTitle');
    const subtitleEl = qs('#genreSubtitle');
    const pagerInner = qs('#pagerInner');

    let page = 1;
    let sort = 'new';
    let order = 'desc';

    function buildPager(total, page, limit){
      if (!pagerInner) return;
      const maxPage = Math.max(Math.ceil((total||0) / limit), 1);
      pagerInner.innerHTML = '';
      // Helper to make a pill
      const makeBtn = (label, targetPage, opts={}) => {
        const b = document.createElement('button');
        b.className = 'page-btn' + (opts.current ? ' current' : '');
        b.textContent = label;
        if (opts.disabled) b.disabled = true;
        b.addEventListener('click', (e) => {
          e.preventDefault();
          if (opts.disabled || targetPage === page) return;
          page = targetPage;
          load();
        });
        return b;
      };
      // Pages window: 1..3 for start; if beyond 3, show current window
      const windowSize = 3;
      let start = 1;
      if (page > windowSize) start = page - Math.floor(windowSize/2);
      if (start + windowSize - 1 > maxPage) start = Math.max(1, maxPage - windowSize + 1);
      const end = Math.min(maxPage, start + windowSize - 1);

      for (let p = start; p <= end; p++) {
        pagerInner.appendChild(makeBtn(String(p), p, { current: p === page }));
      }
      // Next › and Last »
      pagerInner.appendChild(makeBtn('›', Math.min(maxPage, page + 1), { disabled: page >= maxPage }));
      pagerInner.appendChild(makeBtn('»', maxPage, { disabled: page >= maxPage }));
    }

    async function load(){
      grid.innerHTML = '';
      grid.textContent = 'Loading…';
      try {
        const data = await fetchGenreShows(slug, { sort, order, page, limit: 24 });
        titleEl.textContent = data.genre?.name || 'Genre';
        subtitleEl.textContent = `${data.total} titles • Page ${data.page}`;
        grid.innerHTML = '';
        data.results.forEach(show => grid.appendChild(buildCard(show)));
        buildPager(data.total, data.page, data.limit);
      } catch (e) {
        grid.textContent = e.message;
      }
    }

    sortSel.addEventListener('change', () => {
      const v = sortSel.value;
      sort = v; // order left default per sort
      page = 1;
      load();
    });
    // Pager buttons are bound dynamically in buildPager()

    await load();
  }

  render();
})();
