'use strict';

// This screen is optional: its requests and rendering never drive match updates.
(() => {
  const CACHE_MS = 10 * 60 * 1000;
  const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  const PAGE_SIZE = 12;
  const cache = new Map();
  const inFlight = new Map();
  const scrollPositions = { matches: 0, news: 0 };
  const state = { view: 'matches', filter: 'all', articles: [], loading: false,
    signature: '', completedAt: 0, checkedAt: 0, failed: [], unavailable: [], limit: PAGE_SIZE };
  let generation = 0;
  let filtersSignature = null;
  let gesture = null;
  let suppressClickUntil = 0;
  const followed = () => pins.map(p => ({ key: teamKey(p), league: p.league, name: p.name }));
  const signatureOf = list => JSON.stringify(list.map(p => p.key).sort());

  function teamId(pin) {
    const local = clubs.find(c => teamKey(c) === pin.key);
    if (/^\d+$/.test(String(local?.id || ''))) return String(local.id);
    for (const game of games) {
      const league = game.event?._league;
      if (!(isNational(pin) ? INTERNATIONAL_COMPETITIONS.includes(league) :
        pin.league === league || CLUB_COMPETITIONS.includes(league))) continue;
      const competitor = (game.event?.competitions?.[0]?.competitors || []).find(c => teamMatches(c, pin));
      if (/^\d+$/.test(String(competitor?.team?.id || ''))) return String(competitor.team.id);
    }
    return '';
  }

  function safeURL(raw, image = false) {
    if (typeof raw !== 'string') return '';
    try {
      const url = new URL(raw);
      const hosts = image ? ['a.espncdn.com', 'espnmedia-cdn.akamaized.net'] : ['espn.com', 'espn.co.uk'];
      if (url.protocol !== 'https:' || url.username || url.password ||
        !hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return '';
      url.hash = '';
      for (const key of [...url.searchParams.keys()]) {
        if (/^utm_/i.test(key) || ['ex_cid', 'linkId'].includes(key)) url.searchParams.delete(key);
      }
      return url.href;
    } catch { return ''; }
  }

  function textValue(value, max = 250) {
    if (typeof value !== 'string') return '';
    const clean = value.replace(/\s+/g, ' ').trim();
    return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
  }

  function normalizeArticle(raw, targets) {
    if (!raw || typeof raw !== 'object') return null;
    const headline = textValue(raw.headline, 240);
    const url = safeURL(raw.links?.web?.href);
    const published = Date.parse(raw.published);
    if (!headline || !url || !Number.isFinite(published) ||
      published < Date.now() - MAX_AGE_MS || published > Date.now() + 5 * 60 * 1000) return null;
    const categories = Array.isArray(raw.categories) ? raw.categories : [];
    if (raw.sponsored === true || /\b(?:betting|sportsbook|parlay|best bets|betting odds)\b/i.test(headline) ||
      categories.some(c => /\b(?:sports betting|sportsbook|betting|sponsored)\b/i.test(String(c?.description || '')))) return null;
    const taggedIds = new Set(categories.filter(c => {
      const sport = c?.sportId ?? String(c?.uid || '').match(/s:(\d+)/)?.[1];
      return c?.type === 'team' && (sport == null || String(sport) === '600');
    }).map(c => String(c.teamId ?? c.team?.id ?? '')).filter(id => /^\d+$/.test(id)));
    const teams = targets.filter(t => t.id && taggedIds.has(t.id));
    if (!teams.length) return null;
    const images = Array.isArray(raw.images) ? raw.images : [];
    const image = images.map(img => safeURL(img?.url, true)).find(Boolean) || '';
    return { id: raw.id == null ? '' : String(raw.id), url, headline,
      summary: textValue(raw.description, 180), published, image,
      video: raw.type === 'Media', premium: raw.premium === true,
      teams: teams.map(t => ({ key: t.key, name: t.name })) };
  }

  function mergeArticles(results, targets) {
    const articles = [];
    const byId = new Map(), byURL = new Map();
    for (const result of results) for (const raw of result.articles) {
      const article = normalizeArticle(raw, targets);
      if (!article) continue;
      const existing = (article.id && byId.get(article.id)) || byURL.get(article.url);
      if (existing) {
        for (const team of article.teams) if (!existing.teams.some(t => t.key === team.key)) existing.teams.push(team);
        if (article.id) byId.set(article.id, existing);
        byURL.set(article.url, existing);
      } else {
        articles.push(article);
        if (article.id) byId.set(article.id, article);
        byURL.set(article.url, article);
      }
    }
    return articles.sort((a, b) => b.published - a.published);
  }

  async function readTeam(target, force) {
    const saved = cache.get(target.id);
    if (!force && saved && Date.now() - saved.at < CACHE_MS) return { ...saved, failed: false };
    try {
      if (!inFlight.has(target.id)) {
        const task = json(API + 'all/news?limit=30&team=' + encodeURIComponent(target.id), true).then(data => {
          if (!Array.isArray(data?.articles)) throw Error('Invalid news response');
          const result = { articles: data.articles, at: Date.now() };
          cache.set(target.id, result);
          if (cache.size > 80) cache.delete(cache.keys().next().value);
          return result;
        }).finally(() => inFlight.delete(target.id));
        inFlight.set(target.id, task);
      }
      return { ...await inFlight.get(target.id), failed: false };
    } catch {
      return { articles: saved?.articles || [], at: saved?.at || 0, failed: true };
    }
  }

  function updateStatus() {
    const status = $('newsStatus');
    const relevant = item => state.filter === 'all' || item.key === state.filter;
    const failed = state.failed.filter(relevant), unavailable = state.unavailable.filter(relevant);
    status.classList.toggle('is-warning', !state.loading && (failed.length > 0 || unavailable.length > 0));
    $('newsRefresh').disabled = state.loading || !pins.length;
    $('newsRefresh').textContent = state.loading ? 'Updating…' : '↻ Refresh';
    $('newsFeed').setAttribute('aria-busy', String(state.loading));
    if (!pins.length) status.textContent = '';
    else if (state.loading) status.textContent = state.articles.length ? 'Updating your news…' : 'Finding stories for your teams…';
    else {
      const notes = [];
      if (failed.length) notes.push('Couldn’t refresh ' + failed.map(t => t.name).join(', ') + '. Showing saved stories where available.');
      if (unavailable.length) notes.push('News isn’t available for ' + unavailable.map(t => t.name).join(', ') + ' yet.');
      if (!notes.length && state.checkedAt) notes.push('Updated ' + new Date(state.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + ' · Past 30 days');
      status.textContent = notes.join(' ');
    }
  }

  function renderFilters() {
    const list = followed(), signature = signatureOf(list);
    if (filtersSignature !== signature) {
      const buttons = [{ key: 'all', name: 'All following' }, ...list];
      $('newsFilters').innerHTML = list.length ? buttons.map(t =>
        '<button type="button" class="news-filter" data-news-team="' + safe(t.key) + '" aria-pressed="false">' + safe(t.name) + '</button>').join('') : '';
      filtersSignature = signature;
    }
    $('newsFilters').querySelectorAll('[data-news-team]').forEach(button =>
      button.setAttribute('aria-pressed', String(button.dataset.newsTeam === state.filter)));
  }

  function emptyState(title, message, action = false) {
    return '<div class="news-empty"><div class="news-empty-mark" aria-hidden="true">🗞️</div><h2>' + safe(title) +
      '</h2><p>' + safe(message) + '</p>' + (action ? '<button type="button" class="btn" data-news-manage>Choose teams</button>' : '') + '</div>';
  }

  function renderNews() {
    renderFilters();
    updateStatus();
    const list = state.articles.filter(a => state.filter === 'all' || a.teams.some(t => t.key === state.filter));
    const visible = list.slice(0, state.limit);
    $('newsMore').hidden = visible.length >= list.length;
    if (!pins.length) {
      $('newsFeed').innerHTML = emptyState('Your teams. Your news.', 'Follow a club or national team to see its latest stories here.', true);
      return;
    }
    if (!visible.length) {
      const selected = pins.find(p => teamKey(p) === state.filter);
      const failed = state.failed.some(t => state.filter === 'all' || t.key === state.filter);
      const unavailable = state.unavailable.some(t => state.filter === 'all' || t.key === state.filter);
      $('newsFeed').innerHTML = state.loading ? '<div class="news-empty"><span class="spinner" aria-hidden="true"></span><p>Finding your team news…</p></div>' :
        failed ? emptyState('News couldn’t be updated', 'Try Refresh again when your connection is back. Your matches are still available.') :
        unavailable && !state.articles.length ? emptyState('No news feed available yet', 'Try another followed team. Coverage varies by team and competition.') :
        emptyState(selected ? 'No recent stories for ' + selected.name : 'You’re all caught up', 'No matching stories from the past 30 days. Check back for your teams’ latest news.');
      return;
    }
    $('newsFeed').innerHTML = visible.map((a, index) => {
      const date = new Date(a.published);
      const dateLabel = date.toLocaleDateString([], { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
      return '<article class="news-card' + (index === 0 ? ' news-card--lead' : '') + (!a.image ? ' news-card--text' : '') + '">' +
        '<a class="news-card-link" href="' + safe(a.url) + '" target="_blank" rel="noopener noreferrer" aria-label="' + safe(a.headline + ' (opens in a new tab)') + '">' +
        (a.image ? '<div class="news-media"><img alt="" loading="' + (index === 0 ? 'eager' : 'lazy') + '" decoding="async" src="' + safe(a.image) + '"></div>' : '') +
        '<div class="news-copy"><div class="news-meta"><span class="news-source">ESPN</span><time datetime="' + date.toISOString() + '" title="' + safe(date.toLocaleString()) + '">' + safe(dateLabel) + '</time>' +
        (a.video ? '<span class="news-type">Video</span>' : '') + (a.premium ? '<span class="news-type">ESPN+</span>' : '') + '</div>' +
        '<h2>' + safe(a.headline) + '</h2>' + (a.summary ? '<p class="news-summary">' + safe(a.summary) + '</p>' : '') +
        '<div class="news-tags">' + a.teams.map(t => '<span class="news-tag">' + safe(t.name) + '</span>').join('') + '</div>' +
        '<span class="news-read">' + (a.video ? 'Watch video' : 'Read article') + ' ↗</span></div></a></article>';
    }).join('');
  }

  async function loadNews(force = false) {
    const snapshot = followed(), signature = signatureOf(snapshot);
    if (state.loading && state.signature === signature) return;
    if (!force && state.signature === signature && state.completedAt && Date.now() - state.completedAt < CACHE_MS &&
      !state.failed.length && !state.unavailable.length) return;
    const run = ++generation;
    state.signature = signature;
    if (!snapshot.length) { state.loading = false; state.articles = []; renderNews(); return; }
    state.loading = true;
    renderNews();
    try {
      if (snapshot.some(p => !teamId(p))) {
        if (force) clubDataTask = enrichClubData();
        if (clubDataTask) await clubDataTask;
      }
      if (run !== generation) return;
      const targets = snapshot.map(p => ({ ...p, id: teamId(p) }));
      const available = targets.filter(t => t.id), results = [];
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(4, available.length) }, async () => {
        while (cursor < available.length && run === generation) {
          const target = available[cursor++];
          const result = await readTeam(target, force);
          results.push({ ...result, target });
        }
      }));
      if (run !== generation || signature !== signatureOf(followed())) return;
      state.articles = mergeArticles(results, targets);
      state.failed = results.filter(r => r.failed).map(r => r.target);
      state.unavailable = targets.filter(t => !t.id);
      state.completedAt = Date.now();
      state.checkedAt = results.some(r => !r.failed) ? Date.now() : 0;
    } catch {
      if (run !== generation) return;
      state.failed = snapshot;
    } finally {
      if (run === generation) { state.loading = false; renderNews(); }
    }
  }

  function pinsChanged() {
    generation++;
    const keys = new Set(followed().map(p => p.key));
    if (state.filter !== 'all' && !keys.has(state.filter)) state.filter = 'all';
    state.articles = state.articles.map(a => ({ ...a, teams: a.teams.filter(t => keys.has(t.key)) })).filter(a => a.teams.length);
    state.loading = false; state.signature = ''; state.completedAt = 0; state.checkedAt = 0;
    state.failed = []; state.unavailable = []; state.limit = PAGE_SIZE;
    scrollPositions.news = 0;
    renderNews();
    if (state.view === 'news') void loadNews();
  }

  function setAppView(next, focusTab = false) {
    if (!['matches', 'news'].includes(next)) return;
    if (next === state.view) { if (next === 'news') void loadNews(); return; }
    const previous = state.view;
    scrollPositions[previous] = window.scrollY;
    const oldPane = $(previous + 'View');
    const focusWasInside = oldPane.contains(document.activeElement);
    state.view = next;
    for (const view of ['matches', 'news']) {
      const selected = view === next, pane = $(view + 'View'), tab = $(view + 'Tab');
      pane.hidden = !selected; pane.inert = !selected;
      pane.classList.remove('view-enter-next', 'view-enter-back');
      tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
    }
    $('addToggle').classList.toggle('hidden', next === 'news');
    $(next + 'View').classList.add(next === 'news' ? 'view-enter-next' : 'view-enter-back');
    window.scrollTo(0, scrollPositions[next]);
    if (focusTab || focusWasInside) $(next + 'Tab').focus({ preventScroll: true });
    if (next === 'news') void loadNews();
  }

  $('matchesTab').onclick = () => setAppView('matches');
  $('newsTab').onclick = () => setAppView('news');
  $('appTabs').addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    setAppView(event.key === 'ArrowLeft' || event.key === 'Home' ? 'matches' : 'news', true);
  });
  $('newsRefresh').onclick = () => { void loadNews(true); };
  $('newsFilters').addEventListener('click', event => {
    const button = event.target.closest('[data-news-team]');
    if (!button) return;
    state.filter = button.dataset.newsTeam; state.limit = PAGE_SIZE; renderNews();
  });
  $('newsMore').onclick = () => { state.limit += PAGE_SIZE; renderNews(); };
  $('newsFeed').addEventListener('error', event => {
    if (event.target.tagName !== 'IMG') return;
    event.target.closest('.news-card')?.classList.add('news-card--text');
    event.target.closest('.news-media')?.remove();
  }, true);
  $('newsFeed').addEventListener('click', event => {
    if (!event.target.closest('[data-news-manage]')) return;
    setAppView('matches'); $('setup').dataset.open = '1'; drawPins();
    window.scrollTo(0, 0); $('league').focus({ preventScroll: true });
  });

  // Native vertical scrolling and pinch zoom remain available. Only a deliberate
  // horizontal swipe from the content changes screens; browser edge gestures win.
  document.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    if (event.isPrimary === false || gesture) { gesture = null; return; }
    if (!event.target.closest('.app-view') || event.target.closest('input,textarea,select,[contenteditable="true"],[data-swipe-ignore],button:not([data-game])') ||
      event.clientX < 24 || event.clientX > window.innerWidth - 24) return;
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, at: Date.now(), view: state.view };
  }, { passive: true });
  document.addEventListener('pointercancel', () => { gesture = null; }, { passive: true });
  document.addEventListener('pointerup', event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    const start = gesture; gesture = null;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (state.view !== start.view || Date.now() - start.at > 900 || Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6 ||
      window.getSelection()?.isCollapsed === false) return;
    const next = dx < 0 ? 'news' : 'matches';
    suppressClickUntil = Date.now() + 500;
    if (next !== state.view) setAppView(next);
  }, { passive: true });
  document.addEventListener('click', event => {
    if (Date.now() < suppressClickUntil && event.detail !== 0) {
      suppressClickUntil = 0; event.preventDefault(); event.stopImmediatePropagation();
    }
  }, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.view === 'news') void loadNews();
  });

  window.matchdayNews = Object.freeze({ show: setAppView, pinsChanged });
  renderNews();
})();
