(function(){
  // Mount header/footer from base
  if (typeof loadBaseSection === 'function') {
    try { loadBaseSection('#header', 'header'); } catch(_) {}
    try { loadBaseSection('#footer', '#footer'); } catch(_) {}
  }

  const results = document.getElementById('mangaResults');
  const msg = document.getElementById('mangaMsg');
  const pager = document.getElementById('mangaPager');
  const prevBtn = document.getElementById('mangaPrev');
  const nextBtn = document.getElementById('mangaNext');
  const searchForm = document.getElementById('mangaSearchForm');
  const searchInput = document.getElementById('mangaSearchInput');
  const reloadBtn = document.getElementById('mangaReloadBtn');

  let current = { mode: 'popular', q: '', page: 1, onlyLocal: false };

  function setMsg(text){
    if (!msg) return;
    msg.style.display = text ? 'block' : 'none';
    msg.textContent = text || '';
  }

  function cardHtml(item){
    const title = item.title || item.name || 'Manga';
    const image = item.image || item.image_url || item.cover || 'static/images/placeholders/show-missing.png';
    const chapter = item.chapter || item.latest_chapter || '';
    const view = item.view || '';
    const id = item.id || item.slug || '';
    return `
      <div class="manga-card">
        <img class="manga-thumb" src="${image}" alt="${title}">
        <div class="manga-body">
          <div class="manga-title">${title}</div>
          <div class="manga-sub">${[chapter, view].filter(Boolean).join(' • ')}</div>
          <div style="margin-top:10px;display:flex;gap:8px">
            <a class="btn" href="/manga-detail.html?id=${encodeURIComponent(id)}">Details</a>
          </div>
        </div>
      </div>`;
  }

  function renderList(items){
    results.innerHTML = '';
    if (!Array.isArray(items) || !items.length){
      setMsg('No results.');
      return;
    }
    setMsg('');
    results.innerHTML = items.map(cardHtml).join('');
  }

  async function loadPopular(page){
    setMsg('Loading…');
    try {
      const qs = new URLSearchParams({
        type: 'latest',
        category: 'None',
        state: 'None',
        page: String(page || 1),
        onlyLocal: current.onlyLocal ? '1' : '0'
      }).toString();
      const r = await fetch(`/api/manga/list?${qs}`);
      const data = await r.json();
      // Try common shapes
      const items = Array.isArray(data) ? data : (data.mangaList || data.results || data.items || []);
      renderList(items);
    } catch (e) {
      setMsg('Failed to load manga list.');
    }
  }

  async function loadSearch(q, page){
    setMsg('Searching…');
    try {
      const qs = new URLSearchParams({ q, page: String(page||1), onlyLocal: current.onlyLocal ? '1' : '0' }).toString();
      const r = await fetch(`/api/manga/search?${qs}`);
      const data = await r.json();
      const items = Array.isArray(data) ? data : (data.mangaList || data.results || data.items || []);
      renderList(items);
    } catch (e) {
      setMsg('Search failed.');
    }
  }

  function applyState(push){
    const params = new URLSearchParams();
    params.set('page', String(current.page));
    if (current.onlyLocal) params.set('onlyLocal', '1'); else params.set('onlyLocal', '0');
    if (current.mode === 'search' && current.q) params.set('q', current.q);
    const url = `${location.pathname}?${params.toString()}`;
    if (push) history.pushState(current, '', url);
    if (current.mode === 'search') loadSearch(current.q, current.page); else loadPopular(current.page);
  }

  // Events
  if (prevBtn) prevBtn.onclick = () => {
    if (current.page > 1){ current.page -= 1; applyState(true); }
  };
  if (nextBtn) nextBtn.onclick = () => { current.page += 1; applyState(true); };
  if (reloadBtn) reloadBtn.onclick = () => { current.mode = 'popular'; current.page = 1; applyState(true); };
  if (searchForm) searchForm.onsubmit = (e) => {
    e.preventDefault();
    const q = (searchInput.value || '').trim();
    if (!q) return;
    current.mode = 'search';
    current.q = q;
    current.page = 1;
    applyState(true);
  };

  // Initialize from URL
  (function initFromUrl(){
    const p = new URLSearchParams(location.search);
    const q = (p.get('q')||'').trim();
    const page = parseInt(p.get('page')||'1', 10) || 1;
    current.page = Math.max(1, page);
    const ol = p.get('onlyLocal');
    if (ol !== null) {
      const v = String(ol).toLowerCase();
      current.onlyLocal = v === '1' || v === 'true';
    }
    if (q){ current.mode = 'search'; current.q = q; }
    applyState(false);
  })();

  // Handle back/forward
  window.addEventListener('popstate', (ev) => {
    if (ev.state){ current = ev.state; applyState(false); }
  });
})();
