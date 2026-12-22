import { createSigner, createVerifier } from 'fast-jwt';
import type { Role } from '../../common_enums/enums.js';
import type { UserId } from '../../common_utils/id_type.js';
import type { Settings } from '../configs/settings.js';

const ISSUER = 'tomato-live';
const AUDIENCE = 'tomato-api';
const TOKEN_TTL = '24h';

export interface AuthToken {
  sub: UserId;
  role: Role;
}

export interface JwtCodec {
  generate(claims: AuthToken): string;
  // throws when the token is malformed, unsigned, signed with another key, expired or minted for another audience
  decode(token: string): AuthToken;
}

export function createJwtCodec(conf: Pick<Settings, 'JWT_SECRET'>): JwtCodec {
  const sign = createSigner({
    key: conf.JWT_SECRET.expose(),
    algorithm: 'HS256',
    expiresIn: TOKEN_TTL,
    iss: ISSUER,
    aud: AUDIENCE,
  });
  // the algorithm allowlist is what rejects `alg: none` and key-confusion tokens
  const verify = createVerifier({
    key: conf.JWT_SECRET.expose(),
    algorithms: ['HS256'],
    allowedIss: ISSUER,
    allowedAud: AUDIENCE,
  });
  return {
    generate: (claims) => sign({ sub: claims.sub, role: claims.role }),
    decode: (token) => verify(token) as AuthToken,
  };
}
