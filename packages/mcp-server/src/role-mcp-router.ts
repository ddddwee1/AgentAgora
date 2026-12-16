import { randomUUID } from 'node:crypto';
import type { AgentPrincipal, EngineKind, KnowledgeKind, WaitGroupQuorum } from '@agora/protocol';
import { ReviewModeSchema, formatAgentActorKey, ModelChoiceSchema } from '@agora/protocol';
import {
  type AgoraOrchestrator, acceptedDependencyResults, canCheckCopy, collaborate, consult, narrowScope, workerSelections, requireModel, teamInstructions, formatPmDmScope, PolicyForbiddenError, RevisionConflictError,
} from '@agora/core';
import type { AgentTokenAuthority } from './token-auth.js';

import { ROLE_TOOL_CATALOG, sessionCatalog, workerHandoff, type McpToolDescriptor } from './catalog.js';
export type { McpToolDescriptor } from './catalog.js';

export class RoleScopedMcpRouter {
  constructor(private readonly orchestrator: AgoraOrchestrator, private readonly tokenAuthority: AgentTokenAuthority) {}

  authenticate(token: string): AgentPrincipal {
    const claimed = this.tokenAuthority.verify(token);
    return this.orchestrator.policyGate.assertPrincipalActive(claimed);
  }

  listToolsForToken(token: string): McpToolDescriptor[] {
    const principal = this.authenticate(token);
    const tools = ROLE_TOOL_CATALOG.filter((tool) => tool.allowedRoles.includes(principal.role));
    const org = this.orchestrator;
    const active = org.getActiveExecutionContextForAgent(principal.agentId);
    const task = active && org.store.getTask(active.taskId);
    const readOnly = task && org.isReadOnlyTask(task);
    const checks = !!task && (readOnly ? !!canCheckCopy(org.store, task) : !!org.store.getSetting('local.checks'));
    if (principal.role !== 'worker') return sessionCatalog(principal.role, org.isReviewing(principal.agentId)
      ? 'review' : readOnly ? 'readonly' : active ? 'task' : 'normal', checks);
    if (org.activePeerArtifact(principal.agentId)) return [workerHandoff('peer')];
    if (active && org.store.getSetting('consult:' + active.taskId)) {
      return [...tools.filter(t => t.name === 'agora_context'), workerHandoff('consult')];
    }
    const formal = active && org.store.getSetting('formalReview:' + active.taskId);
    return sessionCatalog('worker', formal ? 'formal' : readOnly ? 'readonly' : active ? 'task' : 'idle', checks);
  }

  callTool(token: string, toolName: string, args: Record<string, unknown> = {}): unknown {
    const principal = this.authenticate(token);
    const review = this.orchestrator.activeReview(principal.agentId);
    if (review) {
      if (toolName === 'agora_context' && typeof args.evidenceRef === 'string')
        return this.orchestrator.reviewEvidence(principal, args.evidenceRef);
      if (toolName !== 'agora_handoff' || args.action !== 'review_artifact' ||
          typeof args.artifactId !== 'string' || !review.artifactIds.includes(args.artifactId))
        throw new PolicyForbiddenError('独立验收轮只能查看或裁决本轮指定的交付物');
    }
    if (toolName === 'agora_more') {
      const catalog = this.listToolsForToken(token).find(t => t.name === 'agora_more');
      const fields = catalog?.inputSchema.properties as { name: { enum: string[] } } | undefined;
      const name = String(args.name ?? '');
      const extra = ROLE_TOOL_CATALOG.find(t => t.name === name);
      if (!extra || !fields?.name.enum.includes(name)) throw new PolicyForbiddenError('Tool unavailable in this session');
      if (args.arguments === undefined) return { name, description: extra.description, inputSchema: extra.inputSchema };
      if (!args.arguments || typeof args.arguments !== 'object' || Array.isArray(args.arguments)) {
        throw new PolicyForbiddenError('Expected an arguments object');
      }
      return this.callTool(token, name, args.arguments as Record<string, unknown>);
    }
    const descriptor = ROLE_TOOL_CATALOG.find((t) => t.name === toolName);
    if (!descriptor) {
      throw new PolicyForbiddenError(`Unknown MCP tool "${toolName}"`);
    }
    if (!descriptor.allowedRoles.includes(principal.role)) {
      throw new PolicyForbiddenError(`Role "${principal.role}" is not permitted to invoke tool "${toolName}"`);
    }

    const actorKey = formatAgentActorKey(principal.agentId);
    const commandId = typeof args.commandId === 'string' && args.commandId ? args.commandId : `cmd-${randomUUID().slice(0, 8)}`;

    const org = this.orchestrator;
    const { store, policyGate, waitGroupEngine, knowledgeService, toolService, worktreeManager, topologyManager } = org;
    const text = (key: string) => typeof args[key] === 'string' ? args[key] : undefined;
    const optional = (...keys: string[]) => Object.fromEntries(keys.filter(k => text(k) !== undefined).map(k => [k, text(k)]));
    const lists = (...keys: string[]) => Object.fromEntries(keys.flatMap(key =>
      Array.isArray(args[key]) ? [[key, args[key].map(String)]] : []));
    const selectModel = (id: string) => org.models.select(id, ModelChoiceSchema.parse({ ...args, adapter: args.engineKind }), principal);
    const memberModel = () => ({
      ...(typeof args.engineKind === 'string' ? { engineKind: args.engineKind as EngineKind } : {}),
      ...optional('model'),
      ...(args.effort ? { effort: ModelChoiceSchema.shape.effort.parse(args.effort) } : {}),
    });
    const fallback = toolName === 'agora_dependency' ? 'list' : toolName === 'agora_board' ? 'read' : '';
    const action = String(args.action ?? fallback);
    const peer = org.activePeerArtifact(principal.agentId);
    const frozen = store.getSetting<string[]>('org.frozen');
    const execution = org.getActiveExecutionContextForAgent(principal.agentId);
    if (execution && ((toolName === 'agora_handoff' && ['delegate','launch_preset'].includes(action)) ||
        (toolName === 'agora_manage_worker' && action !== 'list'))) {
      const parent = store.getTask(execution.taskId);
      if (parent?.helper || store.getSetting('narrowScope:' + execution.taskId))
        throw new PolicyForbiddenError('协作子任务和限定目录任务请使用 agora_collaborate，沿用当前范围');
    }
    const activeConsultTaskId = execution && store.getSetting('consult:' + execution.taskId) ? execution.taskId : null;
    const idleConsultTasks = !execution && !peer && principal.role === 'worker' && principal.projectId
      ? (() => {
          const assigned = store.listTasks({ projectId: principal.projectId })
            .filter(t => t.projectEpoch === (principal.projectEpoch ?? 1) && t.assignee === principal.agentId);
          return assigned.length > 0 && assigned.every(t => Boolean(store.getSetting('consult:' + t.taskId))) ? assigned : null;
        })()
      : null;
    if (activeConsultTaskId) {
      const allowedSubmit = toolName === 'agora_handoff' && action === 'submit_artifact';
      if (!allowedSubmit && toolName !== 'agora_context') {
        throw new PolicyForbiddenError('直接审阅只可读取指定材料并向 Chief 提交报告');
      }
      if (allowedSubmit) {
        const reqTaskId = text('taskId');
        const reqAttemptId = text('attemptId');
        if ((reqTaskId && reqTaskId !== activeConsultTaskId) || (reqAttemptId && reqAttemptId !== execution!.attemptId)) {
          throw new PolicyForbiddenError('直接审阅只可向当前审阅任务提交报告');
        }
      }
    } else if (idleConsultTasks && toolName !== 'agora_context') {
      throw new PolicyForbiddenError('直接审阅只可读取指定材料并向 Chief 提交报告');
    }
    if (principal.projectId && frozen?.includes(principal.projectId) &&
        !['agora_context','agora_roster','agora_read_channel'].includes(toolName) &&
        !(['agora_board','agora_kb','agora_tool'].includes(toolName) && ['read','search','list','inspect','skill_load'].includes(action)))
      throw new PolicyForbiddenError('结项期间只允许读取资料');
    if (toolName === 'agora_reorg') return org.evolution.handle(action, args);
    if (toolName === 'agora_kb' || toolName === 'agora_tool') {
      if (['write_workspace', 'deprecate_workspace', 'nominate_workspace', 'review_workspace_promotion', 'revoke_workspace'].includes(action)
        || (action === 'nominate_l2' && args.scope === 'workspace')) {
        return org.library.manage(principal, commandId, toolName === 'agora_kb' ? 'knowledge' : args.assetType === 'skill' ? 'skill' : 'tool', args);
      }
      const service = toolName === 'agora_kb' ? knowledgeService : toolService;
      if (action === 'list_promotions') return { proposals: service.listPendingPromotions(principal) };
      if (action === 'promote_l2') return service.reviewL2Promotion(principal, commandId, {
        proposalId: String(args.proposalId), verdict: args.verdict === 'reject' ? 'reject' : 'approve', ...optional('note'),
      });
    }
    switch (toolName) {
      case 'agora_roster': {
        return { agents: policyGate.filterVisibleRoster(principal) };
      }

      case 'agora_context': {
        const activeExecution = org.getActiveExecutionContextForAgent(principal.agentId);
        if (args.evidenceRef !== undefined) {
          const task = activeExecution && store.getTask(activeExecution.taskId);
          const ref = text('evidenceRef');
          const result = !activeConsultTaskId && task?.assignee === principal.agentId && ref
            ? acceptedDependencyResults(store, task, undefined, ref)[0] : null;
          if (!result) throw new PolicyForbiddenError('只能读取当前任务已采纳且仍有效的项目内交付物');
          return result;
        }
        const chief = principal.role === 'chief';
        const mapTask = ({ taskId, waveId, projectId, status, revision, title, assignee, acceptor }: ReturnType<typeof store.listTasks>[number]) => ({
          taskId, waveId, projectId, ...(chief ? {} : { title, assignee, acceptor }), status, revision,
        });
        let tasks;
        if (activeConsultTaskId) {
          // Consult reviewers MUST only see their currently executing review task — never sibling project task metadata.
          const currentTask = store.getTask(activeConsultTaskId);
          tasks = currentTask ? [mapTask(currentTask)] : [];
        } else if (idleConsultTasks) {
          tasks = idleConsultTasks.map(mapTask);
        } else {
          const waveId = args.allWaves === true ? undefined : org.memberWave(principal.agentId);
          tasks = store.listTasks({ waveId, ...(chief ? {} : { projectId: principal.projectId! }) })
            .filter(t => chief || t.projectEpoch === (principal.projectEpoch ?? 1))
            .map(mapTask);
        }
        return {
          principal: {
            workspaceId: principal.workspaceId,
            agentId: principal.agentId,
            role: principal.role,
            projectId: principal.projectId,
          },
          activeExecution,
          tasks,
        };
      }

      case 'agora_read_channel': {
        const scopeId = String(args.scopeId ?? '');
        const audit = args.audit === true;
        policyGate.assertCanReadChannel(principal, scopeId, { audit });
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        return { scopeId, messages: store.listChannelMessages(scopeId, limit, principal.role === 'chief' && audit ? 0 : policyGate.channelStart(scopeId)) };
      }

      case 'agora_send': {
        const scopeId = String(args.scopeId ?? '');
        const toAgentId = text('toAgentId');
        const body = String(args.body ?? '');
        const { message, delivery } = org.sendChannelMessage({
          caller: principal,
          scopeId,
          fromActor: actorKey,
          ...(toAgentId ? { toAgentId } : {}),
          body,
        });
        return delivery ? { message, delivery } : { message };
      }

      case 'agora_board': {
        if (action === 'list_contracts') {
          policyGate.assertCanAccessBoard(principal, 'council', 'read');
          const contractId = text('contractId');
          return { contracts: store.listContracts(contractId) };
        }
        if (action === 'publish_contract') {
          policyGate.assertCanAccessBoard(principal, 'council', 'publish_contract');
          const { replayed, result } = store.executeIdempotentCommand({
            actorKey,
            commandId,
            commandType: 'board.publish_contract',
            payload: args,
            handler: () =>
              store.publishContract({
                contractId: String(args.contractId),
                publisherProjectId: principal.projectId!,
                publishedByAgentId: principal.agentId,
                schemaPayload: String(args.schemaPayload),
                changelog: text('changelog') ?? '',
              }),
          });
          return { replayed, contract: result };
        }

        const scopeId = String(args.scopeId ?? (principal.projectId ? `project:${principal.projectId}` : 'council'));
        if (action === 'read') {
          policyGate.assertCanAccessBoard(principal, scopeId, 'read');
          const itemId = text('itemId');
          if (!itemId) return { scopeId, indexOnly: true, items: store.listBoardIndex(scopeId) };
          const item = store.getBoardItem(scopeId, itemId);
          return { scopeId, items: item ? [item] : [] };
        }
        policyGate.assertCanAccessBoard(principal, scopeId, 'write');
        const itemId = String(args.itemId ?? '');
        const expectedRevision = typeof args.expectedRevision === 'number' ? args.expectedRevision : undefined;
        const { replayed, result } = store.executeIdempotentCommand({
          actorKey,
          commandId,
          commandType: 'board.write',
          payload: { scopeId, itemId, content: args.content ?? {}, expectedRevision },
          handler: () => {
            const writeRes = store.upsertBoardItem({
              scopeId,
              itemId,
              content: (args.content as Record<string, unknown>) ?? {},
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              updatedBy: actorKey,
            });
            if (!writeRes.ok) {
              throw new RevisionConflictError(`board:${scopeId}:${itemId}`, expectedRevision!, writeRes.actualRevision);
            }
            return writeRes.record;
          },
        });
        const { content: _content, ...item } = result;
        return { replayed, item };
      }

      case 'agora_check': return org.verifyCurrentTask(principal, String(args.name), args.fresh === true);
      case 'agora_collaborate': return collaborate(org, principal, commandId, args);
      case 'agora_handoff': {
        const direct = (input: Record<string, unknown>) => {
          const { replayed, result } = store.executeIdempotentCommand({
            actorKey, commandId, commandType: 'handoff.consult', payload: input,
            handler: () => consult(org, principal, input),
          });
          return { replayed, ...result };
        };
        if (action === 'consult') return direct(args);
        if (action === 'delegate') {
          if (principal.role === 'worker') {
            throw new PolicyForbiddenError('Workers cannot delegate new tasks via agora_handoff(delegate)');
          }
          const projectId = String(args.projectId ?? principal.projectId ?? '');
          if (principal.role === 'pm' && projectId !== principal.projectId) {
            throw new PolicyForbiddenError(`PM "${principal.agentId}" cannot delegate tasks in project "${projectId}"`);
          }
          const assignee = String(args.assignee);
          if (args.workerModels && !args.requestedWorkerIds) throw new Error('workerModels 必须对应 requestedWorkerIds');
          const { replayed, result } = store.executeIdempotentCommand({
            actorKey,
            commandId,
            commandType: 'handoff.delegate',
            payload: args,
            handler: () => {
              const waveId = org.delegationWave(principal, args.waveId);
              org.budgetTracker.assertCanSpawnNewWork(waveId);
              const project = store.getProject(projectId);
              if (project && project.status !== 'active') throw new PolicyForbiddenError('Project is not active');
              if (args.requestedWorkerIds !== undefined) {
                const overrides = workerSelections(args.requestedWorkerIds, args.workerModels, store.getWave(waveId)?.goal ?? '', org.models.catalogs);
                org.ensureRequestedWorkers(waveId, policyGate.projectCoordinator(projectId), args.requestedWorkerIds, overrides, projectId);
              }
              const targetPrincipal = store.getPrincipal(assignee);
              if (!targetPrincipal?.active || targetPrincipal.role === 'chief' || targetPrincipal.projectId !== projectId ||
                  (targetPrincipal.ownerWaveId && targetPrincipal.ownerWaveId !== waveId) ||
                  (targetPrincipal.projectEpoch ?? 1) !== (project?.epoch ?? 1)) {
                throw new PolicyForbiddenError('Assignee must be an active member of this project and wave');
              }
              const reviewerId = text('reviewerWorkerId');
              const peerId = reviewerId && (reviewerId.includes('/') ? reviewerId : projectId + '/' + reviewerId);
              if (peerId && (targetPrincipal.role !== 'worker' ||
                  (text('acceptor') && text('acceptor') !== peerId))) {
                throw new PolicyForbiddenError('直接互审需要指定同项目作者和唯一验收人');
              }
              const requestedAcceptor = peerId ?? text('acceptor');
              if (requestedAcceptor) {
                const reviewer = store.getPrincipal(requestedAcceptor);
                if (!reviewer?.active || (peerId && reviewer.role !== 'worker') ||
                    (reviewer.role !== 'chief' && reviewer.projectId !== projectId) ||
                    (reviewer.ownerWaveId && reviewer.ownerWaveId !== waveId)) {
                  throw new PolicyForbiddenError('验收人必须在当前项目和目标内可用');
                }
              }
              const scope = text('scopeDir');
              if (scope && (targetPrincipal.role !== 'worker' || args.targetDir || args.readOnly))
                throw new PolicyForbiddenError('scopeDir requires a writing Worker');
              const targetDir = scope ? narrowScope(targetPrincipal.fileScope.writableRoots, scope) : text('targetDir') ?? null;
              if (targetDir && !scope && !targetPrincipal.fileScope.writableRoots.includes(targetDir))
                throw new PolicyForbiddenError('Target directory must belong to the assignee');
              const acceptor = targetPrincipal.role === 'pm'
                ? policyGate.validatePmTask(targetPrincipal, {
                    projectId, targetDir, acceptor: requestedAcceptor ?? (principal.role === 'chief' ? principal.agentId : undefined),
                  })
                : requestedAcceptor ?? principal.agentId;
              if (acceptor === assignee) {
                throw new PolicyForbiddenError(`Task acceptor "${acceptor}" must be independent from assignee "${assignee}"`);
              }
              const readOnly = args.readOnly === true || store.getSetting<boolean>('readOnly.wave:' + waveId);
              if (!readOnly && principal.role === 'chief' && targetPrincipal.role === 'pm') {
                const review = org.team.launchReview(principal, commandId, projectId, waveId, String(args.title),
                  String(args.acceptanceCriteria ?? args.title), targetDir ?? undefined);
                if (review) return review.createdTasks[0]!;
              }
              const preset = org.config.projects[projectId]?.review;
              const waveReview = store.getSetting('review.wave:' + waveId);
              const delivery = requestedAcceptor || preset === 'required' || waveReview === 'required'
                ? 'required' : ReviewModeSchema.optional().parse(args.review) ?? 'auto';
              const assigned = store.createTask({
                waveId, delivery,
                projectId,
                title: String(args.title),
                readOnly,
                required: args.required !== false,
                assignee,
                acceptor,
                acceptanceCriteria: text('acceptanceCriteria') ?? '',
                targetDir,
              });
              if (scope) store.setSetting('narrowScope:' + assigned.taskId, targetDir);
              return assigned;
            },
          });
          const workers = Array.isArray(args.requestedWorkerIds)
            ? args.requestedWorkerIds.map(id => requireModel(org, store.getPrincipal(id)!)) : undefined;
          return { replayed, task: result, ...(workers && { workers }) };
        }

        if (action === 'submit_artifact') {
          const activeCtx = org.getActiveExecutionContextForAgent(principal.agentId);
          const taskId = text('taskId') || activeCtx?.taskId || '';
          const attemptId = text('attemptId') || activeCtx?.attemptId || '';
          const submitted = org.submitArtifact(principal, commandId, {
            taskId,
            attemptId,
            kind: (args.kind as 'git_commit' | 'diff' | 'file_snapshot' | 'contract' | 'report') ?? 'report',
            versionRef: String(args.versionRef ?? ''),
            evidence: text('evidence'),
            ...(args.verdict === 'accepted' || args.verdict === 'rejected' ? { reviewVerdict: args.verdict } : {}),
            checksPassed: typeof args.checksPassed === 'boolean' ? args.checksPassed : null,
          });
          const { evidence, ...artifact } = submitted.artifact;
          return { replayed: submitted.replayed, artifact, evidenceChars: evidence?.length ?? 0 };
        }

        if (action === 'review_artifact') {
          if (args.verdict !== 'accepted' && args.verdict !== 'rejected') {
            throw new PolicyForbiddenError('验收需要明确指定 accepted 或 rejected');
          }
          if (principal.role === 'worker' && !peer) {
            throw new PolicyForbiddenError('Worker 只能在独立验收轮作出决定');
          }
          const reviewed = org.reviewArtifact(principal, commandId, {
            artifactId: String(args.artifactId),
            verdict: args.verdict === 'accepted' ? 'accepted' : 'rejected',
            ...optional('note'),
          });
          const { evidence: _evidence, verdictNote: _note, ...artifact } = reviewed.artifact;
          return { ...reviewed, artifact };
        }

        if (action === 'launch_preset') return org.presetService.fromRequest(principal, commandId, {
          ...args, kind: args.presetKind ?? args.kind, projectId: args.projectId ?? principal.projectId,
        });

        throw new PolicyForbiddenError(`Unsupported agora_handoff action "${action}"`);
      }

      case 'agora_dependency': {
        if (action === 'list') {
          const { role, projectId } = principal;
          if (role === 'chief') return { internal: store.listDependencies(), external: store.listExternalDependencies() };
          const tasks = new Set(store.listTasks({ projectId: projectId! }).map(t => t.taskId));
          const internal = store.listDependencies().filter(d => tasks.has(d.requesterTaskId));
          if (role !== 'pm') return { internal };
          const external = store.listExternalDependencies().filter(e => e.fromProjectId === projectId || e.toProjectId === projectId);
          return { internal, external };
        }

        if (action === 'request') {
          const activeCtx = org.getActiveExecutionContextForAgent(principal.agentId);
          const taskId = text('taskId') || activeCtx?.taskId || '';
          const originTurnId = text('originTurnId') || activeCtx?.turnId || '';
          return waitGroupEngine.requestInternalDependencies(principal, commandId, {
            taskId,
            originTurnId,
            quorum: { mode: 'all', threshold: 1 },
            deadlineMs: typeof args.deadlineMs === 'number' ? args.deadlineMs : null,
            items: [
              {
                handlerAgentId: String(args.handlerAgentId),
                targetTaskId: text('targetTaskId') ?? null,
                contractId: text('contractId') ?? null,
                versionConstraint: text('versionConstraint') ?? null,
                summary: text('summary') ?? '',
              },
            ],
          });
        }

        if (action === 'request_external') {
          return waitGroupEngine.createExternalDependencyRequest(principal, commandId, {
            ...optional('internalRequestId'),
            toProjectId: String(args.toProjectId),
            toPmId: String(args.toPmId),
            contractId: String(args.contractId),
            versionConstraint: text('versionConstraint') ?? null,
            summary: String(args.summary ?? ''),
            ...(typeof args.metadata === 'object' && args.metadata !== null
              ? { metadata: args.metadata as Record<string, unknown> }
              : {}),
            deadlineMs: typeof args.deadlineMs === 'number' ? args.deadlineMs : null,
          });
        }

        if (action === 'offer') {
          return waitGroupEngine.offerExternalDependency(principal, commandId, {
            externalRequestId: String(args.externalRequestId),
            contractId: String(args.contractId),
            offeredRevision: Number(args.offeredRevision),
            ...optional('offeredPayload'),
          });
        }

        if (action === 'adopt') {
          return waitGroupEngine.adoptExternalDependency(principal, commandId, {
            externalRequestId: String(args.externalRequestId),
            internalRequestId: String(args.internalRequestId),
            contractId: String(args.contractId),
            adoptedRevision: Number(args.adoptedRevision),
            ...optional('boardItemId'),
            ...(typeof args.expectedBoardRevision === 'number'
              ? { expectedBoardRevision: args.expectedBoardRevision }
              : {}),
          });
        }

        if (action === 'reject_offer') {
          return waitGroupEngine.rejectExternalOffer(principal, commandId, {
            externalRequestId: String(args.externalRequestId),
            reason: String(args.reason ?? 'rejected'),
          });
        }

        if (action === 'resolve_internal') {
          const requestId = String(args.requestId);
          if (store.getDependency(requestId)?.contractId === 'human-plan-approval') {
            throw new PolicyForbiddenError('Human plan approval gates can only be settled via human approval decision');
          }
          return waitGroupEngine.resolveInternalDependency(actorKey, commandId, {
            requestId,
            stage: args.stage as 'adopted' | 'rejected' | 'cancelled' | 'timed_out',
            ...(typeof args.adoptedRevision === 'number' ? { adoptedRevision: args.adoptedRevision } : {}),
          });
        }

        throw new PolicyForbiddenError(`Unsupported agora_dependency action "${action}"`);
      }

      case 'agora_ask_parallel': {
        return waitGroupEngine.requestInternalDependencies(principal, commandId, {
          taskId: String(args.taskId),
          originTurnId: String(args.originTurnId),
          quorum: args.quorum as WaitGroupQuorum,
          deadlineMs: typeof args.deadlineMs === 'number' ? args.deadlineMs : null,
          partialPolicy: args.partialPolicy === 'use_partial' ? 'use_partial' : 'fail',
          items: (args.items as import('@agora/core').InternalDependencyRequestItem[]) ?? [],
        });
      }

      case 'agora_commit': {
        return store.executeIdempotentCommand({
          actorKey, commandId, commandType: 'delivery.commit', payload: args,
          handler: () => org.commitCurrentTask(principal, Array.isArray(args.files) ? args.files : [], String(args.message ?? '')),
        }).result;
      }
      case 'agora_configure': {
        if (!org.userConversationActive) throw new PolicyForbiddenError('Configuration requires a direct conversation with Chief');
        if (args.action === 'promote') {
          return org.team.promote(principal, String(args.agentId), {
            persistRuntimeModel: args.persistRuntimeModel === true,
            pinRuntimeModel: args.pinRuntimeModel === true,
          });
        }
        if (args.action === 'inspect') return { ...org.team.inspect(), instructions: teamInstructions };
        if (args.action !== 'preview' && args.action !== 'apply') throw new Error('Expected inspect, preview or apply');
        const { yaml: _document, ...receipt } = org.team.configure(principal, commandId,
          String(args.yaml ?? ''), args.action === 'preview');
        return receipt;
      }
      case 'agora_manage_project': {
        if (action === 'set_model') {
          const projectId = String(args.projectId);
          const owner = policyGate.projectCoordinator(projectId);
          if (owner.role === 'pm') return selectModel(owner.agentId);
          const worker = store.getPrincipal(String(args.agentId));
          if (!worker?.active || worker.role !== 'worker' || worker.projectId !== projectId)
            throw new PolicyForbiddenError('无 PM 的项目请指定本项目 Worker 的 agentId');
          return selectModel(worker.agentId);
        }
        if (action === 'audit_dm') {
          const scopeId = formatPmDmScope(String(args.projectA), String(args.projectB));
          policyGate.assertCanReadChannel(principal, scopeId, { audit: true });
          return { scopeId, messages: store.listChannelMessages(scopeId) };
        }
        if (action === 'list') return { projects: org.team.routing() };
        if (action === 'create') {
          return topologyManager.createProject(principal, commandId, {
            projectId: String(args.projectId),
            name: String(args.name ?? args.projectId),
            rootDir: String(args.rootDir),
            ...optional('pmAgentId'),
            ...memberModel(),
          });
        }
        if (action === 'pause' || action === 'resume' || action === 'archive') {
          const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'archived';
          return topologyManager.setProjectStatus(principal, commandId, {
            projectId: String(args.projectId),
            status,
          });
        }
        throw new PolicyForbiddenError(`Unsupported agora_manage_project action "${action}"`);
      }

      case 'agora_manage_worker': {
        if (action === 'set_model') return selectModel(String(args.agentId));
        if (action === 'list') {
          return {
            workers: org.store
              .listPrincipals()
              .filter((p) => p.role === 'worker' && p.projectId === principal.projectId),
          };
        }
        if (action === 'create') {
          const ownerWaveId = org.memberWave(principal.agentId);
          if (!ownerWaveId && store.getSetting('root')) throw new Error('仅可在当前目标中创建临时成员，常驻成员由 Chief 配置');
          const id = String(args.agentId);
          const specific = memberModel();
          const overrides = specific.engineKind ? { [id]: { adapter: specific.engineKind, model: args.model, effort: args.effort } } : undefined;
          const selection = ownerWaveId ? workerSelections([id], overrides, store.getWave(ownerWaveId)!.goal, org.models.catalogs)[id] : undefined;
          return topologyManager.createWorker(principal, commandId, {
            agentId: id, ownerWaveId, ...specific, ...selection,
            ...(Array.isArray(args.writableRoots) ? { writableRoots: args.writableRoots.map(String) } : {}),
          });
        }
        if (action === 'pause' || action === 'retire' || action === 'resume') {
          return topologyManager.setWorkerActive(principal, commandId, {
            agentId: String(args.agentId),
            active: action === 'resume', retire: action === 'retire',
          });
        }
        if (action === 'bump_generation') {
          const targetAgentId = String(args.agentId);
          const target = store.getPrincipal(targetAgentId);
          if (!target || target.projectId !== principal.projectId) {
            throw new PolicyForbiddenError(`PM "${principal.agentId}" cannot manage worker "${targetAgentId}"`);
          }
          const generation = store.bumpPrincipalGeneration(targetAgentId);
          return { agentId: targetAgentId, generation };
        }
        if (action === 'create_worktree') {
          return worktreeManager.createWorktree(principal, commandId, {
            projectId: principal.projectId!,
            taskId: String(args.taskId),
            agentId: String(args.agentId),
            ...optional('baseRef'),
          });
        }
        if (action === 'list_worktrees') return { worktrees: worktreeManager.listWorktrees(principal, optional('taskId')) };
        if (action === 'merge_worktree') {
          return worktreeManager.mergeWorktree(principal, commandId, {
            worktreeId: String(args.worktreeId),
            ...optional('autoCommitMessage'),
            ...(typeof args.resolvedFiles === 'object' && args.resolvedFiles !== null
              ? { resolvedFiles: args.resolvedFiles as Record<string, string> }
              : {}),
            ...(typeof args.postMergeChecksPassed === 'boolean'
              ? { postMergeChecksPassed: args.postMergeChecksPassed }
              : {}),
          });
        }
        if (action === 'cleanup_worktree') {
          if (args.force === true) throw new PolicyForbiddenError('Forced cleanup requires the user CLI');
          return worktreeManager.cleanupWorktree(principal, commandId, {
            worktreeId: String(args.worktreeId),
          });
        }
        throw new PolicyForbiddenError(`Unsupported agora_manage_worker action "${action}"`);
      }

      case 'agora_kb': {
        if (action === 'search' || action === 'list') {
          return {
            entries: knowledgeService.search(principal, {
              query: action === 'list' ? '' : String(args.query ?? ''),
              ...optional('scope'),
              ...(typeof args.kind === 'string'
                ? { kind: args.kind as 'finding' | 'pattern' | 'playbook' | 'decision' | 'concept' }
                : {}),
              ...(typeof args.includeSuperseded === 'boolean' ? { includeSuperseded: args.includeSuperseded } : {}),
              ...(typeof args.includeDrafts === 'boolean' ? { includeDrafts: args.includeDrafts } : {}),
              ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            }),
          };
        }
        if (action === 'read') {
          return {
            entry: knowledgeService.read(principal, {
              entryId: String(args.entryId),
              ...optional('scope'),
            }),
          };
        }
        if (action === 'propose_l1' || action === 'resolve_divergence') {
          const propose = action === 'propose_l1';
          const common = {
            ...optional('id'), title: String(args.title), body: String(args.body ?? ''),
            kind: (args.kind ?? (propose ? 'finding' : 'decision')) as KnowledgeKind,
            ...lists('tags', 'links', 'evidence'),
          };
          if (propose) return knowledgeService.proposeL1(principal, commandId, {
            ...common, ...lists('supersedes'),
          });
          const competingIds = Array.isArray(args.competingIds) ? args.competingIds.map(String) : [];
          return knowledgeService.resolveDivergence(principal, commandId, { ...common, competingIds });
        }
        if (action === 'review_l1') return knowledgeService.reviewL1(principal, commandId, {
          entryId: String(args.entryId), verdict: args.verdict === 'deprecated' ? 'deprecated' : 'verified',
        });
        if (action === 'nominate_l2') return knowledgeService.nominateL2(principal, commandId, { entryId: String(args.entryId) });
        if (action === 'list_divergences') return { divergences: knowledgeService.listDivergences(principal) };
        throw new PolicyForbiddenError(`Unsupported agora_kb action "${action}"`);
      }

      case 'agora_tool': {
        const versioned = () => ({ name: String(args.name), version: String(args.version) });
        if (action === 'list') {
          return {
            tools: toolService.list(principal, {
              ...optional('scope', 'name'),
              ...(typeof args.includeUnenabled === 'boolean' ? { includeUnenabled: args.includeUnenabled } : {}),
            }),
          };
        }
        const lookup = () => ({ name: String(args.name), ...optional('version', 'scope') });
        if (action === 'inspect') return { tool: toolService.inspect(principal, lookup()) };
        if (action === 'skill_load') return toolService.loadSkill(principal, lookup());
        if (action === 'run') return toolService.run(principal, {
          ...lookup(), ...(args.input !== undefined ? { input: args.input } : {}),
        });
        if (action === 'register_l1') {
          return toolService.registerL1(principal, commandId, {
            manifest: (args.manifest ?? {}) as Parameters<typeof toolService.registerL1>[2]['manifest'],
            files: (args.files ?? {}) as Record<string, string>,
            ...(typeof args.runSelfTest === 'boolean' ? { runSelfTest: args.runSelfTest } : {}),
          });
        }
        if (action === 'self_test_l1') return toolService.selfTestL1(principal, versioned());
        if (action === 'review_l1') {
          return toolService.reviewL1(principal, commandId, {
            ...versioned(),
            verdict: args.verdict === 'rejected' ? 'rejected' : 'verified',
            ...optional('note'),
          });
        }
        if (action === 'nominate_l2') return toolService.nominateL2(principal, commandId, versioned());
        if (action === 'revoke_global') {
          if (principal.role !== 'chief') {
            throw new PolicyForbiddenError(`Only Chief may globally revoke L2 tools via MCP (caller="${principal.agentId}")`);
          }
          const commons = org.getCommonsCoordinator();
          if (!commons) throw new PolicyForbiddenError('CommonsCoordinator is unavailable');
          return commons.revokeGlobalTool({
            ...versioned(),
            revokedBy: principal.agentId,
            reason: typeof args.reason === 'string' && args.reason ? args.reason : 'Globally revoked by Chief',
          });
        }
        if (action === 'skill_register_l1') {
          return toolService.registerSkillL1(principal, commandId, {
            manifest: (args.manifest ?? {}) as Parameters<typeof toolService.registerSkillL1>[2]['manifest'],
            skillMarkdown: String(args.skillMarkdown ?? ''),
          });
        }
        if (action === 'skill_nominate_l2') return toolService.nominateSkillL2(principal, commandId, versioned());
        if (action === 'skill_list') {
          const commons = org.getCommonsCoordinator();
          const shared = store.workspaceAssets('skill', text('name')).filter(a => a.status === 'active' || args.includeUnenabled === true)
            .map(({ name, version, status, snapshotHash }) => ({ name, version, status, snapshotHash, layer: 'L1.5' }));
          if (['workspace','L1.5'].includes(String(args.scope))) return { skills: shared };
          return {
            skills: [...(!args.scope || args.scope === 'all' ? shared : []), ...(commons
              ? commons.listL2Skills({
                  ...optional('name'),
                  onlyEnabled: args.includeUnenabled !== true && principal.role === 'worker',
                })
              : [])],
          };
        }
        throw new PolicyForbiddenError(`Unsupported agora_tool action "${action}"`);
      }

      default:
        throw new PolicyForbiddenError(`Unhandled MCP tool "${toolName}"`);
    }
  }
}
