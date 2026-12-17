import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validName } from '@agora/core';

// Local operator only. No daemon method, caller-supplied identity, remote verb,
// arbitrary scope path, file writes, or Git operations. Pin the lookup and body
// to a single read transaction even while a team is editing the board.
export function boardOutput(home: string, args: string[], flags: Record<string, string | boolean>) {
  const [, action, itemId] = args;
  const {workspace, project, task, scope, revision} = flags;
  if (typeof workspace !== 'string' || Object.keys(flags).some(k => !['workspace','project','task','scope','revision'].includes(k)))
    throw new Error('请在本机指定 --workspace <工作区>，不支持远端导出');
  if ([project, task, scope].filter(v => v !== undefined).length !== 1 ||
      (scope !== undefined && scope !== 'council') || project === true || task === true)
    throw new Error('请明确指定一个看板范围 --task <任务>、--project <项目> 或 --scope council');
  const list = action === 'list';
  if (list ? args.length !== 2 || revision !== undefined :
    action !== 'export' || args.length !== 3 || !itemId || typeof revision !== 'string' || !/^[1-9]\d*$/.test(revision))
    throw new Error('请使用 board list 或 board export <条目> --revision <已核对的修订号>');

  const file = join(home, 'workspaces', validName(workspace, 'workspace ID'), 'state.sqlite');
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('BEGIN');
    let key = 'council';
    if (typeof task === 'string') {
      const row = db.prepare(`SELECT t.wave_id, p.root_dir FROM tasks t JOIN projects p
        ON t.workspace_id=p.workspace_id AND t.project_id=p.project_id AND t.project_epoch=p.epoch
        WHERE t.workspace_id=? AND t.task_id=?`).get(workspace, task);
      if (!row) throw new Error('任务或原项目不存在，请核对工作区和任务');
      key = 'wave:' + row.wave_id + ':' + row.root_dir;
    } else if (typeof project === 'string') {
      if (!db.prepare('SELECT 1 FROM projects WHERE workspace_id=? AND project_id=?').get(workspace, project))
        throw new Error('该工作区没有此项目');
      key = 'project:' + project;
    }
    const where = 'FROM board_items WHERE workspace_id=? AND scope_id=?';
    if (list) return JSON.stringify(db.prepare('SELECT item_id AS itemId, revision ' + where +
      ' ORDER BY item_id').all(workspace, key), null, 2) + '\n';
    const row = db.prepare('SELECT revision, content_json ' + where + ' AND item_id=?').get(workspace, key, itemId!);
    if (!row) throw new Error('在指定看板中找不到此条目');
    if (String(row.revision) !== revision) throw new Error('内容已变更，当前为第 ' + row.revision + ' 版，请重新审阅');
    const body = JSON.parse(String(row.content_json))?.text;
    if (typeof body !== 'string' || !body.trim() || body.includes('\0') || Buffer.byteLength(body) > 128 * 1024)
      throw new Error('只支持导出 128 KiB 以内的非空 text 正文');
    return body;
  } finally { db.close(); }
}
