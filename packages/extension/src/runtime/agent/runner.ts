import type { CoopSharedState } from '@coop/shared';
import {
  createAgentPlan,
  failAgentPlan,
  getAuthSession,
  getSkillRun,
  listAgentObservationsByStatus,
  listAgentPlansByObservationId,
  nowIso,
  pruneExpiredMemories,
  saveAgentObservation,
  saveAgentPlan,
  updateAgentObservation,
} from '@coop/shared';
import { notifyAgentEvent, notifyDashboardUpdated } from '../messages';
import {
  AGENT_MAX_CONSECUTIVE_FAILURES,
  AGENT_QUALITY_STALL_THRESHOLD,
  AGENT_SETTING_KEYS,
  AGENT_STUCK_STATE_TIMEOUT_MS,
  computeQualityTrend,
  pushQualityScore,
  recentQualityAverage,
} from './config';
import { logCycleEnd, logCycleStart } from './logger';
import { getAgentModelDiagnostics } from './models';
import {
  isObservationRunnableForAuthorizedCoops,
  prioritizeObservations,
  resolveObservationEligibleCoopIds,
} from './runner-observations';
import { runObservationPlan } from './runner-skills';
import {
  type AgentCycleResult,
  db,
  getCoops,
  getCycleRequest,
  getCycleState,
  listAuthorizedOperatorCoopIds,
  setCycleState,
  setSetting,
} from './runner-state';

// Re-export all split module surfaces for downstream consumers
export type {
  AgentCycleResult,
  SkillRunMetric,
  SkillExecutionContext,
  CoopDexie,
} from './runner-state';
export {
  compact,
  db,
  getSetting,
  setSetting,
  getCycleState,
  setCycleState,
  getCycleRequest,
  getAutoRunSkillIds,
  getCoops,
  findAuthenticatedCoopMember,
  inferPreferredProvider,
  listAuthorizedOperatorCoopIds,
} from './runner-state';
export {
  isObservationRunnableForAuthorizedCoops,
  observationPriority,
  prioritizeObservations,
  getObservationDismissReason,
  resolveObservationExtractIds,
  resolveObservationRoutingIds,
  resolveObservationEligibleCoopIds,
} from './runner-observations';
export {
  buildSkillPrompt,
  completeSkill,
  maybePatchDraft,
  dispatchActionProposal,
  uniqueById,
  persistEntityExtractionOutput,
  persistTabRouterOutput,
  buildSkillContext,
  extractMemoriesFromOutput,
  runObservationPlan,
} from './runner-skills';
export {
  computeGrantFitScores,
  inferEntitiesFromText,
  inferThemes,
  inferTabRoutingsHeuristically,
} from './runner-inference';

async function reportAgentRuntimeDiagnostics(patch: Record<string, unknown>) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return;
  }
  try {
    await chrome.runtime.sendMessage({
      type: 'report-agent-runtime-diagnostics',
      payload: {
        ...patch,
        modelStatus: getAgentModelDiagnostics(),
      },
    });
  } catch {
    // Diagnostics should never affect the agent loop.
  }
}

type AgentCycleOptions = { force?: boolean; reason?: string };

/** Claims the next cycle and loads its work. Returns null when one is running or nothing waits. */
async function startAgentCycle(options: AgentCycleOptions) {
  const cycleState = await getCycleState();
  if (cycleState.running) {
    const stale =
      cycleState.lastStartedAt &&
      Date.now() - new Date(cycleState.lastStartedAt).getTime() > AGENT_STUCK_STATE_TIMEOUT_MS;
    if (stale) {
      console.warn(
        `[agent-runner] Stuck-state recovery: cycle has been running since ${cycleState.lastStartedAt}, resetting.`,
      );
      await setCycleState({ running: false });
    } else {
      return null;
    }
  }

  const [request, pendingObservations] = await Promise.all([
    getCycleRequest(),
    listAgentObservationsByStatus(db, ['pending']),
  ]);
  if (!options.force && pendingObservations.length === 0 && !request) {
    void reportAgentRuntimeDiagnostics({
      running: false,
      lastReason: options.reason ?? 'scheduled',
      pendingObservationCount: pendingObservations.length,
    });
    return null;
  }

  const cycleStart = Date.now();
  const traceId = await logCycleStart(pendingObservations.length);
  const cycleStartedAt = nowIso();

  await setCycleState({
    running: true,
    lastStartedAt: cycleStartedAt,
    lastRequestId: request?.id,
    lastRequestAt: request?.requestedAt,
    lastError: undefined,
  });
  return { cycleState, request, pendingObservations, cycleStart, traceId, cycleStartedAt };
}

/** True while a cycle is being claimed, before its running state is saved. */
let claimingCycle = false;

export async function runAgentCycle(options: AgentCycleOptions = {}): Promise<AgentCycleResult> {
  const idleResult: AgentCycleResult = {
    processedObservationIds: [],
    createdPlanIds: [],
    createdDraftIds: [],
    completedSkillRunIds: [],
    autoExecutedActionCount: 0,
    errors: [],
    skillRunMetrics: [],
  };
  // Checking and saving the running state takes several reads. Without this, two requests that
  // arrive together both see an idle agent and process the same observations.
  if (claimingCycle) {
    return idleResult;
  }
  claimingCycle = true;
  const started = await startAgentCycle(options).finally(() => {
    claimingCycle = false;
  });
  if (!started) {
    return idleResult;
  }
  const { cycleState, request, pendingObservations, cycleStart, traceId, cycleStartedAt } = started;

  void reportAgentRuntimeDiagnostics({
    running: true,
    lastStartedAt: cycleStartedAt,
    lastRequestId: request?.id,
    lastRequestAt: request?.requestedAt,
    lastReason: options.reason ?? 'scheduled',
    pendingObservationCount: pendingObservations.length,
  });
  void notifyAgentEvent({
    type: 'AGENT_CYCLE_STARTED',
    traceId: traceId ?? '',
    reason: options.reason ?? 'scheduled',
    pendingObservationCount: pendingObservations.length,
    emittedAt: nowIso(),
  });

  const result: AgentCycleResult = { ...idleResult, traceId };
  let authorizedCoopIds = new Set<string>();
  let authorizedCoops: CoopSharedState[] = [];

  try {
    const [coops, authSession] = await Promise.all([getCoops(), getAuthSession(db)]);
    authorizedCoops = coops;
    authorizedCoopIds = listAuthorizedOperatorCoopIds(coops, authSession);
    const runnableObservations = prioritizeObservations(
      pendingObservations.filter((observation) =>
        isObservationRunnableForAuthorizedCoops({
          observation,
          authorizedCoopIds,
          coops,
        }),
      ),
    );

    // Quality-based cycle-level stall: skip the entire batch when quality is degrading
    const qualityStalledReason = (() => {
      if (cycleState.qualityTrend !== 'degrading') return null;
      const scores = cycleState.recentQualityScores ?? [];
      if (scores.length < 3) return null;
      const avg = recentQualityAverage(scores);
      if (avg >= AGENT_QUALITY_STALL_THRESHOLD) return null;
      return `Quality degradation: average confidence ${avg.toFixed(2)} below threshold ${AGENT_QUALITY_STALL_THRESHOLD}. Trend: degrading.`;
    })();

    for (const observation of runnableObservations.slice(0, 8)) {
      const eligibleCoopIds = observation.coopId
        ? null
        : new Set(resolveObservationEligibleCoopIds(observation, coops));
      const scopedCoops = observation.coopId
        ? coops.filter(
            (coop) =>
              coop.profile.id === observation.coopId && authorizedCoopIds.has(coop.profile.id),
          )
        : coops.filter(
            (coop) =>
              authorizedCoopIds.has(coop.profile.id) &&
              Boolean(eligibleCoopIds?.has(coop.profile.id)),
          );
      if (scopedCoops.length === 0) {
        continue;
      }

      const scopedObservation =
        observation.coopId || scopedCoops.length === coops.length
          ? observation
          : updateAgentObservation(observation, {
              payload: {
                ...observation.payload,
                eligibleCoopIds: scopedCoops.map((coop) => coop.profile.id),
              },
            });

      // Stall detection: skip observations that have failed too many times
      const priorPlans = await listAgentPlansByObservationId(db, observation.id);
      if (priorPlans.some((plan) => plan.status === 'executing')) {
        continue;
      }
      const failedPlanCount = priorPlans.filter((plan) => plan.status === 'failed').length;
      if (failedPlanCount >= AGENT_MAX_CONSECUTIVE_FAILURES) {
        await saveAgentObservation(
          db,
          updateAgentObservation(observation, {
            status: 'stalled',
            blockedReason: `Stalled after ${failedPlanCount} consecutive failures.`,
          }),
        );
        continue;
      }

      if (qualityStalledReason) {
        await saveAgentObservation(
          db,
          updateAgentObservation(observation, {
            status: 'stalled',
            blockedReason: qualityStalledReason,
          }),
        );
        continue;
      }

      let observationResult: AgentCycleResult;
      try {
        observationResult = await runObservationPlan(scopedObservation, {
          availableCoops: scopedCoops,
        });
      } catch (error) {
        // One failure must not hold up the rest. The failed plan counts towards stall detection.
        const message = error instanceof Error ? error.message : 'Agent plan failed.';
        result.errors.push(message);
        await saveAgentPlan(
          db,
          failAgentPlan(
            createAgentPlan({
              observationId: observation.id,
              provider: 'heuristic',
              confidence: 0,
              goal: observation.title,
              rationale: observation.summary,
            }),
            message,
          ),
        );
        continue;
      }
      result.processedObservationIds.push(...observationResult.processedObservationIds);
      result.createdPlanIds.push(...observationResult.createdPlanIds);
      result.createdDraftIds.push(...observationResult.createdDraftIds);
      result.completedSkillRunIds.push(...observationResult.completedSkillRunIds);
      result.autoExecutedActionCount += observationResult.autoExecutedActionCount;
      result.errors.push(...observationResult.errors);
      result.skillRunMetrics.push(...observationResult.skillRunMetrics);
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Agent cycle failed.';
    result.errors.push(errorMessage);
    void notifyAgentEvent({
      type: 'AGENT_CYCLE_ERROR',
      traceId: result.traceId ?? '',
      error: errorMessage,
      emittedAt: nowIso(),
    });
  } finally {
    void pruneExpiredMemories(db).catch((err) => {
      console.warn('[agent-memory] Failed to prune expired memories:', err);
    });
    result.totalDurationMs = Date.now() - cycleStart;
    // Track quality scores from completed plans only (exclude failed plans
    // whose confidence was never recalculated and could mask degradation)
    let updatedQualityScores = cycleState.recentQualityScores ?? [];
    if (result.createdPlanIds.length > 0) {
      for (const planId of result.createdPlanIds) {
        const plan = await db.agentPlans.get(planId);
        if (plan && plan.status === 'completed') {
          updatedQualityScores = pushQualityScore(updatedQualityScores, plan.confidence);
        }
      }
    }
    const updatedQualityTrend = computeQualityTrend(updatedQualityScores);

    const completedAt = nowIso();
    const remainingPending = await listAgentObservationsByStatus(db, ['pending']);
    await setCycleState({
      running: false,
      lastCompletedAt: completedAt,
      lastError: result.errors[0],
      consecutiveFailureCount:
        result.errors.length > 0 ? (cycleState.consecutiveFailureCount ?? 0) + 1 : 0,
      recentQualityScores: updatedQualityScores,
      qualityTrend: updatedQualityTrend,
    });
    void reportAgentRuntimeDiagnostics({
      running: false,
      lastCompletedAt: completedAt,
      lastError: result.errors[0],
      lastDurationMs: result.totalDurationMs ?? 0,
      pendingObservationCount: remainingPending.length,
    });
    // A newer request may have arrived while this cycle ran. Leave it for the next one.
    const latestRequest = await getCycleRequest();
    const hasNewerRequest = Boolean(latestRequest && latestRequest.id !== request?.id);
    if (latestRequest && !hasNewerRequest) {
      await setSetting(AGENT_SETTING_KEYS.cycleRequest, null);
    }
    void logCycleEnd({
      processedCount: result.processedObservationIds.length,
      errorCount: result.errors.length,
      durationMs: result.totalDurationMs,
    });
    // Go again only for work this cycle has not already tried and left unchanged. Otherwise an
    // observation that keeps being skipped or failing would restart the cycle without end.
    const remainingIds = new Set(remainingPending.map((observation) => observation.id));
    const triedIds = new Set(pendingObservations.map((observation) => observation.id));
    const madeProgress = pendingObservations.some(
      (observation) => !remainingIds.has(observation.id),
    );
    const hasWorkLeft = remainingPending.some(
      (observation) =>
        (madeProgress || !triedIds.has(observation.id)) &&
        isObservationRunnableForAuthorizedCoops({
          observation,
          authorizedCoopIds,
          coops: authorizedCoops,
        }),
    );
    if (hasWorkLeft || hasNewerRequest) {
      queueMicrotask(() => {
        void runAgentCycle();
      });
    }
    // Always emit AGENT_CYCLE_FINISHED to match the unconditional AGENT_CYCLE_STARTED,
    // preventing agentRunning from getting stuck at true in the UI.
    void notifyAgentEvent({
      type: 'AGENT_CYCLE_FINISHED',
      traceId: result.traceId ?? '',
      processedCount: result.processedObservationIds.length,
      draftCount: result.createdDraftIds.length,
      errorCount: result.errors.length,
      durationMs: result.totalDurationMs ?? 0,
      emittedAt: nowIso(),
    });
    if (
      result.processedObservationIds.length > 0 ||
      result.createdDraftIds.length > 0 ||
      result.completedSkillRunIds.length > 0 ||
      result.errors.length > 0
    ) {
      void notifyDashboardUpdated();
    }
  }

  return result;
}

export async function triggerRetryForSkillRun(skillRunId: string) {
  const skillRun = await getSkillRun(db, skillRunId);
  if (!skillRun) {
    throw new Error('Skill run not found.');
  }
  const observation = await db.agentObservations.get(skillRun.observationId);
  if (!observation) {
    throw new Error('Agent observation not found.');
  }
  await saveAgentObservation(
    db,
    updateAgentObservation(observation, {
      status: 'pending',
      blockedReason: undefined,
    }),
  );
  return observation.id;
}
