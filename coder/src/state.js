// Small shared writers for tasks, steps and the change log. Kept separate so the runner and the
// task/MCP layer can both use them without importing each other.
import { q } from './db.js';
import { bus } from './bus.js';

export const nowIso = () => new Date().toISOString();

export function addStep(taskId, kind, text, t = nowIso()) {
  q.insertStep.run(taskId, t, kind, String(text ?? '').slice(0, 20_000));
  bus.emit('change');
}

export function recordChange(taskId, what, oldValue = null, newValue = null) {
  q.addChange.run(taskId, Date.now(), what, oldValue == null ? null : String(oldValue), newValue == null ? null : String(newValue));
  bus.emit('change');
}

// Merge a partial update into a task row, recording status and PR transitions.
export function patchTask(id, fields = {}) {
  const old = q.task.get(id);
  if (!old) return null;
  const next = {
    status: fields.status ?? old.status,
    machine_id: fields.machine_id !== undefined ? fields.machine_id : old.machine_id,
    model: fields.model !== undefined ? fields.model : old.model,
    run_id: fields.run_id !== undefined ? fields.run_id : old.run_id,
    branch: fields.branch !== undefined ? fields.branch : old.branch,
    pr_url: fields.pr_url !== undefined ? fields.pr_url : old.pr_url,
    reason: fields.reason !== undefined ? fields.reason : old.reason,
    started_at: fields.started_at !== undefined ? fields.started_at : old.started_at,
    finished_at: fields.finished_at !== undefined ? fields.finished_at : old.finished_at,
  };
  q.updateTask.run(next.status, next.machine_id, next.model, next.run_id, next.branch, next.pr_url, next.reason,
    next.started_at, next.finished_at, id);
  if (old.status !== next.status) recordChange(id, 'status', old.status, next.status);
  if (old.pr_url !== next.pr_url && next.pr_url) recordChange(id, 'pr', old.pr_url, next.pr_url);
  bus.emit('change');
  return q.task.get(id);
}
