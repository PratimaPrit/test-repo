import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { ApiErrorResponse } from '../../../domain_models/errors/api_error_response.js';
import type { Secret } from '../../../masking/secret.js';
import type { AppState } from '../../routes/app.js';
import type { AuthenticateAndFetch } from '../authentication.js';

const HEADER = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i;

function mac(rawBody: Buffer | string, secret: Secret, timestamp: number): Buffer {
  return createHmac('sha256', secret.expose()).update(`${timestamp}.`).update(rawBody).digest();
}

export function sign(rawBody: Buffer | string, secret: Secret, timestamp: number): string {
  return `t=${timestamp},v1=${mac(rawBody, secret, timestamp).toString('hex')}`;
}

// The MAC covers the exact bytes received, so this must run before the body is parsed or re-serialized.
export function verify(
  rawBody: Buffer,
  header: string | undefined,
  secret: Secret,
  toleranceS: number,
  nowS: number,
): void {
  const parts = header === undefined ? null : HEADER.exec(header);
  if (parts === null) throw new ApiErrorResponse('INVALID_SIGNATURE', 'Missing or malformed X-Signature header', []);
  const timestamp = Number(parts[1]);
  if (Math.abs(nowS - timestamp) > toleranceS) {
    throw new ApiErrorResponse('SIGNATURE_EXPIRED', 'Signature timestamp is outside the accepted tolerance', []);
  }
  const given = Buffer.from(parts[2], 'hex');
  const expected = mac(rawBody, secret, timestamp);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new ApiErrorResponse('INVALID_SIGNATURE', 'Signature does not match the request body', []);
  }
}

// Authenticates the provider by its signature over the unparsed body and yields those verified bytes.
export class WebhookSignatureAuth implements AuthenticateAndFetch<Buffer> {
  async authenticateAndFetch(request: FastifyRequest, state: Pick<AppState, 'conf'>): Promise<Buffer> {
    const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const { WEBHOOK_SECRET, WEBHOOK_TOLERANCE_S } = state.conf;
    verify(
      raw,
      request.headers['x-signature']?.toString(),
      WEBHOOK_SECRET,
      WEBHOOK_TOLERANCE_S,
      Math.floor(Date.now() / 1000),
    );
    return raw;
  }
}
