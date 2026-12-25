// Only render a complete snapshot or a patch based on the current revision.
// A new full snapshot resets the receiver after reconnect or a view switch.
export function stateReceiver() {
  let pending;
  let current;
  return frame => {
    if (frame.part) {
      const { id, index, total, data } = frame.part;
      if (index === 0 && Number.isInteger(total) && total > 0 && total <= 512) {
        pending = { id, total, next: 0, chunks: [] };
      }
      if (!pending || id !== pending.id || total !== pending.total || index !== pending.next ||
          typeof data !== 'string' || data.length > 262144) throw new Error('分片不同步');
      const bytes = Uint8Array.from(atob(data), b => b.charCodeAt(0));
      pending.chunks.push(bytes);
      if (++pending.next < total) return;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      frame = JSON.parse(pending.chunks.map(part => decoder.decode(part, { stream: true })).join('') + decoder.decode());
    }
    pending = undefined;
    if (frame.changes) {
      if (!current || current.revision !== frame.base || frame.revision !== frame.base + 1)
        throw new Error('需要重新同步');
      const { taskRows, ...changes } = frame.changes;
      // Single rows: those that changed, those that left, and the order of all of them.
      let tasks = current.tasks;
      if (taskRows) {
        const byId = new Map((current.tasks ?? []).map(task => [task.taskId, task]));
        for (const id of taskRows.remove ?? []) byId.delete(id);
        for (const [id, row] of Object.entries(taskRows.set ?? {})) byId.set(id, row);
        tasks = (taskRows.order ?? []).map(id => byId.get(id));
        if (tasks.some(task => !task)) throw new Error('需要重新同步');
      }
      current = { ...current, ...changes, ...(taskRows && { tasks }), revision: frame.revision };
    } else current = frame;
    return current;
  };
}
