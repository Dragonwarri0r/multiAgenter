// One worker per controller. A stopped generation cannot write after a later resume.
export function createTaskQueue({control, shutdown, peek, execute}) {
  let running;
  const enabled = () => !shutdown.aborted && !control.paused;

  async function drain() {
    while (enabled()) {
      const task = peek();
      if (!task) break;
      const signal = control.signal();
      try {
        await control.run(() => execute(task, signal));
      } catch (error) {
        // The stop operation already persisted the interrupted task.
        if (!signal.aborted) throw error;
      }
    }
  }

  function schedule() {
    if (!enabled() || running) return;
    // Reserve the worker before starting, including submissions in the same tick.
    running = Promise.resolve().then(drain).finally(() => {
      running = null;
      // A submit can arrive between the empty read and this callback.
      if (enabled() && peek()) schedule();
    });
  }

  return {schedule, busy:() => Boolean(running), idle:() => running};
}
