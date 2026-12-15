import { randomUUID } from 'node:crypto';
import type { AgentPrincipal, AgentRole } from '@agora/protocol';
import { formatAgentActorKey, ModelChoiceSchema } from '@agora/protocol';
import {
  type AgoraOrchestrator,
  teamInstructions,
  formatPmDmScope,
  PolicyForbiddenError,
  RevisionConflictError,
} from '@agora/core';
import type { AgentTokenAuthority } from './token-auth.js';

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly allowedRoles: readonly AgentRole[];
  readonly inputSchema: Record<string, unknown>;
}

const ROLE_TOOL_CATALOG: readonly McpToolDescriptor[] = [
  {
    name: 'agora_roster',
    description: 'List active agents visible to your role and project scope.',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agora_context',
    description: 'Read host-bound execution context (active taskId, attemptId, turnId, and role-scoped tasks).',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agora_read_channel',
    description: 'Read messages from an authorized scoped channel (root, council, pm-dm, or project:<id>).',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['scopeId'],
      properties: {
        scopeId: { type: 'string' },
        audit: { type: 'boolean' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'agora_board',
    description: 'Read/write authorized task board items or publish cross-project contracts to council.',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['read', 'write', 'list_contracts', 'publish_contract'] },
        scopeId: { type: 'string' },
        itemId: { type: 'string' },
        content: { type: 'object' },
        expectedRevision: { type: 'number' },
        contractId: { type: 'string' },
        schemaPayload: { type: 'string' },
        changelog: { type: 'string' },
        commandId: { type: 'string' },
      },
    },
  },
  {
    name: 'agora_send',
    description: 'Send a scoped message to an authorized channel/recipient without transferring task ownership.',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['scopeId', 'body'],
      properties: {
        scopeId: { type: 'string' },
        toAgentId: { type: 'string' },
        body: { type: 'string' },
      },
    },
  },
  {
    name: 'agora_handoff',
    description: 'Delegate tasks, submit/review artifacts, or launch presets. A PM may execute directly with independent review. For an explicit user request to create Workers, delegate to the PM with requestedWorkerIds.',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['delegate', 'submit_artifact', 'review_artifact', 'launch_preset'] },
        commandId: { type: 'string' },
        waveId: { type: 'string' },
        projectId: { type: 'string' },
        title: { type: 'string' },
        assignee: { type: 'string' },
        acceptor: { type: 'string' },
        workerModels: {
          type: 'object', description: 'Optional per-Worker overrides keyed by requestedWorkerIds, each {adapter, model, effort?}.',
        },
        requestedWorkerIds: {
          type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, uniqueItems: true,
          description: 'Explicit user request only. Choose distinct new IDs for the requested headcount. The receiving PM creates these Workers before starting the task.',
        },
        acceptanceCriteria: { type: 'string' },
        required: { type: 'boolean' },
        readOnly: { type: 'boolean', description: 'For analysis and review. No write lock or worktree.' },
        targetDir: { type: 'string' },
        taskId: { type: 'string' },
        attemptId: { type: 'string' },
        kind: { type: 'string' },
        versionRef: { type: 'string' },
        evidence: { type: 'string', maxLength: 8000, description: 'Shareable report text or verification details for the designated reviewer. Do not include private logs.' },
        checksPassed: { type: 'boolean' },
        artifactId: { type: 'string' },
        verdict: { type: 'string', enum: ['accepted', 'rejected'] },
        note: { type: 'string' },
        presetKind: { type: 'string', enum: ['compare', 'review', 'plan-exec'] },
        goal: { type: 'string' },
        workerIds: { type: 'array', items: { type: 'string' } },
        useWorktrees: { type: 'boolean' },
        authorWorkerId: { type: 'string' },
        reviewerWorkerId: { type: 'string' },
        plannerAgentId: { type: 'string' },
        executorWorkerId: { type: 'string' },
        requireHumanPlanApproval: { type: 'boolean' },
      },
    },
  },
  {
    name: 'agora_dependency',
    description:
      'Manage internal/cross-project dependencies with strict offered vs adopted separation. ' +
      'Actions: request (Worker or executing PM registers a dependency, use targetTaskId for delegated work, taskId/originTurnId auto-bound), ' +
      'request_external (PM derives sanitized EXT request to another project PM), ' +
      'offer (downstream PM offers published contract revision), ' +
      'reject_offer (upstream PM rejects offered revision), ' +
      'adopt (upstream PM validates & adopts contract revision into project board), ' +
      'resolve_internal (resolve internal dependency), list.',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['request', 'request_external', 'offer', 'adopt', 'reject_offer', 'resolve_internal', 'list'],
        },
        commandId: { type: 'string' },
        taskId: { type: 'string' },
        originTurnId: { type: 'string' },
        handlerAgentId: { type: 'string' },
        targetTaskId: { type: 'string' },
        internalRequestId: { type: 'string' },
        externalRequestId: { type: 'string' },
        requestId: { type: 'string' },
        toProjectId: { type: 'string' },
        toPmId: { type: 'string' },
        contractId: { type: 'string' },
        versionConstraint: { type: 'string' },
        summary: { type: 'string' },
        offeredRevision: { type: 'number' },
        offeredPayload: { type: 'string' },
        adoptedRevision: { type: 'number' },
        boardItemId: { type: 'string' },
        expectedBoardRevision: { type: 'number' },
        reason: { type: 'string' },
        stage: { type: 'string', enum: ['adopted', 'rejected', 'cancelled', 'timed_out'] },
        deadlineMs: { type: 'number' },
      },
    },
  },
  {
    name: 'agora_ask_parallel',
    description: 'Register a multi-branch parallel WaitGroup with quorum (all / any / count) and deadline.',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['taskId', 'originTurnId', 'quorum', 'items'],
      properties: {
        commandId: { type: 'string' },
        taskId: { type: 'string' },
        originTurnId: { type: 'string' },
        quorum: { type: 'object' },
        deadlineMs: { type: 'number' },
        partialPolicy: { type: 'string', enum: ['fail', 'use_partial'] },
        items: { type: 'array' },
      },
    },
  },
  {
    name: 'agora_commit',
    description: 'Create a local Git commit for specified files in the current locked task. Preserve pre-existing changes. No push.',
    allowedRoles: ['pm', 'worker'],
    inputSchema: {
      type: 'object', required: ['files', 'message'],
      properties: {
        files: { type: 'array', minItems: 1, items: { type: 'string' } },
        message: { type: 'string' }, commandId: { type: 'string' },
      },
    },
  },
  {
    name: 'agora_configure',
    description: 'Chief only in direct user conversation. Inspect workspace directories and wave budget, then preview or apply a team/budget YAML patch. Creates project PMs and their Workers and syncs agora.config.yaml. No wave.',
    allowedRoles: ['chief'],
    inputSchema: {
      type: 'object', required: ['action'],
      properties: {
        action: { type: 'string', enum: ['inspect', 'preview', 'apply'] },
        yaml: { type: 'string', description: 'YAML or JSON object with projects, chief, and/or runtime.waveBudget. Follow the format from inspect.' },
        commandId: { type: 'string' },
      },
    },
  },
  {
    name: 'agora_manage_project',
    description: 'Chief-only dynamic project orchestration (create/pause/resume/archive/list projects & audit PM DMs).',
    allowedRoles: ['chief'],
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'set_model', 'pause', 'resume', 'archive', 'list', 'audit_dm'] },
        commandId: { type: 'string' },
        projectId: { type: 'string' },
        name: { type: 'string' },
        rootDir: { type: 'string' },
        pmAgentId: { type: 'string' },
        engineKind: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
      },
    },
  },
  {
    name: 'agora_manage_worker',
    description:
      'PM-only own-project team & worktree management (create/pause/resume/retire/bump_generation/list workers; create/list/merge/cleanup worktrees).',
    allowedRoles: ['pm'],
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create',
            'pause',
            'resume',
            'retire',
            'bump_generation',
            'set_model',
            'list',
            'create_worktree',
            'list_worktrees',
            'merge_worktree',
            'cleanup_worktree',
          ],
        },
        commandId: { type: 'string' },
        agentId: { type: 'string' },
        engineKind: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        writableRoots: { type: 'array', items: { type: 'string' } },
        taskId: { type: 'string' },
        worktreeId: { type: 'string' },
        baseRef: { type: 'string' },
        autoCommitMessage: { type: 'string' },
        resolvedFiles: { type: 'object' },
        postMergeChecksPassed: { type: 'boolean' },
        force: { type: 'boolean' },
      },
    },
  },
  {
    name: 'agora_kb',
    description:
      'Role-scoped L1/L2 Shared Knowledge Base (search/read/list, L1 propose/review, L2 nominate/promote, divergence resolution).',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'search',
            'read',
            'list',
            'propose_l1',
            'review_l1',
            'nominate_l2',
            'promote_l2',
            'list_promotions',
            'list_divergences',
            'resolve_divergence',
          ],
        },
        commandId: { type: 'string' },
        query: { type: 'string' },
        scope: { type: 'string' },
        entryId: { type: 'string' },
        proposalId: { type: 'string' },
        title: { type: 'string' },
        kind: { type: 'string', enum: ['finding', 'pattern', 'playbook', 'decision', 'concept'] },
        body: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        links: { type: 'array', items: { type: 'string' } },
        supersedes: { type: 'array', items: { type: 'string' } },
        evidence: { type: 'array', items: { type: 'string' } },
        verdict: { type: 'string' },
        note: { type: 'string' },
        competingIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'agora_tool',
    description:
      'Role-scoped L1/L2 Shared Tool & Skill Ecosystem (list/inspect/run hot-invoke, L1 register/self_test/review, L2 nominate/promote/revoke_global, skills).',
    allowedRoles: ['chief', 'pm', 'worker'],
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'inspect',
            'run',
            'register_l1',
            'self_test_l1',
            'review_l1',
            'nominate_l2',
            'list_promotions',
            'promote_l2',
            'revoke_global',
            'skill_register_l1',
            'skill_nominate_l2',
            'skill_list',
            'skill_load',
          ],
        },
        commandId: { type: 'string' },
        name: { type: 'string' },
        version: { type: 'string' },
        scope: { type: 'string' },
        includeUnenabled: { type: 'boolean' },
        input: {},
        manifest: { type: 'object' },
        files: { type: 'object' },
        runSelfTest: { type: 'boolean' },
        verdict: { type: 'string' },
        note: { type: 'string' },
        proposalId: { type: 'string' },
        reason: { type: 'string' },
        skillMarkdown: { type: 'string' },
      },
    },
  },
];

/**
 * RoleScopedMcpRouter — Authenticates `AGORA_AGENT_TOKEN`, trims visible tools per Rev 2.3 §7.3,
 * enforces `PolicyGate` on every invocation, and routes directly into `AgoraOrchestrator`.
 */
export class RoleScopedMcpRouter {
  private readonly orchestrator: AgoraOrchestrator;
  private readonly tokenAuthority: AgentTokenAuthority;

  constructor(orchestrator: AgoraOrchestrator, tokenAuthority: AgentTokenAuthority) {
    this.orchestrator = orchestrator;
    this.tokenAuthority = tokenAuthority;
  }

  authenticate(token: string): AgentPrincipal {
    const claimed = this.tokenAuthority.verify(token);
    return this.orchestrator.policyGate.assertPrincipalActive(claimed);
  }

  listToolsForToken(token: string): McpToolDescriptor[] {
    const principal = this.authenticate(token);
    return ROLE_TOOL_CATALOG.filter((tool) => tool.allowedRoles.includes(principal.role));
  }

  callTool(token: string, toolName: string, args: Record<string, unknown> = {}): unknown {
    const principal = this.authenticate(token);
    const descriptor = ROLE_TOOL_CATALOG.find((t) => t.name === toolName);
    if (!descriptor) {
      throw new PolicyForbiddenError(`Unknown MCP tool "${toolName}"`);
    }
    if (!descriptor.allowedRoles.includes(principal.role)) {
      throw new PolicyForbiddenError(`Role "${principal.role}" is not permitted to invoke tool "${toolName}"`);
    }

    const actorKey = formatAgentActorKey(principal.agentId);
    const commandId = typeof args.commandId === 'string' && args.commandId ? args.commandId : `cmd-${randomUUID().slice(0, 8)}`;

    switch (toolName) {
      case 'agora_roster': {
        return { agents: this.orchestrator.policyGate.filterVisibleRoster(principal) };
      }

      case 'agora_context': {
        const activeExecution = this.orchestrator.getActiveExecutionContextForAgent(principal.agentId);
        const tasks =
          principal.role === 'chief'
            ? this.orchestrator.store.listTasks().map((t) => ({
                taskId: t.taskId,
                waveId: t.waveId,
                projectId: t.projectId,
                status: t.status,
                revision: t.revision,
              }))
            : this.orchestrator.store
                .listTasks({ projectId: principal.projectId! })
                .map((t) => ({
                  taskId: t.taskId,
                  waveId: t.waveId,
                  projectId: t.projectId,
                  title: t.title,
                  assignee: t.assignee,
                  acceptor: t.acceptor,
                  status: t.status,
                  revision: t.revision,
                }));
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
        this.orchestrator.policyGate.assertCanReadChannel(principal, scopeId, { audit });
        const limit = typeof args.limit === 'number' ? args.limit : 100;
        return { scopeId, messages: this.orchestrator.store.listChannelMessages(scopeId, limit) };
      }

      case 'agora_send': {
        const scopeId = String(args.scopeId ?? '');
        const toAgentId = typeof args.toAgentId === 'string' ? args.toAgentId : undefined;
        const body = String(args.body ?? '');
        this.orchestrator.policyGate.assertCanSendMessage(principal, scopeId, toAgentId);
        const msg = this.orchestrator.store.appendChannelMessage({
          scopeId,
          fromActor: actorKey,
          toActor: toAgentId ? formatAgentActorKey(toAgentId) : null,
          body,
        });
        return { message: msg };
      }

      case 'agora_board': {
        const action = String(args.action ?? 'read');
        if (action === 'list_contracts') {
          this.orchestrator.policyGate.assertCanAccessBoard(principal, 'council', 'read');
          const contractId = typeof args.contractId === 'string' ? args.contractId : undefined;
          return { contracts: this.orchestrator.store.listContracts(contractId) };
        }
        if (action === 'publish_contract') {
          this.orchestrator.policyGate.assertCanAccessBoard(principal, 'council', 'publish_contract');
          const { replayed, result } = this.orchestrator.store.executeIdempotentCommand({
            actorKey,
            commandId,
            commandType: 'board.publish_contract',
            payload: args,
            handler: () =>
              this.orchestrator.store.publishContract({
                contractId: String(args.contractId),
                publisherProjectId: principal.projectId!,
                publishedByAgentId: principal.agentId,
                schemaPayload: String(args.schemaPayload),
                changelog: typeof args.changelog === 'string' ? args.changelog : '',
              }),
          });
          return { replayed, contract: result };
        }

        const scopeId = String(args.scopeId ?? (principal.projectId ? `project:${principal.projectId}` : 'council'));
        if (action === 'read') {
          this.orchestrator.policyGate.assertCanAccessBoard(principal, scopeId, 'read');
          return { scopeId, items: this.orchestrator.store.listBoardItems(scopeId) };
        }
        this.orchestrator.policyGate.assertCanAccessBoard(principal, scopeId, 'write');
        const itemId = String(args.itemId ?? '');
        const expectedRevision = typeof args.expectedRevision === 'number' ? args.expectedRevision : undefined;
        const { replayed, result } = this.orchestrator.store.executeIdempotentCommand({
          actorKey,
          commandId,
          commandType: 'board.write',
          payload: { scopeId, itemId, content: args.content ?? {}, expectedRevision },
          handler: () => {
            const writeRes = this.orchestrator.store.upsertBoardItem({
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
        return { replayed, item: result };
      }

      case 'agora_handoff': {
        const action = String(args.action ?? '');
        if (action === 'delegate') {
          if (principal.role === 'worker') {
            throw new PolicyForbiddenError('Workers cannot delegate new tasks via agora_handoff(delegate)');
          }
          const projectId = String(args.projectId ?? principal.projectId ?? '');
          if (principal.role === 'pm' && projectId !== principal.projectId) {
            throw new PolicyForbiddenError(`PM "${principal.agentId}" cannot delegate tasks in project "${projectId}"`);
          }
          const assignee = String(args.assignee);
          const targetPrincipal = this.orchestrator.store.getPrincipal(assignee);
          if (!targetPrincipal || !targetPrincipal.active) {
            throw new PolicyForbiddenError(`Assignee "${assignee}" is not active`);
          }
          if (principal.role === 'chief' && targetPrincipal.role === 'worker') {
            throw new PolicyForbiddenError('Chief cannot delegate directly to a Worker; delegate to the project PM');
          }
          if (principal.role === 'pm' && targetPrincipal.projectId !== principal.projectId) {
            throw new PolicyForbiddenError(`PM "${principal.agentId}" cannot delegate to cross-project agent "${assignee}"`);
          }

          const { replayed, result } = this.orchestrator.store.executeIdempotentCommand({
            actorKey,
            commandId,
            commandType: 'handoff.delegate',
            payload: args,
            handler: () => {
              const waveId = this.orchestrator.delegationWave(principal, args.waveId);
              this.orchestrator.budgetTracker.assertCanSpawnNewWork(waveId);
              const requestedAcceptor = typeof args.acceptor === 'string' ? args.acceptor : undefined;
              const targetDir = typeof args.targetDir === 'string' ? args.targetDir : null;
              const acceptor = targetPrincipal.role === 'pm'
                ? this.orchestrator.policyGate.validatePmTask(targetPrincipal, {
                    projectId, targetDir, acceptor: requestedAcceptor ?? (principal.role === 'chief' ? principal.agentId : undefined),
                  })
                : requestedAcceptor ?? principal.agentId;
              if (args.requestedWorkerIds !== undefined) {
                const overrides = Object.fromEntries(Object.entries(args.workerModels ?? {}).map(([id, row]) => {
                  const { adapter, model, effort } = ModelChoiceSchema.parse(row);
                  return [id, { engineKind: adapter, model, effort }];
                }));
                this.orchestrator.ensureRequestedWorkers(waveId, targetPrincipal, args.requestedWorkerIds, overrides);
              }
              const readOnly = args.readOnly === true || this.orchestrator.store.getSetting<boolean>('readOnly.wave:' + waveId);
              if (!readOnly && principal.role === 'chief' && targetPrincipal.role === 'pm') {
                const review = this.orchestrator.team.launchReview(principal, commandId, projectId, waveId, String(args.title),
                  String(args.acceptanceCriteria ?? args.title), targetDir ?? undefined);
                if (review) return review.createdTasks[0]!;
              }
              return this.orchestrator.store.createTask({
                waveId,
                projectId,
                title: String(args.title),
                readOnly,
                required: args.required !== false,
                assignee,
                acceptor,
                acceptanceCriteria: typeof args.acceptanceCriteria === 'string' ? args.acceptanceCriteria : '',
                targetDir,
              });
            },
          });
          return { replayed, task: result };
        }

        if (action === 'submit_artifact') {
          const activeCtx = this.orchestrator.getActiveExecutionContextForAgent(principal.agentId);
          const taskId =
            typeof args.taskId === 'string' && args.taskId.length > 0 ? args.taskId : (activeCtx?.taskId ?? '');
          const attemptId =
            typeof args.attemptId === 'string' && args.attemptId.length > 0
              ? args.attemptId
              : (activeCtx?.attemptId ?? '');
          return this.orchestrator.submitArtifact(principal, commandId, {
            taskId,
            attemptId,
            kind: (args.kind as 'git_commit' | 'diff' | 'file_snapshot' | 'contract' | 'report') ?? 'report',
            versionRef: String(args.versionRef ?? ''),
            evidence: typeof args.evidence === 'string' ? args.evidence : undefined,
            checksPassed: typeof args.checksPassed === 'boolean' ? args.checksPassed : null,
          });
        }

        if (action === 'review_artifact') {
          return this.orchestrator.reviewArtifact(principal, commandId, {
            artifactId: String(args.artifactId),
            verdict: args.verdict === 'accepted' ? 'accepted' : 'rejected',
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          });
        }

        if (action === 'launch_preset') {
          const presetKind = String(args.presetKind ?? args.kind ?? '');
          const waveId = String(args.waveId ?? '');
          const projectId = String(args.projectId ?? principal.projectId ?? '');
          const goal = String(args.goal ?? '');
          if (presetKind === 'compare') {
            return this.orchestrator.presetService.launch(principal, commandId, {
              kind: 'compare',
              waveId,
              projectId,
              goal,
              workerIds: Array.isArray(args.workerIds) ? args.workerIds.map(String) : [],
              ...(typeof args.acceptanceCriteria === 'string' ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
              ...(typeof args.useWorktrees === 'boolean' ? { useWorktrees: args.useWorktrees } : {}),
            });
          }
          if (presetKind === 'review') {
            return this.orchestrator.presetService.launch(principal, commandId, {
              kind: 'review',
              waveId,
              projectId,
              goal,
              authorWorkerId: String(args.authorWorkerId ?? ''),
              reviewerWorkerId: String(args.reviewerWorkerId ?? ''),
              ...(typeof args.acceptanceCriteria === 'string' ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
              ...(typeof args.targetDir === 'string' ? { targetDir: args.targetDir } : {}),
            });
          }
          if (presetKind === 'plan-exec') {
            return this.orchestrator.presetService.launch(principal, commandId, {
              kind: 'plan-exec',
              waveId,
              projectId,
              goal,
              ...(typeof args.plannerAgentId === 'string' ? { plannerAgentId: args.plannerAgentId } : {}),
              executorWorkerId: String(args.executorWorkerId ?? ''),
              ...(typeof args.acceptanceCriteria === 'string' ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
              ...(typeof args.targetDir === 'string' ? { targetDir: args.targetDir } : {}),
              ...(typeof args.requireHumanPlanApproval === 'boolean'
                ? { requireHumanPlanApproval: args.requireHumanPlanApproval }
                : {}),
            });
          }
          throw new PolicyForbiddenError(`Unsupported collaboration preset "${presetKind}"`);
        }

        throw new PolicyForbiddenError(`Unsupported agora_handoff action "${action}"`);
      }

      case 'agora_dependency': {
        const action = String(args.action ?? 'list');
        if (action === 'list') {
          if (principal.role === 'chief') {
            return {
              internal: this.orchestrator.store.listDependencies(),
              external: this.orchestrator.store.listExternalDependencies(),
            };
          }
          if (principal.role === 'pm') {
            const ownTasks = new Set(
              this.orchestrator.store.listTasks({ projectId: principal.projectId! }).map((t) => t.taskId),
            );
            return {
              internal: this.orchestrator.store.listDependencies().filter((d) => ownTasks.has(d.requesterTaskId)),
              external: this.orchestrator.store
                .listExternalDependencies()
                .filter((e) => e.fromProjectId === principal.projectId || e.toProjectId === principal.projectId),
            };
          }
          const ownTasks = new Set(
            this.orchestrator.store.listTasks({ projectId: principal.projectId! }).map((t) => t.taskId),
          );
          return {
            internal: this.orchestrator.store.listDependencies().filter((d) => ownTasks.has(d.requesterTaskId)),
          };
        }

        if (action === 'request') {
          const activeCtx = this.orchestrator.getActiveExecutionContextForAgent(principal.agentId);
          const taskId =
            typeof args.taskId === 'string' && args.taskId.length > 0 ? args.taskId : (activeCtx?.taskId ?? '');
          const originTurnId =
            typeof args.originTurnId === 'string' && args.originTurnId.length > 0
              ? args.originTurnId
              : (activeCtx?.turnId ?? '');
          return this.orchestrator.waitGroupEngine.requestInternalDependencies(principal, commandId, {
            taskId,
            originTurnId,
            quorum: { mode: 'all', threshold: 1 },
            deadlineMs: typeof args.deadlineMs === 'number' ? args.deadlineMs : null,
            items: [
              {
                handlerAgentId: String(args.handlerAgentId),
                targetTaskId: typeof args.targetTaskId === 'string' ? args.targetTaskId : null,
                contractId: typeof args.contractId === 'string' ? args.contractId : null,
                versionConstraint: typeof args.versionConstraint === 'string' ? args.versionConstraint : null,
                summary: typeof args.summary === 'string' ? args.summary : '',
              },
            ],
          });
        }

        if (action === 'request_external') {
          return this.orchestrator.waitGroupEngine.createExternalDependencyRequest(principal, commandId, {
            ...(typeof args.internalRequestId === 'string' ? { internalRequestId: args.internalRequestId } : {}),
            toProjectId: String(args.toProjectId),
            toPmId: String(args.toPmId),
            contractId: String(args.contractId),
            versionConstraint: typeof args.versionConstraint === 'string' ? args.versionConstraint : null,
            summary: String(args.summary ?? ''),
            ...(typeof args.metadata === 'object' && args.metadata !== null
              ? { metadata: args.metadata as Record<string, unknown> }
              : {}),
            deadlineMs: typeof args.deadlineMs === 'number' ? args.deadlineMs : null,
          });
        }

        if (action === 'offer') {
          return this.orchestrator.waitGroupEngine.offerExternalDependency(principal, commandId, {
            externalRequestId: String(args.externalRequestId),
            contractId: String(args.contractId),
            offeredRevision: Number(args.offeredRevision),
            ...(typeof args.offeredPayload === 'string' ? { offeredPayload: args.offeredPayload } : {}),
          });
        }

        if (action === 'adopt') {
          return this.orchestrator.waitGroupEngine.adoptExternalDependency(principal, commandId, {
            externalRequestId: String(args.externalRequestId),
            internalRequestId: String(args.internalRequestId),
            contractId: String(args.contractId),
            adoptedRevision: Number(args.adoptedRevision),
            ...(typeof args.boardItemId === 'string' ? { boardItemId: args.boardItemId } : {}),
            ...(typeof args.expectedBoardRevision === 'number'
              ? { expectedBoardRevision: args.expectedBoardRevision }
              : {}),
          });
        }

        if (action === 'reject_offer') {
          return this.orchestrator.waitGroupEngine.rejectExternalOffer(principal, commandId, {
            externalRequestId: String(args.externalRequestId),
            reason: String(args.reason ?? 'rejected'),
          });
        }

        if (action === 'resolve_internal') {
          return this.orchestrator.waitGroupEngine.resolveInternalDependency(actorKey, commandId, {
            requestId: String(args.requestId),
            stage: args.stage as 'adopted' | 'rejected' | 'cancelled' | 'timed_out',
            ...(typeof args.adoptedRevision === 'number' ? { adoptedRevision: args.adoptedRevision } : {}),
          });
        }

        throw new PolicyForbiddenError(`Unsupported agora_dependency action "${action}"`);
      }

      case 'agora_ask_parallel': {
        return this.orchestrator.waitGroupEngine.requestInternalDependencies(principal, commandId, {
          taskId: String(args.taskId),
          originTurnId: String(args.originTurnId),
          quorum: args.quorum as { mode: 'all'; threshold: number } | { mode: 'any'; threshold: 1 } | { mode: 'count'; threshold: number },
          deadlineMs: typeof args.deadlineMs === 'number' ? args.deadlineMs : null,
          partialPolicy: args.partialPolicy === 'use_partial' ? 'use_partial' : 'fail',
          items: (args.items as Array<{
            handlerAgentId: string;
            targetTaskId?: string | null;
            contractId?: string | null;
            versionConstraint?: string | null;
            summary?: string;
          }>) ?? [],
        });
      }

      case 'agora_commit': {
        return this.orchestrator.store.executeIdempotentCommand({
          actorKey, commandId, commandType: 'delivery.commit', payload: args,
          handler: () => this.orchestrator.commitCurrentTask(principal, Array.isArray(args.files) ? args.files : [], String(args.message ?? '')),
        }).result;
      }
      case 'agora_configure': {
        if (!this.orchestrator.userConversationActive) throw new PolicyForbiddenError('Configuration requires a direct conversation with Chief');
        if (args.action === 'inspect') return { ...this.orchestrator.team.inspect(), instructions: teamInstructions };
        if (args.action !== 'preview' && args.action !== 'apply') throw new Error('Expected inspect, preview or apply');
        const { yaml: _document, ...receipt } = this.orchestrator.team.configure(principal, commandId,
          String(args.yaml ?? ''), args.action === 'preview');
        return receipt;
      }
      case 'agora_manage_project': {
        const action = String(args.action ?? '');
        if (action === 'set_model') {
          const pm = this.orchestrator.policyGate.resolveProjectPm(String(args.projectId));
          return this.orchestrator.models.select(pm.agentId, ModelChoiceSchema.parse({ ...args, adapter: args.engineKind }), principal);
        }
        if (action === 'audit_dm') {
          const scopeId = formatPmDmScope(String(args.projectA), String(args.projectB));
          this.orchestrator.policyGate.assertCanReadChannel(principal, scopeId, { audit: true });
          return { scopeId, messages: this.orchestrator.store.listChannelMessages(scopeId) };
        }
        if (action === 'list') {
          return { projects: this.orchestrator.team.routing() };
        }
        if (action === 'create') {
          return this.orchestrator.topologyManager.createProject(principal, commandId, {
            projectId: String(args.projectId),
            name: String(args.name ?? args.projectId),
            rootDir: String(args.rootDir),
            ...(typeof args.pmAgentId === 'string' ? { pmAgentId: args.pmAgentId } : {}),
            ...(typeof args.engineKind === 'string'
              ? { engineKind: args.engineKind as 'codex-app-server' | 'agy-acp' | 'scripted-mock' }
              : {}),
            ...(typeof args.model === 'string' ? { model: args.model } : {}),
            ...(args.effort ? { effort: ModelChoiceSchema.shape.effort.parse(args.effort) } : {}),
          });
        }
        if (action === 'pause' || action === 'resume' || action === 'archive') {
          const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'archived';
          return this.orchestrator.topologyManager.setProjectStatus(principal, commandId, {
            projectId: String(args.projectId),
            status,
          });
        }
        throw new PolicyForbiddenError(`Unsupported agora_manage_project action "${action}"`);
      }

      case 'agora_manage_worker': {
        const action = String(args.action ?? '');
        if (action === 'set_model') {
          return this.orchestrator.models.select(String(args.agentId), ModelChoiceSchema.parse({ ...args, adapter: args.engineKind }), principal);
        }
        if (action === 'list') {
          return {
            workers: this.orchestrator.store
              .listPrincipals()
              .filter((p) => p.role === 'worker' && p.projectId === principal.projectId),
          };
        }
        if (action === 'create') {
          return this.orchestrator.topologyManager.createWorker(principal, commandId, {
            agentId: String(args.agentId),
            ...(typeof args.engineKind === 'string'
              ? { engineKind: args.engineKind as 'codex-app-server' | 'agy-acp' | 'scripted-mock' }
              : {}),
            ...(typeof args.model === 'string' ? { model: args.model } : {}),
            ...(args.effort ? { effort: ModelChoiceSchema.shape.effort.parse(args.effort) } : {}),
            ...(Array.isArray(args.writableRoots) ? { writableRoots: args.writableRoots.map(String) } : {}),
          });
        }
        if (action === 'pause' || action === 'retire' || action === 'resume') {
          return this.orchestrator.topologyManager.setWorkerActive(principal, commandId, {
            agentId: String(args.agentId),
            active: action === 'resume',
          });
        }
        if (action === 'bump_generation') {
          const targetAgentId = String(args.agentId);
          const target = this.orchestrator.store.getPrincipal(targetAgentId);
          if (!target || target.projectId !== principal.projectId) {
            throw new PolicyForbiddenError(`PM "${principal.agentId}" cannot manage worker "${targetAgentId}"`);
          }
          const generation = this.orchestrator.store.bumpPrincipalGeneration(targetAgentId);
          return { agentId: targetAgentId, generation };
        }
        if (action === 'create_worktree') {
          return this.orchestrator.worktreeManager.createWorktree(principal, commandId, {
            projectId: principal.projectId!,
            taskId: String(args.taskId),
            agentId: String(args.agentId),
            ...(typeof args.baseRef === 'string' ? { baseRef: args.baseRef } : {}),
          });
        }
        if (action === 'list_worktrees') {
          return {
            worktrees: this.orchestrator.worktreeManager.listWorktrees(principal, {
              ...(typeof args.taskId === 'string' ? { taskId: args.taskId } : {}),
            }),
          };
        }
        if (action === 'merge_worktree') {
          return this.orchestrator.worktreeManager.mergeWorktree(principal, commandId, {
            worktreeId: String(args.worktreeId),
            ...(typeof args.autoCommitMessage === 'string' ? { autoCommitMessage: args.autoCommitMessage } : {}),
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
          return this.orchestrator.worktreeManager.cleanupWorktree(principal, commandId, {
            worktreeId: String(args.worktreeId),
          });
        }
        throw new PolicyForbiddenError(`Unsupported agora_manage_worker action "${action}"`);
      }

      case 'agora_kb': {
        const action = String(args.action ?? '');
        if (action === 'search' || action === 'list') {
          return {
            entries: this.orchestrator.knowledgeService.search(principal, {
              query: action === 'list' ? '' : String(args.query ?? ''),
              ...(typeof args.scope === 'string' ? { scope: args.scope } : {}),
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
            entry: this.orchestrator.knowledgeService.read(principal, {
              entryId: String(args.entryId),
              ...(typeof args.scope === 'string' ? { scope: args.scope } : {}),
            }),
          };
        }
        if (action === 'propose_l1') {
          return this.orchestrator.knowledgeService.proposeL1(principal, commandId, {
            ...(typeof args.id === 'string' ? { id: args.id } : {}),
            title: String(args.title),
            kind: (args.kind ?? 'finding') as 'finding' | 'pattern' | 'playbook' | 'decision' | 'concept',
            body: String(args.body ?? ''),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
            ...(Array.isArray(args.links) ? { links: args.links.map(String) } : {}),
            ...(Array.isArray(args.supersedes) ? { supersedes: args.supersedes.map(String) } : {}),
            ...(Array.isArray(args.evidence) ? { evidence: args.evidence.map(String) } : {}),
          });
        }
        if (action === 'review_l1') {
          return this.orchestrator.knowledgeService.reviewL1(principal, commandId, {
            entryId: String(args.entryId),
            verdict: args.verdict === 'deprecated' ? 'deprecated' : 'verified',
          });
        }
        if (action === 'nominate_l2') {
          return this.orchestrator.knowledgeService.nominateL2(principal, commandId, {
            entryId: String(args.entryId),
          });
        }
        if (action === 'list_promotions') {
          return { proposals: this.orchestrator.knowledgeService.listPendingPromotions(principal) };
        }
        if (action === 'list_divergences') {
          return { divergences: this.orchestrator.knowledgeService.listDivergences(principal) };
        }
        if (action === 'promote_l2') {
          return this.orchestrator.knowledgeService.reviewL2Promotion(principal, commandId, {
            proposalId: String(args.proposalId),
            verdict: args.verdict === 'reject' ? 'reject' : 'approve',
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          });
        }
        if (action === 'resolve_divergence') {
          return this.orchestrator.knowledgeService.resolveDivergence(principal, commandId, {
            ...(typeof args.id === 'string' ? { id: args.id } : {}),
            title: String(args.title),
            kind: (args.kind ?? 'decision') as 'finding' | 'pattern' | 'playbook' | 'decision' | 'concept',
            body: String(args.body ?? ''),
            competingIds: Array.isArray(args.competingIds) ? args.competingIds.map(String) : [],
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
            ...(Array.isArray(args.links) ? { links: args.links.map(String) } : {}),
            ...(Array.isArray(args.evidence) ? { evidence: args.evidence.map(String) } : {}),
          });
        }
        throw new PolicyForbiddenError(`Unsupported agora_kb action "${action}"`);
      }

      case 'agora_tool': {
        const action = String(args.action ?? '');
        if (action === 'list') {
          return {
            tools: this.orchestrator.toolService.list(principal, {
              ...(typeof args.scope === 'string' ? { scope: args.scope } : {}),
              ...(typeof args.name === 'string' ? { name: args.name } : {}),
              ...(typeof args.includeUnenabled === 'boolean' ? { includeUnenabled: args.includeUnenabled } : {}),
            }),
          };
        }
        if (action === 'inspect') {
          return {
            tool: this.orchestrator.toolService.inspect(principal, {
              name: String(args.name),
              ...(typeof args.version === 'string' ? { version: args.version } : {}),
              ...(typeof args.scope === 'string' ? { scope: args.scope } : {}),
            }),
          };
        }
        if (action === 'run') {
          return this.orchestrator.toolService.run(principal, {
            name: String(args.name),
            ...(typeof args.version === 'string' ? { version: args.version } : {}),
            ...(typeof args.scope === 'string' ? { scope: args.scope } : {}),
            ...(args.input !== undefined ? { input: args.input } : {}),
          });
        }
        if (action === 'register_l1') {
          return this.orchestrator.toolService.registerL1(principal, commandId, {
            manifest: (args.manifest ?? {}) as Parameters<typeof this.orchestrator.toolService.registerL1>[2]['manifest'],
            files: (args.files ?? {}) as Record<string, string>,
            ...(typeof args.runSelfTest === 'boolean' ? { runSelfTest: args.runSelfTest } : {}),
          });
        }
        if (action === 'self_test_l1') {
          return this.orchestrator.toolService.selfTestL1(principal, {
            name: String(args.name),
            version: String(args.version),
          });
        }
        if (action === 'review_l1') {
          return this.orchestrator.toolService.reviewL1(principal, commandId, {
            name: String(args.name),
            version: String(args.version),
            verdict: args.verdict === 'rejected' ? 'rejected' : 'verified',
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          });
        }
        if (action === 'nominate_l2') {
          return this.orchestrator.toolService.nominateL2(principal, commandId, {
            name: String(args.name),
            version: String(args.version),
          });
        }
        if (action === 'list_promotions') {
          return { proposals: this.orchestrator.toolService.listPendingPromotions(principal) };
        }
        if (action === 'promote_l2') {
          return this.orchestrator.toolService.reviewL2Promotion(principal, commandId, {
            proposalId: String(args.proposalId),
            verdict: args.verdict === 'reject' ? 'reject' : 'approve',
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          });
        }
        if (action === 'revoke_global') {
          if (principal.role !== 'chief') {
            throw new PolicyForbiddenError(`Only Chief may globally revoke L2 tools via MCP (caller="${principal.agentId}")`);
          }
          const commons = this.orchestrator.getCommonsCoordinator();
          if (!commons) throw new PolicyForbiddenError('CommonsCoordinator is unavailable');
          return commons.revokeGlobalTool({
            name: String(args.name),
            version: String(args.version),
            revokedBy: principal.agentId,
            reason: typeof args.reason === 'string' && args.reason ? args.reason : 'Globally revoked by Chief',
          });
        }
        if (action === 'skill_register_l1') {
          return this.orchestrator.toolService.registerSkillL1(principal, commandId, {
            manifest: (args.manifest ?? {}) as Parameters<typeof this.orchestrator.toolService.registerSkillL1>[2]['manifest'],
            skillMarkdown: String(args.skillMarkdown ?? ''),
          });
        }
        if (action === 'skill_nominate_l2') {
          return this.orchestrator.toolService.nominateSkillL2(principal, commandId, {
            name: String(args.name),
            version: String(args.version),
          });
        }
        if (action === 'skill_list') {
          const commons = this.orchestrator.getCommonsCoordinator();
          return {
            skills: commons
              ? commons.listL2Skills({
                  ...(typeof args.name === 'string' ? { name: args.name } : {}),
                  onlyEnabled: args.includeUnenabled !== true && principal.role === 'worker',
                })
              : [],
          };
        }
        if (action === 'skill_load') {
          return this.orchestrator.toolService.loadSkill(principal, {
            name: String(args.name),
            ...(typeof args.version === 'string' ? { version: args.version } : {}),
            ...(typeof args.scope === 'string' ? { scope: args.scope } : {}),
          });
        }
        throw new PolicyForbiddenError(`Unsupported agora_tool action "${action}"`);
      }

      default:
        throw new PolicyForbiddenError(`Unhandled MCP tool "${toolName}"`);
    }
  }
}
