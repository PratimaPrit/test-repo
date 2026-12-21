// One name per API operation. A route publishes its flow as the OpenAPI operationId and passes it to
// serverWrap, so the docs and every failure log name the operation the same way.
export const FLOWS = [
  'HealthLive',
  'HealthReady',
  'UserSignUp',
  'UserSignIn',
  'UserInfo',
  'OrdersCreate',
  'OrdersRetrieve',
  'OrdersStatusUpdate',
  'OrdersTrack',
  'IncomingWebhookReceive',
  'PaymentsMockPay',
  'RiderLocationUpdate',
  'RiderRetrieve',
  'RiderRouteRetrieve',
  'RiderOffersList',
  'RiderOfferAccept',
  'SurgeRetrieve',
  'SupportAsk',
  'DelayReport',
  'OperationsStats',
  'EvalActorsCreate',
] as const;

export type Flow = (typeof FLOWS)[number];
