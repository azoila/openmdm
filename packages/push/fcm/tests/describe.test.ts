import { createSilentLogger } from '@openmdm/core';
import { describe, expect, it } from 'vitest';
import { fcmPushAdapter } from '../src/index';

describe('fcmPushAdapter describe', () => {
  it('tells enrollment the device is woken by FCM', () => {
    const adapter = fcmPushAdapter({
      // A credential that is never asked for a token: describe makes no call.
      credential: { getAccessToken: async () => ({ access_token: 'unused', expires_in: 3600 }) },
      projectId: 'describe-test',
      logger: createSilentLogger(),
    });

    expect(adapter.describe?.('device-1')).toEqual({ provider: 'fcm' });
  });
});
