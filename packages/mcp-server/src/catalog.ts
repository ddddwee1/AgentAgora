import type { AgentRole } from '@agora/protocol';

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly allowedRoles: readonly AgentRole[];
  readonly inputSchema: Record<string, unknown>;
}

type Property = string | Record<string, unknown>;
const choices = (...values: string[]) => ({ type: 'string', enum: values });
const strings = () => ({ type: 'array', items: { type: 'string' } });

function tool(name: string, description: string, required: string[] = [], fields: Record<string, Property> = {},
  allowedRoles: AgentRole[] = ['chief', 'pm', 'worker']): McpToolDescriptor {
  const properties = Object.fromEntries(Object.entries(fields).map(([key, field]) =>
    [key, typeof field === 'string' ? { type: field } : field]));
  const inputSchema = { type: 'object', ...(required.length ? { required } : {}), properties };
  return { name, description, allowedRoles, inputSchema };
}

// Keep narrow sessions discoverable without advertising actions they cannot use.
export function workerHandoff(profile: 'consult' | 'peer' | 'task' | 'formal'): McpToolDescriptor {
  const submit = {
    taskId: 'string', attemptId: 'string', kind: 'string', versionRef: 'string',
    evidence: { type: 'string', maxLength: 8000 }, checksPassed: 'boolean',
  };
  const review = { artifactId: 'string', verdict: choices('accepted', 'rejected'), note: 'string' };
  if (profile === 'peer') return tool('agora_handoff', 'Decide only the assigned version. Explain blockers in note.',
    ['action', 'artifactId', 'verdict'], { action: choices('review_artifact'), commandId: 'string', ...review }, ['worker']);
  if (profile === 'formal') return tool('agora_handoff', 'Submit an independent report with a verdict on the reviewed version.',
    ['action', 'versionRef', 'verdict', 'evidence'], { action: choices('submit_artifact'), commandId: 'string', ...submit,
      verdict: choices('accepted', 'rejected') }, ['worker']);
  return tool('agora_handoff', 'Submit your fixed version with concise evidence. Current task and attempt are inferred.',
    ['action', 'versionRef'], { action: choices('submit_artifact'), commandId: 'string', ...submit }, ['worker']);
}

export const ROLE_TOOL_CATALOG: readonly McpToolDescriptor[] = [
  tool('agora_check', 'Run an authorized local project check. Reuses successful clean revisions within this goal.',
    ['name'], { name: choices('verify','typecheck','build','test'), fresh: 'boolean' }),
  tool('agora_collaborate', 'In this project: message leaves a note; spawn adds helpers. ask/review read only, delegate or review with fix:true can edit. wait:false continues work; otherwise end the turn. wait by taskIds later. share reads itemId or applies a field patch at revision (0 creates). Reference itemId instead of copying text.',
    ['action'], { action: choices('message','ask','review','delegate','spawn','share','wait'), agent: 'string', agents: strings(),
      text: 'string', workerModels: 'object', commandId: 'string', wait:'boolean', taskIds:strings(), scopeDir:'string',
      fix:'boolean', itemId:'string', revision:'integer', patch:'object' }),
  tool('agora_roster',
    'List active agents visible to your role and project scope.'),
  tool('agora_context',
    'Visible tasks in this wave. Use allWaves for history or evidenceRef for one adopted result.',
    [], { allWaves: 'boolean', evidenceRef: 'string' }),
  tool('agora_read_channel',
    'Read messages from an authorized scoped channel (root, council, pm-dm, or project:<id>).',
    ['scopeId'], {
      scopeId: 'string', audit: 'boolean', limit: 'number',
    }),
  tool('agora_board',
    'Read by itemId for one full item. Omit it for an index. Write by revision or publish contracts.',
    ['action'], {
      action: choices('read', 'write', 'list_contracts', 'publish_contract'), scopeId: 'string',
      itemId: 'string', content: 'object', expectedRevision: 'number', contractId: 'string',
      schemaPayload: 'string', changelog: 'string', commandId: 'string',
    }),
  tool('agora_send',
    'Send a scoped message to an authorized channel/recipient without transferring task ownership.',
    ['scopeId', 'body'], {
      scopeId: 'string', toAgentId: 'string', body: 'string',
    }),
  tool('agora_handoff',
    'Delegate to a project member or consult an independent reviewer. Use reviewerWorkerId for independent acceptance, launch_preset review for a separate report.',
    ['action'], {
      itemId: 'string', action: choices('consult', 'delegate', 'submit_artifact', 'review_artifact', 'launch_preset'),
      commandId: 'string', waveId: 'string', projectId: 'string', title: 'string', assignee: 'string',
      acceptor: 'string', review: choices('auto','required'),
      workerModels: {
        type: 'object',
        description: 'Per-member overrides keyed by reviewerWorkerId or requestedWorkerIds, each {adapter, model, effort?}. Required for explicit model instructions.'
      },
      requestedWorkerIds: {
        type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, uniqueItems: true,
        description: 'Explicit user request only. Choose distinct new IDs for the requested headcount. The receiving PM creates these Workers before starting the task.'
      },
      acceptanceCriteria: 'string', required: 'boolean',
      readOnly: { type: 'boolean', description: 'For analysis and review. No write lock or worktree.' },
      scopeDir: { type: 'string', description: 'Optional exclusive subdirectory for a Worker writing disjoint files.' },
      targetDir: 'string', taskId: 'string', attemptId: 'string', kind: 'string', versionRef: 'string',
      evidence: {
        type: 'string', maxLength: 8000,
        description: 'Shareable report text or verification details for the designated reviewer. Do not include private logs.'
      },
      checksPassed: 'boolean', artifactId: 'string', verdict: choices('accepted', 'rejected'),
      note: 'string', presetKind: choices('compare', 'peer', 'review', 'plan-exec'), goal: 'string',
      workerIds: strings(), quorumMode: choices('all', 'any', 'count'), quorumThreshold: 'integer', useWorktrees: 'boolean', authorWorkerId: 'string', reviewerWorkerId: 'string',
      plannerAgentId: 'string', executorWorkerId: 'string', requireHumanPlanApproval: 'boolean',
    }),
  tool('agora_dependency',
    'Manage internal/cross-project dependencies with strict offered vs adopted separation. Actions: request (Worker or executing PM registers a dependency, use targetTaskId for delegated work, taskId/originTurnId auto-bound), request_external (PM derives sanitized EXT request to another project PM), offer (downstream PM offers published contract revision), reject_offer (upstream PM rejects offered revision), adopt (upstream PM validates & adopts contract revision into project board), resolve_internal (resolve internal dependency), list.',
    ['action'], {
      action: choices(
        'request', 'request_external', 'offer', 'adopt', 'reject_offer', 'resolve_internal', 'list',
      ),
      commandId: 'string', taskId: 'string', originTurnId: 'string', handlerAgentId: 'string',
      targetTaskId: 'string', internalRequestId: 'string', externalRequestId: 'string', requestId: 'string',
      toProjectId: 'string', toPmId: 'string', contractId: 'string', versionConstraint: 'string',
      summary: 'string', offeredRevision: 'number', offeredPayload: 'string', adoptedRevision: 'number',
      boardItemId: 'string', expectedBoardRevision: 'number', reason: 'string',
      stage: choices('adopted', 'rejected', 'cancelled', 'timed_out'), deadlineMs: 'number',
    }),
  tool('agora_ask_parallel',
    'Register a multi-branch parallel WaitGroup with quorum (all / any / count) and deadline.',
    ['taskId', 'originTurnId', 'quorum', 'items'], {
      commandId: 'string', taskId: 'string', originTurnId: 'string', quorum: 'object', deadlineMs: 'number',
      partialPolicy: choices('fail', 'use_partial'), items: 'array',
    }),
  tool('agora_commit',
    'Create a local Git commit for specified files in the current locked task. Preserve pre-existing changes. No push.',
    ['files', 'message'], {
      files: { type: 'array', minItems: 1, items: { type: 'string' } }, message: 'string', commandId: 'string',
    }),
  tool('agora_configure',
    'Chief only in direct user conversation. Inspect workspace directories and wave budget, then preview or apply a team/budget YAML patch. Creates project PMs and their Workers and syncs agora.config.yaml. No wave.',
    ['action'], {
      action: choices('inspect', 'preview', 'apply', 'promote'), agentId: 'string',
      persistRuntimeModel: 'boolean', pinRuntimeModel: 'boolean',
      yaml: {
        type: 'string',
        description: 'YAML or JSON object with projects, chief, and/or runtime.waveBudget. Follow the format from inspect.'
      },
      commandId: 'string',
    }, ['chief']),
  tool('agora_manage_project',
    'Chief-only dynamic project orchestration (create/pause/resume/archive/list projects & audit PM DMs).',
    ['action'], {
      action: choices(
        'create', 'set_model', 'pause', 'resume', 'archive', 'list', 'audit_dm',
      ),
      commandId: 'string', projectId: 'string', name: 'string', rootDir: 'string', pmAgentId: 'string', agentId: 'string',
      engineKind: 'string', model: 'string', effort: choices('none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'),
    }, ['chief']),
  tool('agora_reorg',
    'Chief only. For split, merge, relocate, rescope or archive: preview {plan:{kind,sources,targets,offboarding?}}, then wait for user start. inspect_assets returns verified handover material. submit_allocation {allocation:{onboardingBriefs,knowledgeOps,toolOps,skillOps,contractTransfers,boardCarryovers}} then commit. Use status or cancel with reorgId.',
    ['action'], { action: choices('preview','start','status','inspect_assets','submit_allocation','commit','cancel'),
      reorgId: 'string', plan: 'object', allocation: 'object' }, ['chief']),
  tool('agora_manage_worker',
    'PM-only own-project team & worktree management (create/pause/resume/retire/bump_generation/list workers; create/list/merge/cleanup worktrees).',
    ['action'], {
      action: choices(
        'create', 'pause', 'resume', 'retire', 'bump_generation', 'set_model', 'list', 'create_worktree',
        'list_worktrees', 'merge_worktree', 'cleanup_worktree',
      ),
      commandId: 'string', agentId: 'string', engineKind: 'string', model: 'string',
      effort: choices('none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'), writableRoots: strings(), taskId: 'string',
      worktreeId: 'string', baseRef: 'string', autoCommitMessage: 'string', resolvedFiles: 'object',
      postMergeChecksPassed: 'boolean', force: 'boolean',
    }, ['pm']),
  tool('agora_kb',
    'Role-scoped L1/workspace/L2 Shared Knowledge Base (search/read/list, L1 propose/review, L2 nominate/promote, divergence resolution).',
    ['action'], {
      action: choices(
        'search', 'read', 'list', 'propose_l1', 'review_l1', 'nominate_l2', 'promote_l2',
        'write_workspace', 'deprecate_workspace', 'nominate_workspace', 'review_workspace_promotion',
        'list_promotions', 'list_divergences', 'resolve_divergence',
      ),
      commandId: 'string', query: 'string', scope: 'string', entryId: 'string', proposalId: 'string',
      title: 'string', kind: choices('finding', 'pattern', 'playbook', 'decision', 'concept'),
      body: 'string', tags: strings(), links: strings(), supersedes: strings(), evidence: strings(),
      verdict: 'string', note: 'string', competingIds: strings(),
    }),
  tool('agora_tool',
    'Role-scoped L1/workspace/L2 Shared Tool & Skill Ecosystem (list/inspect/run hot-invoke, L1 register/self_test/review, L2 nominate/promote/revoke_global, skills).',
    ['action'], {
      action: choices(
        'list', 'inspect', 'run', 'register_l1', 'self_test_l1', 'review_l1', 'nominate_l2',
        'list_promotions', 'promote_l2', 'revoke_global', 'skill_register_l1', 'skill_nominate_l2',
        'nominate_workspace', 'review_workspace_promotion', 'revoke_workspace', 'skill_list', 'skill_load',
      ),
      commandId: 'string', name: 'string', version: 'string', scope: 'string', includeUnenabled: 'boolean',
      assetType: choices('tool', 'skill'), input: {}, manifest: 'object', files: 'object', runSelfTest: 'boolean', verdict: 'string',
      note: 'string', proposalId: 'string', reason: 'string', skillMarkdown: 'string',
    }),
];

// Keep infrequent operations discoverable without sending their entire schemas on every turn.
export function sessionCatalog(role: AgentRole, profile: 'normal' | 'idle' | 'review' | 'readonly' | 'formal' | 'task', checks = false) {
  const tools = ROLE_TOOL_CATALOG.filter(t => t.allowedRoles.includes(role));
  const always = new Set(['agora_context', 'agora_handoff']);
  if (checks && (profile === 'task' || profile === 'readonly')) always.add('agora_check');
  if (profile === 'readonly' || profile === 'task') always.add('agora_collaborate');
  if (profile !== 'review') {
    if (role === 'chief') {
      if (profile === 'task') always.add('agora_commit');
      always.add('agora_configure');
      always.add('agora_manage_project');
    } else {
      if (role === 'pm') always.add('agora_manage_worker');
      if (role === 'worker' && profile === 'idle') always.add('agora_tool');
      if (profile !== 'readonly' && profile !== 'formal') always.add('agora_commit');
    }
  }
  const direct = tools.filter(t => always.has(t.name)).map(t => {
    if (t.name !== 'agora_handoff') return t;
    if (role === 'worker') return workerHandoff(profile === 'formal' ? 'formal' : 'task');
    const fields = t.inputSchema.properties as Record<string, Property>;
    const executing = profile === 'task' || profile === 'readonly';
    const keep = profile === 'review' ? ['artifactId', 'verdict', 'note'] :
      ['waveId', 'projectId', 'assignee', 'acceptor', 'title', 'acceptanceCriteria', 'targetDir', 'scopeDir', 'readOnly',
        'reviewerWorkerId', 'requestedWorkerIds', 'workerModels', 'review', 'artifactId', 'verdict', 'note',
        ...(role === 'chief' ? ['itemId'] : []),
        ...(role !== 'chief' || executing ? ['kind', 'versionRef', 'evidence', 'checksPassed'] : [])];
    const action = profile === 'review' ? choices('review_artifact') :
      choices('delegate', 'review_artifact', ...(role === 'chief' ? ['consult'] : []),
        ...(role !== 'chief' || executing ? ['submit_artifact'] : []));
    return tool(t.name, profile === 'review' ? 'Decide the assigned version. Give a specific reason for rework.' :
      'Delegate or review. Set reviewerWorkerId for direct peer review. Use agora_more for presets.',
      ['action'], { action, commandId: 'string', ...Object.fromEntries(keep.map(k => [k, fields[k]!])) }, [role]);
  });
  if (profile === 'review') return direct.map(t => t.name === 'agora_context'
    ? tool('agora_context', 'Read the assigned evidence and criteria before deciding.', ['evidenceRef'], {evidenceRef: 'string'}, [role])
    : t);
  const more = tools.filter(t => !always.has(t.name) || (role !== 'worker' && t.name === 'agora_handoff'))
    .filter(t => !['agora_commit','agora_check'].includes(t.name)).map(t => t.name);
  direct.push(tool('agora_more', 'Pass name to inspect an additional tool. Include arguments to execute it.',
    ['name'], { name: choices(...more), arguments: 'object' }, [role]));
  return direct;
}
