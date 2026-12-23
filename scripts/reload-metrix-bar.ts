#!/usr/bin/env bun
/**
 * Push the built dashboards/shipbox-inbox.bar to the local Metrix.Bar instance via its Local API.
 * Reads METRIX_BAR_URL (default http://127.0.0.1:6387) and METRIX_BAR_TOKEN from the environment.
 * Never prints tokens or private config.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const baseUrl = (process.env.METRIX_BAR_URL?.trim() || 'http://127.0.0.1:6387').replace(/\/+$/, '');
const token = process.env.METRIX_BAR_TOKEN?.trim();
if (!token) {
  console.error('METRIX_BAR_TOKEN is not set in the environment.');
  process.exit(1);
}

const barPath = path.resolve(import.meta.dir, '../dashboards/shipbox-inbox.bar');
const source = readFileSync(barPath, 'utf8');
const headers = { Authorization: `Bearer ${token}` };

async function apiJson<T>(urlPath: string, init?: RequestInit): Promise<{ status: number; data: T; etag: string | null }> {
  const res = await fetch(`${baseUrl}${urlPath}`, { ...init, headers: { ...headers, ...(init?.headers ?? {}) } });
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data: data as T, etag: res.headers.get('etag') };
}

const listRes = await apiJson<{ dashboards?: Array<{ id: string; dashboard_id?: string; title?: string; name?: string }> }>('/v0/dashboards');
if (listRes.status !== 200) {
  console.error(`Failed to list Metrix.Bar dashboards (HTTP ${listRes.status})`);
  process.exit(1);
}

const dashboards = Array.isArray(listRes.data) ? listRes.data : listRes.data?.dashboards ?? [];
const target = dashboards.find(d => d.dashboard_id === 'shipbox-inbox' || d.id === 'shipbox-inbox' || /shipbox/i.test(String(d.title || d.name || '')));
if (!target) {
  console.error('No installed shipbox-inbox dashboard found in Metrix.Bar.');
  process.exit(1);
}

const validateRes = await apiJson<{ valid?: boolean; diagnostics?: unknown[] }>('/v0/validate', {
  method: 'POST',
  headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  body: source,
});
if (validateRes.status !== 200 || !validateRes.data?.valid) {
  console.error('Metrix.Bar validation failed:', JSON.stringify(validateRes.data?.diagnostics ?? validateRes.data));
  process.exit(1);
}

const currentRes = await apiJson<string>(`/v0/dashboards/${encodeURIComponent(target.id)}/source`);
if (currentRes.status !== 200 || !currentRes.etag) {
  console.error(`Failed to fetch current source/ETag for '${target.id}' (HTTP ${currentRes.status})`);
  process.exit(1);
}

const putRes = await apiJson<Record<string, unknown>>(`/v0/dashboards/${encodeURIComponent(target.id)}/source`, {
  method: 'PUT',
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'If-Match': currentRes.etag },
  body: source,
});
if (putRes.status < 200 || putRes.status >= 300) {
  console.error(`Failed to reload '${target.id}' (HTTP ${putRes.status}):`, JSON.stringify(putRes.data));
  process.exit(1);
}

console.log(`Reloaded Metrix.Bar dashboard '${target.id}' (${source.length} bytes)`);
