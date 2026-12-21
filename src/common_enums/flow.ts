// One name per API operation. A route passes its flow to serverWrap, so every failure log names the operation.
export const FLOWS = [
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
