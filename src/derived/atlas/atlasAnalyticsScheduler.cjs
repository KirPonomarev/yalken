'use strict';

const ATLAS_ANALYTICS_SCHEDULER_SCHEMA_VERSION = 'yalken.atlas.analyticsScheduler.v1';

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function schedulerError(code, reason, details = {}) {
  return {
    code,
    op: 'atlas.analyticsScheduler',
    reason,
    details: cloneJson(details),
  };
}

function sortedUniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => normalizeString(value))
    .filter(Boolean))].sort();
}

function createAtlasAnalyticsScheduler(options = {}) {
  const maxRetainedResults = Number.isSafeInteger(options.maxRetainedResults)
    ? Math.max(1, Math.min(256, options.maxRetainedResults))
    : 32;
  const activeByLane = new Map();
  const retainedByKey = new Map();
  const dependencyGenerations = new Map();
  const sourceRecords = new Map();
  let sequence = 0;
  const counters = {
    scheduled: 0,
    coalesced: 0,
    retainedHits: 0,
    cancelled: 0,
    staleDiscarded: 0,
    completed: 0,
    invalidations: 0,
  };

  function projectGenerations(projectId) {
    let generations = dependencyGenerations.get(projectId);
    if (!generations) {
      generations = new Map();
      dependencyGenerations.set(projectId, generations);
    }
    return generations;
  }

  function generationSignature(projectId, dependencyKeys) {
    const generations = projectGenerations(projectId);
    return dependencyKeys.map((key) => `${key}:${generations.get(key) || 0}`).join('|');
  }

  function removeRetainedForDependencies(projectId, dependencyKeys) {
    const changed = new Set(dependencyKeys);
    for (const [key, retained] of retainedByKey.entries()) {
      if (retained.projectId !== projectId) continue;
      if (retained.dependencyKeys.some((dependencyKey) => changed.has(dependencyKey))) {
        retainedByKey.delete(key);
      }
    }
  }

  function invalidate(input = {}) {
    const projectId = normalizeString(input.projectId);
    const dependencyKeys = sortedUniqueStrings(input.dependencyKeys);
    if (!projectId || dependencyKeys.length === 0) {
      return { ok: false, error: schedulerError('E_ATLAS_SCHEDULER_INVALIDATION_INVALID', 'PROJECT_AND_DEPENDENCIES_REQUIRED') };
    }
    const generations = projectGenerations(projectId);
    for (const key of dependencyKeys) generations.set(key, (generations.get(key) || 0) + 1);
    const changed = new Set(dependencyKeys);
    for (const job of activeByLane.values()) {
      if (job.projectId !== projectId) continue;
      if (job.dependencyKeys.some((dependencyKey) => changed.has(dependencyKey))) {
        job.cancelReason = normalizeString(input.reason) || 'DEPENDENCY_INVALIDATED';
        job.controller.abort(job.cancelReason);
        counters.cancelled += 1;
      }
    }
    removeRetainedForDependencies(projectId, dependencyKeys);
    counters.invalidations += 1;
    return { ok: true, dependencyKeys, sourceRevision: normalizeString(input.sourceRevision) };
  }

  function synchronizeSource(input = {}) {
    const projectId = normalizeString(input.projectId);
    const sourceRevision = normalizeString(input.sourceRevision);
    const nextDependencies = input.dependencyRevisions && typeof input.dependencyRevisions === 'object'
      ? Object.fromEntries(Object.entries(input.dependencyRevisions)
        .map(([key, value]) => [normalizeString(key), normalizeString(value)])
        .filter(([key, value]) => key && value))
      : {};
    if (!projectId || !sourceRevision || Object.keys(nextDependencies).length === 0) {
      return { ok: false, error: schedulerError('E_ATLAS_SCHEDULER_SOURCE_INVALID', 'SOURCE_BINDINGS_REQUIRED') };
    }
    const previous = sourceRecords.get(projectId);
    const changedDependencyKeys = previous
      ? Object.keys({ ...previous.dependencyRevisions, ...nextDependencies })
        .filter((key) => previous.dependencyRevisions[key] !== nextDependencies[key])
      : [];
    if (changedDependencyKeys.length > 0) {
      invalidate({
        projectId,
        dependencyKeys: changedDependencyKeys,
        sourceRevision,
        reason: 'SOURCE_DEPENDENCY_CHANGED',
      });
    }
    sourceRecords.set(projectId, { sourceRevision, dependencyRevisions: nextDependencies });
    return { ok: true, sourceRevision, changedDependencyKeys: changedDependencyKeys.sort() };
  }

  function retainedResult(retained, mode) {
    return {
      ok: true,
      value: cloneJson(retained.value),
      scheduler: {
        schemaVersion: ATLAS_ANALYTICS_SCHEDULER_SCHEMA_VERSION,
        jobId: retained.jobId,
        mode,
        sourceRevision: retained.sourceRevision,
        dependencyKeys: [...retained.dependencyKeys],
        retained: mode === 'retained',
        coalesced: mode === 'coalesced',
        staleResultDiscarded: false,
      },
    };
  }

  function evictRetainedOverflow() {
    while (retainedByKey.size > maxRetainedResults) {
      const oldestKey = retainedByKey.keys().next().value;
      retainedByKey.delete(oldestKey);
    }
  }

  function rememberResult(cacheKey, entry) {
    retainedByKey.delete(cacheKey);
    retainedByKey.set(cacheKey, entry);
  }

  function acceptCompleted(cacheKey, entry, retain) {
    if (retain) {
      rememberResult(cacheKey, entry);
      evictRetainedOverflow();
    }
    counters.completed += 1;
  }

  function isCurrentSource({ projectId, sourceRevision, dependencyKeys, dependencySignature }) {
    return sourceRecords.get(projectId)?.sourceRevision === sourceRevision
      && generationSignature(projectId, dependencyKeys) === dependencySignature;
  }

  function deferCompletedPublication(job, entry, retain) {
    const result = retainedResult(entry, 'completed');
    const { promise, resolve } = Promise.withResolvers();
    const { laneKey, cacheKey, controller, jobId } = job;
    job.publication = promise;

    function confirmPublication(accepted) {
      if (!job.publicationPending) return false;
      job.publicationPending = false;
      controller.signal.removeEventListener('abort', refuse);
      const ownsLane = activeByLane.get(laneKey) === job;
      if (ownsLane) activeByLane.delete(laneKey);
      if (accepted === true && ownsLane && !controller.signal.aborted && isCurrentSource(job)) {
        acceptCompleted(cacheKey, entry, retain);
        resolve(result);
        return true;
      }
      const error = controller.signal.aborted
        ? schedulerError('E_ATLAS_ANALYTICS_JOB_CANCELLED', job.cancelReason || 'JOB_CANCELLED', { jobId })
        : schedulerError('E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', 'PUBLICATION_CONTEXT_CHANGED', { jobId });
      if (!controller.signal.aborted) counters.staleDiscarded += 1;
      resolve({ ok: false, error });
      return false;
    }

    function refuse() {
      confirmPublication(false);
    }

    job.publicationPending = true;
    controller.signal.addEventListener('abort', refuse, { once: true });
    return { ...result, confirmPublication };
  }

  function schedule(input = {}) {
    const projectId = normalizeString(input.projectId);
    const queryId = normalizeString(input.queryId);
    const requestKey = normalizeString(input.requestKey);
    const sourceRevision = normalizeString(input.sourceRevision);
    const dependencyKeys = sortedUniqueStrings(input.dependencyKeys);
    const run = typeof input.run === 'function' ? input.run : null;
    const retain = input.retain !== false;
    const getCurrentRevision = typeof input.getCurrentRevision === 'function'
      ? input.getCurrentRevision
      : null;
    const canPublish = typeof input.canPublish === 'function' ? input.canPublish : null;
    if (!projectId || !queryId || !requestKey || !sourceRevision || dependencyKeys.length === 0 || !run || !getCurrentRevision) {
      return Promise.resolve({
        ok: false,
        error: schedulerError('E_ATLAS_SCHEDULER_JOB_INVALID', 'JOB_BINDINGS_REQUIRED'),
      });
    }
    const laneKey = `${projectId}\u0000${queryId}`;
    const cacheKey = `${laneKey}\u0000${requestKey}`;
    const dependencySignature = generationSignature(projectId, dependencyKeys);
    const retained = retain ? retainedByKey.get(cacheKey) : undefined;
    if (
      retained
      && retained.sourceRevision === sourceRevision
      && retained.dependencySignature === dependencySignature
    ) {
      const hit = retainedResult(retained, 'retained');
      const acceptHit = () => {
        rememberResult(cacheKey, retained);
        counters.retainedHits += 1;
      };
      if (!canPublish) {
        acceptHit();
        return Promise.resolve(hit);
      }
      let awaitingConfirmation = true;
      return Promise.resolve({
        ...hit,
        confirmPublication(accepted) {
          if (!awaitingConfirmation) return false;
          awaitingConfirmation = false;
          if (accepted !== true || retainedByKey.get(cacheKey) !== retained || !isCurrentSource(retained)) return false;
          acceptHit();
          return true;
        },
      });
    }
    const active = activeByLane.get(laneKey);
    if (
      active
      && active.cacheKey === cacheKey
      && active.choice === input.choice
      && active.sourceRevision === sourceRevision
      && active.dependencySignature === dependencySignature
    ) {
      counters.coalesced += 1;
      const asCoalesced = result => {
        if (!result.ok) return result;
        const joined = { ...result, scheduler: { ...result.scheduler, mode: 'coalesced', coalesced: true } };
        // The owner already confirmed publication. A late reader can still
        // check that generation, but cannot publish or touch cache recency.
        if (active.choice) Object.defineProperty(joined, 'isCurrentSource', { value: () => isCurrentSource(active) });
        return joined;
      };
      // Joiners wait for the owner to confirm, even after computation finishes.
      return active.promise.then((result) => active.publication
        ? active.publication.then(asCoalesced)
        : asCoalesced(result));
    }
    if (active) {
      active.cancelReason = 'SUPERSEDED_BY_NEWER_QUERY';
      active.controller.abort(active.cancelReason);
      counters.cancelled += 1;
    }

    const controller = new AbortController();
    const jobId = `atlas-analytics-job-${++sequence}`;
    const job = {
      jobId,
      projectId,
      queryId,
      requestKey,
      sourceRevision,
      dependencyKeys,
      dependencySignature,
      cacheKey,
      laneKey,
      // Scope joins to an uninterrupted choice without fragmenting the retained cache.
      choice: input.choice,
      controller,
      cancelReason: '',
      promise: null,
    };
    counters.scheduled += 1;
    job.promise = Promise.resolve().then(async () => {
      if (controller.signal.aborted) {
        return { ok: false, error: schedulerError('E_ATLAS_ANALYTICS_JOB_CANCELLED', job.cancelReason || 'JOB_CANCELLED', { jobId }) };
      }
      let value;
      try {
        value = await run({ signal: controller.signal, jobId, sourceRevision });
      } catch (error) {
        if (controller.signal.aborted) {
          return { ok: false, error: schedulerError('E_ATLAS_ANALYTICS_JOB_CANCELLED', job.cancelReason || 'JOB_CANCELLED', { jobId }) };
        }
        throw error;
      }
      if (controller.signal.aborted || activeByLane.get(laneKey) !== job) {
        return { ok: false, error: schedulerError('E_ATLAS_ANALYTICS_JOB_CANCELLED', job.cancelReason || 'JOB_SUPERSEDED', { jobId }) };
      }
      const liveRevision = normalizeString(await getCurrentRevision());
      const liveDependencySignature = generationSignature(projectId, dependencyKeys);
      if (liveRevision !== sourceRevision || liveDependencySignature !== dependencySignature) {
        counters.staleDiscarded += 1;
        return {
          ok: false,
          error: schedulerError('E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', 'SOURCE_REVISION_CHANGED', {
            jobId,
            sourceRevision,
            liveRevision,
          }),
        };
      }
      // Another request can take this lane while the final revision read is pending.
      if (controller.signal.aborted || activeByLane.get(laneKey) !== job) {
        return { ok: false, error: schedulerError('E_ATLAS_ANALYTICS_JOB_CANCELLED', job.cancelReason || 'JOB_SUPERSEDED', { jobId }) };
      }
      const retainedValue = {
        jobId,
        projectId,
        queryId,
        requestKey,
        sourceRevision,
        dependencyKeys,
        dependencySignature,
        value: cloneJson(value),
      };
      // The caller can check the final publication boundary synchronously.
      if (canPublish && canPublish({ jobId, sourceRevision }) !== true) {
        counters.staleDiscarded += 1;
        return {
          ok: false,
          error: schedulerError('E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', 'PUBLICATION_CONTEXT_CHANGED', { jobId }),
        };
      }
      if (canPublish) return deferCompletedPublication(job, retainedValue, retain);
      acceptCompleted(cacheKey, retainedValue, retain);
      return retainedResult(retainedValue, 'completed');
    }).finally(() => {
      if (!job.publicationPending && activeByLane.get(laneKey) === job) activeByLane.delete(laneKey);
    });
    activeByLane.set(laneKey, job);
    return job.promise;
  }

  function inspect() {
    return {
      schemaVersion: ATLAS_ANALYTICS_SCHEDULER_SCHEMA_VERSION,
      activeJobs: [...activeByLane.values()].map((job) => ({
        jobId: job.jobId,
        projectId: job.projectId,
        queryId: job.queryId,
        sourceRevision: job.sourceRevision,
        dependencyKeys: [...job.dependencyKeys],
      })),
      retainedJobs: [...retainedByKey.values()].map((job) => ({
        jobId: job.jobId,
        projectId: job.projectId,
        queryId: job.queryId,
        sourceRevision: job.sourceRevision,
        dependencyKeys: [...job.dependencyKeys],
      })),
      counters: { ...counters },
      maxRetainedResults,
    };
  }

  return Object.freeze({
    schemaVersion: ATLAS_ANALYTICS_SCHEDULER_SCHEMA_VERSION,
    schedule,
    invalidate,
    synchronizeSource,
    inspect,
  });
}

module.exports = Object.freeze({
  ATLAS_ANALYTICS_SCHEDULER_SCHEMA_VERSION,
  createAtlasAnalyticsScheduler,
});
