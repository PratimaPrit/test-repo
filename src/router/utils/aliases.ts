import type { FastifyRequest } from 'fastify';

export type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Copies an alternative spelling onto the contract's field name, unless the contract's name was sent as well.
export function rename(target: Json, from: string, to: string) {
  if (from in target && !(to in target)) target[to] = target[from];
}

// A position may arrive as {lat, lng}, as {latitude, longitude} (or `lon`), or wrapped in `location`.
export async function acceptPointAliases(request: FastifyRequest) {
  const { body } = request;
  if (isObject(body)) {
    const point = isObject(body.location) && !('lat' in body) && !('latitude' in body) ? body.location : body;
    rename(point, 'latitude', 'lat');
    rename(point, 'longitude', 'lng');
    rename(point, 'lon', 'lng');
    request.body = point;
  }
}
