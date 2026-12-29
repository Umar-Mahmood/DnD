/**
 * HTTP helper for REST endpoints. Sends the player's key so the server can
 * authenticate requests to /api/rooms/:code/... routes.
 *
 *   await api.post(`/api/rooms/${code}/maps`, { form: formData })
 */
export function createApi(getKey) {
  async function request(method, path, { json, form } = {}) {
    const headers = {};
    const key = getKey?.();
    if (key) headers['X-Player-Key'] = key;
    let body;
    if (form) body = form;
    else if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    let res;
    try {
      res = await fetch(path, { method, headers, body });
    } catch {
      throw new Error('Network error');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON response */
    }
    if (!res.ok || data?.ok === false) {
      // err.status / err.retryAfter (seconds, on 429) let callers back off and retry.
      throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), {
        status: res.status,
        retryAfter: Number(res.headers.get('retry-after')) || 0,
      });
    }
    return data;
  }
  return {
    get: (path) => request('GET', path),
    post: (path, opts) => request('POST', path, opts),
    put: (path, opts) => request('PUT', path, opts),
    del: (path) => request('DELETE', path),
  };
}
