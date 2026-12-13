const form = document.querySelector('[data-controls]');
const list = document.querySelector('[data-list]');
const status = document.querySelector('[data-results]');

if (form && list && status) {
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

  let worker;
  let requestId = 0;
  let timer;
  let pending;

  function setStatus(message) {
    status.textContent = message;
  }

  function showMatches(matches, sort, showEvidence, semanticStatus) {
    const groups = new Map();
    for (const hit of matches) {
      if (!rows.has(hit.id)) continue;
      if (!groups.has(hit.id)) groups.set(hit.id, []);
      groups.get(hit.id).push(hit);
    }

    const ids = [...groups.keys()];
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
      if (showEvidence) row.append(renderEvidence(groups.get(id)));
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    const count = ids.length
      ? `${ids.length} ${ids.length === 1 ? 'question' : 'questions'} found.`
      : 'No questions found.';
    const semantic =
      semanticStatus === 'loading'
        ? ' Loading semantic search…'
        : semanticStatus === 'unavailable'
          ? ' Semantic search is unavailable.'
          : '';
    setStatus(count + semantic);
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

  function workerError() {
    worker?.terminate();
    worker = undefined;
    if (!pending) return;
    pending = undefined;
    list.removeAttribute('aria-busy');
    setStatus('Search is unavailable. Change a control to retry.');
  }

  function update() {
    window.clearTimeout(timer);
    const id = ++requestId;
    const data = new FormData(form);
    const query = String(data.get('search') || '').trim();
    const language = String(data.get('language') || '');
    const favorite = data.get('favorites') === 'on';
    const wrong = data.get('wrong') === 'on';
    const requestedSort = String(data.get('sort'));
    const showEvidence = Boolean(query || wrong);
    const sort =
      requestedSort === 'relevance' && !showEvidence
        ? 'updated'
        : requestedSort;

    if (!showEvidence && !favorite && !language && sort === 'updated') {
      pending = undefined;
      for (const row of rows.values())
        row.querySelector('[data-search-evidence]')?.remove();
      list.replaceChildren(...initial);
      list.removeAttribute('aria-busy');
      setStatus('');
      return;
    }

    pending = { id, sort, showEvidence, query };
    list.setAttribute('aria-busy', 'true');
    setStatus(worker ? 'Searching…' : 'Loading search…');
    timer = setTimeout(() => {
      try {
        if (!worker) {
          worker = new window.Worker('/search-worker.js', { type: 'module' });
          worker.addEventListener('error', workerError);
          worker.addEventListener('message', ({ data: result }) => {
            if (result.id !== pending?.id) return;
            if (result.error) return workerError();
            list.removeAttribute('aria-busy');
            showMatches(
              result.hits,
              pending.sort,
              pending.showEvidence,
              pending.query && result.semanticStatus,
            );
          });
        }
        worker.postMessage({
          id,
          request: {
            query,
            language: language || undefined,
            favorite: favorite || undefined,
            wrong: wrong || undefined,
          },
        });
      } catch {
        workerError();
      }
    }, 130);
  }

  form.addEventListener('input', update);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    update();
  });
}
