/// <reference types="vite/client" />

/**
 * Browser integration tests for the SharedWorker + IndexedDB runtime.
 *
 * Runs in a real Chromium browser via @vitest/browser + playwright.
 * Uses real jazz-wasm, a real SharedWorker, and real IndexedDB storage.
 *
 * Server sync tests use a real jazz-tools server spawned by global-setup.
 *
 * Tabs part 2 of 3 of the bridge suite: local-only subscriptions and
 * multi-tab convergence.
 * See worker-bridge.test.ts.
 */

import { describe, it, expect } from "vitest";
import {
  createBrowserTestDb as createDb,
  createSyncedDb,
  sleep,
  uniqueDbName,
  waitForCondition,
  withTimeout,
} from "./support.js";
import type { QueryBuilder } from "../../src/runtime/db.js";
import { createInspectorLocalQueryOptions as inspectorLocalQueryOptions } from "../../src/internal/inspector-query.js";
import { generateAuthSecret } from "../../src/runtime/auth-secret-store.js";
import {
  createRemoteBrowserDb,
  insertRemoteBrowserDbRow,
  queryRemoteBrowserDbRows,
  updateRemoteBrowserDbRow,
  restartRemoteBrowserDb,
} from "./remote-browser-db.js";
import {
  app,
  todos,
  Todo,
  allTodos,
  publishSyncServerSchemaAndPermissions,
  useSharedWorkerBridgeHarness,
} from "./worker-bridge-harness.js";

describe("SharedWorker bridge with IndexedDB", () => {
  const { ctx, trackRemoteBrowserDb, track, trackSubscription, untrack } =
    useSharedWorkerBridgeHarness();

  it("local-only subscriptions receive rows from IndexedDB", async () => {
    const dbName = uniqueDbName("sync-local-only");
    const dbA = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );

    const snapshots: Todo[][] = [];
    const unsub = trackSubscription(
      dbA.subscribe(
        allTodos,
        (rows) => {
          snapshots.push(rows);
        },
        inspectorLocalQueryOptions(),
      ),
    );

    await dbA.insert(todos, { title: "local-only-local-1", done: true }).wait({ tier: "local" });

    // Wait for initial local-only snapshot.
    await waitForCondition(
      async () => snapshots.length > 0,
      5000,
      "local-only subscription should receive in-memory insert",
    );

    unsub();

    // Simulate a page refresh: close first instance, then reopen same namespace.
    await dbA.shutdown();
    untrack(dbA);

    const dbB = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );

    await waitForCondition(
      async () => {
        const rows = await dbB.all(allTodos, inspectorLocalQueryOptions());
        return rows.some((row) => row.title === "local-only-local-1");
      },
      8000,
      "local-only query should retrieve persisted IndexedDB rows after reopen",
    );

    const snapshotsB = await dbB.all(allTodos, inspectorLocalQueryOptions());
    expect(snapshotsB.length).toBe(1);
    expect(snapshotsB[0].title).toBe("local-only-local-1");
  }, 60000);

  it("local-only subscriptions do not receive rows from sync server", async () => {
    const syncServer = await publishSyncServerSchemaAndPermissions("sync-local-only");
    const sharedLocalAuthToken = generateAuthSecret();
    const dbA = await createSyncedDb(ctx, "sync-local-only-a", sharedLocalAuthToken, syncServer);
    const dbB = await createSyncedDb(ctx, "sync-local-only-b", sharedLocalAuthToken, syncServer);

    const snapshots: Todo[][] = [];
    const unsub = trackSubscription(
      dbB.subscribe(
        allTodos,
        (rows) => {
          snapshots.push(rows);
        },
        inspectorLocalQueryOptions(),
      ),
    );

    // Wait for initial local-only snapshot.
    await waitForCondition(
      async () => snapshots.length > 0,
      5000,
      "local-only subscription should produce an initial snapshot",
    );

    const remoteTitle = `remote-for-local-only-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await withTimeout(
      dbA.insert(todos, { title: remoteTitle, done: false }).wait({ tier: "local" }),
      10000,
      "A insert(worker) did not resolve",
    );

    // Give sync enough time; local-only must still not see remote data.
    await sleep(3000);
    const latestAfterRemote = snapshots[snapshots.length - 1] ?? [];
    expect(latestAfterRemote.some((row) => row.title === remoteTitle)).toBe(false);

    const localTitle = `local-only-local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    dbB.insert(todos, { title: localTitle, done: true });

    await waitForCondition(
      async () => {
        const latest = snapshots[snapshots.length - 1] ?? [];
        return latest.some((row) => row.title === localTitle);
      },
      8000,
      "local-only subscription should still include local inserts",
    );

    const latest = snapshots[snapshots.length - 1] ?? [];
    expect(latest.some((row) => row.title === localTitle)).toBe(true);
    expect(latest.some((row) => row.title === remoteTitle)).toBe(false);

    unsub();
  }, 60000);

  // -------------------------------------------------------------------------
  // 8. Cross-tab SharedWorker routing
  // -------------------------------------------------------------------------

  it("routes writes between tabs through the shared runtime", async () => {
    const dbName = uniqueDbName("shared-runtime-route");
    const dbA = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );
    const dbB = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );
    await Promise.all([
      dbA.all(allTodos, { tier: "local-first" }),
      dbB.all(allTodos, { tier: "local-first" }),
    ]);

    const receivedByLeader: string[] = [];
    const unsubscribe = dbA.subscribe(allTodos as QueryBuilder<Todo & { id: string }>, (rows) => {
      for (const todo of rows) {
        receivedByLeader.push(todo.title);
      }
    });

    dbB.insert(todos, { title: "Routed through SharedWorker", done: false });

    await waitForCondition(
      async () => receivedByLeader.includes("Routed through SharedWorker"),
      8000,
      "First tab should receive the second tab's write",
    );

    await waitForCondition(
      async () => {
        const firstRows = await dbA.all(allTodos, { tier: "local-first" });
        const secondRows = await dbB.all(allTodos, { tier: "local-first" });
        return [firstRows, secondRows].every((rows) =>
          rows.some((row) => row.title === "Routed through SharedWorker"),
        );
      },
      8000,
      "Both tabs should observe the routed write",
    );

    unsubscribe();
  });

  it("converges concurrent writes across three tabs with exact cardinality", async () => {
    const remoteDbId = trackRemoteBrowserDb(uniqueDbName("three-tab-cardinality"));
    const dbName = uniqueDbName("three-tab-cardinality-store");
    await createRemoteBrowserDb({
      id: remoteDbId,
      appId: "test-app",
      dbName,
      table: "todos",
      schemaJson: JSON.stringify(app.wasmSchema),
      tabCount: 3,
      initialize: true,
    });

    const rows = Array.from({ length: 18 }, (_, index) => ({
      title: `tab-${index % 3}-row-${index}`,
      done: index % 2 === 0,
    }));
    await Promise.all(
      rows.map((row, index) =>
        Promise.race([
          insertRemoteBrowserDbRow(remoteDbId, index % 3, row),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`local settlement timed out for write ${index}`)),
              8000,
            ),
          ),
        ]),
      ),
    );

    await waitForCondition(
      async () => {
        const snapshots = await Promise.all(
          [0, 1, 2].map((tabIndex) => queryRemoteBrowserDbRows(remoteDbId, tabIndex)),
        );
        return snapshots.every(
          (snapshot) =>
            snapshot.length === rows.length &&
            new Set(snapshot.map((row) => row.title)).size === rows.length,
        );
      },
      10_000,
      "All tabs should observe every concurrent write exactly once",
    );

    for (let tabIndex = 0; tabIndex < 3; tabIndex += 1) {
      const snapshot = await queryRemoteBrowserDbRows(remoteDbId, tabIndex);
      expect(snapshot).toHaveLength(rows.length);
      expect(snapshot.map((row) => row.title).sort()).toEqual(rows.map((row) => row.title).sort());
    }
  });

  it("converges conflicting updates across tabs to one exact row", async () => {
    const remoteDbId = trackRemoteBrowserDb(uniqueDbName("three-tab-conflict"));
    await createRemoteBrowserDb({
      id: remoteDbId,
      appId: "test-app",
      dbName: uniqueDbName("three-tab-conflict-store"),
      table: "todos",
      schemaJson: JSON.stringify(app.wasmSchema),
      tabCount: 3,
      initialize: true,
    });
    const rowId = await insertRemoteBrowserDbRow(remoteDbId, 0, {
      title: "before-conflict",
      done: false,
    });
    await waitForCondition(
      async () => {
        const tabSnapshots = await Promise.all(
          [0, 1, 2].map((tabIndex) => queryRemoteBrowserDbRows(remoteDbId, tabIndex)),
        );
        return tabSnapshots.every((rows) => rows.some((row) => row.id === rowId));
      },
      8_000,
      "Seed row should be locally observed by every tab before conflicting updates",
    );

    await Promise.all([
      updateRemoteBrowserDbRow(remoteDbId, 0, rowId, {
        title: "conflict-from-a",
        done: true,
        projectId: null,
        tags: null,
      }),
      updateRemoteBrowserDbRow(remoteDbId, 1, rowId, {
        title: "conflict-from-b",
        done: true,
        projectId: null,
        tags: null,
      }),
    ]);
    await waitForCondition(
      async () => {
        const snapshots = await Promise.all(
          [0, 1, 2].map((tabIndex) => queryRemoteBrowserDbRows(remoteDbId, tabIndex)),
        );
        const titles = snapshots.map((rows) => rows[0]?.title);
        return (
          snapshots.every((rows) => rows.length === 1 && rows[0]?.id === rowId) &&
          new Set(titles).size === 1
        );
      },
      10_000,
      "Every tab should converge to the same conflict winner without duplicating the row",
    );

    const snapshots = await Promise.all(
      [0, 1, 2].map((tabIndex) => queryRemoteBrowserDbRows(remoteDbId, tabIndex)),
    );
    expect(snapshots.every((rows) => rows.length === 1 && rows[0]?.id === rowId)).toBe(true);
    expect(new Set(snapshots.map((rows) => rows[0]?.title))).toHaveLength(1);
    expect(["conflict-from-a", "conflict-from-b"]).toContain(snapshots[0]![0]!.title);
  });

  it("hydrates and updates an included row consistently across tabs", async () => {
    const remoteDbId = trackRemoteBrowserDb(uniqueDbName("three-tab-include"));
    await createRemoteBrowserDb({
      id: remoteDbId,
      appId: "test-app",
      dbName: uniqueDbName("three-tab-include-store"),
      table: "todos",
      queryJson: app.todos.include({ project: true })._build(),
      schemaJson: JSON.stringify(app.wasmSchema),
      tabCount: 3,
      initialize: true,
    });
    const projectId = await insertRemoteBrowserDbRow(
      remoteDbId,
      0,
      { name: "Shared project" },
      "projects",
    );
    const todoId = await insertRemoteBrowserDbRow(remoteDbId, 1, {
      title: "Cross-tab include",
      done: false,
      projectId,
    });

    await waitForCondition(
      async () => {
        const snapshots = await Promise.all(
          [0, 1, 2].map((tabIndex) => queryRemoteBrowserDbRows(remoteDbId, tabIndex)),
        );
        return snapshots.every(
          (rows) =>
            rows.length === 1 &&
            rows[0]?.id === todoId &&
            (rows[0]?.project as Record<string, unknown> | undefined)?.name === "Shared project",
        );
      },
      10_000,
      "Every tab should hydrate the same included project exactly once",
    );

    await updateRemoteBrowserDbRow(
      remoteDbId,
      2,
      projectId,
      { name: "Updated project" },
      "projects",
    );
    await waitForCondition(
      async () => {
        const snapshots = await Promise.all(
          [0, 1, 2].map((tabIndex) => queryRemoteBrowserDbRows(remoteDbId, tabIndex)),
        );
        return snapshots.every(
          (rows) =>
            rows.length === 1 &&
            (rows[0]?.project as Record<string, unknown> | undefined)?.name === "Updated project",
        );
      },
      10_000,
      "Included project updates should reach every tab without cardinality drift",
    );
  });

  it("rehydrates exact multi-tab state after the SharedWorker restarts", async () => {
    const remoteDbId = trackRemoteBrowserDb(uniqueDbName("worker-restart-cardinality"));
    await createRemoteBrowserDb({
      id: remoteDbId,
      appId: "test-app",
      dbName: uniqueDbName("worker-restart-cardinality-store"),
      table: "todos",
      schemaJson: JSON.stringify(app.wasmSchema),
      tabCount: 2,
      initialize: true,
    });
    const expected = Array.from({ length: 12 }, (_, index) => ({
      title: `before-worker-restart-${index}`,
      done: index % 2 === 0,
    }));
    await Promise.all(
      expected.map((row, index) =>
        Promise.race([
          insertRemoteBrowserDbRow(remoteDbId, index % 2, row),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`local settlement timed out for write ${index}`)),
              8000,
            ),
          ),
        ]),
      ),
    );
    await waitForCondition(
      async () => (await queryRemoteBrowserDbRows(remoteDbId, 0)).length === expected.length,
      8000,
      "Seed writes should converge before terminating the worker",
    );

    await restartRemoteBrowserDb(remoteDbId);

    for (let tabIndex = 0; tabIndex < 2; tabIndex += 1) {
      const snapshot = await queryRemoteBrowserDbRows(remoteDbId, tabIndex);
      expect(snapshot).toHaveLength(expected.length);
      expect(new Set(snapshot.map((row) => row.title))).toEqual(
        new Set(expected.map((row) => row.title)),
      );
    }
  });

  it("syncs a tab opened after the shared runtime is already ready", async () => {
    const dbName = uniqueDbName("late-tab-route");
    const first = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );

    first.insert(todos, { title: "Created before second tab", done: false });
    await waitForCondition(
      async () => {
        const rows = await first.all(allTodos, { tier: "local-first" });
        return rows.some((row) => row.title === "Created before second tab");
      },
      8000,
      "First tab should persist the initial row before opening the second",
    );

    const second = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );
    const secondRows = await withTimeout(
      second.all(allTodos, { tier: "local-first" }),
      8000,
      "Late tab initial query should hydrate through the shared runtime",
    );
    expect(secondRows.some((row) => row.title === "Created before second tab")).toBe(true);
  });

  it("hydrates a late tab subscription through the shared runtime", async () => {
    const dbName = uniqueDbName("late-tab-subscribe");
    const first = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );

    const title = "Persisted before second-tab subscription";
    first.insert(todos, { title, done: false });
    await waitForCondition(
      async () => {
        const rows = await first.all(allTodos, { tier: "local-first" });
        return rows.some((row) => row.title === title);
      },
      8000,
      "First tab should persist the seed row before opening the second",
    );

    const second = track(
      await createDb({
        appId: "test-app",
        driver: { type: "persistent", dbName },
      }),
    );
    const snapshots: Todo[][] = [];
    const unsubscribe = trackSubscription(
      second.subscribe(allTodos, (rows) => {
        snapshots.push(rows);
      }),
    );

    await waitForCondition(
      async () => snapshots.some((rows) => rows.some((row) => row.title === title)),
      8000,
      "Late tab subscription should hydrate the persisted row",
    );

    unsubscribe();
  });
});
