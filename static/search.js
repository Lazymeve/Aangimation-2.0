'use strict';

(function(){
  const qs = new URLSearchParams(window.location.search);
  const grid = document.getElementById('searchResultsGrid');
  const pagerInner = document.getElementById('searchPagerInner');
  const header = document.getElementById('searchHeader');

  let page = parseInt(qs.get('page') || '1', 10);
  if (!Number.isFinite(page) || page < 1) page = 1;
  let q = (qs.get('q') || '').trim();

  function buildPager(itemsLength, limit, total){
    if (!pagerInner) return;
    pagerInner.innerHTML = '';
    const makeBtn = (label, targetPage, opts={}) => {
      const b = document.createElement('button');
      b.className = 'page-btn' + (opts.current ? ' current' : '');
      b.textContent = label;
      if (opts.disabled) b.disabled = true;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        if (opts.disabled || targetPage === page) return;
        page = targetPage;
        runSearch();
      });
      return b;
    };
    // Current page
    pagerInner.appendChild(makeBtn(String(page), page, { current: true }));
    // Determine if more pages exist using total when available
    const effLimit = (limit||24);
    const maxPage = total && Number.isFinite(Number(total)) ? Math.max(1, Math.ceil(total / effLimit)) : null;
    const hasMore = maxPage ? page < maxPage : (itemsLength >= effLimit);
    const nextPage = maxPage ? Math.min(maxPage, page + 1) : (page + 1);
    const fastNext = maxPage ? maxPage : (page + 5);
    pagerInner.appendChild(makeBtn('›', nextPage, { disabled: !hasMore }));
    pagerInner.appendChild(makeBtn('»', fastNext, { disabled: !hasMore }));
  }

  function showLoading(){
    grid.innerHTML = '<div class="muted" style="padding:10px;">Loading…</div>';
  }

  function render(items, total){
    if (!items.length){
      grid.innerHTML = '<div class="muted" style="padding:10px;">No results</div>';
      buildPager(0, 24, total);
      return;
    }
    // Build cards like home page (.show-card with overlay + title)
    const placeholder = 'static/images/placeholders/episode-missing.png';
    const frag = document.createDocumentFragment();
    grid.classList.remove('card-grid');
    grid.classList.add('home-row-scroller');
    items.forEach(it => {
      const a = document.createElement('a');
      a.className = 'show-card';
      a.href = it.slug ? `/${encodeURIComponent(it.slug)}/1/1` : (it.id ? `watch.html?showId=${it.id}` : '#');
      a.title = it.title || '';
      const img = document.createElement('img');
      img.src = it.image_url || placeholder;
      img.alt = it.title || 'Show';
      const overlay = document.createElement('div');
      overlay.className = 'card-overlay';
      const label = document.createElement('div');
      label.className = 'card-title';
      label.textContent = it.title || '';
      a.appendChild(img);
      a.appendChild(overlay);
      a.appendChild(label);
      a.addEventListener('click', function(e){ e.preventDefault(); window.location.href = a.href; });
      frag.appendChild(a);
    });
    grid.innerHTML = '';
    grid.appendChild(frag);
    buildPager(items.length, 24, total);
  }

  async function runSearch(){
    const params = new URLSearchParams({ q, page: String(page), limit: '24', onlyLocal: '1' });
    const url = `/api/shows/search?${params.toString()}`;
    if (header) header.textContent = q ? `Results for "${q}"` : '';
    window.history.replaceState({}, '', `/search.html?${params.toString()}`);
    showLoading();
    try {
      const res = await fetch(url);
      const json = await res.json();
      const items = Array.isArray(json.results) ? json.results : [];
      const total = Number(json.total || 0);
      render(items, total);
    } catch (e) {
      grid.innerHTML = '<div class="muted" style="padding:10px;">Search failed</div>';
      buildPager(0, 24, 0);
    }
  }

  // Auto-run if URL has q
  if (q) runSearch();
})();
