// A small in-memory IndexedDB covering what the Router ledger uses.
type Key = unknown;
const compare = (a: Key, b: Key): number => {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = compare(a[i], b[i]); if (c) return c; }
    return a.length - b.length;
  }
  return (a as number | string) < (b as number | string) ? -1 : (a as number | string) > (b as number | string) ? 1 : 0;
};
type Range = { lower?: Key; upper?: Key; upperOpen?: boolean; only?: Key };
const inRange = (key: Key, r?: Range) => !r || (r.only !== undefined ? compare(key, r.only) === 0 :
  (r.upper === undefined || compare(key, r.upper) < (r.upperOpen ? 0 : 1)));

export function installFakeIndexedDB() {
  const databases = new Map<string, { version: number; records: Map<string, any>; indexes: Map<string, string | string[]> }>();
  const pathValue = (row: any, path: string | string[]) =>
    Array.isArray(path) ? path.map(p => row[p]) : row[path];
  const async = (fn: () => void) => setTimeout(fn, 0);
  let inflight = 0;
  const entries = (db: ReturnType<typeof databases.get> & {}, index: string | undefined, range?: Range, direction = "next") => {
    const path = index ? db.indexes.get(index)! : undefined;
    const list = [...db.records.values()].flatMap(row => {
      const key = path ? pathValue(row, path) : row.id;
      const missing = key === undefined || (Array.isArray(key) && key.some(k => k === undefined));
      return missing || !inRange(key, range) ? [] : [{ key, row }];
    }).sort((a, b) => compare(a.key, b.key) || compare(a.row.id, b.row.id));
    return direction === "prev" ? list.reverse() : list;
  };
  const source = (db: any, index?: string) => ({
    openCursor(range?: Range, direction?: string) {
      const request: any = {};
      const list = entries(db, index, range, direction);
      let position = -1;
      const step = () => { inflight++; async(() => {
        inflight--;
        position++;
        const item = list[position];
        request.result = item && {
          key: item.key, value: structuredClone(item.row),
          continue: step,
          update: (value: any) => { db.records.set(item.row.id, structuredClone(value)); },
        };
        request.onsuccess?.({ target: request });
      }); };
      step();
      return request;
    },
  });
  const store = (db: any) => ({
    ...source(db),
    put: (row: any) => { db.records.set(row.id, structuredClone(row)); },
    createIndex: (name: string, path: string | string[]) => { db.indexes.set(name, path); },
    indexNames: { contains: (name: string) => db.indexes.has(name) },
    index: (name: string) => source(db, name),
  });
  (globalThis as any).IDBKeyRange = {
    only: (only: Key) => ({ only }),
    upperBound: (upper: Key, upperOpen?: boolean) => ({ upper, upperOpen }),
  };
  (globalThis as any).indexedDB = {
    open(name: string, version: number) {
      const request: any = {};
      async(() => {
        let db = databases.get(name);
        const upgrade = !db || db.version < version;
        if (!db) { db = { version: 0, records: new Map(), indexes: new Map() }; databases.set(name, db); }
        const handle: any = {
          objectStoreNames: { contains: () => db!.version > 0 || upgrade && db!.records.size > 0 },
          createObjectStore: () => store(db),
          transaction: () => ({ objectStore: () => store(db) }),
        };
        request.result = handle;
        if (upgrade) {
          const existing = db.version > 0;
          handle.objectStoreNames.contains = () => existing;
          request.transaction = { objectStore: () => store(db) };
          request.onupgradeneeded?.();
          const finish = () => inflight ? async(finish) : (db!.version = version, request.onsuccess?.({ target: request }));
          async(finish);
        } else request.onsuccess?.({ target: request });
      });
      return request;
    },
  };
  return {
    seed(rows: any[], version = 1) {
      const indexes = new Map<string, string | string[]>(version >= 2 ? [["at_id", ["at", "id"]], ["pending", "pending"]] : []);
      databases.set("helm-router", { version, records: new Map(rows.map(r => [r.id, structuredClone(r)])), indexes });
    },
    rows: () => [...databases.get("helm-router")!.records.values()],
    indexes: () => [...databases.get("helm-router")!.indexes.keys()],
  };
}
