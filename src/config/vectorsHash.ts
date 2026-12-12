import * as crypto from 'crypto';

/**
 * Short hash of a vector file's bytes, stored in the meta file written with
 * it. The meta and the vectors are two files; restore accepts the pair only
 * when this matches, so one window's file list never pairs with another
 * window's vectors (#559).
 */
export function vectorsHash(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}
