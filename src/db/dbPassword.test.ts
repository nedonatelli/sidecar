import { describe, it, expect } from 'vitest';
import { dbPasswordKey } from './dbPassword.js';

// A profile's password key is looked up in the same SecretStorage that holds
// SideCar's API keys. A profile naming one of those would send it to the
// database host as the password.

describe('dbPasswordKey', () => {
  it('derives the key from the profile id when none is named', () => {
    expect(dbPasswordKey({ id: 'prod', secretKey: undefined })).toBe('sidecar.dbPassword.prod');
  });

  it('uses a key the profile names', () => {
    expect(dbPasswordKey({ id: 'prod', secretKey: 'myPgPassword' })).toBe('myPgPassword');
    expect(dbPasswordKey({ id: 'prod', secretKey: 'sidecar.dbPassword.shared' })).toBe('sidecar.dbPassword.shared');
  });

  it.each(['sidecar.apiKey', 'sidecar.fallbackApiKey', 'sidecar.huggingfaceToken', 'sidecar.profileKey.anthropic'])(
    'never uses SideCar secret %s',
    (secretKey) => {
      expect(dbPasswordKey({ id: 'prod', secretKey })).toBe('sidecar.dbPassword.prod');
    },
  );
});
