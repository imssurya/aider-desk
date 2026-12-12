import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserWindow } from 'electron';
import { MessageRemovedData } from '@common/types';

import { EventManager } from '../event-manager';

import type { WindowManager } from '@/window-manager';

vi.mock('@/logger');

describe('EventManager - sendTaskMessageRemoved', () => {
  let eventManager: EventManager;
  let mockMainWindow: Partial<BrowserWindow>;
  let mockWindowManager: WindowManager;
  let mockWebContents: {
    send: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
    isCrashed: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockWebContents = {
      send: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isCrashed: vi.fn(() => false),
    };

    mockMainWindow = {
      webContents: mockWebContents as any,
      isDestroyed: vi.fn(() => false),
    };

    // Create a mock WindowManager
    mockWindowManager = {
      getAllWindows: vi.fn(() => [mockMainWindow as BrowserWindow]),
      getMainWindow: vi.fn(() => mockMainWindow as BrowserWindow),
      addWindow: vi.fn(),
      removeWindow: vi.fn(),
      isMainWindow: vi.fn(() => true),
      getWindowCount: vi.fn(() => 1),
    } as any;

    eventManager = new EventManager(mockWindowManager);
  });

  it('should send message-removed event to main window', () => {
    const baseDir = '/test/project';
    const taskId = 'task-123';
    const messageIds = ['msg-456'];

    eventManager.sendTaskMessageRemoved(baseDir, taskId, messageIds);

    expect(mockWebContents.send).toHaveBeenCalledWith('message-removed', {
      baseDir,
      taskId,
      messageIds,
    } as MessageRemovedData);
  });

  it('should not send to destroyed window', () => {
    mockMainWindow.isDestroyed = vi.fn(() => true);

    eventManager.sendTaskMessageRemoved('/test/project', 'task-123', ['msg-456']);

    expect(mockWebContents.send).not.toHaveBeenCalled();
  });

  it('should handle no windows', () => {
    const emptyWindowManager = {
      getAllWindows: vi.fn(() => []),
      getMainWindow: vi.fn(() => null),
      addWindow: vi.fn(),
      removeWindow: vi.fn(),
      isMainWindow: vi.fn(() => false),
      getWindowCount: vi.fn(() => 0),
    } as any;

    const noWindowEventManager = new EventManager(emptyWindowManager);

    noWindowEventManager.sendTaskMessageRemoved('/test/project', 'task-123', ['msg-456']);

    // Should not throw
    expect(true).toBe(true);
  });
});

describe('EventManager log identity', () => {
  it.each([undefined, 'persisted-log'])('generates a backend ID only when missing (%s)', (id) => {
    const send = vi.fn();
    const windowManager = {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, isCrashed: () => false, send } }],
    } as unknown as WindowManager;
    const manager = new EventManager(windowManager);
    const input = { id, baseDir: '/project', taskId: 'task', level: 'info' as const, message: 'Log' };
    manager.sendLog(input);
    expect(send).toHaveBeenCalledWith('log', { ...input, id: id ?? expect.any(String) });
  });
});

describe('EventManager scoped connector subscriptions', () => {
  const createSocket = (id = 'socket-1') => ({
    id,
    emit: vi.fn(),
  });

  it('only delivers subscribed eventTypes and respects per-event task/baseDir/taskDir scopes', () => {
    const manager = new EventManager();
    const socket = createSocket();

    manager.subscribe(socket as any, {
      eventTypes: ['settings-updated', 'task-updated', 'response-chunk', 'updated-files-updated'],
      eventScopes: {
        'settings-updated': { all: true },
        'task-updated': { baseDirs: ['/proj-a'] },
        'response-chunk': { tasks: [{ baseDir: '/proj-a', taskId: 'task-1' }] },
        'updated-files-updated': { taskDirs: [{ baseDir: '/proj-a', taskDir: '/proj-a/wt-1' }] },
      },
    });

    // Unsubscribed eventType (system-log) is dropped
    manager.sendSystemLog({ entry: { timestamp: '2026-01-01', level: 'info', message: 'hello' } });
    expect(socket.emit).not.toHaveBeenCalled();

    // Global event with all: true is delivered
    manager.sendSettingsUpdated({ language: 'en' } as any);
    expect(socket.emit).toHaveBeenCalledTimes(1);

    // Project-scoped event: matching project delivered, other project skipped
    manager.sendTaskUpdated({ id: 'task-1', baseDir: '/proj-b', name: 'Other', aiderTotalCost: 0, agentTotalCost: 0, mainModel: 'm' });
    expect(socket.emit).toHaveBeenCalledTimes(1);
    manager.sendTaskUpdated({ id: 'task-1', baseDir: '/proj-a', name: 'Mine', aiderTotalCost: 0, agentTotalCost: 0, mainModel: 'm' });
    expect(socket.emit).toHaveBeenCalledTimes(2);

    // Task-scoped event: other task skipped, matching task delivered
    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-a', taskId: 'task-2', chunk: 'ignored' });
    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-b', taskId: 'task-1', chunk: 'ignored' });
    expect(socket.emit).toHaveBeenCalledTimes(2);
    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-a', taskId: 'task-1', chunk: 'hello' });
    expect(socket.emit).toHaveBeenCalledTimes(3);

    // taskDir-scoped event: other worktree skipped, matching worktree delivered
    manager.sendUpdatedFilesUpdated('/proj-a', 'task-2', '/proj-a/wt-2', []);
    expect(socket.emit).toHaveBeenCalledTimes(3);
    manager.sendUpdatedFilesUpdated('/proj-a', 'task-1', '/proj-a/wt-1', []);
    expect(socket.emit).toHaveBeenCalledTimes(4);
  });

  it('preserves legacy subscriptions without eventScopes', () => {
    const manager = new EventManager();
    const socket = createSocket('legacy-socket');

    manager.subscribe(socket as any, {
      eventTypes: ['response-chunk'],
      baseDirs: ['/proj-a'],
    });

    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-b', taskId: 'task-1', chunk: 'skip' });
    expect(socket.emit).not.toHaveBeenCalled();

    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-a', taskId: 'task-99', chunk: 'deliver' });
    expect(socket.emit).toHaveBeenCalledTimes(1);
  });

  it('intersects legacy baseDirs and eventScopes when both are provided', () => {
    const manager = new EventManager();
    const socket = createSocket('combined-socket');

    manager.subscribe(socket as any, {
      eventTypes: ['response-chunk'],
      baseDirs: ['/proj-a'],
      eventScopes: {
        'response-chunk': {
          tasks: [
            { baseDir: '/proj-a', taskId: 'task-1' },
            { baseDir: '/proj-b', taskId: 'task-1' },
          ],
        },
      },
    });

    // Blocked by connector-level baseDirs even though task scope includes /proj-b
    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-b', taskId: 'task-1', chunk: 'skip-dir' });
    // Blocked by eventScopes even though connector-level baseDirs includes /proj-a
    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-a', taskId: 'task-2', chunk: 'skip-task' });
    expect(socket.emit).not.toHaveBeenCalled();

    // Matches both baseDirs and eventScopes
    manager.sendResponseChunk({ messageId: 'm1', baseDir: '/proj-a', taskId: 'task-1', chunk: 'deliver' });
    expect(socket.emit).toHaveBeenCalledTimes(1);
  });
});
