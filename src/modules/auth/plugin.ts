import fastifyJwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { UserActor } from '../../shared/actor.js';
import type { Config } from '../../config.js';
import type { Role } from '../../shared/enums.js';
import { AppError } from '../../shared/errors.js';

const ISSUER = 'tomato-live';
const AUDIENCE = 'tomato-api';

interface TokenClaims {
  sub: string;
  role: Role;
}

type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: TokenClaims;
    user: TokenClaims;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: Guard;
    requireRole: (...roles: Role[]) => Guard;
    requireSelfRider: Guard;
    issueToken: (user: UserActor) => string;
  }
  interface FastifyRequest {
    actor: UserActor;
  }
}

export const authPlugin = fp<{ config: Config }>(async (app, { config }) => {
  // @fastify/jwt reads the token from the Authorization header only; no cookie or query-string source is configured
  await app.register(fastifyJwt, {
    secret: config.JWT_SECRET,
    sign: { algorithm: 'HS256', expiresIn: '24h', iss: ISSUER, aud: AUDIENCE },
    verify: { algorithms: ['HS256'], allowedIss: ISSUER, allowedAud: AUDIENCE },
  });

  app.decorateRequest('actor');

  app.decorate('issueToken', (user: UserActor) => app.jwt.sign({ sub: user.id, role: user.role }));

  app.decorate('authenticate', async (request) => {
    const claims = await request.jwtVerify<TokenClaims>().catch(() => {
      throw new AppError('UNAUTHENTICATED', 'A valid bearer token is required');
    });
    request.actor = { id: claims.sub, role: claims.role };
  });

  app.decorate('requireRole', (...roles) => async (request) => {
    if (!roles.includes(request.actor.role)) throw new AppError('FORBIDDEN', 'Your role may not call this endpoint');
  });

  app.decorate('requireSelfRider', async (request) => {
    const { id } = request.params as { id: string };
    const { actor } = request;
    const allowed = actor.role === 'admin' || (actor.role === 'rider' && actor.id === id);
    if (!allowed) throw new AppError('FORBIDDEN', 'Riders may only act on their own resources');
  });
});
