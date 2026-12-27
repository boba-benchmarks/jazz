/// <reference types="vite/client" />

/**
 * Browser integration tests for the SharedWorker + IndexedDB runtime.
 *
 * Runs in a real Chromium browser via @vitest/browser + playwright.
 * Uses real jazz-wasm, a real SharedWorker, and real IndexedDB storage.
 *
 * Server sync tests use a real jazz-tools server spawned by global-setup.
 *
 * Tabs part 1 of 3 of the bridge suite: optimistic reverts and network loss.
 * See worker-bridge.test.ts.
 */

import { describe, it, expect } from "vitest";
import {
  createBrowserTestDb as createDb,
  acquireBrowserTestAccount,
  createSyncedDb,
  sleep,
  uniqueDbName,
  waitForCondition,
  withTimeout,
} from "./support.js";
import { generateAuthSecret } from "../../src/runtime/auth-secret-store.js";
import { createJazzServerTransportControl, stopJazzServer } from "./testing-server.js";
import { createRemoteBrowserDb } from "./remote-browser-db.js";
import {
  app,
  todos,
  Todo,
  readOnlyPermissions,
  noUpdatePermissions,
  noDeletePermissions,
  allTodos,
  waitForTodos,
  publishSyncServerSchemaAndPermissions,
  publishPermissionsForServer,
  useSharedWorkerBridgeHarness,
} from "./worker-bridge-harness.js";

describe("SharedWorker bridge with IndexedDB", () => {
  const { ctx, trackRemoteBrowserDb, waitForRemoteTodoTitle, track, trackSubscription, untrack } =
    useSharedWorkerBridgeHarness();

  describe("optimistic writes are reverted on server rejection", () => {
    it("insert", async () => {
      const syncServer = await publishSyncServerSchemaAndPermissions(
        "sync-wait-edge",
        readOnlyPermissions,
      );

      const sharedLocalAuthToken = generateAuthSecret();
      const db = await createSyncedDb(ctx, "sync-wait-edge", sharedLocalAuthToken, syncServer);

      const insertResult = db.insert(todos, { title: "Rejected", done: false });
      await expect(insertResult.wait({ tier: "global" })).rejects.toMatchObject({
        name: "PersistedWriteRejectedError",
        transactionId: insertResult.txId,
        code: "permission_denied",
      });

      const todosAfterRevert = await db.all(allTodos, { tier: "local-first" });
      expect(todosAfterRevert.length).toBe(0);
    });

    it("update", async () => {
      const syncServer = await publishSyncServerSchemaAndPermissions(
        "sync-wait-edge",
        noUpdatePermissions,
      );

      const sharedLocalAuthToken = generateAuthSecret();
      const db = await createSyncedDb(ctx, "sync-wait-edge", sharedLocalAuthToken, syncServer);

      const insertResult = db.insert(todos, {
        title: "Initial task",
        done: false,
      });
      const todo = await insertResult.wait({ tier: "global" });

      const updateResult = db.update(todos, todo.id, { title: "Updated task" });
      await expect(updateResult.wait({ tier: "global" })).rejects.toMatchObject({
        name: "PersistedWriteRejectedError",
        transactionId: updateResult.txId,
        code: "permission_denied",
      });

      const todosAfterRevert = await db.all(allTodos, { tier: "local-first" });
      expect(todosAfterRevert).toEqual([todo]);
    });

    it("delete", async () => {
      const syncServer = await publishSyncServerSchemaAndPermissions(
        "sync-wait-edge",
        noDeletePermissions,
      );

      const sharedLocalAuthToken = generateAuthSecret();
      const db = await createSyncedDb(ctx, "sync-wait-edge", sharedLocalAuthToken, syncServer);

      const insertResult = db.insert(todos, {
        title: "Initial task",
        done: false,
      });
      const todo = await insertResult.wait({ tier: "global" });

      const deleteResult = db.delete(todos, todo.id);
      await expect(deleteResult.wait({ tier: "global" })).rejects.toMatchObject({
        name: "PersistedWriteRejectedError",
        transactionId: deleteResult.txId,
        code: "permission_denied",
      });

      const todosAfterRevert = await db.all(allTodos, { tier: "local-first" });
      expect(todosAfterRevert).toEqual([todo]);
    });

    describe("also reverts after restart", () => {
      it("insert", async () => {
        const syncServer = await publishSyncServerSchemaAndPermissions(
          "sync-restart-revert-insert",
          readOnlyPermissions,
        );

        const dbName = uniqueDbName("sync-restart-revert-insert");
        const account = await acquireBrowserTestAccount({
          appId: syncServer.appId,
          serverUrl: syncServer.serverUrl,
          key: dbName,
        });
        const createPersistentDb = (serverUrl?: string) =>
          createDb({
            appId: syncServer.appId,
            driver: { type: "persistent" as const, dbName },
            serverUrl,
            account,
          });

        const dbBeforeRestart = track(await createPersistentDb(undefined));
        const insertResult = dbBeforeRestart.insert(todos, {
          title: "Rejected after restart",
          done: false,
        });
        await insertResult.wait({ tier: "local" });

        const todosBeforeRestart = await dbBeforeRestart.all(allTodos, {
          tier: "local-first",
        });
        expect(todosBeforeRestart).toEqual([insertResult.value]);

        await dbBeforeRestart.shutdown();
        untrack(dbBeforeRestart);

        const dbAfterRestart = track(await createPersistentDb(syncServer.serverUrl));
        expect(await dbAfterRestart.all(allTodos, { tier: "remote" })).toEqual([]);
        await dbAfterRestart.shutdown();
        untrack(dbAfterRestart);

        // Reopen offline to prove the accepted server state crossed the public
        // runtime lifecycle boundary and was durably settled in the worker.
        const dbAfterSettlement = track(await createPersistentDb(undefined));
        expect(await dbAfterSettlement.all(allTodos, { tier: "local-first" })).toEqual([]);
      });

      it("update", async () => {
        const syncServer = await publishSyncServerSchemaAndPermissions(
          "sync-restart-revert-update",
        );

        const dbName = uniqueDbName("sync-restart-revert-update");
        const account = await acquireBrowserTestAccount({
          appId: syncServer.appId,
          serverUrl: syncServer.serverUrl,
          key: dbName,
        });
        const createPersistentDb = (serverUrl?: string) =>
          createDb({
            appId: syncServer.appId,
            driver: { type: "persistent" as const, dbName },
            serverUrl,
            account,
          });

        const seeder = track(await createPersistentDb(syncServer.serverUrl));
        const insertResult = seeder.insert(todos, {
          title: "Initial task",
          done: false,
        });
        const todo = insertResult.value;
        await insertResult.wait({ tier: "global" });
        await seeder.shutdown();
        untrack(seeder);

        await publishPermissionsForServer(syncServer, noUpdatePermissions);

        const dbBeforeRestart = track(await createPersistentDb(undefined));
        expect(await dbBeforeRestart.all(allTodos, { tier: "local-first" })).toEqual([todo]);

        const updateResult = dbBeforeRestart.update(todos, todo.id, {
          title: "Rejected update after restart",
        });
        await updateResult.wait({ tier: "local" });

        const todosBeforeRestart = await dbBeforeRestart.all(allTodos, {
          tier: "local-first",
        });
        expect(todosBeforeRestart).toEqual([{ ...todo, title: "Rejected update after restart" }]);

        await dbBeforeRestart.shutdown();
        untrack(dbBeforeRestart);

        const dbAfterRestart = track(await createPersistentDb(syncServer.serverUrl));
        expect(await dbAfterRestart.all(allTodos, { tier: "remote" })).toEqual([todo]);
        await dbAfterRestart.shutdown();
        untrack(dbAfterRestart);

        const dbAfterSettlement = track(await createPersistentDb(undefined));
        expect(await dbAfterSettlement.all(allTodos, { tier: "local-first" })).toEqual([todo]);
      });

      it("delete", async () => {
        const syncServer = await publishSyncServerSchemaAndPermissions(
          "sync-restart-revert-delete",
        );

        const dbName = uniqueDbName("sync-restart-revert-delete");
        const account = await acquireBrowserTestAccount({
          appId: syncServer.appId,
          serverUrl: syncServer.serverUrl,
          key: dbName,
        });
        const createPersistentDb = (serverUrl?: string) =>
          createDb({
            appId: syncServer.appId,
            driver: { type: "persistent" as const, dbName },
            serverUrl,
            account,
          });

        const seeder = track(await createPersistentDb(syncServer.serverUrl));
        const insertResult = seeder.insert(todos, {
          title: "Initial task",
          done: false,
        });
        const todo = insertResult.value;
        await insertResult.wait({ tier: "global" });
        await seeder.shutdown();
        untrack(seeder);

        await publishPermissionsForServer(syncServer, noDeletePermissions);

        const dbBeforeRestart = track(await createPersistentDb(undefined));
        expect(await dbBeforeRestart.all(allTodos, { tier: "local-first" })).toEqual([todo]);

        const deleteResult = dbBeforeRestart.delete(todos, todo.id);
        await deleteResult.wait({ tier: "local" });

        const todosBeforeRestart = await dbBeforeRestart.all(allTodos, {
          tier: "local-first",
        });
        expect(todosBeforeRestart).toEqual([]);

        await dbBeforeRestart.shutdown();
        untrack(dbBeforeRestart);

        const dbAfterRestart = track(await createPersistentDb(syncServer.serverUrl));
        expect(await dbAfterRestart.all(allTodos, { tier: "remote" })).toEqual([todo]);
        await dbAfterRestart.shutdown();
        untrack(dbAfterRestart);

        const dbAfterSettlement = track(await createPersistentDb(undefined));
        expect(await dbAfterSettlement.all(allTodos, { tier: "local-first" })).toEqual([todo]);
      });
    });
  });

  it("recovers sync after browser-side network loss with B in a separate context", async () => {
    const syncServer = await publishSyncServerSchemaAndPermissions("sync-recover");
    const sharedLocalAuthToken = generateAuthSecret();
    const { appId, serverUrl } = syncServer;
    const transport = ctx.trackTransport(await createJazzServerTransportControl(serverUrl));
    const dbA = await createSyncedDb(ctx, "sync-recover-a", sharedLocalAuthToken, {
      ...syncServer,
      serverUrl: transport.url,
    });
    const remoteDbId = trackRemoteBrowserDb(uniqueDbName("sync-recover-remote"));
    await createRemoteBrowserDb({
      id: remoteDbId,
      appId,
      dbName: uniqueDbName("sync-recover-b"),
      table: "todos",
      schemaJson: JSON.stringify(app.wasmSchema),
      serverUrl,
      localFirstSecret: sharedLocalAuthToken,
    });

    const baselineTitle = `baseline-network-recover-${Date.now()}`;
    await withTimeout(
      dbA.insert(todos, { title: baselineTitle, done: false }).wait({ tier: "local" }),
      10000,
      "Baseline insert(worker) did not resolve",
    );

    await waitForRemoteTodoTitle(
      remoteDbId,
      baselineTitle,
      "B sees baseline row before browser-side network block",
      20000,
    );

    await transport.block();
    await dbA.disconnect();
    await sleep(500);
    await transport.unblock();
    await dbA.reconnect();
    await sleep(250);

    const recoveredTitle = `network-recovered-${Date.now()}`;
    await withTimeout(
      dbA.insert(todos, { title: recoveredTitle, done: false }).wait({ tier: "local" }),
      10000,
      "Recovered insert(worker) did not resolve",
    );

    const rowsOnB = await waitForRemoteTodoTitle(
      remoteDbId,
      recoveredTitle,
      "B sees row written after browser-side network recovery",
      20000,
    );
    expect(rowsOnB.some((row) => row.title === recoveredTitle)).toBe(true);
  }, 60000);

  it("keeps a local subscription live after an unexpected server shutdown", async () => {
    const syncServer = await publishSyncServerSchemaAndPermissions("local-after-server-shutdown");
    const db = await createSyncedDb(
      ctx,
      "local-after-server-shutdown",
      generateAuthSecret(),
      syncServer,
    );
    const snapshots: Todo[][] = [];
    trackSubscription(
      db.subscribe(allTodos, (rows) => snapshots.push(rows), { tier: "local-first" }),
    );
    await waitForCondition(
      async () => snapshots.length > 0,
      5000,
      "local subscription did not publish its opening snapshot",
    );

    // Exercise loss of an established connection, not a race with its first Hello.
    await db.all(allTodos, { tier: "remote" });
    await stopJazzServer(syncServer.serverUrl);
    const globalReadError = await withTimeout(
      db.all(allTodos, { tier: "remote" }),
      // An established link reports the outage after 7.5s of failed
      // reconnects (and keeps retrying). Leave room for worker delivery too.
      15000,
      "global read did not observe the stopped server",
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(globalReadError).toBeInstanceOf(Error);
    expect((globalReadError as Error).message).not.toContain(
      "global read did not observe the stopped server",
    );

    const title = `local-after-server-shutdown-${Date.now()}`;
    await withTimeout(
      db.insert(todos, { title, done: false }).wait({ tier: "local" }),
      5000,
      "offline insert did not become locally durable",
    );
    await waitForCondition(
      async () => snapshots.some((rows) => rows.some((row) => row.title === title)),
      5000,
      "local subscription did not publish the offline insert",
    );
  });

  /**
   *   writer ──baseline write──► server
   *   fresh probe starts while server traffic is blocked
   *   probe ──global query pending──X server
   *   network unblocks
   *   expected: the first fresh global query completes without needing a second client recreate
   */
  it("replays a fresh global query once upstream attaches after init", async () => {
    const syncServer = await publishSyncServerSchemaAndPermissions("edge-late-attach");
    const sharedLocalAuthToken = generateAuthSecret();
    const { serverUrl } = syncServer;
    const transport = ctx.trackTransport(await createJazzServerTransportControl(serverUrl));
    const dbWriter = await createSyncedDb(
      ctx,
      "edge-late-attach-writer",
      sharedLocalAuthToken,
      syncServer,
    );

    try {
      const baselineTitle = `edge-late-baseline-${Date.now()}`;
      await withTimeout(
        dbWriter.insert(todos, { title: baselineTitle, done: false }).wait({ tier: "local" }),
        10000,
        "Baseline insert(worker) did not resolve",
      );

      await waitForTodos(
        dbWriter,
        (rows) => rows.some((row) => row.title === baselineTitle),
        "Writer sees baseline row at global tier before blocking",
        20000,
        "remote",
      );

      await transport.block();
      await sleep(250);

      const dbProbe = await createSyncedDb(ctx, "edge-late-attach-probe", sharedLocalAuthToken, {
        ...syncServer,
        serverUrl: transport.url,
      });
      const probeRowsPromise = waitForTodos(
        dbProbe,
        (rows) => rows.some((row) => row.title === baselineTitle),
        "Fresh global query resolves after upstream attach",
        20000,
        "remote",
      );

      await sleep(500);
      await transport.unblock();
      await sleep(250);

      const rowsOnProbe = await probeRowsPromise;
      expect(rowsOnProbe.some((row) => row.title === baselineTitle)).toBe(true);
    } finally {
      await transport.unblock();
    }
  }, 60000);

  /**
   *   A ──baseline write──► server ◄── B sees baseline
   *   browser blocks Jazz server traffic without reloading the page
   *   A ──offline write(worker)──X server
   *   A ──new online write──► server ◄── B sees control write
   *   expected: the earlier offline worker write also promotes to B + a fresh client
   */
  it("promotes offline worker rows after reconnect while the worker stays alive", async () => {
    const syncServer = await publishSyncServerSchemaAndPermissions("sync-offline");
    const sharedLocalAuthToken = generateAuthSecret();
    const { appId, serverUrl } = syncServer;
    const transport = ctx.trackTransport(await createJazzServerTransportControl(serverUrl));
    const dbA = await createSyncedDb(ctx, "sync-offline-a", sharedLocalAuthToken, {
      ...syncServer,
      serverUrl: transport.url,
    });
    const remoteDbId = trackRemoteBrowserDb(uniqueDbName("sync-offline-remote"));
    await createRemoteBrowserDb({
      id: remoteDbId,
      appId,
      dbName: uniqueDbName("sync-offline-b"),
      table: "todos",
      schemaJson: JSON.stringify(app.wasmSchema),
      serverUrl,
      localFirstSecret: sharedLocalAuthToken,
    });

    const baselineTitle = `baseline-before-offline-${Date.now()}`;
    await withTimeout(
      dbA.insert(todos, { title: baselineTitle, done: false }).wait({ tier: "local" }),
      10000,
      "Baseline insert(worker) did not resolve",
    );

    await waitForRemoteTodoTitle(
      remoteDbId,
      baselineTitle,
      "B sees baseline row before disconnect",
      20000,
    );

    await transport.block();
    // Explicitly disconnect too: this test exercises replay after reconnect,
    // including a replacement connection through the same delivery gate.
    await dbA.disconnect();
    await sleep(250);

    const offlineTitle = `offline-worker-row-${Date.now()}`;
    await withTimeout(
      dbA.insert(todos, { title: offlineTitle, done: true }).wait({ tier: "local" }),
      10000,
      "Offline insert(worker) did not resolve",
    );

    await waitForTodos(
      dbA,
      (rows) => rows.some((row) => row.title === offlineTitle),
      "A sees offline worker row locally",
      10000,
      "local-first",
    );

    await expect(
      waitForRemoteTodoTitle(
        remoteDbId,
        offlineTitle,
        "B should not see offline row while A is disconnected",
        2500,
      ),
    ).rejects.toThrow();

    await transport.unblock();
    // Re-establish the worker's upstream WebSocket now that the network is live again.
    await dbA.reconnect();
    await sleep(250);

    const postReconnectTitle = `post-reconnect-control-${Date.now()}`;
    await withTimeout(
      dbA.insert(todos, { title: postReconnectTitle, done: false }).wait({ tier: "local" }),
      10000,
      "Post-reconnect control insert(worker) did not resolve",
    );

    await waitForTodos(
      dbA,
      (rows) => rows.some((row) => row.title === postReconnectTitle),
      "A sees control row locally after reconnect",
      10000,
      "local-first",
    );
    await waitForRemoteTodoTitle(
      remoteDbId,
      postReconnectTitle,
      "B sees control row written after reconnect",
      20000,
    );

    const rowsOnB = await waitForRemoteTodoTitle(
      remoteDbId,
      offlineTitle,
      "B sees offline worker row after reconnect",
      20000,
    );
    expect(rowsOnB.some((row) => row.title === offlineTitle)).toBe(true);
    try {
      const dbProbe = await createSyncedDb(
        ctx,
        "sync-offline-probe",
        sharedLocalAuthToken,
        syncServer,
      );
      const rowsOnProbe = await waitForTodos(
        dbProbe,
        (rows) => rows.some((row) => row.title === offlineTitle),
        "Fresh client sees offline worker row at global tier after reconnect",
        20000,
        "remote",
      );
      expect(rowsOnProbe.some((row) => row.title === offlineTitle)).toBe(true);
    } finally {
    }
  }, 120000);
});
