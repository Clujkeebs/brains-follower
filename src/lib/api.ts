// Small fetch wrapper for the desk API.

export interface ApiError extends Error {
  locked?: boolean;
  status?: number;
}

export type Act = (label: string, path: string, body?: unknown, okMsg?: string) => Promise<boolean>;

export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? 'GET',
    credentials: 'same-origin',
    headers: init?.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401) {
    const err = new Error('locked') as ApiError;
    err.locked = true;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(String(data.error || `Request failed (HTTP ${res.status})`)) as ApiError;
    err.status = res.status;
    throw err;
  }
  return data as T;
}
