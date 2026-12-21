// One derived view per reader. A replacement, including a replacement by a
// different writer, must invalidate both reusable data and in-flight builds.
export function revisionReader(store, build, changed) {
  let retained;
  const pending = new Map();
  return async () => {
    if (!store.revision) return build();
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = await store.revision();
      if (!revision) return build();
      if (retained?.revision === revision) return retained.value;
      if (!pending.has(revision)) {
        const load = async () => {
          const value = await build(revision);
          if (await store.revision() !== revision) return null;
          retained = { revision, value };
          return retained;
        };
        pending.set(revision, load().finally(() => pending.delete(revision)));
      }
      const snapshot = await pending.get(revision);
      if (snapshot) return snapshot.value;
    }
    throw changed();
  };
}
