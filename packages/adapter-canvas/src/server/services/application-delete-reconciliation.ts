const LOOKUP_BUDGET_MS = 4000;
const RETRY_DELAYS_MS = [250, 750];

export async function reconcileApplicationDelete<T>(
  findRun: () => Promise<T | null>
): Promise<T | null> {
  const deadlineAt = performance.now() + LOOKUP_BUDGET_MS;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const budget = new Promise<null>((resolve) => {
    deadline = setTimeout(() => {
      expired = true;
      resolve(null);
    }, LOOKUP_BUDGET_MS);
  });
  try {
    for (const delay of [0, ...RETRY_DELAYS_MS]) {
      if (delay)
        await Promise.race([
          budget,
          new Promise<void>((resolve) => {
            retry = setTimeout(resolve, delay);
          })
        ]);
      if (expired || performance.now() >= deadlineAt) return null;
      const run = await Promise.race([budget, findRun()]);
      if (expired || performance.now() >= deadlineAt) return null;
      if (run !== null) return run;
    }
    return null;
  } finally {
    clearTimeout(deadline);
    clearTimeout(retry);
  }
}
