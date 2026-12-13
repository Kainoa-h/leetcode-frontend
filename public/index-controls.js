const form = document.querySelector('[data-controls]');
const list = document.querySelector('[data-list]');
const status = document.querySelector('[data-results]');

if (form && list && status) {
  const search = form.elements.namedItem('search');
  const mode = form.querySelector('[data-search-mode]');
  const basicControls = form.querySelector('[data-basic-controls]');
  const deepControls = form.querySelector('[data-deep-controls]');
  const modifiers = [...deepControls.querySelectorAll('[data-modifier]')];
  const example = document.querySelector('[data-deep-empty]');
  const anchor = document.querySelector('[data-controls-anchor]');
  const initial = [...list.children];
  const rows = new Map(
    [...list.querySelectorAll('[data-question]')].map((row) => [
      Number(row.dataset.id),
      row,
    ]),
  );
  const monthFormatter = new Intl.DateTimeFormat('en', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

  let deep = false;
  let basicQuery = search.value;
  let deepQuery = '';
  const basicPlaceholder = search.placeholder;
  let worker;
  let semanticStatus;
  let requestId = 0;
  let resultMessage;
  let timer;

  function revealResults() {
    if (anchor?.getBoundingClientRect().top < 0) {
      anchor.scrollIntoView({ behavior: 'instant' });
    }
  }

  function renderRows(ids, sort, groups) {
    const comparators = {
      'id-asc': (a, b) => a - b,
      'id-desc': (a, b) => b - a,
      updated: (a, b) =>
        rows.get(b).dataset.updated.localeCompare(rows.get(a).dataset.updated),
      title: (a, b) =>
        rows.get(a).dataset.title.localeCompare(rows.get(b).dataset.title),
      revisions: (a, b) =>
        Number(rows.get(b).dataset.revisions) -
        Number(rows.get(a).dataset.revisions),
    };
    if (comparators[sort]) ids.sort((a, b) => comparators[sort](a, b) || a - b);
    revealResults();
    const fragment = document.createDocumentFragment();
    let previousMonth;
    for (const id of ids) {
      const row = rows.get(id);
      const month = row.dataset.updated.slice(0, 7);
      if (sort === 'updated' && month !== previousMonth) {
        const divider = document.createElement('div');
        divider.className = 'month-divider';
        divider.textContent = month
          ? monthFormatter.format(new Date(`${month}-01T00:00:00Z`))
          : 'No date';
        fragment.append(divider);
        previousMonth = month;
      }
      row.querySelector('[data-search-evidence]')?.remove();
      if (groups) row.append(renderEvidence(groups.get(id)));
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    return ids.length
      ? `${ids.length} ${ids.length === 1 ? 'question' : 'questions'} found.`
      : 'No questions found.';
  }

  function renderBasic() {
    const data = new FormData(form);
    const query = search.value.trim().toLowerCase().replace(/\s+/g, ' ');
    const numericId = /^#?\d+$/.test(query)
      ? Number(query.replace('#', ''))
      : null;
    const language = data.get('language');
    const favorite = data.has('favorites');
    const wrong = data.has('wrong');
    const sort = data.get('sort');
    if (!query && !language && !favorite && !wrong && sort === 'updated') {
      revealResults();
      for (const row of rows.values())
        row.querySelector('[data-search-evidence]')?.remove();
      list.replaceChildren(...initial);
      status.textContent = '';
      return;
    }

    const ids = [];
    for (const [id, row] of rows) {
      if (
        numericId !== null
          ? id !== numericId
          : !row.dataset.title.includes(query)
      )
        continue;
      if (favorite && row.dataset.favorite !== 'true') continue;
      if (language && !row.dataset.languages.split(' ').includes(language))
        continue;
      if (
        wrong &&
        !(language
          ? row.dataset.wrongLanguages.split(' ').includes(language)
          : row.dataset.wrongLanguages)
      )
        continue;
      ids.push(id);
    }
    status.textContent = renderRows(ids, sort);
  }

  function renderEvidence(hits) {
    const evidence = document.createElement('div');
    evidence.className = 'search-evidence';
    evidence.dataset.searchEvidence = '';
    evidence.append(renderRevisionList(hits.slice(0, 1)));
    if (hits.length > 1) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      const remaining = hits.length - 1;
      summary.textContent = `${remaining} more ${remaining === 1 ? 'revision' : 'revisions'}`;
      details.append(summary, renderRevisionList(hits.slice(1)));
      evidence.append(details);
    }
    return evidence;
  }

  function renderRevisionList(hits) {
    const revisions = document.createElement('ul');
    for (const hit of hits) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = `/problems/${hit.id}/${encodeURIComponent(hit.language)}/#revision-${encodeURIComponent(hit.sha)}`;
      link.textContent = `${hit.language} · ${hit.approach} · ${hit.sha.slice(0, 7)}`;
      item.append(link);
      if (hit.wrong) {
        const wrong = document.createElement('span');
        wrong.className = 'wrong';
        wrong.textContent = ' · Marked incorrect';
        item.append(wrong);
      }
      if (hit.change) {
        const summary = document.createElement('p');
        summary.textContent = hit.change;
        item.append(summary);
      }
      const concepts = [
        ...new Set([
          hit.algorithms[0],
          hit.structures[0],
          hit.techniques[0],
          hit.style[0],
        ]),
      ].filter(Boolean);
      if (concepts.length) {
        const tags = document.createElement('p');
        tags.textContent = concepts.join(' · ');
        item.append(tags);
      }
      revisions.append(item);
    }
    return revisions;
  }

  function loadingMessage() {
    if (semanticStatus === 'loading') return 'Loading deep search…';
    if (semanticStatus === 'unavailable')
      return 'Semantic search is unavailable.';
    return '';
  }

  function renderDeepStatus() {
    status.textContent = [resultMessage, loadingMessage()]
      .filter(Boolean)
      .join(' ');
  }

  function workerError() {
    window.clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
    semanticStatus = undefined;
    if (!deep) return;
    list.removeAttribute('aria-busy');
    status.textContent =
      'Deep search is unavailable. Edit your search to retry.';
  }

  function startWorker() {
    if (worker) return;
    const instance = new window.Worker('/search-worker.js', { type: 'module' });
    worker = instance;
    semanticStatus = 'loading';
    instance.addEventListener('error', () => {
      if (worker === instance) workerError();
    });
    instance.addEventListener('message', ({ data }) => {
      if (worker !== instance) return;
      if (data.error) {
        if (data.id === undefined || data.id === requestId) workerError();
        return;
      }
      if (data.semanticStatus) {
        semanticStatus = data.semanticStatus;
        if (deep && (!search.value.trim() || resultMessage)) renderDeepStatus();
      }
      if (!deep || data.id !== requestId || !data.hits) return;
      const groups = new Map();
      for (const hit of data.hits) {
        if (!rows.has(hit.id)) continue;
        if (!groups.has(hit.id)) groups.set(hit.id, []);
        groups.get(hit.id).push(hit);
      }
      list.removeAttribute('aria-busy');
      resultMessage = renderRows([...groups.keys()], 'relevance', groups);
      renderDeepStatus();
    });
  }

  function canonicalModifier(word) {
    return word
      .toLowerCase()
      .replace(/^is:favou?rites?$/, 'is:favourite')
      .replace(/^is:incorrect$/, 'is:wrong')
      .replace(/^language:/, 'lang:');
  }

  function syncModifiers() {
    const words = new Set(
      search.value.trim().split(/\s+/).map(canonicalModifier),
    );
    for (const modifier of modifiers) {
      modifier.setAttribute(
        'aria-pressed',
        String(words.has(modifier.dataset.modifier)),
      );
    }
  }

  function update(debounceBasic = false) {
    window.clearTimeout(timer);
    const id = ++requestId;
    resultMessage = '';
    list.removeAttribute('aria-busy');
    if (!deep) {
      if (debounceBasic) timer = window.setTimeout(renderBasic, 130);
      else renderBasic();
      return;
    }

    const query = search.value.trim();
    example.hidden = Boolean(query);
    syncModifiers();
    if (!query) {
      revealResults();
      list.replaceChildren();
    }

    try {
      startWorker();
      if (!query) {
        worker.postMessage({ id });
        renderDeepStatus();
        return;
      }

      list.setAttribute('aria-busy', 'true');
      status.textContent = loadingMessage() || 'Searching…';
      timer = window.setTimeout(() => {
        try {
          worker.postMessage({ id, query });
        } catch {
          workerError();
        }
      }, 130);
    } catch {
      workerError();
    }
  }

  mode.addEventListener('click', () => {
    if (deep) deepQuery = search.value;
    else basicQuery = search.value;
    deep = !deep;
    mode.setAttribute('aria-pressed', String(deep));
    basicControls.hidden = deep;
    deepControls.hidden = !deep;
    if (!deep) example.hidden = true;
    search.value = deep ? deepQuery : basicQuery;
    search.placeholder = deep
      ? 'Code, commits, or approaches'
      : basicPlaceholder;
    if (deep && search.value.trim()) {
      revealResults();
      list.replaceChildren();
    }
    update();
  });

  for (const modifier of modifiers) {
    modifier.addEventListener('click', () => {
      const token = modifier.dataset.modifier;
      const active = modifier.getAttribute('aria-pressed') === 'true';
      const tokens = search.value.trim().split(/\s+/).filter(Boolean);
      const remaining = tokens.filter((word) => {
        const canonical = canonicalModifier(word);
        return (
          canonical !== token &&
          (active ||
            !token.startsWith('lang:') ||
            !canonical.startsWith('lang:'))
        );
      });
      if (!active) remaining.unshift(token);
      search.value = remaining.join(' ');
      update();
    });
  }

  example
    .querySelector('[data-search-example]')
    .addEventListener('click', (event) => {
      search.value = event.currentTarget.dataset.searchExample;
      update();
      search.focus({ preventScroll: true });
    });

  form.addEventListener('input', (event) => update(event.target === search));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    update();
  });
}
