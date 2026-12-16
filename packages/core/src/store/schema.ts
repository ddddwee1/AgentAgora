import type { WorktreeOperationPhase } from './records.js';

// Keep the scheduler query and its partial index identical, including uncertain operations.
export const openWorktreePhases = ['prepared_intent', 'executing', 'verifying', 'unknown'] as const satisfies readonly WorktreeOperationPhase[];
export const openWorktreePredicate = "phase IN ('" + openWorktreePhases.join("','") + "')";

// One definition drives DDL, field projection and the SQLite codecs. Column order
// matches existing files. Only declared columns are visible through the store.
const text = 'TEXT NOT NULL', integer = 'INTEGER NOT NULL';
const optionalText = 'TEXT', optionalInt = 'INTEGER';
const zero = integer + ' DEFAULT 0', one = integer + ' DEFAULT 1';
const emptyList = text + " DEFAULT '[]'";
const timestamps = { created_at: integer, updated_at: integer };
const nativeFields = { connection_instance_id: text, connection_generation: integer, turn_id: text, native_request_id_json: text };

function table(key: string, fields: Record<string, string>, constraint = '') {
  const columns = Object.entries(fields).map(([name, type]) => ({
    name, type, json: name.endsWith('_json'),
    field: name.replace(/_json$/, '').replace(/_(\w)/g, (_, c: string) => c.toUpperCase()),
  }));
  const parts = columns.map(c => c.name + ' ' + c.type);
  if (key) parts.push('PRIMARY KEY (workspace_id, ' + key + ')');
  if (constraint) parts.push(constraint);
  return { key, columns, ddl: parts.join(', ') };
}

export const schema = {
  meta: table('', {
    workspace_id: 'TEXT PRIMARY KEY', daemon_epoch: zero,
  }),
  session_generations: table('host_session_id', {
    workspace_id: text, host_session_id: text, next_generation: integer,
  }),
  principals: table('agent_id', {
    workspace_id: text, agent_id: text, role: text, project_id: optionalText, generation: integer,
    allowed_scopes_json: text, file_scope_json: text, active: one,
    tenure: text + " DEFAULT 'persistent'", owner_wave_id: optionalText, project_epoch: one,
  }),
  waves: table('wave_id', {
    wave_id: text, workspace_id: text, goal: text, status: text, budget_json: text, active_duration_ms: zero,
    active_interval_started_at: optionalInt, total_turns_used: zero, cancelled_by_user: zero, ...timestamps,
  }),
  tasks: table('task_id', {
    task_id: text, wave_id: text, workspace_id: text, project_id: text, project_epoch: one, title: text, required: one,
    assignee: text, acceptor: text, acceptance_criteria: text, status: text, pre_pause_status: optionalText,
    paused_at: optionalInt, revision: one, target_dir: optionalText, ...timestamps,
    read_only: zero, delivery: optionalText, helper_json: optionalText,
  }),
  task_contract_adoptions: table('task_id, contract_id', {
    workspace_id: text, task_id: text, contract_id: text, offered_revision: optionalInt,
    adopted_contract_revision: optionalInt, updated_at: integer,
  }),
  wait_groups: table('wait_group_id', {
    wait_group_id: text, workspace_id: text, task_id: text, task_revision: integer, origin_turn_id: text,
    origin_turn_ended: zero, quorum_mode: text, quorum_threshold: integer, deadline_at: optionalInt,
    paused_remaining_ms: optionalInt, partial_policy: "TEXT NOT NULL DEFAULT 'fail'", status: text,
    unreachable_reason: optionalText, ...timestamps,
  }),
  dependencies: table('request_id', {
    request_id: text, wait_group_id: text, workspace_id: text, requester_task_id: text,
    requester_agent_id: text, handler_agent_id: text, target_task_id: optionalText,
    external_request_id: optionalText, contract_id: optionalText, version_constraint: optionalText,
    offered_revision: optionalInt, adopted_contract_revision: optionalInt, summary: optionalText, stage: text,
    deadline_at: optionalInt, ...timestamps,
  }),
  external_dependencies: table('external_request_id', {
    external_request_id: text, workspace_id: text, internal_request_id: optionalText, from_project_id: text,
    to_project_id: text, from_pm_id: text, to_pm_id: text, contract_id: text, version_constraint: optionalText,
    summary: text, offered_revision: optionalInt, offered_payload: optionalText,
    rejected_revisions_json: emptyList, stage: text, deadline_at: optionalInt, ...timestamps,
  }),
  resume_intents: table('intent_id', {
    intent_id: text, workspace_id: text, task_id: text, wait_group_id: text, task_revision: integer,
    status: text, lease_owner: optionalText, ...timestamps,
  }, 'UNIQUE (workspace_id, task_id, wait_group_id)'),
  attempts: table('attempt_id', {
    attempt_id: text, workspace_id: text, task_id: text, task_revision: integer, executor_agent_id: text,
    turn_id: text, status: text, retry_reason: optionalText, started_at: integer, ended_at: optionalInt,
  }),
  turns: table('turn_id', {
    turn_id: text, workspace_id: text, host_session_id: text, connection_instance_id: text,
    connection_generation: integer, native_session_id: text, native_turn_or_rpc_id_json: optionalText,
    terminal_status: text, usage_json: optionalText, started_at: integer, ended_at: optionalInt,
  }),
  artifacts: table('artifact_id', {
    artifact_id: text, workspace_id: text, task_id: text, attempt_id: text, kind: text, version_ref: text,
    evidence: optionalText, checks_passed: optionalInt, verdict: text, verdict_by: optionalText,
    verdict_note: optionalText, created_at: integer,
  }),
  execution_intents: table('intent_id', {
    intent_id: text, workspace_id: text, task_id: text, attempt_id: text, target_dir: optionalText,
    write_generation: integer, pid: optionalInt, host_session_id: optionalText,
    connection_instance_id: optionalText, connection_generation: optionalInt, native_session_id: optionalText,
    status: text, stop_evidence: "TEXT NOT NULL DEFAULT 'unknown'", workspace_digest_before: optionalText,
    ...timestamps,
  }),
  directory_write_generations: table('target_dir', {
    workspace_id: text, target_dir: text, last_generation: zero,
  }),
  directory_locks: table('target_dir', {
    workspace_id: text, target_dir: text, write_generation: integer, intent_id: text, attempt_id: text,
    task_id: text, holder_agent_id: text, status: text, acquired_at: integer, updated_at: integer,
  }),
  approvals: table('approval_id', {
    approval_id: text, workspace_id: text, target_kind: text, attempt_id: optionalText,
    host_session_id: optionalText, connection_instance_id: optionalText, connection_generation: optionalInt,
    turn_id: optionalText, native_request_id_json: optionalText, asset_ref_json: optionalText, summary: text,
    options_json: text, decision_state: text, decision_json: optionalText, decided_by: optionalText,
    delivery_state: text, expires_at: optionalInt, ...timestamps,
  }),
  user_inputs: table('input_id', {
    input_id: text, workspace_id: text, wave_id: optionalText, task_id: text, attempt_id: text,
    host_session_id: text, ...nativeFields, is_blocking: integer, questions_json: text, status: text,
    answers_json: optionalText, answered_by: optionalText, consumed: zero, delivered_attempt_id: optionalText,
    expires_at: optionalInt, ...timestamps,
  }),
  contract_owners: table('contract_id', {
    workspace_id: text, contract_id: text, owner_project_id: optionalText, owner_epoch: optionalInt, transferred_at: integer, reorg_id: text,
  }),
  org_reorgs: table('reorg_id', {
    workspace_id: text, reorg_id: text, phase: text, record_json: text, ...timestamps,
  }),
  workspace_tool_assets: table('asset_type, name, version', {
    workspace_id: text, asset_type: text, name: text, version: text, status: text, record_json: text, ...timestamps,
  }),
  contracts: table('contract_id, revision', {
    workspace_id: text, contract_id: text, revision: integer, publisher_project_id: text,
    published_by_agent_id: text, schema_payload: text, changelog: "TEXT NOT NULL DEFAULT ''",
    created_at: integer,
  }),
  channel_messages: table('message_id', {
    message_id: text, workspace_id: text, scope_id: text, from_actor: text, to_actor: optionalText, body: text,
    metadata_json: text, workspace_seq: integer, created_at: integer,
  }),
  board_items: table('scope_id, item_id', {
    workspace_id: text, scope_id: text, item_id: text, content_json: text, revision: integer, updated_by: text,
    updated_at: integer,
  }),
  idempotency_keys: table('actor_key, command_id', {
    workspace_id: text, actor_key: text, command_id: text, command_type: text, payload_hash: text,
    response_json: text, created_at: integer,
  }),
  events: table('', {
    workspace_seq: 'INTEGER PRIMARY KEY AUTOINCREMENT', daemon_epoch: integer, workspace_id: text,
    event_type: text, payload_json: text, created_at: integer,
  }),
  projects: table('project_id', {
    workspace_id: text, project_id: text, name: text, root_dir: text, pm_agent_id: text, status: text,
    epoch: one, epoch_started_seq: zero, focus_paths_json: emptyList, lineage_json: optionalText,
    ...timestamps,
  }),
  kb_promotions: table('proposal_id', {
    proposal_id: text, workspace_id: text, entry_id: text, source_scope: text, target_scope: text,
    snapshot_hash: text, nominated_by: text, markdown_content: text, status: text, approval_id: optionalText,
    reviewed_by: optionalText, review_note: optionalText, ...timestamps,
  }),
  workspace_settings: table('key', {
    workspace_id: text, key: text, value: text,
  }),
  agent_runtime_bindings: table('agent_id', {
    workspace_id: text, agent_id: text, binding_json: text, updated_at: integer,
  }),
  session_checkpoints: table('host_session_id', {
    workspace_id: text, host_session_id: text, agent_id: text, engine_kind: text, native_session_id: text,
    principal_generation: integer, last_task_id: optionalText, cwd: optionalText, updated_at: integer,
  }),
  l1_tool_candidates: table('project_id, tool_name, version', {
    candidate_id: text, workspace_id: text, project_id: text, tool_name: text, version: text,
    snapshot_hash: text, snapshot_dir: text, manifest_json: text, status: text,
    self_test_report_json: optionalText, author: text, reviewed_by: optionalText, review_note: optionalText,
    ...timestamps,
  }),
  tool_promotions: table('proposal_id', {
    proposal_id: text, workspace_id: text, asset_type: text, asset_id: text, tool_name: text, version: text,
    source_scope: text, target_scope: text, snapshot_hash: text, snapshot_dir: text,
    manifest_json: optionalText, self_test_report_json: optionalText, nominated_by: text, status: text,
    approval_id: optionalText, reviewed_by: optionalText, review_note: optionalText, ...timestamps,
  }),
  worktrees: table('worktree_id', {
    worktree_id: text, workspace_id: text, project_id: text, task_id: text, agent_id: text, repo_root: text,
    worktree_path: text, branch_name: text, base_commit_sha: text, head_commit_sha: optionalText,
    merged_into_commit_sha: optionalText, conflicted_files_json: emptyList, status: text, ...timestamps,
  }),
  worktree_operation_intents: table('intent_id', {
    intent_id: text, workspace_id: text, operation_type: text, worktree_id: text, task_id: text,
    project_id: text, target_dir: text, write_generation: integer, holder_agent_id: text,
    original_branch: optionalText, original_head_sha: optionalText, approved_sha: optionalText,
    target_version: optionalText, phase: text, outcome_note: optionalText,
    actor_key: optionalText, command_id: optionalText,
    source_target_dir: optionalText, source_write_generation: optionalInt,
    command_type: optionalText, payload_hash: optionalText, post_merge_checks_passed: optionalInt,
    deps_receipt: optionalText, process_pid: optionalInt, process_stopped: one,
    ...timestamps,
  }),
  inbox_deliveries: table('message_id, recipient_agent_id', {
    message_id: text, workspace_id: text, recipient_agent_id: text, generation: integer,
    scope: text, body: text, status: text, turn_lease: optionalText, lease_attempt_id: optionalText,
    outcome_note: optionalText, ...timestamps,
  }),
};

export type Table = keyof typeof schema;

export const ddl = Object.entries(schema).map(([name, { ddl }]) =>
  `CREATE TABLE IF NOT EXISTS ${name} (${ddl});`).join('\n');

export const indexes = `
  CREATE INDEX IF NOT EXISTS idx_events_ws_seq ON events(workspace_id, workspace_seq);
  CREATE INDEX IF NOT EXISTS idx_tasks_wave ON tasks(workspace_id, wave_id);
  CREATE INDEX IF NOT EXISTS idx_artifacts_review ON artifacts(workspace_id, task_id, verdict, created_at);
  CREATE INDEX IF NOT EXISTS idx_attempts_task_status ON attempts(workspace_id, task_id, status);
  CREATE INDEX IF NOT EXISTS idx_intents_task_status ON execution_intents(workspace_id, task_id, status);
  CREATE INDEX IF NOT EXISTS idx_wait_groups_task ON wait_groups(workspace_id, task_id, status);
  CREATE INDEX IF NOT EXISTS idx_resume_status_task ON resume_intents(workspace_id, status, task_id, task_revision);
  CREATE INDEX IF NOT EXISTS idx_deps_wg ON dependencies(workspace_id, wait_group_id);
  CREATE INDEX IF NOT EXISTS idx_wt_ops_open ON worktree_operation_intents(workspace_id, created_at) WHERE ${openWorktreePredicate};
  CREATE INDEX IF NOT EXISTS idx_worktrees_task ON worktrees(workspace_id, task_id, status);
  CREATE INDEX IF NOT EXISTS idx_wt_op_intents_wt ON worktree_operation_intents(workspace_id, worktree_id, phase);
  CREATE INDEX IF NOT EXISTS idx_wt_op_intents_idem ON worktree_operation_intents(workspace_id, actor_key, command_id, phase);
  CREATE INDEX IF NOT EXISTS idx_inbox_recipient_status ON inbox_deliveries(workspace_id, recipient_agent_id, status);
  CREATE INDEX IF NOT EXISTS idx_inbox_turn_lease ON inbox_deliveries(workspace_id, turn_lease);
`;
