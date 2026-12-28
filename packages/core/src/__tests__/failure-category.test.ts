// The word that the timeline has for a failed command. It is taken from the diagnostics and never quotes them.
import { expect, it } from 'vitest';
import { failureCategory } from '../runtime/progress.js';

it('names what a Linux sandbox did to a command as it does on macOS', () => {
  const started = (text: string) => failureCategory(text, 1);
  expect(started('Exit code 71\nsandbox-exec: sandbox_apply: Operation not permitted')).toBe('系统沙箱启动失败');
  expect(started('Exit code 1\nbwrap: No permissions to create new namespace, likely because the kernel does not allow it')).toBe('系统沙箱启动失败');
  // As coreutils, Python and Codex report a path that the sandbox keeps from the command.
  for (const text of ["cat: private: Operation not permitted", "cat: private: Permission denied",
    "Command exited with code 1.\n\nCommand output:\ntouch: cannot touch 'private': Read-only file system\r\n",
    "Traceback (most recent call last):\nOSError: [Errno 30] Read-only file system: 'private'", 'Command denied by sandbox'])
    expect(started(text), text).toBe('权限受限');
  // Words inside a line say nothing about why the command failed.
  expect(started('tests/bwrap: starts\nnotes on a read-only file system, which ends here')).toBe('命令非零退出');
});
