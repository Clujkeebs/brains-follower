// Small fetch wrapper for the desk API.

import type { SignupStatus } from './types';

export interface ApiError extends Error {
  locked?: boolean;
  status?: number;
  /** Set when the visitor has to sign in or create a desk first. */
  gate?: { kind: 'signed-out' | 'join'; signup: SignupStatus; name: string };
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
  if (res.status === 401 || data.error === 'join') {
    const err = new Error('locked') as ApiError;
    err.locked = true;
    err.gate = { kind: data.error === 'join' ? 'join' : 'signed-out', signup: (data.signup as SignupStatus) ?? 'off', name: String(data.name ?? '') };
    throw err;
  }
  if (!res.ok) {
    const err = new Error(String(data.error || `Request failed (HTTP ${res.status})`)) as ApiError;
    err.status = res.status;
    throw err;
  }
  return data as T;
}
