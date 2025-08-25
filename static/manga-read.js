(function(){
  // Mount header/footer
  if (typeof loadBaseSection === 'function') {
    try { loadBaseSection('#header', 'header'); } catch(_) {}
    try { loadBaseSection('#footer', '#footer'); } catch(_) {}
  }

  const p = new URLSearchParams(location.search);
  const id = p.get('id');
  let ch = p.get('ch');

  const back = document.getElementById('backToDetail');
  const prevBtn = document.getElementById('prevChapter');
  const nextBtn = document.getElementById('nextChapter');
  const select = document.getElementById('chapterSelect');
  const titleEl = document.getElementById('mrTitle');
  const pagesEl = document.getElementById('mrPages');

  let chapters = []; // [{id,name}]

  function setTitle(t){ titleEl.textContent = t || ''; }

  function setPages(items){
    pagesEl.innerHTML = '';
    if (!Array.isArray(items) || !items.length){
      pagesEl.innerHTML = '<div class="manga-empty" style="text-align:center">No pages.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    items.forEach(it => {
      const img = document.createElement('img');
      img.className = 'mr-img';
      img.alt = it.title || '';
      img.loading = 'lazy';
      img.src = it.image || it.src || '';
      frag.appendChild(img);
    });
    pagesEl.appendChild(frag);
  }

  async function fetchDetail(){
    const r = await fetch(`/api/manga/${encodeURIComponent(id)}`);
    if (!r.ok) throw new Error('detail');
    return r.json();
  }
  async function fetchChapter(cid){
    const r = await fetch(`/api/manga/${encodeURIComponent(id)}/${encodeURIComponent(cid)}`);
    if (!r.ok) throw new Error('chapter');
    return r.json();
  }

  function syncSelect(){
    select.innerHTML = '';
    chapters.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c.id; opt.textContent = c.name || `Chapter ${c.id}`;
      if (String(c.id) === String(ch)) opt.selected = true;
      select.appendChild(opt);
    });
  }

  function findIndexById(cid){
    return chapters.findIndex(x => String(x.id) === String(cid));
  }

  async function loadAll(){
    if (!id || !ch){ titleEl.textContent = 'Missing id/chapter'; return; }
    try {
      const d = await fetchDetail();
      chapters = Array.isArray(d.chapterList) ? d.chapterList : [];
      setTitle(`${d.name || 'Manga'} • ${ch}`);
      syncSelect();
      const cdata = await fetchChapter(ch);
      setTitle(`${d.name || 'Manga'} • ${cdata.currentChapter || ch}`);
      setPages(Array.isArray(cdata.images) ? cdata.images : []);
    } catch (e) {
      titleEl.textContent = 'Failed to load.';
      pagesEl.innerHTML = '';
    }
  }

  // Events
  if (back) back.href = `/manga-detail.html?id=${encodeURIComponent(id||'')}`;
  if (select) select.onchange = () => {
    ch = select.value;
    const url = `${location.pathname}?id=${encodeURIComponent(id)}&ch=${encodeURIComponent(ch)}`;
    history.pushState({id,ch}, '', url);
    loadAll();
  };
  if (prevBtn) prevBtn.onclick = () => {
    const idx = findIndexById(ch);
    if (idx > 0){ ch = chapters[idx-1].id; select.value = ch; select.onchange(); }
  };
  if (nextBtn) nextBtn.onclick = () => {
    const idx = findIndexById(ch);
    if (idx >= 0 && idx < chapters.length-1){ ch = chapters[idx+1].id; select.value = ch; select.onchange(); }
  };

  window.addEventListener('popstate', ev => {
    if (ev.state){ ch = ev.state.ch; loadAll(); }
  });

  loadAll();
})();
