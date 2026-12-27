/// <reference types="vite/client" />

/**
 * Browser integration tests for the SharedWorker + IndexedDB runtime.
 *
 * Runs in a real Chromium browser via @vitest/browser + playwright.
 * Uses real jazz-wasm, a real SharedWorker, and real IndexedDB storage.
 *
 * Server sync tests use a real jazz-tools server spawned by global-setup.
 *
 * Tabs part 3 of 3 of the bridge suite: newer/older build tabs, account
 * caches, auth and schema.
 * See worker-bridge.test.ts.
 */

import { describe, it, expect, vi } from "vitest";
import {
  createBrowserTestDb as createDb,
  createSyncedDb,
  uniqueDbName,
  waitForCondition,
  withTimeout,
} from "./support.js";
import { Db, resolveDefaultPersistentDbName } from "../../src/runtime/db.js";
import { browserBuildId, setNewerBuildHandler } from "../../src/runtime/newer-build-reload.js";
import { shipMigrations, shippedMigrations } from "../../src/runtime/client-migrations.js";
import { generateAuthSecret } from "../../src/runtime/auth-secret-store.js";
import { jazzAppUser } from "./testing-server.js";
import {
  todos,
  nullableApp,
  nullablePermissions,
  allTodos,
  catalogueAppV1,
  catalogueAppV2,
  makeStructurallyValidJwt,
  waitForTodos,
  publishCatalogueSchemaFamily,
  publishSyncServerSchemaAndPermissions,
  useSharedWorkerBridgeHarness,
} from "./worker-bridge-harness.js";

describe("SharedWorker bridge with IndexedDB", () => {
  const { ctx, track, untrack } = useSharedWorkerBridgeHarness();

  /**
   * A store this page opens with the catalogue app's first build (V1), with a
   * row, for the tests where a tab of another build comes along. The tabs
   * are Dbs of this page: a page-wide `onNewerBuild` stands in for reloads.
   */
  async function oldBuildTab(name: string) {
    const dbName = uniqueDbName(name);
    // Both versions must already be admitted with their lineage lens. Merely
    // supplying a new schema at reopen is not a catalogue publication.
    const server = await publishCatalogueSchemaFamily(name);
    const open = () =>
      createDb({
        appId: server.appId,
        serverUrl: server.serverUrl,
        driver: { type: "persistent", dbName },
      });
    const oldTab = track(await open());
    await withTimeout(
      oldTab
        .insert(catalogueAppV1.todos, { title: "Old schema row", completed: false })
        .wait({ tier: "global" }),
      8000,
      "Old tab should receive the published catalogue before pinning its schema",
    );
    return { oldTab, open: async () => track(await open()) };
  }

  it("hands the store to a newer build's tab at once, and the old build's tab yields and reloads", async () => {
    const reloads = vi.fn();
    setNewerBuildHandler(reloads);
    try {
      const { oldTab, open } = await oldBuildTab("newer-build-takes-store");
      // A transaction the old tab has open when the newer build arrives.
      const tx = oldTab.beginTransaction();
      tx.insert(catalogueAppV1.todos, { title: "Committed too late", completed: false });
      // V2 ships V1 in its schema history: it is the newer build.
      const newTab = await open();
      const rows = await withTimeout(
        newTab.all(catalogueAppV2.todos, { tier: "local-first" }),
        15_000,
        "The newer build's tab should get the store without the old tab closing",
      );
      expect(rows.some((row) => row.title === "Old schema row")).toBe(true);
      await waitForCondition(
        async () => reloads.mock.calls.length === 1,
        5_000,
        "The old build's tab should be asked to reload",
      );
      // Until it reloads, it takes no writes: they would be lost.
      expect(() =>
        oldTab.insert(catalogueAppV1.todos, { title: "Too late", completed: false }),
      ).toThrow("older build of this app");
      // Nor commits a transaction it opened before: it would report success,
      // then the reload would lose it.
      expect(() => tx.commit()).toThrow("older build of this app");
    } finally {
      setNewerBuildHandler(() => {});
    }
  });

  it("closes an old build's tab that doesn't let go after 5 s, and hands the store over then", async () => {
    // This old tab already reloaded away from its build this session (as a
    // stale CDN makes it), so it doesn't yield: it stands in for a frozen or
    // unresponsive tab, which the worker closes after the deadline.
    const reloads = vi.fn();
    setNewerBuildHandler(reloads);
    const marker = "jazz:newer-build-reloaded-from";
    sessionStorage.setItem(marker, browserBuildId(catalogueAppV1.wasmSchema));
    try {
      const { oldTab, open } = await oldBuildTab("newer-build-forces-old-tab");
      const newTab = await open();
      const started = Date.now();
      const rows = await withTimeout(
        newTab.all(catalogueAppV2.todos, { tier: "local-first" }),
        20_000,
        "The newer build's tab should get the store once the old tab is closed",
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
      expect(rows.some((row) => row.title === "Old schema row")).toBe(true);
      expect(reloads).not.toHaveBeenCalled();
      // Told it was closed, the old tab reconnects, is refused as an older
      // build, and (having reloaded away from it already) waits.
      await waitForCondition(
        async () => oldTab.getSyncStatus().link.state === "connecting",
        10_000,
        "The closed old tab should wait for the store, not stop",
      );
    } finally {
      sessionStorage.removeItem(marker);
      setNewerBuildHandler(() => {});
    }
  });

  it("makes an older build's tab yield and reload when a newer build has the store", async () => {
    const reloads = vi.fn();
    setNewerBuildHandler(reloads);
    try {
      const { oldTab, open } = await oldBuildTab("older-build-yields");
      // The newer build takes the store first...
      const newTab = await open();
      await withTimeout(
        newTab.all(catalogueAppV2.todos, { tier: "local-first" }),
        15_000,
        "The newer build's tab should get the store",
      );
      reloads.mockClear();
      // ...then a tab of the older build opens (a stale tab, a cached build).
      const staleTab = await open();
      await expect(
        withTimeout(
          staleTab.all(catalogueAppV1.todos, { tier: "local-first" }),
          15_000,
          "The older build's tab should yield rather than wait",
        ),
      ).rejects.toThrow("older build of this app");
      expect(reloads).toHaveBeenCalledOnce();
      void oldTab;
    } finally {
      setNewerBuildHandler(() => {});
    }
  });

  it("makes a tab of a build it can't order wait for the store, and join once the other tab closes", async () => {
    // Builds it can't order (histories neither contains: unrelated builds,
    // a rollback; or one that ships none, as here the old one) don't take
    // the store from each other.
    const shipped = shippedMigrations(catalogueAppV1.wasmSchema);
    Object.defineProperty(catalogueAppV1.wasmSchema, Symbol.for("jazz-tools.shippedMigrations"), {
      value: undefined,
      configurable: true,
    });
    const reloads = vi.fn();
    setNewerBuildHandler(reloads);
    try {
      const { oldTab, open } = await oldBuildTab("schema-mismatch-recovery");
      const newTab = await open();
      let outcome = "pending";
      const waiting = newTab.all(catalogueAppV2.todos, { tier: "local-first" }).then(
        (rows) => {
          outcome = "fulfilled";
          return rows;
        },
        (error: unknown) => {
          outcome = `rejected: ${String(error)}`;
          return [];
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(outcome).toBe("pending");
      expect(newTab.getSyncStatus().link).toMatchObject({ state: "connecting" });
      expect(reloads).not.toHaveBeenCalled();

      // The other build's tab goes away (it reloads, or closes): this one joins.
      await oldTab.shutdown();
      const rows = await withTimeout(
        waiting,
        15_000,
        "The waiting tab should join once the other build's tab lets go",
      );
      expect(outcome).toBe("fulfilled");
      expect(rows.some((row) => row.title === "Old schema row")).toBe(true);
    } finally {
      if (shipped) shipMigrations(catalogueAppV1.wasmSchema, shipped);
      setNewerBuildHandler(() => {});
    }
  });

  it("still refuses another configuration besides the schema visibly, rather than wait", async () => {
    // Waiting is only for another build's schema: no reload of the other tab
    // makes a different configuration fit this store.
    const appId = uniqueDbName("incompatible-config-app");
    const dbName = uniqueDbName("incompatible-config");
    const pinning = track(await createDb({ appId, driver: { type: "persistent", dbName } }));
    pinning.insert(todos, { title: "Pinning row", done: false });
    await waitForCondition(
      async () => (await pinning.all(allTodos, { tier: "local-first" })).length === 1,
      8_000,
      "The first tab should open the store",
    );
    const other = track(
      await createDb({ appId, logLevel: "debug", driver: { type: "persistent", dbName } }),
    );
    await expect(
      withTimeout(
        other.all(allTodos, { tier: "local-first" }),
        8_000,
        "A tab of another configuration should reject instead of waiting",
      ),
      // Its log level is part of the worker's telemetry configuration, which
      // the worker checks first: either refusal fails visibly.
    ).rejects.toThrow(/incompatible persistent browser (telemetry )?configuration/);
  });

  it("keeps explicit-name account caches separate, shared per scope, and destroys only the selected scope", async () => {
    const appId = uniqueDbName("explicit-browser-owner-app");
    const dbName = uniqueDbName("shared-device-cache");
    const aliceSecret = generateAuthSecret();
    const bobSecret = generateAuthSecret();
    const aliceConfig = {
      appId,
      secret: aliceSecret,
      driver: { type: "persistent" as const, dbName },
    };
    const bobConfig = { appId, secret: bobSecret, driver: { type: "persistent" as const, dbName } };

    let alice: Db | null = track(await createDb(aliceConfig));
    const alicePhysicalName = resolveDefaultPersistentDbName(alice.config);
    expect(alicePhysicalName).toMatch(new RegExp(`^${dbName}::jazz-browser-v1::`));
    expect(alicePhysicalName).not.toContain(aliceSecret);

    let aliceSecondTab: Db | null = null;
    let bob: Db | null = null;
    let aliceReopened: Db | null = null;
    let bobReopened: Db | null = null;
    try {
      alice.insert(todos, { title: "Alice durable row", done: false });
      await waitForCondition(
        async () => (await alice.all(allTodos, { tier: "local-first" })).length === 1,
        8_000,
        "Alice should persist into her scoped root",
      );

      // A second tab for the same canonical scope joins Alice's same worker
      // and physical root, rather than creating a second cache.
      aliceSecondTab = track(await createDb(aliceConfig));
      expect(
        (await aliceSecondTab.all(allTodos, { tier: "local-first" })).map((row) => row.title),
      ).toEqual(["Alice durable row"]);
      bob = track(await createDb(bobConfig));
      const bobPhysicalName = resolveDefaultPersistentDbName(bob.config);
      expect(alicePhysicalName).not.toBe(bobPhysicalName);
      expect(bobPhysicalName).not.toContain(bobSecret);
      await expect(bob.all(allTodos, { tier: "local-first" })).resolves.toEqual([]);
      bob.insert(todos, { title: "Bob durable row", done: false });
      await waitForTodos(
        bob,
        (rows) => rows.some((row) => row.title === "Bob durable row"),
        "Bob should use his own scoped root",
      );

      // Destruction is deliberately per physical scope. Bob's explicit reset
      // cannot transfer or erase Alice's coexisting cache.
      await bob.deleteClientStorage();
      await bob.shutdown();
      untrack(bob);
      bob = null;

      await aliceSecondTab.shutdown();
      untrack(aliceSecondTab);
      aliceSecondTab = null;
      await alice.shutdown();
      untrack(alice);
      alice = null;

      aliceReopened = track(await createDb(aliceConfig));
      expect(
        (await aliceReopened.all(allTodos, { tier: "local-first" })).map((row) => row.title),
      ).toEqual(["Alice durable row"]);
      bobReopened = track(await createDb(bobConfig));
      await expect(bobReopened.all(allTodos, { tier: "local-first" })).resolves.toEqual([]);
    } finally {
      for (const db of [bobReopened, aliceReopened, bob, aliceSecondTab, alice]) {
        await db?.shutdown().catch(() => undefined);
        if (db) untrack(db);
      }
    }
  });

  it("fans out auth loss and accepts same-principal refresh from either tab", async () => {
    const backend = await publishSyncServerSchemaAndPermissions("auth-fanout");
    const dbName = uniqueDbName("auth-fanout");
    const userId = "00000000-0000-0000-0000-00000000fa01";
    const user = await jazzAppUser(backend, userId);

    const dbA = track(await createDb({ ...user, driver: { type: "persistent", dbName } }));
    const dbB = track(await createDb({ ...user, driver: { type: "persistent", dbName } }));
    const signedIn = dbA.getAuthState().session?.identity;
    const invalidJwt = makeStructurallyValidJwt(userId, signedIn?.issuer);
    const signedInSession = {
      account_id: user.account.id,
      issuer: user.account.identity.issuer,
      user_id: user.account.identity.subject,
      claims: {},
      authMode: "external" as const,
    };
    dbA.insert(todos, { title: "first-tab-init", done: false });
    await withTimeout(
      dbA.all(allTodos, { tier: "local-first" }),
      15000,
      "First tab bridge init did not complete",
    );
    dbB.insert(todos, { title: "second-tab-init", done: false });
    await withTimeout(
      dbB.all(allTodos, { tier: "local-first" }),
      15000,
      "Second tab bridge init did not complete",
    );

    expect(dbA.getAuthState().error).toBeUndefined();
    expect(dbB.getAuthState().error).toBeUndefined();

    // The server's refusal reaches the tab that sent the token and, through
    // the worker, the other tab: record it rather than poll for it. The app
    // backend's sync route reports a token it can't verify as `invalid`.
    const errorsA: (string | undefined)[] = [];
    const errorsB: (string | undefined)[] = [];
    const stopA = dbA.onAuthChanged((state) => errorsA.push(state.error));
    const stopB = dbB.onAuthChanged((state) => errorsB.push(state.error));
    dbA.updateAuthToken(invalidJwt);

    await waitForCondition(
      async () => errorsA.some((error) => error !== undefined),
      20000,
      "First tab should turn unauthenticated when the server rejects its JWT",
    );
    const refusal = errorsA.find((error) => error !== undefined);
    expect(refusal).toBe("invalid");
    await waitForCondition(
      async () => errorsB.includes(refusal),
      20000,
      "Second tab should turn unauthenticated through the worker auth fan-out",
    );
    stopA();
    stopB();

    dbB.updateCookieSession(signedInSession);

    await waitForCondition(
      async () => dbB.getAuthState().error === undefined,
      20000,
      "Second tab should recover after returning to the backend's session",
    );
    await waitForCondition(
      async () => dbA.getAuthState().error === undefined,
      20000,
      "First tab should receive the refreshed auth state from the shared worker",
    );
  }, 60000);

  it("returns an existing worker row to a fresh local follower after a rejected principal change", async () => {
    const backend = await publishSyncServerSchemaAndPermissions(
      "cold-local-follower-principal-guard",
    );
    const dbName = uniqueDbName("cold-local-follower-principal-guard");
    const alice = await jazzAppUser(backend, "00000000-0000-0000-0000-00000000ca11");
    // Never sent: the guard refuses Bob's principal before any connection sees it.
    const bobJwt = makeStructurallyValidJwt(
      "00000000-0000-0000-0000-00000000cb22",
      alice.account.identity.issuer,
    );
    const config = { ...alice, driver: { type: "persistent" as const, dbName } };
    const owner = track(await createDb(config));
    let follower: Db | null = null;
    try {
      const knownOwnerRow = await owner
        .insert(todos, { title: "owner row before follower opens", done: false })
        .wait({ tier: "global" });

      // The follower has not inserted or queried this table. Its first local
      // attachment must wait for the persistent owner's existing snapshot,
      // rather than returning the follower's initially empty replica.
      const freshFollower = track(await createDb(config));
      follower = freshFollower;
      await expect(
        withTimeout(
          freshFollower.all(allTodos, { tier: "local-first" }),
          3_000,
          "Fresh follower local read did not receive the persistent owner row",
        ),
      ).resolves.toEqual([knownOwnerRow]);

      const aliceState = freshFollower.getAuthState();
      expect(aliceState.session?.user).toBeDefined();
      const followerRuntime = (
        freshFollower as unknown as {
          getClient(schema: typeof todos._schema): {
            getRuntime(): { notifyPeerTransportActivity(): void };
          };
        }
      )
        .getClient(todos._schema)
        .getRuntime();
      // Model the relevant terminal condition: Bob's rejected update cannot
      // yield a future worker acknowledgement. The local attachment still
      // receives the persistent owner's already covered row.
      const suppressFuturePeerActivity = vi
        .spyOn(followerRuntime, "notifyPeerTransportActivity")
        .mockImplementation(() => undefined);
      try {
        expect(() => freshFollower.updateAuthToken(bobJwt)).toThrow(
          "Changing auth principal on a live client is not supported. Recreate the Db.",
        );
        expect(freshFollower.getAuthState()).toEqual(aliceState);

        await expect(
          withTimeout(
            freshFollower.all(allTodos, { tier: "local-first" }),
            3_000,
            "Local read waited for a peer frame after principal rejection",
          ),
        ).resolves.toEqual([knownOwnerRow]);
      } finally {
        suppressFuturePeerActivity.mockRestore();
      }
    } finally {
      await follower?.shutdown().catch(() => undefined);
      if (follower) untrack(follower);
      await owner.shutdown();
      untrack(owner);
    }
  }, 60_000);

  it("rejects a principal-changing live auth update before local or worker state changes", async () => {
    const backend = await publishSyncServerSchemaAndPermissions("live-auth-owner-guard");
    const dbName = uniqueDbName("live-auth-owner-guard");
    const alice = await jazzAppUser(backend, "00000000-0000-0000-0000-00000000aa11");
    // Never sent: the guard refuses Bob's principal before any connection sees it.
    const bobJwt = makeStructurallyValidJwt(
      "00000000-0000-0000-0000-00000000bb22",
      alice.account.identity.issuer,
    );
    const db = track(await createDb({ ...alice, driver: { type: "persistent", dbName } }));
    try {
      const knownAliceRow = await db
        .insert(todos, { title: "known Alice local row", done: false })
        .wait({ tier: "global" });
      // Establish default local follower coverage while the worker still owns
      // Alice's principal. The rejected Bob update below must not require a
      // new worker frame before returning this already covered local row.
      await expect(db.all(allTodos, { tier: "local-first" })).resolves.toEqual([knownAliceRow]);
      const aliceState = db.getAuthState();
      expect(aliceState.session?.user).toBeDefined();

      // Planted positive: applying Bob before BrowserConnectionManager checks
      // ownership would mutate this state and forward Bob's claims into the
      // durable Alice worker before the guard could reject it.
      expect(() => db.updateAuthToken(bobJwt)).toThrow(
        "Changing auth principal on a live client is not supported. Recreate the Db.",
      );
      expect(db.getAuthState()).toEqual(aliceState);
      await expect(db.all(allTodos, { tier: "local-first" })).resolves.toEqual([knownAliceRow]);
    } finally {
      await db.shutdown();
      untrack(db);
    }
  }, 60000);

  it("can update an optional row field to null", async () => {
    const syncServer = await publishSyncServerSchemaAndPermissions(
      "null-update-repro",
      nullablePermissions,
      nullableApp.wasmSchema,
    );
    const sharedLocalAuthToken = generateAuthSecret();
    const db = await createSyncedDb(
      ctx,
      "sync-null-update-repro",
      sharedLocalAuthToken,
      syncServer,
    );

    const inserted = db.insert(nullableApp.todos, {
      title: "nullable-description-repro",
      done: false,
      description: "server-original",
    });
    const insertedTodo = inserted.value;
    await inserted.wait({ tier: "local" });

    const updateResult = db.update(nullableApp.todos, insertedTodo.id, {
      description: null,
    });
    await updateResult.wait({ tier: "local" });

    const rowAfterNullUpdate = await db.one(nullableApp.todos.where({ id: insertedTodo.id }), {
      tier: "local-first",
    });
    expect(rowAfterNullUpdate).not.toBeNull();
    expect(rowAfterNullUpdate?.description ?? null).toBeNull();
  }, 60000);
});
