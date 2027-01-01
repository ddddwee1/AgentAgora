// One definition drives DDL, field projection and the SQLite codecs. Column order
// matches existing files. Only declared columns are visible through the store.
const text = 'TEXT NOT NULL', integer = 'INTEGER NOT NULL';
const optionalText = 'TEXT', optionalInt = 'INTEGER';
const zero = integer + ' DEFAULT 0', one = integer + ' DEFAULT 1';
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
  resolution_due: table('task_id, due_at', {workspace_id:text,task_id:text,due_at:integer}),
  resolution_events: table('seq', {
    workspace_id:text,seq:integer,source_ref:text,source_task:text,target_task:optionalText,
    slot:text,payload_json:text,created_at:integer,
  }),
  meta: table('', {
    workspace_id: 'TEXT PRIMARY KEY', daemon_epoch: zero,
  }),
  session_generations: table('host_session_id', {
    workspace_id: text, host_session_id: text, next_generation: integer,
  }),
  principals: table('agent_id', {
    workspace_id: text, agent_id: text, role: text, project_id: optionalText, generation: integer,
    allowed_scopes_json: text, file_scope_json: text, active: one,
  }),
  waves: table('wave_id', {
    wave_id: text, workspace_id: text, goal: text, status: text, active_duration_ms: zero,
    active_interval_started_at: optionalInt, total_turns_used: zero, cancelled_by_user: zero, ...timestamps,
  }),
  tasks: table('task_id', {
    task_id: text, wave_id: text, workspace_id: text, project_id: text, title: text, required: one,
    assignee: text, acceptance_criteria: text, status: text, pre_pause_status: optionalText,
    paused_at: optionalInt, revision: one, target_dir: optionalText, ...timestamps,
    repo_write: one, helper_json: optionalText,
  }),
  wait_groups: table('wait_group_id', {
    wait_group_id: text, workspace_id: text, task_id: text, task_revision: integer, origin_turn_id: text,
    origin_turn_ended: zero, quorum_mode: text, quorum_threshold: integer, status: text,
    unreachable_reason: optionalText, ...timestamps,
  }),
  dependencies: table('request_id', {
    request_id: text, wait_group_id: text, workspace_id: text, requester_task_id: text,
    requester_agent_id: text, handler_agent_id: text, target_task_id: optionalText,
    summary: optionalText, stage: text,
    ...timestamps,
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
    evidence: optionalText, verdict: text, created_at: integer,
  }),
  execution_intents: table('intent_id', {
    intent_id: text, workspace_id: text, task_id: text, attempt_id: text, target_dir: optionalText,
    write_generation: integer, host_session_id: optionalText,
    connection_instance_id: optionalText, connection_generation: optionalInt, native_session_id: optionalText,
    status: text, stop_evidence: "TEXT NOT NULL DEFAULT 'unknown'",
    ...timestamps,
  }),
  directory_write_generations: table('target_dir', {
    workspace_id: text, target_dir: text, last_generation: zero,
  }),
  directory_locks: table('target_dir, write_generation', {
    workspace_id: text, target_dir: text, write_generation: integer, intent_id: text, attempt_id: text,
    task_id: text, holder_agent_id: text, status: text, acquired_at: integer, updated_at: integer,
  }),
  user_inputs: table('input_id', {
    input_id: text, workspace_id: text, wave_id: optionalText, task_id: text, attempt_id: text,
    host_session_id: text, ...nativeFields, is_blocking: integer, questions_json: text, status: text,
    answers_json: optionalText, answered_by: optionalText, consumed: zero, delivered_attempt_id: optionalText,
    expires_at: optionalInt, ...timestamps,
  }),
  channel_messages: table('message_id', {
    message_id: text, workspace_id: text, scope_id: text, from_actor: text, to_actor: optionalText, body: text,
    metadata_json: text, workspace_seq: integer, created_at: integer,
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
    workspace_id: text, project_id: text, name: text, root_dir: text, epoch: one, ...timestamps,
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
  // The whole text of a report longer than the preview its artifact keeps.
  reports: table('artifact_id', {
    workspace_id: text, artifact_id: text, text: text, created_at: integer,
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

/**
 * Releases of one session boundary share a file. A later one may add tables, which `ddl` creates, and columns, added
 * here. A column that cannot be empty and has no default needs a new boundary instead.
 */
export function addMissingColumns(db: { exec(sql: string): void; prepare(sql: string): { all(): unknown[] } }) {
  for (const [name, { columns }] of Object.entries(schema)) {
    const present = new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row => (row as { name: string }).name));
    for (const { name: column, type } of columns) {
      if (present.has(column)) continue;
      if (/NOT NULL/.test(type) && !/DEFAULT/.test(type))
        throw new Error(`表 ${name} 缺少不能为空的列 ${column}，这一版需要声明新的会话归档界限`);
      db.exec(`ALTER TABLE ${name} ADD COLUMN ${column} ${type}`);
    }
  }
}

export const indexes = `
  CREATE INDEX IF NOT EXISTS idx_resolution_due ON resolution_due(workspace_id,due_at);
  CREATE INDEX IF NOT EXISTS idx_resolution_source ON resolution_events(workspace_id,source_ref,slot,seq);
  CREATE INDEX IF NOT EXISTS idx_resolution_target ON resolution_events(workspace_id,target_task,seq);
  CREATE INDEX IF NOT EXISTS idx_resolution_task ON resolution_events(workspace_id,source_task,seq);
  CREATE INDEX IF NOT EXISTS idx_events_task_page ON events(workspace_id,json_extract(payload_json,'$.taskId'),workspace_seq);
  CREATE INDEX IF NOT EXISTS idx_events_ws_seq ON events(workspace_id, workspace_seq);
  CREATE INDEX IF NOT EXISTS idx_tasks_wave ON tasks(workspace_id, wave_id);
  CREATE INDEX IF NOT EXISTS idx_artifacts_review ON artifacts(workspace_id, task_id, verdict, created_at);
  CREATE INDEX IF NOT EXISTS idx_attempts_task_status ON attempts(workspace_id, task_id, status);
  CREATE INDEX IF NOT EXISTS idx_intents_task_status ON execution_intents(workspace_id, task_id, status);
  CREATE INDEX IF NOT EXISTS idx_wait_groups_task ON wait_groups(workspace_id, task_id, status);
  CREATE INDEX IF NOT EXISTS idx_resume_status_task ON resume_intents(workspace_id, status, task_id, task_revision);
  CREATE INDEX IF NOT EXISTS idx_deps_requester ON dependencies(workspace_id, requester_task_id, stage, target_task_id);
  CREATE INDEX IF NOT EXISTS idx_deps_target ON dependencies(workspace_id, target_task_id);
  CREATE INDEX IF NOT EXISTS idx_artifacts_latest ON artifacts(workspace_id, task_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_deps_wg ON dependencies(workspace_id, wait_group_id);
  CREATE INDEX IF NOT EXISTS idx_inbox_recipient_status ON inbox_deliveries(workspace_id, recipient_agent_id, status);
  CREATE INDEX IF NOT EXISTS idx_inbox_attempt ON inbox_deliveries(workspace_id, lease_attempt_id);
  CREATE INDEX IF NOT EXISTS idx_inbox_turn_lease ON inbox_deliveries(workspace_id, turn_lease);
`;
