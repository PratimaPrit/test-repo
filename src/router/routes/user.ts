import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { AUTH_ERRORS, BEARER, withErrors } from '../../api_models/common.js';
import { SignInRequest, SignUpRequest, TokenResponse, UserInfoResponse } from '../../api_models/user.js';
import type { Flow } from '../../common_enums/flow.js';
import type { User } from '../../domain_models/user.js';
import { getUser, signIn, signUp } from '../core/user.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth, NoAuth } from '../services/authentication.js';
import { userResponse } from '../types/transformers.js';
import type { AppState } from './app.js';

// credential endpoints are budgeted per client address: there is no token to key on yet
const credentialLimit = { rateLimit: { max: 10, keyGenerator: (request: FastifyRequest) => request.ip } };

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const tags = ['auth'];
    const noAuth = new NoAuth();
    const accountRead = new JWTAuth('AccountRead');
    const session = (user: User) => ({
      token: state.jwt.generate({ sub: user.id, role: user.role }),
      user: userResponse(user),
    });

    app.post(
      '/api/auth/register',
      {
        config: credentialLimit,
        schema: {
          tags,
          operationId: 'UserSignUp' satisfies Flow,
          security: [],
          summary: 'Register a customer, restaurant or rider',
          body: SignUpRequest,
          response: withErrors({ 201: TokenResponse }, ['VALIDATION_ERROR', 'EMAIL_TAKEN', 'RATE_LIMITED']),
        },
      },
      async (request, reply) => {
        const created = await serverWrap(
          'UserSignUp',
          state,
          request,
          async (state) => session(await signUp(state, request.body)),
          noAuth,
        );
        return reply.code(201).send(created);
      },
    );

    app.post(
      '/api/auth/login',
      {
        config: credentialLimit,
        schema: {
          tags,
          operationId: 'UserSignIn' satisfies Flow,
          security: [],
          summary: 'Exchange credentials for a token',
          body: SignInRequest,
          response: withErrors({ 200: TokenResponse }, ['VALIDATION_ERROR', 'INVALID_CREDENTIALS', 'RATE_LIMITED']),
        },
      },
      (request) =>
        serverWrap(
          'UserSignIn',
          state,
          request,
          async (state) => session(await signIn(state, request.body.email, request.body.password)),
          noAuth,
        ),
    );

    app.get(
      '/api/auth/me',
      {
        preParsing: accountRead.guard(state),
        schema: {
          tags,
          operationId: 'UserInfo' satisfies Flow,
          summary: 'The authenticated user',
          security: BEARER,
          response: withErrors({ 200: UserInfoResponse }, AUTH_ERRORS),
        },
      },
      (request) =>
        serverWrap(
          'UserInfo',
          state,
          request,
          async (state, actor) => ({ user: userResponse(await getUser(state, actor.id)) }),
          accountRead,
        ),
    );
  };
