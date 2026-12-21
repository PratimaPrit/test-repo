import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import type { Deps } from '../../container.js';
import { BEARER, withErrors } from '../../shared/http.js';
import type { UserRow } from '../../db/schema/index.js';
import { LoginBody, PublicUser, RegisterBody, Session } from './schemas.js';
import { getUser, login, register, toPublicUser } from './service.js';

const credentialLimit = { rateLimit: { max: 10, keyGenerator: (request: FastifyRequest) => request.ip } };

export const authRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    const session = (user: UserRow) => ({ token: app.issueToken(user), user: toPublicUser(user) });

    app.post(
      '/api/auth/register',
      {
        config: credentialLimit,
        schema: {
          tags: ['auth'],
          summary: 'Register a customer, restaurant or rider',
          body: RegisterBody,
          response: withErrors({ 201: Session }),
        },
      },
      async (request, reply) => reply.code(201).send(session(await register(deps, request.body))),
    );

    app.post(
      '/api/auth/login',
      {
        config: credentialLimit,
        schema: { tags: ['auth'], summary: 'Exchange credentials for a token', body: LoginBody, response: withErrors({ 200: Session }) },
      },
      async (request) => session(await login(deps, request.body.email, request.body.password)),
    );

    app.get(
      '/api/auth/me',
      {
        onRequest: [app.authenticate],
        schema: {
          tags: ['auth'],
          summary: 'The authenticated user',
          security: BEARER,
          response: withErrors({ 200: Type.Object({ user: PublicUser }) }),
        },
      },
      async (request) => ({ user: toPublicUser(await getUser(deps, request.actor.id)) }),
    );
  };
