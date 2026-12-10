/**
 * @openmdm/push-aws-iot
 *
 * Device signals through AWS IoT Core. The publisher is here; the custom
 * authorizer is in `@openmdm/push-aws-iot/authorizer`, so the authorizer's
 * function bundles no AWS SDK.
 */

export {
  type AwsIotSignalAdapterOptions,
  awsIotSignalAdapter,
  awsIotSignalUrl,
  type IotPublisher,
  regionFromEndpoint,
  SIGNAL_PAYLOAD,
} from './publisher';
