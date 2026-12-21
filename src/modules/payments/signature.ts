import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors.js';

const HEADER = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i;

function mac(rawBody: Buffer | string, secret: string, timestamp: number): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
}

export function sign(rawBody: Buffer | string, secret: string, timestamp: number): string {
  return `t=${timestamp},v1=${mac(rawBody, secret, timestamp).toString('hex')}`;
}

// The MAC covers the exact bytes received, so this must run before the body is parsed or re-serialized.
export function verify(rawBody: Buffer, header: string | undefined, secret: string, toleranceS: number, nowS: number): void {
  const parts = header === undefined ? null : HEADER.exec(header);
  if (parts === null) throw new AppError('INVALID_SIGNATURE', 'Missing or malformed X-Signature header');
  const timestamp = Number(parts[1]);
  if (Math.abs(nowS - timestamp) > toleranceS) {
    throw new AppError('SIGNATURE_EXPIRED', 'Signature timestamp is outside the accepted tolerance');
  }
  const given = Buffer.from(parts[2], 'hex');
  const expected = mac(rawBody, secret, timestamp);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new AppError('INVALID_SIGNATURE', 'Signature does not match the request body');
  }
}
