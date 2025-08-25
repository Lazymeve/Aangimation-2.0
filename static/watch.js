// watch.js: Handles watch page UI and logic

const params = new URLSearchParams(window.location.search);
let showId = params.get('showId');
let urlSlug = null;
let prettySeason = null;
let prettyEpisode = null;
let isAdFree = false; // from /api/me
// Parse pretty URL: /:slug/:season/:episode
(() => {
  const m = location.pathname.match(/^\/(.+?)\/(\d+)\/(\d+)\/?$/);
  if (m) {
    urlSlug = decodeURIComponent(m[1]);
    prettySeason = parseInt(m[2], 10);
    prettyEpisode = parseInt(m[3], 10);
  }
})();
let currentSeason = null;
let currentEpisodeId = null;
let currentEpisode = null;
let allSeasons = {};
let allServers = [];
let heartbeatTimer = null;

function startContinueWatchingHeartbeat() {
  stopContinueWatchingHeartbeat();
  // Send immediately, then every 30s
  postContinueWatchingHeartbeat();
  heartbeatTimer = setInterval(postContinueWatchingHeartbeat, 30000);
  window.addEventListener('beforeunload', postContinueWatchingHeartbeat, { once: true });
}

function stopContinueWatchingHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function postContinueWatchingHeartbeat() {
  try {
    if (!showId) return;
    const payload = {
      show_id: Number(showId),
      // Minimal marker; replace with real time if you later integrate a player with timeupdate
      progress_seconds: 1,
      season_number: currentSeason || prettySeason || 1,
      episode_number: (currentEpisode && currentEpisode.episode_number) || prettyEpisode || 1
      // duration_seconds: can be set if you have it
    };
    await fetch('/api/continue_watching', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(payload)
    });
  } catch (_) { /* ignore */ }
}

async function injectBaseShell() {
  // Pull header/sidebar/footer/modals from base.html so the layout matches the site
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

    const app = document.getElementById('watchApp');
    if (header) document.body.insertBefore(header, document.body.firstChild);
    if (darkToggle) document.body.insertBefore(darkToggle, document.body.firstChild.nextSibling);
    if (sidebar) document.body.insertBefore(sidebar, app);
    if (app && footer) document.body.appendChild(footer);
    if (modalOverlay) document.body.appendChild(modalOverlay);
    if (modalContainer) document.body.appendChild(modalContainer);

    // Dynamically load the main site script after elements exist
    await loadScriptOnce('/static/script.js');
    // Try to run site init bits if available
    if (typeof window.updateAuthUI === 'function') {
      try { window.updateAuthUI(); } catch (_) {}
    }
    // Ensure sidebar (including Genres flyout) is initialized on this page
    if (typeof window.setupSidebar === 'function') {
      try { window.setupSidebar(); } catch (_) {}
    }
    bootstrapHeaderInteractions();
  } catch (e) {
    console.warn('[watch] Failed to inject base shell:', e);
  }
}

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = (e) => reject(e);
    document.body.appendChild(s);
  });
}

function bootstrapHeaderInteractions() {
  // Sidebar open/close
  const hamburger = document.querySelector('.hamburger');
  const sidebar = document.getElementById('sidebar');
  const closeBtn = document.querySelector('#sidebar .sidebar-close-btn');
  if (hamburger && sidebar && !hamburger._bound) {
    hamburger._bound = true;
    hamburger.addEventListener('click', () => {
      sidebar.classList.toggle('open');
    });
  }
  if (closeBtn && sidebar && !closeBtn._bound) {
    closeBtn._bound = true;
    closeBtn.addEventListener('click', () => sidebar.classList.remove('open'));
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
      // Fallback: toggle :root.dark class and persist in 'darkMode'
      const root = document.documentElement;
      const enable = !root.classList.contains('dark');
      root.classList.toggle('dark', enable);
      try { localStorage.setItem('darkMode', enable ? 'enabled' : 'disabled'); } catch (_) {}
      // Try to update icon like main script
      const darkModeIcon = document.getElementById('darkModeIcon');
      if (darkModeIcon) {
        darkModeIcon.src = enable ? '/static/images/Light-mode.png' : '/static/images/Dark-mode.png';
      }
      // Ensure logo swaps accordingly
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
      // Observe changes to html class to keep logo in sync, even when global script toggles
      const root = document.documentElement;
      const mo = new MutationObserver(() => updateLogoForTheme());
      mo.observe(root, { attributes: true, attributeFilter: ['class'] });
    } catch (_) {}
  }
}

function updateLogoForTheme() {
  const logo = document.querySelector('.logo');
  if (!logo) return;
  const dark = document.documentElement.classList.contains('dark');
  const target = dark ? '/static/images/Blackmode-logo.png' : '/static/images/logo.png';
  if (logo.src && (logo.src.endsWith('/Blackmode-logo.png') || logo.src.endsWith('/logo.png'))) {
    if (!logo.src.endsWith(target)) logo.src = target;
  } else {
    // If absolute URL or cache-busted, force set
    logo.src = target;
  }
}

async function fetchShowInfo() {
  if (urlSlug && !showId) {
    // Resolve slug -> showId
    const r = await fetch(`/api/shows/slug/${encodeURIComponent(urlSlug)}`);
    if (!r.ok) throw new Error('Show not found');
    const sj = await r.json();
    showId = sj.id;
    return sj;
  }
  const res = await fetch(`/api/shows/${showId}`);
  if (!res.ok) throw new Error('Show not found');
  return await res.json();
}

async function fetchSeasons() {
  const res = await fetch(`/api/shows/${showId}/seasons`);
  if (!res.ok) throw new Error('Episodes not found');
  return await res.json();
}

async function fetchServers(episodeId) {
  const res = await fetch(`/api/episodes/${episodeId}/servers`);
  if (!res.ok) return [];
  return await res.json();
}

function renderSidebar(seasons, selectedSeason, selectedEpisodeId) {
  const sidebar = document.getElementById('watchSidebar');
  sidebar.innerHTML = '';
  // Season switcher
  const seasonKeys = Object.keys(seasons).sort((a,b)=>a-b);
  const seasonSel = document.createElement('select');
  for (const s of seasonKeys) {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = `Season ${s}`;
    if (parseInt(s) === selectedSeason) opt.selected = true;
    seasonSel.appendChild(opt);
  }
  seasonSel.onchange = () => {
    currentSeason = parseInt(seasonSel.value);
    renderSidebar(seasons, currentSeason, selectedEpisodeId);
    renderEpisodes(seasons, currentSeason, selectedEpisodeId);
  };
  sidebar.appendChild(seasonSel);
  // Episode buttons
  renderEpisodes(seasons, selectedSeason, selectedEpisodeId);
}

function renderEpisodes(seasons, season, selectedEpisodeId) {
  const sidebar = document.getElementById('watchSidebar');
  let epWrap = document.getElementById('epWrap');
  if (epWrap) epWrap.remove();
  epWrap = document.createElement('div');
  epWrap.id = 'epWrap';
  const list = seasons[season] || [];
  for (const ep of list) {
    const btn = document.createElement('button');
    btn.textContent = ep.episode_number;
    btn.className = 'ep-btn' + (ep.id === selectedEpisodeId ? ' active' : '');
    btn.onclick = () => {
      // Navigate using pretty URL when slug available
      if (urlSlug) {
        const href = `/${urlSlug}/${season}/${ep.episode_number}`;
        history.pushState({}, '', href);
        // Re-run main flow for new ep
        loadEpisodeBy(season, ep.episode_number);
      } else {
        window.location.search = `?showId=${showId}&season=${season}&episode=${ep.episode_number}`;
      }
    };
    epWrap.appendChild(btn);
  }
  sidebar.appendChild(epWrap);
}

async function loadEpisodeBy(season, epNumber) {
  const episodes = allSeasons[season] || [];
  const episode = episodes.find(e=>e.episode_number===epNumber) || episodes[0];
  if (!episode) return;
  currentSeason = season;
  currentEpisodeId = episode.id;
  currentEpisode = episode;
  allServers = await fetchServers(currentEpisodeId);
  renderSidebar(allSeasons, currentSeason, currentEpisodeId);
  renderPlayer(allServers, episode);
  renderServerBar(allServers);
  renderEpisodeStatus(episode);
}

function renderPlayer(servers, ep) {
  const playerContainer = document.getElementById('playerContainer');
  playerContainer.innerHTML = '';
  if (!servers.length) {
    playerContainer.innerHTML = '<div class="no-server">No servers found for this episode.</div>';
    return;
  }
  // Use first server by default
  const iframe = document.createElement('iframe');
  iframe.src = servers[0].link;
  if (isAdFree) {
    iframe.referrerPolicy = 'origin';
  }
  iframe.allowFullscreen = true;
  iframe.className = 'video-player';
  playerContainer.appendChild(iframe);
}

function renderServerBar(servers) {
  const bar = document.getElementById('serverBar');
  bar.innerHTML = '';
  for (const srv of servers) {
    const btn = document.createElement('button');
    btn.textContent = srv.server_name;
    btn.onclick = () => {
      document.querySelector('.video-player').src = srv.link;
    };
    bar.appendChild(btn);
  }
}

function renderEpisodeStatus(ep) {
  const status = document.getElementById('episodeStatus');
  status.innerHTML = `You're watching <b>Episode ${ep.episode_number}</b>.`;
}

function renderShowInfo(show) {
  const info = document.getElementById('showInfo');
  info.innerHTML = `
    <div class="show-info-row">
      <img class="show-poster" src="${show.image_url || ''}" alt="${show.title}">
      <div class="show-meta">
        <h2>${show.title}</h2>
        <div class="show-genres">${show.genres.map(g=>`<span class='genre-chip'>${g}</span>`).join(' ')}</div>
        <div class="show-desc">${show.description || ''}</div>
        <div class="show-actions" style="margin-top:0.75em;display:flex;gap:0.5em;flex-wrap:wrap;">
          <button id="watchlistToggle" class="btn watchlist-btn" data-show-id="${show.id}">+ Watchlist</button>
        </div>
      </div>
    </div>
  `;
}

async function updateWatchlistButton(showId) {
  const btn = document.getElementById('watchlistToggle');
  if (!btn) return;
  try {
    const r = await fetch(`/api/watchlist/${showId}`, { credentials: 'include' });
    const j = await r.json();
    const inWL = !!j.inWatchlist;
    btn.textContent = inWL ? '✓ In Watchlist' : '+ Watchlist';
    btn.classList.toggle('active', inWL);
    btn.dataset.inWatchlist = inWL ? '1' : '0';
  } catch (_) {
    btn.textContent = '+ Watchlist';
    btn.dataset.inWatchlist = '0';
  }
}

function bindWatchlistButton(showId) {
  const btn = document.getElementById('watchlistToggle');
  if (!btn || btn._bound) return;
  btn._bound = true;
  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    const inWL = btn.dataset.inWatchlist === '1';
    try {
      btn.disabled = true;
      if (inWL) {
        const r = await fetch(`/api/watchlist/${showId}`, { method: 'DELETE', credentials: 'include' });
        if (r.status === 401) {
          if (typeof window.openModal === 'function') window.openModal('login');
          else if (typeof window.setupAuthModals === 'function') { window.setupAuthModals(); setTimeout(()=>window.openModal && window.openModal('login'), 50); }
        }
      } else {
        const r = await fetch(`/api/watchlist/${showId}`, { method: 'POST', credentials: 'include' });
        if (r.status === 401) {
          if (typeof window.openModal === 'function') window.openModal('login');
          else if (typeof window.setupAuthModals === 'function') { window.setupAuthModals(); setTimeout(()=>window.openModal && window.openModal('login'), 50); }
        }
      }
    } finally {
      btn.disabled = false;
      updateWatchlistButton(showId);
    }
  });
}

async function main() {
  // Ensure site header/sidebar/footer are present and scripts loaded
  await injectBaseShell();
  // Determine ad-free eligibility
  try {
    const r = await fetch('/api/me', { credentials: 'include' });
    if (r.ok) {
      const j = await r.json();
      isAdFree = !!(j && j.ad_free);
    }
  } catch (_) { /* leave isAdFree false on error */ }
  const show = await fetchShowInfo();
  allSeasons = await fetchSeasons();
  // Parse season/episode from URL
  const urlSeason = urlSlug ? prettySeason : parseInt(params.get('season'), 10);
  const urlEpisode = urlSlug ? prettyEpisode : parseInt(params.get('episode'), 10);
  const seasonKeys = Object.keys(allSeasons).sort((a,b)=>a-b);
  currentSeason = urlSeason && allSeasons[urlSeason] ? urlSeason : parseInt(seasonKeys[0]);
  let episodes = allSeasons[currentSeason];
  let episode = episodes[0];
  if (urlEpisode && episodes.find(e=>e.episode_number===urlEpisode)) {
    episode = episodes.find(e=>e.episode_number===urlEpisode);
  }
  currentEpisodeId = episode.id;
  currentEpisode = episode;
  allServers = await fetchServers(currentEpisodeId);

  renderSidebar(allSeasons, currentSeason, currentEpisodeId);
  renderPlayer(allServers, episode);
  renderServerBar(allServers);
  renderEpisodeStatus(episode);
  renderShowInfo(show);
  // Watchlist UI
  bindWatchlistButton(show.id);
  updateWatchlistButton(show.id);
  // Start heartbeat to record viewing activity
  startContinueWatchingHeartbeat();
}

main().catch(e => {
  document.body.innerHTML = `<div class='error'>${e.message}</div>`;
});

// --- Show search integration ---
let showSearchState = { page: 1, limit: 24, q: '', onlyLocal: false, loading: false };

function initShowSearch() {
  const form = document.getElementById('showSearchForm');
  const input = document.getElementById('showSearchInput');
  const onlyLocal = document.getElementById('showOnlyLocal');
  const prevBtn = document.getElementById('showPrev');
  const nextBtn = document.getElementById('showNext');
  const pager = document.getElementById('showSearchPager');
  if (!form || !input || !onlyLocal || !prevBtn || !nextBtn || !pager) return;

  // Prefill from URL q if present
  const urlQ = new URLSearchParams(location.search).get('q') || '';
  if (urlQ) input.value = urlQ;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    showSearchState.q = (input.value || '').trim();
    showSearchState.onlyLocal = !!onlyLocal.checked;
    showSearchState.page = 1;
    runShowSearch();
  });
  prevBtn.addEventListener('click', () => {
    if (showSearchState.page > 1) { showSearchState.page -= 1; runShowSearch(); }
  });
  nextBtn.addEventListener('click', () => {
    showSearchState.page += 1; runShowSearch();
  });
}

async function runShowSearch() {
  const msg = document.getElementById('showSearchMsg');
  const grid = document.getElementById('showSearchResults');
  const pager = document.getElementById('showSearchPager');
  if (!grid || !msg || !pager) return;
  const q = showSearchState.q;
  if (!q) {
    msg.style.display = 'block';
    msg.textContent = 'Enter a title to search shows...';
    grid.innerHTML = '';
    pager.style.display = 'none';
    return;
  }
  try {
    showSearchState.loading = true;
    msg.style.display = 'block';
    msg.textContent = 'Searching...';
    grid.innerHTML = '';
    const params = new URLSearchParams({ q, page: String(showSearchState.page), limit: String(showSearchState.limit) });
    if (showSearchState.onlyLocal) params.set('onlyLocal', 'true');
    const r = await fetch(`/api/shows/search?${params.toString()}`);
    const j = await r.json();
    const results = Array.isArray(j.results) ? j.results : [];
    renderShowSearchResults(results);
    msg.style.display = results.length ? 'none' : 'block';
    msg.textContent = results.length ? '' : 'No results.';
    pager.style.display = results.length ? 'flex' : 'none';
  } catch (e) {
    msg.style.display = 'block';
    msg.textContent = 'Search failed.';
    console.warn('[search]', e);
  } finally {
    showSearchState.loading = false;
  }
}

function renderShowSearchResults(results) {
  const grid = document.getElementById('showSearchResults');
  if (!grid) return;
  const dark = document.documentElement.classList.contains('dark');
  grid.innerHTML = '';
  for (const it of results) {
    const card = document.createElement('div');
    card.style.background = 'var(--cards)';
    card.style.borderRadius = '12px';
    card.style.overflow = 'hidden';
    card.style.boxShadow = '0 6px 20px rgba(0,0,0,.18)';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';

    const img = document.createElement('img');
    img.src = it.image_url || '/static/images/placeholders/poster-missing.png';
    img.alt = it.title || '';
    img.style.width = '100%';
    img.style.aspectRatio = '3/4';
    img.style.objectFit = 'cover';
    card.appendChild(img);

    const body = document.createElement('div');
    body.style.padding = '8px 10px';
    const title = document.createElement('div');
    title.textContent = it.title || 'Untitled';
    title.style.fontWeight = '700';
    body.appendChild(title);

    const sub = document.createElement('div');
    sub.style.opacity = '.8';
    sub.style.fontSize = '.9em';
    sub.textContent = it.release_year ? String(it.release_year) : '';
    body.appendChild(sub);

    // Click handling for local vs remote
    if (it.id) {
      card.style.cursor = 'pointer';
      card.addEventListener('click', () => {
        window.location.href = `/watch.html?showId=${encodeURIComponent(it.id)}`;
      });
    } else {
      const badge = document.createElement('div');
      badge.textContent = 'Remote (TMDB)';
      badge.style.marginTop = '6px';
      badge.style.fontSize = '.8em';
      badge.style.opacity = '.8';
      body.appendChild(badge);
    }
    grid.appendChild(card);
    card.appendChild(body);
  }
}
