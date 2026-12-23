import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileExists } from '@common/utils';

import { Project } from '../project';

import logger from '@/logger';
import { INTERNAL_TASK_ID } from '@/task';

vi.mock('@/logger', () => ({ default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() } }));
vi.mock('@/project/migrations', () => ({ migrateSessionsToTasks: vi.fn() }));
vi.mock('@/file-watcher-manager', () => ({
  FileWatcherManager: vi.fn(function () {
    return { dispose: vi.fn(async () => undefined) };
  }),
}));

type ProjectDependencies = ConstructorParameters<typeof Project> extends [string, ...infer Rest] ? Rest : never;

const makeDir = (...segments: string[]) => fs.mkdir(path.join(...segments), { recursive: true });

vi.mock('@/custom-commands', () => ({
  CustomCommandManager: vi.fn(function (project: Project) {
    return { start: vi.fn(() => makeDir(project.baseDir, '.aider-desk', 'commands')), dispose: vi.fn() };
  }),
}));
vi.mock('@/task', () => ({
  INTERNAL_TASK_ID: 'internal',
  Task: vi.fn(function (project: Project, taskId: string) {
    return {
      taskId,
      task: { id: taskId },
      durabilityManager: { clear: vi.fn() },
      waitForTaskDataLoad: vi.fn(async () => undefined),
      resetContext: vi.fn(() => makeDir(project.baseDir, '.aider-desk', 'tasks', taskId)),
      close: vi.fn(async () => undefined),
    };
  }),
}));

describe('Project with a missing folder', () => {
  let root: string;
  let baseDir: string;
  const cleanupAgentExecutions = vi.fn(() => 0);
  const sendProjectStarted = vi.fn();

  const createProject = () => {
    const dependencies = {
      store: {},
      mcpManager: {},
      mcpConfigManager: { initializeForProject: vi.fn(async () => undefined), removeProject: vi.fn() },
      telemetryManager: {},
      dataManager: { cleanupAgentExecutions },
      eventManager: { sendProjectStarted, sendInputHistoryUpdated: vi.fn() },
      modelManager: {},
      gitManager: { close: vi.fn(async () => undefined) },
      agentProfileManager: { initializeForProject: vi.fn((dir: string) => makeDir(dir, '.aider-desk', 'agents')), removeProject: vi.fn() },
      memoryManager: {},
      promptsManager: { watchProject: vi.fn((dir: string) => makeDir(dir, '.aider-desk', 'prompts')), unwatchProject: vi.fn(async () => undefined) },
      extensionManager: {
        dispatchEvent: vi.fn(async () => ({})),
        reloadProjectExtensions: vi.fn((project: Project) => makeDir(project.baseDir, '.aider-desk', 'extensions')),
        stopProjectWatcher: vi.fn(async () => undefined),
      },
      pythonInstaller: {},
    };
    return new Project(baseDir, ...(Object.values(dependencies) as unknown as ProjectDependencies));
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'aider-desk-missing-'));
    baseDir = path.join(root, 'project');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does not recreate the folder when the project is only opened', async () => {
    const project = createProject();

    await expect(project.getTasks()).rejects.toThrow(baseDir);

    expect(await fileExists(baseDir)).toBe(false);
    expect(cleanupAgentExecutions).not.toHaveBeenCalled();
  });

  it('leaves no unhandled rejection when nobody waits for the tasks', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      createProject();
      await vi.waitFor(() => expect(logger.debug).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));

      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not recreate the folder when the project is started', async () => {
    const project = createProject();

    await expect(project.start()).rejects.toThrow(`Project folder is not available: ${baseDir}`);

    expect(await fileExists(baseDir)).toBe(false);
    expect(project.isStarted()).toBe(false);
    expect(sendProjectStarted).not.toHaveBeenCalled();
  });

  it('does not recreate the folder when a task is created', async () => {
    const project = createProject();

    const [result] = await Promise.allSettled([project.createNewTask()]);

    expect(await fileExists(baseDir)).toBe(false);
    expect(result).toMatchObject({ status: 'rejected', reason: { message: `Project folder is not available: ${baseDir}` } });
  });

  it('starts once the folder is back', async () => {
    const project = createProject();
    await expect(project.start()).rejects.toThrow(baseDir);
    await fs.mkdir(baseDir);

    await project.start();

    expect(project.isStarted()).toBe(true);
    expect(project.getTask(INTERNAL_TASK_ID)).not.toBeNull();
    expect(sendProjectStarted).toHaveBeenCalledExactlyOnceWith(baseDir);
  });

  it('can be closed after a failed start', async () => {
    const project = createProject();
    await expect(project.start()).rejects.toThrow(baseDir);

    await expect(project.close()).resolves.toBeUndefined();

    expect(await fileExists(baseDir)).toBe(false);
  });

  it('starts an existing folder that has no AiderDesk files yet', async () => {
    await fs.mkdir(baseDir);

    await createProject().start();

    expect((await fs.readdir(path.join(baseDir, '.aider-desk'))).sort()).toEqual(['agents', 'commands', 'extensions', 'prompts', 'tasks']);
  });
});
