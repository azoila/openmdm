/*
This oracle owns what the AWS IoT signal authorizer answers for a connection:
`createSignalAuthorizer(options)(event, context)` in `src/authorizer.ts`.

```ts
handler({ protocolData: { mqtt: { clientId, password } } }, { invokedFunctionArn })
// → isAuthenticated true, with a policy that allows iot:Connect (under the
//   ticket's client ID when it names one), and iot:Subscribe / iot:Receive on
//   exactly the ticket's topics
// → isAuthenticated false with no policy for anything it cannot vouch for
```

Why does a perfectly signed ticket get refused when the device connects
under its own random client ID? The ticket names the client ID the server
handed out. Granting it under any other ID would let one device's ticket open
a session that another device's broker session collides with, and would let
a stale session linger next to the new one, which is the failure the stable
ID exists to prevent.

The laws. Least privilege: a granted policy holds only iot:Connect,
iot:Subscribe and iot:Receive, never iot:Publish, and its topic resources are
exactly the ticket's topics, with no wildcard anywhere except iot:Connect on
`*` for a ticket that names no client ID. Client ID binding: a ticket that
names a client ID is granted only to a connection under that exact ID, and
then only connecting under it is allowed; a ticket without one is granted to
any ID unless `requireClientId` is set. Refusal: a missing, malformed,
wrongly signed or expired ticket, an unsafe client ID, a topic with a
wildcard, a `$` system topic or an empty level, an empty topic list, a policy
over 2048 characters, and an unknown partition, region or account are all
refused with `isAuthenticated: false` and no policy. Timing: a granted
connection is disconnected when the ticket expires and checked again every
`refreshAfterInSeconds`, both clamped to IoT's [300, 86400] seconds. An empty
secret fails when the handler is created, not on a connection. Logging: a
refused device writes one info line, "Signal connection denied", with the
reason and the connection's client ID; an authorizer that cannot tell its
account writes one error line; a grant writes nothing. The lines go to the
logger given, or to the console under `[openmdm:signal-authorizer]`.

How the oracle knows. The model restates the ticket format checks, the policy
shape and the principal (`[a-zA-Z0-9]` of the subject, `x`, the first 16 hex
of its SHA-256) with its own code; it never calls `src/authorizer.ts`.
Histories draw a subject, a ticket (signed with the secret, with another
secret, malformed, or missing), its expiry, its topics, its client ID, the
client ID the device connects with, `requireClientId`, `refreshAfterInSeconds`,
where the ARN comes from (the context, the options, or neither, with or
without a context at all), an event missing its MQTT data, the clock (given,
or the system clock faked to NOW and 999 ms), the logger (a recorder, or the
console, read through spies) and an empty secret. One topic list is padded so
the policy is exactly 2048 characters long. Tickets are signed with core's
`signSignalTicket`, which does not judge what it signs.

Limits. `verifySignalTicket` itself (core) has its own tests; this oracle
judges the authorizer's answers given it. Logging is not judged.
*/

import { createHash } from 'node:crypto';
import { signSignalTicket } from '@openmdm/core';
import { differs, type Observation, oracleProperty, pass, type Verdict } from '@tanstack/oracles';
import fc from 'fast-check';
import { vi } from 'vitest';
import { createSignalAuthorizer } from '../src/authorizer';

const SECRET = 'oracle-secret';
const NOW = 1_765_000_000;
const MIN = 300;
const MAX = 86_400;
const ARN_CONTEXT = 'arn:aws:lambda:us-east-1:123456789012:function:signals-auth';
const _silent = { child: () => _silent, debug() {}, info() {}, warn() {}, error() {} } as never;

// ─── Histories ──────────────────────────────────────────────────────────────
type Subject = 'device-1' | 'd_2' | 'A-b-C';
type TokenKind = 'signed' | 'other-secret' | 'malformed' | 'missing';
type TopicsKind =
  | 'own'
  | 'two'
  | 'plus'
  | 'hash'
  | 'system'
  | 'nul'
  | 'empty-level'
  | 'empty'
  | 'none'
  | 'oversize'
  | 'at-limit';
type CidKind = 'absent' | 'stable' | 'unsafe-star' | 'unsafe-dollar' | 'unsafe-space' | 'too-long';
type ConnectKind = 'ticket-cid' | 'random' | 'other-device';
type ArnKind = 'context' | 'options' | 'options-no-context' | 'partial' | 'no-region' | 'none';
type EventKind = 'full' | 'no-mqtt' | 'no-protocol-data';

type History = {
  subject: Subject;
  token: TokenKind;
  /** exp - now, seconds; <= 0 is expired. */
  expIn: number;
  topics: TopicsKind;
  cid: CidKind;
  connect: ConnectKind;
  requireClientId: boolean;
  refresh: number | null;
  arn: ArnKind;
  event: EventKind;
  clock: 'injected' | 'system';
  logger: 'recording' | 'console';
  emptySecret: boolean;
};

const historyArb: fc.Arbitrary<History> = fc.record({
  subject: fc.constantFrom<Subject>('device-1', 'd_2', 'A-b-C'),
  token: fc.oneof(
    { weight: 6, arbitrary: fc.constant<TokenKind>('signed') },
    { weight: 1, arbitrary: fc.constantFrom<TokenKind>('other-secret', 'malformed', 'missing') },
  ),
  expIn: fc.oneof(
    fc.constantFrom(-1, 0, 1, 299, 300, 3600, 86_400, 200_000),
    fc.integer({ min: -100, max: 100_000 }),
  ),
  topics: fc.oneof(
    { weight: 6, arbitrary: fc.constant<TopicsKind>('own') },
    {
      weight: 1,
      arbitrary: fc.constantFrom<TopicsKind>(
        'two',
        'plus',
        'hash',
        'system',
        'nul',
        'empty-level',
        'empty',
        'none',
        'oversize',
        'at-limit',
      ),
    },
  ),
  cid: fc.oneof(
    { weight: 3, arbitrary: fc.constant<CidKind>('stable') },
    { weight: 2, arbitrary: fc.constant<CidKind>('absent') },
    {
      weight: 1,
      arbitrary: fc.constantFrom<CidKind>(
        'unsafe-star',
        'unsafe-dollar',
        'unsafe-space',
        'too-long',
      ),
    },
  ),
  connect: fc.oneof(
    { weight: 3, arbitrary: fc.constant<ConnectKind>('ticket-cid') },
    { weight: 1, arbitrary: fc.constantFrom<ConnectKind>('random', 'other-device') },
  ),
  requireClientId: fc.boolean(),
  refresh: fc.option(fc.constantFrom(1, 299, 300, 1000, 86_400, 100_000), { nil: null }),
  arn: fc.oneof(
    { weight: 4, arbitrary: fc.constant<ArnKind>('context') },
    {
      weight: 1,
      arbitrary: fc.constantFrom<ArnKind>(
        'options',
        'options-no-context',
        'partial',
        'no-region',
        'none',
      ),
    },
  ),
  event: fc.oneof(
    { weight: 8, arbitrary: fc.constant<EventKind>('full') },
    { weight: 1, arbitrary: fc.constantFrom<EventKind>('no-mqtt', 'no-protocol-data') },
  ),
  clock: fc.constantFrom('injected' as const, 'system' as const),
  logger: fc.constantFrom('recording' as const, 'console' as const),
  emptySecret: fc.oneof(
    { weight: 15, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
});

type Plan = History & {
  topicList: string[];
  cidValue: string | undefined;
  clientId: string;
  exp: number;
};

const topicFor = (sub: string) => `acme/prod/devices/${sub}/signals`;
const CID_VALUES: Record<CidKind, (sub: string) => string | undefined> = {
  absent: () => undefined,
  stable: (sub) => `acme-prod-${sub}`,
  'unsafe-star': () => 'acme-prod-*',
  'unsafe-dollar': () => '$aws-thing',
  'unsafe-space': () => 'acme prod',
  'too-long': () => 'x'.repeat(129),
};

const IOT_ARN = 'arn:aws:iot:us-east-1:123456789012';
function policyFor(topics: string[], cid: string | undefined) {
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Action: 'iot:Connect',
        Effect: 'Allow',
        Resource: cid === undefined ? '*' : `${IOT_ARN}:client/${cid}`,
      },
      {
        Action: 'iot:Subscribe',
        Effect: 'Allow',
        Resource: topics.map((t) => `${IOT_ARN}:topicfilter/${t}`),
      },
      {
        Action: 'iot:Receive',
        Effect: 'Allow',
        Resource: topics.map((t) => `${IOT_ARN}:topic/${t}`),
      },
    ],
  };
}
const POLICY_MAX = 2048;
/** The ticket's own topic and a pad that brings the policy to 2048 characters, or 2047 when parity forbids. */
function atLimit(own: string, cid: string | undefined): string[] {
  const pad = (k: number) => [own, `acme/prod/pad/${'p'.repeat(k)}`];
  const base = JSON.stringify(policyFor(pad(1), cid)).length;
  // Each pad character appears twice (subscribe and receive).
  return pad(1 + Math.floor((POLICY_MAX - base) / 2));
}

const resolve = (h: History): Plan => {
  const own = topicFor(h.subject);
  const cidValue = CID_VALUES[h.cid](h.subject);
  const topicList: Record<TopicsKind, string[]> = {
    own: [own],
    two: [own, `acme/prod/fleet/broadcast`],
    plus: ['acme/prod/devices/+/signals'],
    hash: ['acme/prod/#'],
    system: ['$aws/things/x/shadow/update'],
    nul: [`${own}\u0000x`],
    'empty-level': ['acme//signals'],
    empty: [own, ''],
    none: [],
    oversize: Array.from(
      { length: 40 },
      (_, i) => `acme/prod/devices/${h.subject}-${i}/signals/with/a/long/tail`,
    ),
    'at-limit': atLimit(own, cidValue),
  };
  const clientId =
    h.connect === 'ticket-cid'
      ? (cidValue ?? `acme-prod-${h.subject}`)
      : h.connect === 'random'
        ? 'openmdm-agent-0123456789abcdef'
        : 'acme-prod-another-device';
  return { ...h, topicList: topicList[h.topics], cidValue, clientId, exp: NOW + h.expIn };
};

// ─── The model ──────────────────────────────────────────────────────────────
type Response = {
  isAuthenticated: boolean;
  principalId: string;
  disconnectAfterInSeconds: number;
  refreshAfterInSeconds: number;
  policies: unknown[];
};
type LogLine = {
  level: 'info' | 'warn' | 'error' | 'debug';
  component: string | undefined;
  message: string;
  clientId: string | undefined;
  hasReason: boolean;
  /** The ticket's subject, once the ticket is verified. */
  sub: string | undefined;
  /** How many topics, when the policy is over the limit. */
  topics: number | undefined;
};
type Expected = { response: Response | 'denied' | 'no handler'; why: string; logs: LogLine[] };

const clamp = (v: number) => Math.min(MAX, Math.max(MIN, Math.floor(v)));
const principalOf = (sub: string) =>
  `${sub.replace(/[^a-zA-Z0-9]/g, '').slice(0, 100)}x${createHash('sha256').update(sub).digest('hex').slice(0, 16)}`;
const safeCid = (c: string) => /^[A-Za-z0-9_.:-]{1,128}$/.test(c);
const plainTopic = (t: string) =>
  t.length > 0 &&
  !/[+#]/.test(t) &&
  !t.includes('\u0000') &&
  !t.startsWith('$') &&
  t.split('/').every((l) => l.length > 0);

const DENIED_LINE = 'Signal connection denied';
const NO_ACCOUNT_LINE = 'Signal authorizer cannot tell its partition, region and account';
function model(p: Plan): Expected {
  const clientId = p.event === 'full' ? p.clientId : undefined;
  const deny = (why: string, verified: { topics?: number } | null = null): Expected => ({
    response: 'denied',
    why,
    logs: [
      {
        level: 'info',
        component: 'signal-authorizer',
        message: DENIED_LINE,
        clientId,
        hasReason: true,
        sub: verified ? p.subject : undefined,
        topics: verified?.topics,
      },
    ],
  });
  if (p.emptySecret) return { response: 'no handler', why: 'empty secret', logs: [] };
  if (p.token === 'missing' || p.event !== 'full') return deny('no ticket');
  if (p.token === 'malformed') return deny('malformed ticket');
  if (p.token === 'other-secret') return deny('bad signature');
  if (p.cidValue !== undefined && !safeCid(p.cidValue)) return deny('unsafe client ID');
  if (p.exp <= NOW) return deny('expired');
  if (p.topicList.length === 0 || !p.topicList.every(plainTopic))
    return deny('topics not plain', {});
  if (p.cidValue === undefined && p.requireClientId) return deny('client ID required', {});
  if (p.cidValue !== undefined && p.clientId !== p.cidValue) return deny('client ID mismatch', {});
  if (p.arn === 'none' || p.arn === 'partial' || p.arn === 'no-region') {
    return {
      response: 'denied',
      why: 'no ARN',
      logs: [
        {
          level: 'error',
          component: 'signal-authorizer',
          message: NO_ACCOUNT_LINE,
          clientId: undefined,
          hasReason: false,
          sub: undefined,
          topics: undefined,
        },
      ],
    };
  }
  const policy = policyFor(p.topicList, p.cidValue);
  const length = JSON.stringify(policy).length;
  if (length > POLICY_MAX) return deny('policy too large', { topics: p.topicList.length });
  return {
    why:
      length === POLICY_MAX
        ? 'granted at the size limit'
        : p.cidValue === undefined
          ? 'granted without client ID'
          : 'granted with client ID',
    logs: [],
    response: {
      isAuthenticated: true,
      principalId: principalOf(p.subject),
      disconnectAfterInSeconds: clamp(p.exp - NOW),
      refreshAfterInSeconds: clamp(p.refresh ?? MIN),
      policies: [policy],
    },
  };
}

// ─── The driver ─────────────────────────────────────────────────────────────
const CONSOLE_LINE = /^\[openmdm(?::([^\]]*))?\] (.*?)(?: (\{.*\}))?$/;
const lineOf = (
  level: LogLine['level'],
  component: string | undefined,
  message: string,
  context: Record<string, unknown>,
): LogLine => ({
  level,
  component,
  message,
  clientId: context.clientId as string | undefined,
  hasReason: typeof context.reason === 'string',
  sub: context.sub as string | undefined,
  topics: context.topics as number | undefined,
});
function recordingLogger(lines: LogLine[], component?: string): never {
  const at =
    (level: LogLine['level']) =>
    (...args: unknown[]) => {
      const [context, message] =
        typeof args[0] === 'string' ? [{}, args[0]] : (args as [Record<string, unknown>, string]);
      lines.push(lineOf(level, component, message, context));
    };
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: (bindings: Record<string, unknown>) =>
      recordingLogger(lines, bindings.component as string | undefined),
  } as never;
}
function spyConsole(lines: LogLine[]) {
  const levels = { log: 'info', warn: 'warn', error: 'error', debug: 'debug' } as const;
  return Object.entries(levels).map(([method, level]) =>
    vi.spyOn(console, method as keyof typeof levels).mockImplementation((line: unknown) => {
      const m = CONSOLE_LINE.exec(String(line));
      const context = m?.[3] ? (JSON.parse(m[3]) as Record<string, unknown>) : {};
      lines.push(lineOf(level, m?.[1], m?.[2] ?? String(line), context));
    }),
  );
}

async function driver(p: Plan, observe: (checkpoint: string, value: unknown) => void) {
  const ticket = {
    sub: p.subject,
    topics: p.topicList,
    exp: p.exp,
    ...(p.cidValue !== undefined && { cid: p.cidValue }),
  };
  const token =
    p.token === 'signed'
      ? signSignalTicket(ticket, SECRET)
      : p.token === 'other-secret'
        ? signSignalTicket(ticket, 'not-the-secret')
        : 'not.a.ticket.at-all';
  const lines: LogLine[] = [];
  const spies = p.logger === 'console' ? spyConsole(lines) : [];
  if (p.clock === 'system') {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000 + 999);
  }
  try {
    let handler: ReturnType<typeof createSignalAuthorizer>;
    try {
      handler = createSignalAuthorizer({
        secret: p.emptySecret ? '' : SECRET,
        ...(p.clock === 'injected' && { now: () => NOW }),
        ...(p.logger === 'recording' && { logger: recordingLogger(lines) }),
        requireClientId: p.requireClientId,
        ...(p.refresh !== null && { refreshAfterInSeconds: p.refresh }),
        ...((p.arn === 'options' || p.arn === 'options-no-context') && {
          partition: 'aws',
          region: 'us-east-1',
          accountId: '123456789012',
        }),
        // Partition and region known, the account not: still no way to name resources.
        ...(p.arn === 'partial' && { partition: 'aws', region: 'us-east-1' }),
        ...(p.arn === 'no-region' && { partition: 'aws', accountId: '123456789012' }),
      });
    } catch (error) {
      observe('construction', String(error));
      return;
    }
    const mqtt = {
      username: '',
      clientId: p.clientId,
      ...(p.token !== 'missing' && { password: Buffer.from(token).toString('base64') }),
    };
    const event =
      p.event === 'full'
        ? { protocolData: { mqtt } }
        : p.event === 'no-mqtt'
          ? { protocolData: {} }
          : {};
    try {
      const r = await handler(
        event as never,
        p.arn === 'context'
          ? { invokedFunctionArn: ARN_CONTEXT }
          : p.arn === 'options-no-context'
            ? undefined
            : {},
      );
      observe('response', {
        isAuthenticated: r.isAuthenticated,
        principalId: r.principalId,
        disconnectAfterInSeconds: r.disconnectAfterInSeconds,
        refreshAfterInSeconds: r.refreshAfterInSeconds,
        policies: r.policyDocuments.map((d) => JSON.parse(d)),
      } satisfies Response);
    } catch (error) {
      observe('error', String(error));
    }
  } finally {
    if (p.clock === 'system') vi.useRealTimers();
    for (const spy of spies) spy.mockRestore();
    observe('logs', lines);
  }
}

// ─── The checks, one per law ────────────────────────────────────────────────
/** IoT validates a refusal like a grant: an alphanumeric principal and in-range times. */
const DENIED_RESPONSE: Response = {
  isAuthenticated: false,
  principalId: 'denied',
  disconnectAfterInSeconds: MIN,
  refreshAfterInSeconds: MIN,
  policies: [],
};
const L_PRIVILEGE = 'least privilege';
const L_BINDING = 'client ID binding';
const L_REFUSAL = 'refusal';
const L_TIMING = 'timing';
const L_LOGS = 'logging';

const responseOf = (trace: ReadonlyArray<Observation>) =>
  trace.find((o) => o.checkpoint === 'response')?.value as Response | undefined;
const errorOf = (trace: ReadonlyArray<Observation>) => trace.find((o) => o.checkpoint === 'error');

type Statement = { Action: string; Effect: string; Resource: string | string[] };

function checkPrivilege(p: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const r = responseOf(trace);
  if (!r?.isAuthenticated) return pass;
  const statements = (r.policies as { Statement: Statement[] }[]).flatMap((d) => d.Statement);
  const actions = statements.map((s) => s.Action).sort();
  const topicArns = (prefix: string) =>
    p.topicList.map((t) => `arn:aws:iot:us-east-1:123456789012:${prefix}/${t}`);
  const resourcesOf = (action: string) =>
    statements.filter((s) => s.Action === action).flatMap((s) => [s.Resource].flat());
  const wildcard = statements.some(
    (s) =>
      s.Action !== 'iot:Connect' &&
      [s.Resource].flat().some((res) => res === '*' || /[+#*]/.test(res)),
  );
  return (
    differs(
      'response',
      L_PRIVILEGE,
      actions,
      ['iot:Connect', 'iot:Receive', 'iot:Subscribe'],
      'the policy grants other actions',
    ) ??
    differs(
      'response',
      L_PRIVILEGE,
      resourcesOf('iot:Subscribe'),
      topicArns('topicfilter'),
      'subscribe is not exactly the ticket topics',
    ) ??
    differs(
      'response',
      L_PRIVILEGE,
      resourcesOf('iot:Receive'),
      topicArns('topic'),
      'receive is not exactly the ticket topics',
    ) ??
    differs('response', L_PRIVILEGE, wildcard, false, 'a topic resource is a wildcard') ??
    pass
  );
}

function checkBinding(_p: Plan, trace: ReadonlyArray<Observation>, e: Expected): Verdict {
  const r = responseOf(trace);
  const owedGranted = e.response !== 'denied' && e.response !== 'no handler';
  if (e.why === 'client ID mismatch' || e.why === 'client ID required') {
    return (
      differs('response', L_BINDING, r?.isAuthenticated, false, `${e.why}, yet granted`) ?? pass
    );
  }
  if (!owedGranted || e.response === 'no handler' || !r?.isAuthenticated) return pass;
  const connect = (r.policies as { Statement: Statement[] }[])
    .flatMap((d) => d.Statement)
    .find((s) => s.Action === 'iot:Connect');
  const owed = (e.response as Response).policies as { Statement: Statement[] }[];
  return (
    differs(
      'response',
      L_BINDING,
      connect?.Resource,
      owed[0]?.Statement[0]?.Resource,
      'iot:Connect is not bound as owed',
    ) ?? pass
  );
}

function checkRefusal(_p: Plan, trace: ReadonlyArray<Observation>, e: Expected): Verdict {
  const construction = trace.find((o) => o.checkpoint === 'construction');
  if (e.response === 'no handler') {
    return (
      differs(
        'construction',
        L_REFUSAL,
        construction !== undefined,
        true,
        'an empty secret made a handler',
      ) ??
      differs(
        'construction',
        L_REFUSAL,
        responseOf(trace),
        undefined,
        'an empty secret answered a connection',
      ) ??
      pass
    );
  }
  if (construction)
    return (
      differs(
        'construction',
        L_REFUSAL,
        construction.value,
        'a handler',
        'creating the handler threw',
      ) ?? pass
    );
  const error = errorOf(trace);
  if (error)
    return differs('error', L_REFUSAL, error.value, 'a response', 'the authorizer threw') ?? pass;
  const r = responseOf(trace);
  if (e.response === 'denied') {
    return differs('response', L_REFUSAL, r, DENIED_RESPONSE, `owed a refusal (${e.why})`) ?? pass;
  }
  return (
    differs('response', L_REFUSAL, r?.isAuthenticated, true, `owed a grant (${e.why})`) ??
    differs(
      'response',
      L_REFUSAL,
      r?.principalId,
      e.response.principalId,
      'the principal does not name the subject',
    ) ??
    differs(
      'response',
      L_REFUSAL,
      r?.policies,
      e.response.policies,
      'the policy differs from the owed one',
    ) ??
    pass
  );
}

function checkTiming(_p: Plan, trace: ReadonlyArray<Observation>, e: Expected): Verdict {
  const r = responseOf(trace);
  if (e.response === 'denied' || e.response === 'no handler' || !r?.isAuthenticated) return pass;
  return (
    differs(
      'response',
      L_TIMING,
      r.disconnectAfterInSeconds,
      e.response.disconnectAfterInSeconds,
      'disconnect is not the ticket expiry, clamped',
    ) ??
    differs(
      'response',
      L_TIMING,
      r.refreshAfterInSeconds,
      e.response.refreshAfterInSeconds,
      'refresh is not the option, clamped',
    ) ??
    pass
  );
}

function checkLogs(_p: Plan, trace: ReadonlyArray<Observation>, e: Expected): Verdict {
  const lines = trace.find((o) => o.checkpoint === 'logs')?.value as LogLine[] | undefined;
  return differs('logs', L_LOGS, lines, e.logs, 'the log lines differ from the owed ones') ?? pass;
}

// ─── Reach ──────────────────────────────────────────────────────────────────
const reached = (p: Plan, _t: ReadonlyArray<Observation>, e: Expected): string[] => [
  e.why,
  ...(p.clock === 'system' ? ['the system clock'] : []),
  ...(p.logger === 'console' ? ['the console logger'] : []),
  ...(p.event !== 'full' ? ['an event without MQTT data'] : []),
  ...(p.arn === 'options-no-context' && e.response !== 'denied' ? ['granted with no context'] : []),
];

// ─── Constructed histories ──────────────────────────────────────────────────
const BASE: History = {
  subject: 'device-1',
  token: 'signed',
  expIn: 3600,
  topics: 'own',
  cid: 'stable',
  connect: 'ticket-cid',
  requireClientId: false,
  refresh: null,
  arn: 'context',
  event: 'full',
  clock: 'injected',
  logger: 'recording',
  emptySecret: false,
};
const SUBJECTS: Subject[] = ['device-1', 'd_2', 'A-b-C'];
/** A subject and client ID whose policy can be padded to exactly 2048 characters. */
const AT_LIMIT: Partial<History> = (() => {
  for (const subject of SUBJECTS) {
    for (const cid of ['stable', 'absent'] as const) {
      const topics = atLimit(topicFor(subject), CID_VALUES[cid](subject));
      if (JSON.stringify(policyFor(topics, CID_VALUES[cid](subject))).length === POLICY_MAX) {
        return {
          subject,
          cid,
          topics: 'at-limit',
          connect: cid === 'stable' ? 'ticket-cid' : 'random',
        };
      }
    }
  }
  throw new Error('no subject reaches exactly 2048 characters');
})();
const mk = (patch: Partial<History>): History => ({ ...BASE, ...patch });
const C = [
  {
    name: 'a stable device connecting under its ID',
    enters: ['granted with client ID'],
    build: () => mk({}),
  },
  {
    name: 'an older server ticket without a client ID',
    enters: ['granted without client ID'],
    build: () => mk({ cid: 'absent', connect: 'random' }),
  },
  {
    name: 'an agent that ignored the granted client ID',
    enters: ['client ID mismatch'],
    build: () => mk({ connect: 'random' }),
  },
  {
    name: "another device's client ID",
    enters: ['client ID mismatch'],
    build: () => mk({ connect: 'other-device' }),
  },
  {
    name: 'an old ticket once client IDs are required',
    enters: ['client ID required'],
    build: () => mk({ cid: 'absent', requireClientId: true }),
  },
  {
    name: 'a client ID with a wildcard',
    enters: ['unsafe client ID'],
    build: () => mk({ cid: 'unsafe-star' }),
  },
  {
    name: 'a ticket signed with another secret',
    enters: ['bad signature'],
    build: () => mk({ token: 'other-secret' }),
  },
  { name: 'a ticket expiring this second', enters: ['expired'], build: () => mk({ expIn: 0 }) },
  {
    name: 'a ticket for every device',
    enters: ['topics not plain'],
    build: () => mk({ topics: 'plus' }),
  },
  {
    name: 'a policy over the size limit',
    enters: ['policy too large'],
    build: () => mk({ topics: 'oversize' }),
  },
  { name: 'no way to tell the account', enters: ['no ARN'], build: () => mk({ arn: 'none' }) },
  { name: 'no password', enters: ['no ticket'], build: () => mk({ token: 'missing' }) },
  {
    name: 'a malformed password',
    enters: ['malformed ticket'],
    build: () => mk({ token: 'malformed' }),
  },
  {
    name: 'a policy of exactly 2048 characters',
    enters: ['granted at the size limit'],
    build: () => mk(AT_LIMIT),
  },
  { name: 'an empty secret', enters: ['empty secret'], build: () => mk({ emptySecret: true }) },
  {
    name: 'the system clock',
    enters: ['granted with client ID', 'the system clock'],
    build: () => mk({ clock: 'system' }),
  },
  {
    name: 'a refusal on the console',
    enters: ['client ID mismatch', 'the console logger'],
    build: () => mk({ connect: 'random', logger: 'console' }),
  },
  {
    name: 'no account on the console',
    enters: ['no ARN', 'the console logger'],
    build: () => mk({ arn: 'none', logger: 'console' }),
  },
  {
    name: 'an event without protocol data',
    enters: ['no ticket', 'an event without MQTT data'],
    build: () => mk({ event: 'no-protocol-data' }),
  },
  {
    name: 'an event without MQTT data',
    enters: ['no ticket', 'an event without MQTT data'],
    build: () => mk({ event: 'no-mqtt', logger: 'console' }),
  },
  {
    name: 'account from the options, no context',
    enters: ['granted with client ID', 'granted with no context'],
    build: () => mk({ arn: 'options-no-context' }),
  },
  { name: 'an empty topic', enters: ['topics not plain'], build: () => mk({ topics: 'empty' }) },
  { name: 'a system topic', enters: ['topics not plain'], build: () => mk({ topics: 'system' }) },
  { name: 'a topic with a NUL', enters: ['topics not plain'], build: () => mk({ topics: 'nul' }) },
  {
    name: 'an account ID missing from the options',
    enters: ['no ARN'],
    build: () => mk({ arn: 'partial' }),
  },
  {
    name: 'a region missing from the options',
    enters: ['no ARN'],
    build: () => mk({ arn: 'no-region' }),
  },
  {
    name: 'an oversize policy on the console',
    enters: ['policy too large', 'the console logger'],
    build: () => mk({ topics: 'oversize', logger: 'console' }),
  },
];
const STATES = [...new Set(C.flatMap((c) => c.enters))];
const histories = {
  arbitrary: historyArb,
  states: STATES,
  runs: 300,
  fixedSeeds: [20261211],
  constructed: C,
};
const byName = (n: string) => {
  if (!C.some((c) => c.name === n)) throw new Error(`no constructed history named ${n}`);
  return { constructed: n };
};

const corrupt = (patch: (r: Response) => Response) => (trace: ReadonlyArray<Observation>) =>
  trace.map((o) => (o.checkpoint === 'response' ? { ...o, value: patch(o.value as Response) } : o));
const withStatement = (r: Response, s: Statement): Response => ({
  ...r,
  policies: (r.policies as { Version: string; Statement: Statement[] }[]).map((d) => ({
    ...d,
    Statement: [...d.Statement, s],
  })),
});

const AUTHORITY =
  'Maintainer decision (GitHub andersonkxiass), 2026-12-11: a stable client ID per device, enforced by the authorizer. docs/content/docs/recipes/mqtt-signals.mdx; src/authorizer.ts module doc.';
const common = { histories, resolve, model, driver, reached } as const;

oracleProperty({
  ...common,
  owns: ['src/authorizer.ts'],
  id: 'signal-authorizer-least-privilege',
  law: {
    statement:
      'A granted policy holds only iot:Connect, iot:Subscribe and iot:Receive; subscribe and receive name exactly the ticket topics; no topic resource is a wildcard.',
    authority: AUTHORITY,
    limits:
      'Whether the server put the right topics in the ticket is core issueSignalTicket’s concern.',
  },
  check: checkPrivilege,
  calibrations: [
    {
      name: 'a granted policy that may publish',
      law: L_PRIVILEGE,
      history: byName('a stable device connecting under its ID'),
      corrupt: corrupt((r) =>
        withStatement(r, { Action: 'iot:Publish', Effect: 'Allow', Resource: '*' }),
      ),
    },
  ],
});

oracleProperty({
  ...common,
  owns: ['src/authorizer.ts'],
  id: 'signal-authorizer-client-id',
  law: {
    statement:
      'A ticket that names a client ID is granted only to a connection under that exact ID, and the policy allows connecting only under it; a ticket without one connects under any ID unless requireClientId is set.',
    authority: AUTHORITY,
    limits: 'The client ID format itself is core’s (isClientIdSafe).',
  },
  check: checkBinding,
  calibrations: [
    {
      name: 'a random client ID let in',
      law: L_BINDING,
      history: byName('an agent that ignored the granted client ID'),
      corrupt: corrupt((r) => ({ ...r, isAuthenticated: true })),
    },
    {
      name: 'connecting allowed under any ID',
      law: L_BINDING,
      history: byName('a stable device connecting under its ID'),
      corrupt: corrupt((r) => ({
        ...r,
        policies: (r.policies as { Version: string; Statement: Statement[] }[]).map((d) => ({
          ...d,
          Statement: d.Statement.map((s) =>
            s.Action === 'iot:Connect' ? { ...s, Resource: '*' } : s,
          ),
        })),
      })),
    },
  ],
});

oracleProperty({
  ...common,
  owns: ['src/authorizer.ts'],
  id: 'signal-authorizer-refusal',
  law: {
    statement:
      'Anything the authorizer cannot vouch for is refused with isAuthenticated false, principal "denied", both times at 300 s and no policy: a missing, malformed, wrongly signed or expired ticket, an unsafe client ID, a non-plain or empty topic list, a policy over 2048 characters, an unknown account; everything else is granted with the owed principal and policy. It never throws.',
    authority: AUTHORITY,
    limits: 'Log lines are not judged.',
  },
  check: checkRefusal,
  calibrations: [
    {
      name: 'a forged ticket let in',
      law: L_REFUSAL,
      history: byName('a ticket signed with another secret'),
      corrupt: corrupt((r) => ({ ...r, isAuthenticated: true })),
    },
    {
      name: 'an expired ticket let in',
      law: L_REFUSAL,
      history: byName('a ticket expiring this second'),
      corrupt: corrupt((r) => ({ ...r, isAuthenticated: true })),
    },
  ],
});

oracleProperty({
  ...common,
  owns: ['src/authorizer.ts'],
  id: 'signal-authorizer-timing',
  law: {
    statement:
      'A granted connection is disconnected when the ticket expires and checked again every refreshAfterInSeconds (300 by default), both clamped to [300, 86400] seconds.',
    authority: `${AUTHORITY} AWS IoT custom authorizer response limits.`,
    limits: 'What IoT does at the refresh is IoT’s.',
  },
  check: checkTiming,
  calibrations: [
    {
      name: 'a connection that outlives its ticket',
      law: L_TIMING,
      history: byName('a stable device connecting under its ID'),
      corrupt: corrupt((r) => ({ ...r, disconnectAfterInSeconds: MAX })),
    },
  ],
});

oracleProperty({
  ...common,
  owns: ['src/authorizer.ts'],
  id: 'signal-authorizer-logging',
  law: {
    statement:
      'A refused device writes one info line, "Signal connection denied", with the reason, the connection\'s client ID, the ticket\'s subject once verified and the topic count when the policy is too large; an authorizer that cannot tell its account writes one error line; a grant writes nothing. Lines go to the logger given, or to the console under [openmdm:signal-authorizer].',
    authority: `${AUTHORITY} The IoT ERROR logs and alarms read the authorizer's lines when a fleet cannot connect.`,
    limits: 'The reason text is not judged, only that one is given.',
  },
  check: checkLogs,
  calibrations: [
    {
      name: 'a refusal that logs nothing',
      law: L_LOGS,
      history: byName('a refusal on the console'),
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'logs' ? { ...o, value: [] } : o)),
    },
    {
      name: 'a missing account logged at info',
      law: L_LOGS,
      history: byName('no account on the console'),
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'logs'
            ? { ...o, value: (o.value as LogLine[]).map((l) => ({ ...l, level: 'info' })) }
            : o,
        ),
    },
  ],
});
