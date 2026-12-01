// Serialize read/modify/write for live messages and asynchronous question hydration.
const stores = new WeakMap();
export async function updateLesson(store, uid, key, mutate, initial=null) {
  let locks = stores.get(store);
  if (!locks) stores.set(store, locks = new Map());
  const lockKey = JSON.stringify([uid, key]);
  const previous = locks.get(lockKey) || Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    const lesson = (await store.get(uid, key)) || initial;
    if (!lesson) return null;
    mutate(lesson);
    await store.put(uid, key, lesson);
    return lesson;
  });
  locks.set(lockKey, pending);
  try { return await pending; }
  finally { if (locks.get(lockKey) === pending) locks.delete(lockKey); }
}
