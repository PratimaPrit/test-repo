import type { FastifyBaseLogger } from 'fastify';

export interface Loop {
  stop(): void;
}

// Self-rescheduling timer: the next run is armed only after the previous one settles, so runs never overlap.
export function startLoop(name: string, everyMs: number, log: FastifyBaseLogger, run: () => Promise<unknown>): Loop {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const arm = () => {
    const jitter = everyMs * (0.9 + Math.random() * 0.2);
    timer = setTimeout(tick, jitter);
  };
  const tick = () => {
    run()
      .catch((err: unknown) => log.error({ err, loop: name }, 'loop_failed'))
      .finally(() => {
        if (!stopped) arm();
      });
  };
  arm();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
