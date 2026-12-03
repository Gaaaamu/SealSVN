export interface NoticeTimerController {
  restart(): void;
  dispose(): void;
}

interface NoticeTimerOptions<TimerHandle> {
  durationMs: number;
  onExpire: () => void;
  schedule: (callback: () => void, durationMs: number) => TimerHandle;
  cancel: (timer: TimerHandle) => void;
}

export function createNoticeTimerController<TimerHandle>({
  durationMs,
  onExpire,
  schedule,
  cancel,
}: NoticeTimerOptions<TimerHandle>): NoticeTimerController {
  let generation = 0;
  let activeTimer: { handle: TimerHandle } | undefined;

  const cancelActiveTimer = () => {
    if (!activeTimer) return;
    const { handle } = activeTimer;
    activeTimer = undefined;
    cancel(handle);
  };

  return {
    restart() {
      generation += 1;
      const scheduledGeneration = generation;
      cancelActiveTimer();
      activeTimer = {
        handle: schedule(() => {
          if (scheduledGeneration !== generation) return;
          activeTimer = undefined;
          onExpire();
        }, durationMs),
      };
    },
    dispose() {
      generation += 1;
      cancelActiveTimer();
    },
  };
}
