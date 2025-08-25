(function(){
  // Mount header/footer
  if (typeof loadBaseSection === 'function') {
    try { loadBaseSection('#header', 'header'); } catch(_) {}
    try { loadBaseSection('#footer', '#footer'); } catch(_) {}
  }

  const params = new URLSearchParams(location.search);
  const id = params.get('id');
  const hero = document.getElementById('mdHero');
  const list = document.getElementById('chapterList');

  function esc(s){ return (s||'').toString().replace(/[&<>]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c])); }

  async function loadDetail(){
    if (!id){ hero.innerHTML = '<div class="manga-empty">Missing id</div>'; return; }
    hero.innerHTML = '<div class="manga-empty">Loading…</div>';
    try {
      const r = await fetch(`/api/manga/${encodeURIComponent(id)}`);
      const d = await r.json();
      // d = { imageUrl, name, author, status, updated, view, genres[], chapterList[] }
      hero.innerHTML = `
        <img class="md-cover" src="${esc(d.imageUrl)||'static/images/placeholders/show-missing.png'}" alt="${esc(d.name)}">
        <div>
          <div class="md-title">${esc(d.name||'Manga')}</div>
          <div class="md-meta">${[d.author, d.status, d.updated, d.view].filter(Boolean).map(esc).join(' • ')}</div>
          <div class="md-genres">${Array.isArray(d.genres)? d.genres.map(g=>`<span class="md-chip">${esc(g)}</span>`).join(''): ''}</div>
        </div>`;

      list.innerHTML = '';
      const items = Array.isArray(d.chapterList) ? d.chapterList : [];
      if (!items.length) { list.innerHTML = '<div class="manga-empty">No chapters found.</div>'; return; }
      const frag = document.createDocumentFragment();
      items.forEach(ch => {
        const div = document.createElement('div');
        div.className = 'chapter-item';
        const a = document.createElement('a');
        a.href = `/manga-read.html?id=${encodeURIComponent(id)}&ch=${encodeURIComponent(ch.id)}`;
        a.textContent = ch.name || `Chapter ${ch.id}`;
        const meta = document.createElement('span');
        meta.style.color = 'var(--muted-text)';
        meta.textContent = [ch.view, ch.createdAt].filter(Boolean).join(' • ');
        div.appendChild(a); div.appendChild(meta);
        frag.appendChild(div);
      });
      list.appendChild(frag);
    } catch (e) {
      hero.innerHTML = '<div class="manga-empty">Failed to load.</div>';
      list.innerHTML = '';
    }
  }

  loadDetail();
})();
