import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * IndexJobManager test üçlüleri (TŞ v2.1 §10.2 causoryn_refresh_index /
 * causoryn_index_status; sprint-2 B6).
 *
 * TŞ §10.2 sözleşmeleri (raw/Causoryn_Teknik_Dokuman_v2.1.pdf, s.9-10):
 * - causoryn_refresh_index (mode, scope?) → "Yeni snapshot işi"
 * - causoryn_index_status (jobId?) → "Snapshot, stale, job progress, diagnostics"
 *
 * Pozitif: refresh_index işi kuyruğa alınır ve arka planda (in-process,
 * default setImmediate scheduler) koşar; çağrı anında jobId döner, iş
 * tamamlandığında done + snapshot yayınlanır. jobId sayaç tabanlıdır ve
 * snapshot ID'sinin girdisine KATILMAZ (determinizm invariant'ı).
 * Negatif: yetkisiz kök senkron reddedilir (iş kaydı AÇILMAZ); scope
 * dar kapsamlı refresh indexing/unsupported-mode ile reddedilir (mode
 * "incremental" sprint-2 B7 ile desteklenir — ayrı pozitif test).
 * Partial: boş workspace → iş done + snapshotState partial + uyarı.
 *
 * Testler depoya YAZMAZ: fixture salt-okunur okunur (ADR-008); geçici
 * fixture'lar yalnızca os.tmpdir() altında yaşar ve test sonunda silinir.
 */

import {
  DEFAULT_MAX_PENDING_INDEX_JOBS,
  IndexJobManager,
  IndexService,
  IndexingError,
} from "../src/index.js";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { TEST_INDEXING_ADAPTERS } from "./helpers/default-adapters.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");
const FIXED_NOW = "2026-11-02T00:00:00.000Z";

interface ManagerHarness {
  readonly manager: IndexJobManager;
  readonly repository: InMemoryGraphRepository;
  /** Varsayılan setImmediate yerine manuel kuyruk: task'lar elle boşaltılır. */
  readonly tasks: Array<() => void>;
}

function makeHarness(
  options: {
    readonly allowRoots?: readonly string[];
    readonly jobIdGenerator?: () => string;
    readonly maxJobs?: number;
    readonly coalescePendingRefreshes?: boolean;
    readonly maxPendingJobs?: number;
  } = {},
): ManagerHarness {
  const allowRoots = options.allowRoots ?? [FIXTURE_ROOT];
  const policy = WorkspaceAccessPolicy.create({ allowRoots: [...allowRoots] });
  const repository = new InMemoryGraphRepository();
  const indexService = new IndexService({
    workspaceId: "default",
    policy,
    repository,
    adapters: TEST_INDEXING_ADAPTERS,
    clock: () => FIXED_NOW,
    limits: { maxFiles: 50_000 },
  });
  const tasks: Array<() => void> = [];
  const manager = new IndexJobManager({
    indexService,
    policy,
    clock: () => FIXED_NOW,
    ...(options.jobIdGenerator === undefined
      ? {}
      : { jobIdGenerator: options.jobIdGenerator }),
    ...(options.maxJobs === undefined ? {} : { maxJobs: options.maxJobs }),
    ...(options.coalescePendingRefreshes === undefined
      ? {}
      : { coalescePendingRefreshes: options.coalescePendingRefreshes }),
    ...(options.maxPendingJobs === undefined ? {} : { maxPendingJobs: options.maxPendingJobs }),
    // Manuel scheduler: her task kuyruğa girer; test dilediğinde boşaltır.
    scheduler: (task) => {
      tasks.push(task);
    },
  });
  return { manager, repository, tasks };
}

describe("IndexJobManager — refresh_index iş yönetimi (sprint-2 B6)", () => {
  it("pozitif: default scheduler ile jobId anında döner, iş arka planda done olur; snapshot yayımlanır", async () => {
    const allowRoots = [FIXTURE_ROOT];
    const policy = WorkspaceAccessPolicy.create({ allowRoots });
    const repository = new InMemoryGraphRepository();
    const indexService = new IndexService({
      workspaceId: "default",
      policy,
      repository,
      adapters: TEST_INDEXING_ADAPTERS,
      clock: () => FIXED_NOW,
      limits: { maxFiles: 50_000 },
    });
    // Varsayılan scheduler (setImmediate) — async davranışın kendisi test edilir.
    const manager = new IndexJobManager({
      indexService,
      policy,
      clock: () => FIXED_NOW,
    });

    const record = manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    // İş başlatıldı ama henüz KOŞMADI: çağrı anında queued/running döner.
    expect(record.jobId).toBe("job-000001");
    expect(["queued", "running"]).toContain(record.status);
    expect(record.mode).toBe("full");
    expect(record.scope).toBeNull();
    expect(record.snapshotId).toBeNull();

    const inflight = manager.status(record.jobId);
    expect(inflight).toBeDefined();
    expect(["queued", "running"]).toContain(inflight?.status);

    const final = await manager.waitForJob(record.jobId);
    expect(final.status).toBe("done");
    expect(final.snapshotState).toBe("ready");
    expect(final.progressPercent).toBe(100);
    expect(final.stale).toBe(false);
    expect(final.fileCount).toBeGreaterThan(0);
    expect(final.tsFileCount).toBeGreaterThan(0);
    expect(final.diagnostics).toHaveLength(0);
    expect(final.createdAt).toBe(FIXED_NOW);
    expect(final.startedAt).toBe(FIXED_NOW);
    expect(final.finishedAt).toBe(FIXED_NOW);

    const latest = repository.getLatestPublished("default");
    expect(latest).toBeDefined();
    expect(final.snapshotId).toBe(latest?.snapshot.meta.id);
    expect(latest?.stale).toBe(false);
    // Varsayılan setImmediate + gerçek adapter: tam suite paralel yükünde
    // transform maliyeti değişken olduğundan açık test süresi verilir.
  }, 30_000);

  it("pozitif: jobId snapshot ID'sine karışmaz — farklı jobId üreticileri aynı snapshot ID'yi verir", async () => {
    const first = makeHarness({ jobIdGenerator: () => "job-aaa" });
    const second = makeHarness({ jobIdGenerator: () => "job-zzz" });

    const r1 = first.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const r2 = second.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    expect(r1.jobId).toBe("job-aaa");
    expect(r2.jobId).toBe("job-zzz");

    for (const harness of [first, second]) {
      for (const task of harness.tasks.splice(0)) task();
    }
    const f1 = await first.manager.waitForJob(r1.jobId);
    const f2 = await second.manager.waitForJob(r2.jobId);

    expect(f1.status).toBe("done");
    // Snapshot ID yalnızca içerik girdilerinden (workspaceId, revision,
    // configHash, analyzerFingerprint, contentHash) türetilir; jobId işletim
    // kaydıdır ve graph JSON'a girmez (TŞ §8 invariant vi korunur).
    expect(f1.snapshotId).toBe(f2.snapshotId);
    const s1 = first.repository.getLatestPublished("default");
    const s2 = second.repository.getLatestPublished("default");
    expect(JSON.stringify(s1?.snapshot)).toBe(JSON.stringify(s2?.snapshot));
    // Beklenti gevşetmesi DEĞİL: dosyanın ilk testindeki gibi tam suite
    // paralel yükü altında fixture adapter koşumunun çalışma bütçesi
    // (bkz. ilk testin 30_000'i ve açıklaması).
  }, 30_000);

  it("pozitif: sayaç tabanlı jobId deterministiktir ve işler sırayla koşar", async () => {
    // Raw queue mechanics with two distinct queued jobs: identical pending
    // refreshes are coalesced by default, so this test opts out explicitly.
    const harness = makeHarness({ coalescePendingRefreshes: false });
    const first = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const second = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });

    // Manuel scheduler: hiçbir task boşaltılmadı → ikisi de kuyrukta.
    expect(first.status).toBe("queued");
    expect(second.status).toBe("queued");
    expect(first.jobId).toBe("job-000001");
    expect(second.jobId).toBe("job-000002");

    // Sırayla boşalt: sequential execution, her iş tamamlanır.
    for (const task of harness.tasks.splice(0)) task();
    const f1 = await harness.manager.waitForJob(first.jobId);
    const f2 = await harness.manager.waitForJob(second.jobId);
    expect(f1.status).toBe("done");
    expect(f2.status).toBe("done");
    expect(harness.manager.latest()?.jobId).toBe("job-000002");
    // Aynı gerekçe: tam suite paralel yükü bütçesi (beklenti gevşetmesi yok).
  }, 30_000);

  it("negatif: yetkisiz kök senkron reddedilir ve iş kaydı AÇILMAZ", () => {
    const harness = makeHarness({ allowRoots: [] });
    let caught: unknown;
    try {
      harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IndexingError);
    expect((caught as IndexingError).code).toBe("indexing/root-not-authorized");
    expect(harness.manager.latest()).toBeUndefined();
    expect(harness.tasks).toHaveLength(0);
  });

  it("negatif: scope dar kapsamlı refresh reddedilir (indexing/unsupported-mode)", () => {
    const harness = makeHarness();
    let caught: unknown;
    try {
      harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full", scope: "src" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IndexingError);
    expect((caught as IndexingError).code).toBe("indexing/unsupported-mode");
    expect(harness.manager.latest()).toBeUndefined();
  });

  it(
    "pozitif: incremental iş changeSet ile koşar; kayıt changeSet taşır ve jobs() ile listelenir (sprint-2 B7)",
    async () => {
      const harness = makeHarness();
      const full = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
      for (const task of harness.tasks.splice(0)) task();
      const fullDone = await harness.manager.waitForJob(full.jobId);

      const incremental = harness.manager.refreshIndex(FIXTURE_ROOT, {
        mode: "incremental",
        changeSet: ["src/app.ts"],
      });
      expect(incremental.mode).toBe("incremental");
      expect(incremental.changeSet).toEqual(["src/app.ts"]);

      for (const task of harness.tasks.splice(0)) task();
      const done = await harness.manager.waitForJob(incremental.jobId);
      // Fixture unchanged: the incremental hash comparison is a no-op and the
      // current snapshot is kept. A job that published nothing is never
      // reported `done` (Task 1.7 criterion 5): it ends `reused` / `unchanged`.
      expect(done.status).toBe("reused");
      expect(done.outcome).toBe("unchanged");
      expect(done.published).toBe(false);
      expect(done.progress.message).toBe(
        `No changes; snapshot ${String(fullDone.snapshotId)} is current`,
      );
      expect(fullDone.status).toBe("done");
      expect(fullDone.outcome).toBe("published");
      expect(done.mode).toBe("incremental");
      expect(done.snapshotId).toBe(fullDone.snapshotId);
      expect(harness.manager.jobs().map((job) => job.jobId)).toEqual([
        full.jobId,
        incremental.jobId,
      ]);
    },
  );

  it("negatif: waitForJob bilinmeyen jobId ile reddedilir", async () => {
    const harness = makeHarness();
    await expect(harness.manager.waitForJob("job-yok")).rejects.toThrow();
  });

  it("negatif: bilinmeyen jobId status() ile bulunamaz (undefined)", () => {
    const harness = makeHarness();
    expect(harness.manager.status("job-yok")).toBeUndefined();
  });

  it("partial: boş workspace → iş done + snapshotState partial + uyarılar", async () => {
    const emptyRoot = mkdtempSync(path.join(tmpdir(), "causoryn-job-empty-"));
    try {
      const harness = makeHarness({ allowRoots: [emptyRoot] });
      const record = harness.manager.refreshIndex(emptyRoot, { mode: "full" });
      for (const task of harness.tasks.splice(0)) task();
      const final = await harness.manager.waitForJob(record.jobId);
      expect(final.status).toBe("done");
      expect(final.snapshotState).toBe("partial");
      expect(final.progressPercent).toBe(100);
      expect(final.tsFileCount).toBe(0);
      expect(final.warnings.length).toBeGreaterThanOrEqual(1);
      expect(final.diagnostics).toHaveLength(0);
      const latest = harness.repository.getLatestPublished("default");
      expect(latest?.snapshot.meta.state).toBe("partial");
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it("partial: bozuk TS dosyası → iş done + partial + diagnostics raporlanır (index_status diagnostics taşıması)", async () => {
    // Bozuk dosya senaryosu IndexService testinde kapsanıyor; burada iş
    // kaydının diagnostics'ı IndexRunResult'tan TAŞIYIP taşımadığını
    // doğruluyoruz (TŞ §10.2 index_status çıktısı: diagnostics).
    const root = mkdtempSync(path.join(tmpdir(), "causoryn-job-broken-"));
    try {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(path.join(root, "src"), { recursive: true });
      writeFileSync(path.join(root, "src", "broken.ts"), "export class ((( \n", "utf8");
      const harness = makeHarness({ allowRoots: [root] });
      const record = harness.manager.refreshIndex(root, { mode: "full" });
      for (const task of harness.tasks.splice(0)) task();
      const final = await harness.manager.waitForJob(record.jobId);
      expect(final.status).toBe("done");
      expect(final.snapshotState).toBe("partial");
      expect(final.diagnostics.length).toBeGreaterThanOrEqual(1);
      expect(final.diagnostics[0]?.relativePath).toContain("broken.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maxJobs aşımı: en eski iş kaydı FIFO düşer, bilinen jobId sorgusu undefined döner", async () => {
    // Record retention needs three distinct jobs (coalescing opted out).
    const harness = makeHarness({ maxJobs: 2, coalescePendingRefreshes: false });
    const r1 = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const r2 = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const r3 = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    for (const task of harness.tasks.splice(0)) task();
    await harness.manager.waitForJob(r3.jobId);

    expect(harness.manager.status(r1.jobId)).toBeUndefined(); // evict edilen
    expect(harness.manager.status(r2.jobId)).toBeDefined();
    expect(harness.manager.status(r3.jobId)).toBeDefined();
    expect(harness.manager.latest()?.jobId).toBe(r3.jobId);
    // Aynı gerekçe: üç fixture koşumu + tam suite paralel yükü bütçesi
    // (beklenti gevşetmesi yok).
  }, 30_000);

  it("güvenlik bulgusu 5: kuyruktaki iş evict edilmez — iş koşar, kayıt sonra düşer", async () => {
    // Kırmızı kanıt: bugünkü evictOverflow KUYRUKTA bekleyen r1 kaydını
    // düşürür; waitForJob reddedilir ve iş hiç koşmaz (sessiz iptal).
    // Doğru davranış: maxJobs kayıt SAKLAMA sınırıdır — düşürme yalnızca
    // terminal (done/failed) kayıtlara uygulanır; iş koşumu tamamlanır.
    // Three distinct queued jobs are required (coalescing opted out).
    const harness = makeHarness({ maxJobs: 2, coalescePendingRefreshes: false });
    const r1 = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const r2 = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const r3 = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });

    const waiter = harness.manager.waitForJob(r1.jobId);
    for (const task of harness.tasks.splice(0)) task();
    const done1 = await waiter;

    // İş KOŞTU ve snapshot yayımladı (sessiz iptal yok).
    expect(done1.jobId).toBe(r1.jobId);
    expect(done1.status).toBe("done");
    expect(done1.snapshotId).not.toBeNull();
    const published = harness.repository.getLatestPublished("default");
    expect(published).toBeDefined();

    // Kayıt saklama sınırı yine korunur: en eski DONE kayıt düşer.
    expect(harness.manager.status(r1.jobId)).toBeUndefined();
    expect(harness.manager.status(r2.jobId)).toBeDefined();
    expect(harness.manager.status(r3.jobId)).toBeDefined();
    expect(harness.manager.latest()?.jobId).toBe(r3.jobId);
  }, 30_000);
});

describe("IndexJobManager — onJobSettled", () => {
  function managerWith(onJobSettled: (record: { jobId: string; status: string }) => void): IndexJobManager {
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [FIXTURE_ROOT] });
    const indexService = new IndexService({
      workspaceId: "default",
      policy,
      repository: new InMemoryGraphRepository(),
      adapters: TEST_INDEXING_ADAPTERS,
      clock: () => FIXED_NOW,
      limits: { maxFiles: 50_000 },
    });
    return new IndexJobManager({ indexService, policy, clock: () => FIXED_NOW, onJobSettled });
  }

  it("reports every job once, with its terminal record, after the record is final", async () => {
    const seen: Array<{ jobId: string; status: string }> = [];
    const holder: { manager?: IndexJobManager } = {};
    holder.manager = managerWith((record) => {
      // The record is already terminal and readable through status() when the listener runs.
      expect(holder.manager?.status(record.jobId)?.status).toBe(record.status);
      seen.push({ jobId: record.jobId, status: record.status });
    });
    const job = holder.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    await holder.manager.waitForJob(job.jobId);
    expect(seen).toEqual([{ jobId: job.jobId, status: "done" }]);
    holder.manager.close();
  }, 30_000);

  it("a throwing listener never fails the job or the manager", async () => {
    const manager = managerWith(() => {
      throw new Error("listener bug");
    });
    const job = manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const final = await manager.waitForJob(job.jobId);
    expect(final.status).toBe("done");
    manager.close();
  }, 30_000);
});

describe("IndexJobManager — refresh coalescing and pending queue bound", () => {
  it("coalesces an identical pending refresh into the queued job and reports the merge", async () => {
    const harness = makeHarness();
    const first = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const second = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const third = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });

    expect(first.status).toBe("queued");
    expect(first.coalescedRequests).toBeUndefined();
    expect(second.jobId).toBe(first.jobId);
    expect(second.status).toBe("queued");
    expect(second.coalescedRequests).toBe(1);
    expect(third.jobId).toBe(first.jobId);
    expect(third.coalescedRequests).toBe(2);
    expect(harness.manager.jobs()).toHaveLength(1);

    for (const task of harness.tasks.splice(0)) task();
    const done = await harness.manager.waitForJob(first.jobId);
    // Existing terminal semantics are unchanged: one run, one outcome.
    expect(done.status).toBe("done");
    expect(done.outcome).toBe("published");
    expect(done.published).toBe(true);
    expect(done.coalescedRequests).toBe(2);
  }, 30_000);

  it("merges the change sets of coalesced incremental refreshes", () => {
    const harness = makeHarness();
    const first = harness.manager.refreshIndex(FIXTURE_ROOT, {
      mode: "incremental",
      changeSet: ["src/b.ts", "src/a.ts"],
    });
    const second = harness.manager.refreshIndex(FIXTURE_ROOT, {
      mode: "incremental",
      changeSet: ["src/c.ts", "src/a.ts"],
    });
    expect(second.jobId).toBe(first.jobId);
    expect(second.changeSet).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(harness.manager.status(first.jobId)?.changeSet).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
    harness.manager.close();
  });

  it("does not coalesce different modes or a refresh requested while the job is already running", () => {
    const harness = makeHarness();
    const full = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    const incremental = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "incremental" });
    expect(incremental.jobId).not.toBe(full.jobId);

    // Start draining: the first job leaves the queue and is running.
    for (const task of harness.tasks.splice(0)) task();
    expect(harness.manager.status(full.jobId)?.status).toBe("running");
    const afterStart = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    // Changes after a run started need a new run: a fresh job is queued.
    expect(afterStart.jobId).not.toBe(full.jobId);
    expect(afterStart.coalescedRequests).toBeUndefined();
    harness.manager.close();
  });

  it("rejects a new job with indexing/limit-exceeded once maxPendingJobs jobs are queued; coalescing still succeeds", () => {
    const harness = makeHarness({ maxPendingJobs: 1 });
    const full = harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
    // Identical request: merged, never rejected by the bound.
    expect(harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" }).jobId).toBe(full.jobId);
    let caught: unknown;
    try {
      harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "incremental" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IndexingError);
    expect((caught as IndexingError).code).toBe("indexing/limit-exceeded");
    expect((caught as IndexingError).message).toContain("1 pending");
    // No record is opened for the rejected request.
    expect(harness.manager.jobs()).toHaveLength(1);
    expect(harness.manager.latest()?.jobId).toBe(full.jobId);
    harness.manager.close();
  });

  it("bounds the queue by default even when coalescing is disabled", () => {
    const harness = makeHarness({ coalescePendingRefreshes: false });
    let caught: unknown;
    let accepted = 0;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      try {
        harness.manager.refreshIndex(FIXTURE_ROOT, { mode: "full" });
        accepted += 1;
      } catch (error) {
        caught = error;
        break;
      }
    }
    expect(caught).toBeInstanceOf(IndexingError);
    expect((caught as IndexingError).code).toBe("indexing/limit-exceeded");
    expect(accepted).toBe(DEFAULT_MAX_PENDING_INDEX_JOBS);
    harness.manager.close();
  });
});
