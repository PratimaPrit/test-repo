const MESSAGES = {
  InvalidConfiguration: 'Invalid Redis configuration',
  RedisConnectionError: 'Failed to establish Redis connection',
  SetExFailed: 'Failed to set key value with expiry in Redis',
  GetFailed: 'Failed to get key value in Redis',
  JsonSerializationFailed: 'Failed to serialize application type to JSON',
  JsonDeserializationFailed: 'Failed to deserialize application type from JSON',
  GeoAddFailed: 'Failed to add members to geo index in Redis',
  GeoSearchFailed: 'Failed to search geo index in Redis',
  GeoPositionFailed: 'Failed to get member position from geo index in Redis',
  SortedSetAddFailed: 'Failed to add members to sorted set in Redis',
  SortedSetReadFailed: 'Failed to read from sorted set in Redis',
  SortedSetRemoveFailed: 'Failed to remove members from sorted set in Redis',
  PipelineFailed: 'Failed to execute pipeline in Redis',
  SubscribeError: 'Failed to subscribe to a channel',
  PublishError: 'Failed to publish to a channel',
  PingFailed: 'Failed to ping Redis',
} as const;

export type RedisErrorKind = keyof typeof MESSAGES;

// Every failure of this module surfaces as a RedisError: callers match on `kind`, never on driver messages.
export class RedisError<K extends RedisErrorKind = RedisErrorKind> extends Error {
  constructor(
    readonly kind: K,
    cause?: unknown,
  ) {
    super(MESSAGES[kind], { cause });
    this.name = 'RedisError';
  }
}
