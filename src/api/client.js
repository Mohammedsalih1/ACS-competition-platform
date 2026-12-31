// Points at the local backend by default; override with VITE_API_URL per
// environment (see .env.example). Must stay in sync with the backend's
// API_PREFIX and CORS_ORIGINS.
const API = import.meta.env.VITE_API_URL ?? 'http://localhost:5000/api/v1';

// Access token is kept in memory only; never persisted to storage.
let accessToken = null;
// Single-flight: shares one in-flight refresh across concurrent 401s.
let refreshPromise = null;

export const setAccessToken = (token) => { accessToken = token; };
export const clearAccessToken = () => { accessToken = null; };

function sendFormDataWithProgress(path, options) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(options.method || 'GET', API + path);
    xhr.withCredentials = true;
    const headers = {
      ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}),
      ...options.headers,
    };
    Object.entries(headers).forEach(([name, value]) => xhr.setRequestHeader(name, value));
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) {
        options.onUploadProgress({
          loaded: event.loaded,
          total: event.total,
          percent: Math.round((event.loaded / event.total) * 100),
        });
      }
    });
    xhr.addEventListener('load', () => resolve({
      status: xhr.status,
      ok: xhr.status >= 200 && xhr.status < 300,
      json: async () => JSON.parse(xhr.responseText),
    }));
    xhr.addEventListener('error', () => reject(new TypeError('Network request failed')));
    xhr.addEventListener('abort', () => reject(new Error('Request was cancelled')));
    xhr.send(options.body);
  });
}

// Refresh the access token via an httpOnly cookie. Concurrent callers
// reuse the same in-flight request (single-flight pattern).
async function refreshTokens() {
  refreshPromise ??= fetch(`${API}/auth/refresh`, {
    method: 'POST',
    credentials: 'include',
  })
    .then(async (response) => {
      const body = await response.json();
      if (!response.ok) throw body.error;
      accessToken = body.data.accessToken;
      return body.data;
    })
    .finally(() => { refreshPromise = null; });

  return refreshPromise;
}

export async function api(path, options = {}) {
  // FormData must set its own Content-Type: the multipart boundary is generated
  // by the browser, and overriding the header leaves the server unable to parse
  // the body (multer sees no file at all).
  const isFormData = options.body instanceof FormData;

  const send = () =>
    isFormData && options.onUploadProgress
      ? sendFormDataWithProgress(path, options)
      : fetch(API + path, {
      ...options,
      credentials: 'include',
      headers: {
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...options.headers,
      },
    });

  let response = await send();
  let body = response.status === 204 ? null : await response.json();

  // On an expired token, refresh once and retry the original request.
  if (response.status === 401 && body?.error?.code === 'TOKEN_EXPIRED') {
    try {
      await refreshTokens();
      response = await send();
      body = response.status === 204 ? null : await response.json();
    } catch {
      accessToken = null;
      window.location.assign('/login');
      throw new Error('Session expired');
    }
  }

  // Any other 401 (e.g. missing/invalid credentials) → send user to login.
  if (response.status === 401) {
    accessToken = null;
    window.location.assign('/login');
    throw Object.assign(new Error(body.error.message), body.error);
  }

  if (!response.ok) throw Object.assign(new Error(body.error.message), body.error);
  return body?.meta ? { ...body.data, meta: body.meta } : body.data;
}

function parseDownloadFilename(disposition) {
  if (!disposition) return null;

  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }

  const plainMatch = disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  const raw = plainMatch?.[1] || plainMatch?.[2];
  if (!raw) return null;

  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Downloads a binary endpoint with the same auth logic
// as api(), then triggers a browser save. Kept separate from api() because
// the response body is a blob, not JSON.
export async function downloadFile(path) {
  const send = () =>
    fetch(API + path, {
      credentials: 'include',
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    });

  let response = await send();
  let errorBody = null;

  if (response.status === 401) {
    errorBody = await response.clone().json().catch(() => null);
    if (errorBody?.error?.code === 'TOKEN_EXPIRED') {
      try {
        await refreshTokens();
        response = await send();
        errorBody = null;
      } catch {
        accessToken = null;
        window.location.assign('/login');
        throw new Error('Session expired');
      }
    }
  }

  if (response.status === 401) {
    const body = errorBody ?? (await response.json().catch(() => null));
    accessToken = null;
    window.location.assign('/login');
    throw Object.assign(new Error(body?.error?.message || 'Session expired'), body?.error);
  }

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw Object.assign(new Error(body?.error?.message || 'Download failed'), body?.error);
  }

  const blob = await response.blob();
  const disposition = response.headers.get('Content-Disposition') || '';
  const filename = parseDownloadFilename(disposition) || 'submission.zip';

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export { refreshTokens };
