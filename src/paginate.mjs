// The five ways APIs split results into pages. The state is plain JSON so it can be saved with each page.
import { getPath, sha256 } from './connector.mjs';
import { fail } from './errors.mjs';

export function startState(pagination) {
  return { page: pagination.start ?? 1, offset: 0, cursor: null, url: null, count: 0, seen: 0, first: null, total: null, changed: false, confirming: false, hash: null };
}

export function pageUrl(pagination, base, state) {
  if (pagination.type === 'link' && state.url) return new URL(state.url);
  const url = new URL(base);
  if (pagination.type === 'page') url.searchParams.set(pagination.param, state.page);
  if (pagination.type === 'offset') {
    url.searchParams.set(pagination.param, state.offset);
    url.searchParams.set(pagination.limitParam, pagination.size);
  }
  if (pagination.type === 'cursor' && state.cursor !== null) url.searchParams.set(pagination.param, state.cursor);
  if (pagination.sizeParam) url.searchParams.set(pagination.sizeParam, pagination.size);
  return url;
}

export function nextFromLinkHeader(header) {
  for (const match of String(header ?? '').matchAll(/<([^>]*)>([^,]*)/g)) {
    if (/;\s*rel\s*=\s*"?([^";]*\s)?next(\s[^";]*)?"?\s*(;|$)/i.test(match[2])) return match[1];
  }
  return null;
}

/**
 * Work out whether there is another page. `current` is the URL just fetched.
 * Returns { done, state }.
 */
export function advance(pagination, state, { body, headers, records, current, total }) {
  const hash = records.length ? sha256(JSON.stringify(records)) : null;
  if (hash && hash === state.hash) {
    // Some APIs answer a page past the end with the last page again. That settles the question.
    if (state.confirming) return { done: true, state: { ...state, confirming: false } };
    fail('PAGINATION_STUCK', 'The API returned the same page twice. Check the pagination settings.');
  }
  const next = {
    ...state,
    count: state.count + 1,
    seen: state.seen + records.length,
    first: state.first ?? records.length,
    total: total ?? state.total,
    changed: state.changed || (total !== null && state.total !== null && total !== state.total),
    confirming: false,
    hash
  };
  /** Only for page and offset paging, where nothing in the response says "that was the last one". */
  const exhausted = () => {
    if (records.length === 0) return true;
    // Comparing with the first page rather than the requested size keeps every row when an API
    // silently caps the page size.
    const shorter = next.count > 1 && records.length < next.first;
    // A total smaller than what already arrived cannot be right, so it no longer decides when to stop.
    if (next.total === null || next.seen > next.total) return shorter;
    if (next.seen < next.total) return false;
    // A full first page that equals the total may mean "total" only counts this page. One more
    // request settles it.
    const full = pagination.size === undefined || records.length >= pagination.size;
    if (next.count === 1 && full) {
      next.confirming = true;
      return false;
    }
    return true;
  };

  switch (pagination.type) {
    case 'none':
      return { done: true, state: next };
    case 'page':
      next.page = state.page + 1;
      return { done: exhausted(), state: next };
    case 'offset':
      next.offset = state.offset + records.length;
      return { done: exhausted(), state: next };
    case 'cursor': {
      const cursor = getPath(body, pagination.next);
      if (cursor === undefined || cursor === null || cursor === '' || cursor === false) return { done: true, state: next };
      if (typeof cursor !== 'string' && typeof cursor !== 'number') fail('INVALID_RESPONSE', 'The next cursor is not text.');
      if (String(cursor) === state.cursor) fail('PAGINATION_STUCK', 'The API repeated the same cursor.');
      next.cursor = String(cursor);
      return { done: false, state: next };
    }
    default: {
      const link = pagination.next ? getPath(body, pagination.next) : nextFromLinkHeader(headers.link);
      if (!link) return { done: true, state: next };
      let url;
      try { url = new URL(String(link), current); } catch { fail('INVALID_RESPONSE', 'The next page link is not a URL.'); }
      // A "next" link is data from the API. It may not send the key to another host.
      if (url.origin !== current.origin || url.username || url.password) {
        fail('CROSS_ORIGIN_PAGE', 'The API pointed its next page at a different host, so the run stopped.');
      }
      if (url.href === current.href) fail('PAGINATION_STUCK', 'The next page link points at the same page.');
      next.url = url.href;
      return { done: false, state: next };
    }
  }
}
