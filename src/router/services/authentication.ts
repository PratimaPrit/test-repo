import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Role } from '../../common_enums/enums.js';
import type { UserId } from '../../common_utils/id_type.js';
import type { UserActor } from '../../domain_models/actor.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { AppState } from '../routes/app.js';
import { checkPermission } from './authorization.js';
import type { Permission } from './authorization/permissions.js';
import type { RolesWith } from './authorization/roles.js';
import type { AuthToken } from './jwt.js';

type AuthState = Pick<AppState, 'conf' | 'jwt'>;

// A route names one of these as its auth type; serverWrap runs it and hands the result to core.
// T is what the caller is proven to be, so core never re-derives or casts it.
export interface AuthenticateAndFetch<T> {
  authenticateAndFetch(request: FastifyRequest, state: AuthState): Promise<T>;
}

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)$/;
const unauthenticated = () => new ApiErrorResponse('UNAUTHENTICATED', 'A valid bearer token is required', []);
// A verified token was signed by this server, which only ever issues an id together with the role it belongs to.
const actorOf = <R extends Role>(id: UserId, role: R) => ({ id, role }) as UserActor<R>;

// Tokens are read from the Authorization header only: never a query string or a cookie.
export function parseJwtPayload(request: FastifyRequest, state: AuthState): AuthToken {
  const header = request.headers.authorization;
  const token = header === undefined ? undefined : BEARER.exec(header)?.[1];
  if (token === undefined) throw unauthenticated();
  try {
    return state.jwt.decode(token);
  } catch {
    throw unauthenticated();
  }
}

export class NoAuth implements AuthenticateAndFetch<null> {
  async authenticateAndFetch(): Promise<null> {
    return null;
  }
}

// An auth type that needs only the request line and headers. Routes register its guard as `preParsing`:
// after the rate limiter (so rejected callers still spend their budget) and before the body is parsed or
// validated (so missing credentials are always 401 and never a 400 about the body).
abstract class HeaderAuth<T> implements AuthenticateAndFetch<T> {
  private readonly proven = new WeakMap<FastifyRequest, T>();

  protected abstract prove(request: FastifyRequest, state: AuthState): T;

  guard(state: AuthState) {
    return async (request: FastifyRequest): Promise<void> => {
      this.proven.set(request, this.prove(request, state));
    };
  }

  async authenticateAndFetch(request: FastifyRequest, state: AuthState): Promise<T> {
    const proven = this.proven.get(request);
    // a route registered without the guard is checked here instead: later, but never left open
    return proven === undefined ? this.prove(request, state) : proven;
  }
}

export class JWTAuth<P extends Permission> extends HeaderAuth<UserActor<RolesWith<P>>> {
  constructor(readonly permission: P) {
    super();
  }

  protected prove(request: FastifyRequest, state: AuthState): UserActor<RolesWith<P>> {
    const { sub, role } = parseJwtPayload(request, state);
    checkPermission(this.permission, role);
    return actorOf(sub, role);
  }
}

// For /api/riders/:id/...: the token must hold the permission and belong to that rider, unless it is an admin's.
export class JWTAuthRiderFromRoute<P extends Permission> extends HeaderAuth<UserActor<RolesWith<P>>> {
  constructor(readonly requiredPermission: P) {
    super();
  }

  protected prove(request: FastifyRequest, state: AuthState): UserActor<RolesWith<P>> {
    const { sub, role } = parseJwtPayload(request, state);
    checkPermission(this.requiredPermission, role);
    const actor = actorOf(sub, role);
    const { id } = request.params as { id: string };
    if (role !== 'admin' && sub !== id) {
      throw new ApiErrorResponse('FORBIDDEN', 'Riders may only act on their own resources', []);
    }
    return actor;
  }
}

// A static shared secret in X-Eval-Token, enforced only when one is configured.
export class EvalHookAuth extends HeaderAuth<null> {
  protected prove(request: FastifyRequest, state: AuthState): null {
    const expected = state.conf.EVAL_HOOK_TOKEN;
    if (expected !== undefined) {
      const header = request.headers['x-eval-token'];
      const given = typeof header === 'string' ? Buffer.from(header) : undefined;
      const wanted = Buffer.from(expected.expose());
      if (given === undefined || given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
        throw new ApiErrorResponse('UNAUTHENTICATED', 'A valid X-Eval-Token header is required', []);
      }
    }
    return null;
  }
}
