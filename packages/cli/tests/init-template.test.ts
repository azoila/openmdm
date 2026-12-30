/**
 * The `src/mdm.ts` that `openmdm init` writes must satisfy the adapter and
 * auth options that are required, or a new project fails on its first run.
 */
import { describe, expect, it } from 'vitest';
import { TEMPLATE_CONFIG } from '../src/commands/init';

describe('openmdm init template', () => {
  it.each([
    'devices',
    'policies',
    'applications',
    'commands',
    'events',
    'groups',
    'deviceGroups',
    'pushTokens',
  ])('passes the required %s table to drizzleAdapter', (table) => {
    expect(TEMPLATE_CONFIG).toMatch(new RegExp(`\\b${table}: mdmSchema\\.mdm\\w+,`));
  });

  it('configures getUser, which every admin route calls', () => {
    expect(TEMPLATE_CONFIG).toContain('getUser:');
  });
});
