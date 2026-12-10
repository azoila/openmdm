# @openmdm/push-aws-iot

Device signals for [OpenMDM](https://openmdm.dev) through AWS IoT Core.

- `awsIotSignalAdapter`: a push adapter that publishes `{"type":"sync"}` to a device's signal topic with IoT's HTTPS `Publish` call. It holds no connection, so it runs on Lambda.
- `createSignalAuthorizer` (from `@openmdm/push-aws-iot/authorizer`): the IoT custom authorizer for the signal tickets that `@openmdm/core` issues. It grants subscribe and receive on exactly the ticket's topics, and it needs no database, no VPC and no AWS SDK.

```bash
pnpm add @openmdm/push-aws-iot @aws-sdk/client-iot-data-plane
```

```typescript
import { awsIotSignalAdapter, awsIotSignalUrl } from '@openmdm/push-aws-iot';

const mdm = createMDM({
  database,
  push: awsIotSignalAdapter({ endpoint }),
  signals: {
    secret: process.env.SIGNAL_TICKET_SECRET!,
    url: awsIotSignalUrl({ endpoint, authorizerName: 'openmdm-signals' }),
  },
});
```

```typescript
// The authorizer's function
import { createSignalAuthorizer } from '@openmdm/push-aws-iot/authorizer';

export const handler = createSignalAuthorizer({ secret: process.env.SIGNAL_TICKET_SECRET ?? '' });
```

The [MQTT Signals recipe](https://openmdm.dev/docs/recipes/mqtt-signals) covers the IAM permission, the authorizer setup and local testing.
