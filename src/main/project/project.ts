import fs from 'fs/promises';
import path from 'path';

import { resolveAiderSettings } from '@common/aider';
import {
  AgentProfile,
  BranchInfo,
  ContextMessage,
  CreateTaskParams,
  DefaultTaskState,
  ModeDefinition,
  ProjectSettings,
  SettingsData,
  TaskData,
  TaskStateDefinition,
} from '@common/types';
import { mergeTaskStateDefinitions } from '@common/task-states';
import { fileExists } from '@common/utils';
import { v4 as uuidv4 } from 'uuid';

import { shutdown } from '@/shutdown';
import { AgentProfileManager, McpConfigManager, McpManager } from '@/agent';
import { Connector } from '@/connector';
import { DataManager } from '@/data-manager';
import logger from '@/logger';
import { Store } from '@/store';
import { ModelManager } from '@/models';
import { CustomCommandManager } from '@/custom-commands';
import { TelemetryManager } from '@/telemetry';
import { EventManager } from '@/events';
import { INTERNAL_TASK_ID, Task } from '@/task';
import { migrateSessionsToTasks } from '@/project/migrations';
import { GitManager } from '@/git';
import { MemoryManager } from '@/memory/memory-manager';
import { PromptsManager } from '@/prompts';
import { ExtensionManager } from '@/extensions/extension-manager';
import {
  AIDER_DESK_INPUT_HISTORY_FILE,
  AIDER_DESK_TASKS_DIR,
  AIDER_DESK_WATCH_FILES_LOCK,
  DISABLE_RECOVERY,
  LEGACY_AIDER_INPUT_HISTORY_FILE,
} from '@/constants';
import { PythonDependenciesInstaller } from '@/python-dependencies-installer';
import { determineMainModel } from '@/utils';
import { FileWatcherManager } from '@/file-watcher-manager';
import { readInputHistory } from '@/project/input-history';

export class Project {
  private readonly fileWatcherManager: FileWatcherManager;
  private readonly customCommandManager: CustomCommandManager;
  private tasksLoadingPromise: Promise<void> | null = null;
  private readonly tasks = new Map<string, Task>();
  private readonly deferredTasks = new Map<string, Partial<TaskData>>();
  private tasksReloadingPromise: Promise<TaskData[]> | null = null;

  private connectors: Connector[] = [];
  private inputHistoryFile = AIDER_DESK_INPUT_HISTORY_FILE;
  private inputHistoryMigrationPromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;

  constructor(
    public readonly baseDir: string,
    private readonly store: Store,
    private readonly mcpManager: McpManager,
    private readonly mcpConfigManager: McpConfigManager,
    private readonly telemetryManager: TelemetryManager,
    private readonly dataManager: DataManager,
    private readonly eventManager: EventManager,
    private readonly modelManager: ModelManager,
    private readonly gitManager: GitManager,
    private readonly agentProfileManager: AgentProfileManager,
    private readonly memoryManager: MemoryManager,
    private readonly promptsManager: PromptsManager,
    private readonly extensionManager: ExtensionManager,
    private readonly pythonInstaller: PythonDependenciesInstaller,
  ) {
    this.fileWatcherManager = new FileWatcherManager(this.store);
    this.customCommandManager = new CustomCommandManager(this, this.eventManager, this.extensionManager, this.store);
    void this.ensureTasksLoaded().catch((error) => {
      // The stored promise surfaces the failure to awaiting callers; this handler only covers
      // the window before anyone awaits it
      logger.debug('Task loading failed before any caller awaited it', { baseDir: this.baseDir, error });
    });
  }

  public isStarted(): boolean {
    return this.startPromise !== null;
  }

  private async assertBaseDirAvailable(): Promise<void> {
    try {
      await fs.access(this.baseDir);
    } catch (error) {
      throw new Error(`Project folder is not available: ${this.baseDir}`, { cause: error });
    }
  }

  private async loadTasksFromBaseDir(): Promise<void> {
    await this.assertBaseDirAvailable();
    await this.loadTasks();
  }

  private ensureTasksLoaded(): Promise<void> {
    if (!this.tasksLoadingPromise) {
      const loading = this.loadTasksFromBaseDir().catch((error) => {
        // Do not cache the failure so a later call can retry loading
        if (this.tasksLoadingPromise === loading) {
          this.tasksLoadingPromise = null;
        }
        throw error;
      });
      this.tasksLoadingPromise = loading;
    }
    return this.tasksLoadingPromise;
  }

  public start(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = (async () => {
        try {
          await this.assertBaseDirAvailable();
        } catch (error) {
          this.startPromise = null;
          throw error;
        }
        await this.customCommandManager.start();
        await this.promptsManager.watchProject(this.baseDir);
        await this.agentProfileManager.initializeForProject(this.baseDir);
        await this.mcpConfigManager.initializeForProject(this.baseDir);
        await this.extensionManager.reloadProjectExtensions(this);
        await this.sendInputHistoryUpdatedEvent();

        await this.extensionManager.dispatchEvent('onProjectStarted', { baseDir: this.baseDir }, this);
        this.eventManager.sendProjectStarted(this.baseDir);
        await this.ensureTasksLoaded();
        if (DISABLE_RECOVERY) {
          logger.info('Skipping task recovery because AIDER_DESK_DISABLE_RECOVERY is enabled', { baseDir: this.baseDir });
          return;
        }
        for (const task of this.tasks.values()) {
          if (task.task.state !== DefaultTaskState.InProgress) {
            task.durabilityManager.clear();
            continue;
          }
          void task.recoverDurableExecutions().catch((error) => {
            logger.error('Failed to recover durable task', { taskId: task.taskId, error });
          });
        }
      })();
    }
    return this.startPromise;
  }

  private ensureInputHistoryMigrated(): Promise<void> {
    if (!this.inputHistoryMigrationPromise) {
      this.inputHistoryMigrationPromise = this.migrateLegacyInputHistory();
    }
    return this.inputHistoryMigrationPromise;
  }

  private async migrateLegacyInputHistory() {
    const legacyPath = path.join(this.baseDir, LEGACY_AIDER_INPUT_HISTORY_FILE);
    const newPath = path.join(this.baseDir, AIDER_DESK_INPUT_HISTORY_FILE);

    try {
      if ((await fileExists(newPath)) || !(await fileExists(legacyPath))) {
        return;
      }

      await fs.mkdir(path.dirname(newPath), { recursive: true });
      await fs.copyFile(legacyPath, newPath);
      logger.info('Migrated legacy input history file', { baseDir: this.baseDir, from: legacyPath, to: newPath });
    } catch (error) {
      logger.error('Failed to migrate legacy input history file', { baseDir: this.baseDir, error });
    }
  }

  private async prepareInternalTask() {
    const task = await this.prepareTask(INTERNAL_TASK_ID);
    try {
      await task.resetContext();
    } catch (error) {
      // A failed internal context reset must not prevent the project from loading
      logger.error('Failed to reset internal task context, continuing project load', {
        baseDir: this.baseDir,
        error,
      });
    }
  }

  public async createNewTask(params?: CreateTaskParams) {
    await this.assertBaseDirAvailable();
    logger.info('Creating new task', {
      baseDir: this.baseDir,
      params,
    });
    const normalizedParams = {
      ...params,
      parentId: params?.parentId || null,
      name: params?.name || '',
    };

    let parentTask: Task | null = null;
    if (normalizedParams.parentId) {
      parentTask = this.getTask(normalizedParams.parentId);
      if (!parentTask) {
        throw new Error(`Parent task with id ${normalizedParams.parentId} not found`);
      }

      if (!parentTask.task.createdAt) {
        // when a subtask for non-saved task is created we need to save the parent task first
        await parentTask.saveTask();
      }
    }

    const sourceTask = parentTask || this.getMostRecentTask();
    const taskSettings = this.store.getSettings().taskSettings;
    const defaultWorkingMode = taskSettings.defaultWorkingMode || 'local';
    const defaultProjectMode = taskSettings.defaultProjectMode ?? 'agent';
    const defaultTaskMode = taskSettings.defaultTaskMode ?? 'last';
    let initialTaskData: Partial<TaskData>;

    if (sourceTask) {
      const inheritedMode = parentTask ? parentTask.task.currentMode : defaultTaskMode === 'last' ? sourceTask.task.currentMode : defaultTaskMode;
      initialTaskData = {
        mainModel: sourceTask.task.mainModel,
        weakModel: sourceTask.task.weakModel,
        architectModel: sourceTask.task.architectModel,
        reasoningEffort: sourceTask.task.reasoningEffort,
        thinkingTokens: sourceTask.task.thinkingTokens,
        currentMode: inheritedMode,
        agentProfileId: parentTask?.task.agentProfileId,
        provider: parentTask?.task.provider,
        model: parentTask?.task.model,
        weakModelLocked: sourceTask.task.weakModelLocked,
        workingMode: defaultWorkingMode,
        ...(parentTask
          ? {
              workingMode: parentTask.task.workingMode,
              worktree: parentTask.task.worktree,
            }
          : {}),
        ...normalizedParams,
      };
    } else {
      initialTaskData = {
        currentMode: defaultProjectMode,
        workingMode: defaultWorkingMode,
        ...normalizedParams,
      };
    }

    if (!parentTask) {
      const settings = resolveAiderSettings(this.store.getSettings(), this.store.getProjectSettings(this.baseDir).aider);
      const providerModels = await this.modelManager.getProviderModels();
      initialTaskData = {
        ...initialTaskData,
        mainModel: determineMainModel(settings, this.modelManager.getProviders(), providerModels.models || [], this.baseDir),
        weakModel: settings.aider.weakModel ?? null,
        weakModelLocked: Boolean(settings.aider.weakModel),
        architectModel: settings.aider.architectModel ?? null,
        ...normalizedParams,
      };
    }

    const taskData: Partial<TaskData> = {
      ...initialTaskData,
    };

    // Allow extensions to modify initial task data before task is created
    const extResult = await this.extensionManager.dispatchEvent('onTaskCreated', { task: taskData as TaskData }, this);
    if (extResult.task) {
      // Apply modifications from extension
      Object.assign(taskData, extResult.task);
    }

    // Local mode must never carry a worktree (e.g. inherited from parent while workingMode was overridden to local)
    if (taskData.workingMode === 'local') {
      taskData.worktree = undefined;
    }

    const task = await this.prepareTask(undefined, taskData);
    if (params?.sendEvent !== false) {
      this.eventManager.sendTaskCreated(task.task, params?.activate);
    }

    const internalTask = this.getInternalTask();
    if (internalTask && params?.addInitialContextFiles !== false) {
      // adding files from internal task that keeps track of files to new task
      const contextFiles = await internalTask.getContextFiles();
      await task.addFiles(...contextFiles);
    }

    return task.task;
  }

  private generateShortTaskId(): string {
    let id: string;
    do {
      id = uuidv4().substring(0, 8);
    } while (this.tasks.has(id) || this.deferredTasks.has(id));
    return id;
  }

  private createTaskInstance(taskId: string, initialTaskData?: Partial<TaskData>) {
    const deferredData = this.deferredTasks.get(taskId);
    const task = new Task(
      this,
      taskId,
      this.store,
      this.mcpManager,
      this.mcpConfigManager,
      this.customCommandManager,
      this.agentProfileManager,
      this.telemetryManager,
      this.dataManager,
      this.eventManager,
      this.modelManager,
      this.gitManager,
      this.memoryManager,
      this.promptsManager,
      this.extensionManager,
      this.pythonInstaller,
      deferredData ?? initialTaskData,
      deferredData !== undefined,
    );
    this.tasks.set(taskId, task);
    this.deferredTasks.delete(taskId);
    return task;
  }

  private async prepareTask(taskId: string = this.generateShortTaskId(), initialTaskData?: Partial<TaskData>) {
    const task = this.tasks.get(taskId) ?? this.createTaskInstance(taskId, initialTaskData);
    await task.waitForTaskDataLoad();

    // Allow extensions to modify task data after preparation
    const extResult = await this.extensionManager.dispatchEvent('onTaskPrepared', { task: task.task }, this, task);
    if (extResult.task) {
      // Apply modifications from extension
      Object.assign(task.task, extResult.task);
    }

    return task;
  }

  private async getTaskIdsFromDisk(): Promise<string[]> {
    const tasksDir = path.join(this.baseDir, AIDER_DESK_TASKS_DIR);
    try {
      const taskFolders = await fs.readdir(tasksDir, { withFileTypes: true });
      return taskFolders
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name)
        .filter((taskId) => taskId !== INTERNAL_TASK_ID);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      await fs.access(this.baseDir);
      return [];
    }
  }

  private async loadTasks() {
    await this.prepareInternalTask();

    // Migrate sessions to tasks before starting
    await migrateSessionsToTasks(this);

    const tasksDir = path.join(this.baseDir, AIDER_DESK_TASKS_DIR);

    try {
      const taskDirs = await this.getTaskIdsFromDisk();

      logger.debug(`Loading ${taskDirs.length} tasks from directory`, {
        baseDir: this.baseDir,
        tasksDir,
      });

      await this.indexTaskMetadata(taskDirs);
      if (!DISABLE_RECOVERY) {
        const retainedTaskIds = taskDirs.filter((taskId) => {
          const data = this.tasks.get(taskId)?.task ?? this.deferredTasks.get(taskId);
          return !data || data.state === DefaultTaskState.InProgress;
        });
        const deletedExecutions = this.dataManager.cleanupAgentExecutions(this.baseDir, retainedTaskIds);
        if (deletedExecutions > 0) {
          logger.info('Removed stale agent execution journals', { baseDir: this.baseDir, deletedExecutions });
        }
      }

      for (const taskId of taskDirs) {
        if (!this.tasks.has(taskId) && !this.deferredTasks.has(taskId)) {
          continue;
        }
        if (!this.isTaskArchived(taskId) || this.deferredTasks.get(taskId)?.state === DefaultTaskState.InProgress) {
          await this.prepareTask(taskId);
        }
      }

      logger.info('Successfully loaded tasks', {
        baseDir: this.baseDir,
        loadedTasks: this.tasks.size - 1,
        deferredTasks: this.deferredTasks.size,
      });
    } catch (error) {
      logger.error('Failed to load tasks', {
        baseDir: this.baseDir,
        tasksDir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async indexTaskMetadata(taskIds: string[]) {
    for (const taskId of taskIds) {
      if (this.tasks.has(taskId)) {
        continue;
      }
      try {
        const settingsPath = path.join(this.baseDir, AIDER_DESK_TASKS_DIR, taskId, 'settings.json');
        let data: Partial<TaskData>;
        try {
          data = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Partial<TaskData>;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
          data = {};
        }
        this.deferredTasks.set(taskId, data);
      } catch (error) {
        logger.error('Failed to read task metadata', { baseDir: this.baseDir, taskId, error });
      }
    }
  }

  private isTaskArchived(taskId: string): boolean {
    const visited = new Set<string>();
    let currentId: string | null | undefined = taskId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const data = this.tasks.get(currentId)?.task ?? this.deferredTasks.get(currentId);
      if (data?.archived) {
        return true;
      }
      currentId = data?.parentId;
    }
    return false;
  }

  public getMostRecentTask() {
    return Array.from(this.tasks.values()).sort((a, b) => {
      if (!a.task.updatedAt) {
        return 1;
      }
      if (!b.task.updatedAt) {
        return -1;
      }
      return b.task.updatedAt.localeCompare(a.task.updatedAt);
    })[0];
  }

  public getTask(taskId: string = INTERNAL_TASK_ID) {
    let task = this.tasks.get(taskId);
    if (!task && this.deferredTasks.has(taskId)) {
      task = this.createTaskInstance(taskId);
      void this.prepareTask(taskId).catch((error) => {
        logger.error('Failed to prepare deferred task', { baseDir: this.baseDir, taskId, error });
      });
    }
    if (!task) {
      logger.warn('Task not found', {
        baseDir: this.baseDir,
        taskId,
      });
    }
    return task || null;
  }

  public getInternalTask() {
    return this.getTask(INTERNAL_TASK_ID);
  }

  public getProjectSettings() {
    return this.store.getProjectSettings(this.baseDir);
  }

  public addConnector(connector: Connector) {
    logger.info('Adding connector for base directory:', {
      baseDir: this.baseDir,
      source: connector.source,
    });

    this.connectors.push(connector);

    if (connector.taskId) {
      this.tasks.get(connector.taskId)?.addConnector(connector);
    }

    // Set input history file if provided by the connector
    if (connector.inputHistoryFile) {
      this.inputHistoryFile = connector.inputHistoryFile;
      void this.sendInputHistoryUpdatedEvent();
    }
  }

  public removeConnector(connector: Connector) {
    this.connectors = this.connectors.filter((c) => c !== connector);

    if (connector.taskId) {
      this.tasks.get(connector.taskId)?.removeConnector(connector);
    }
  }

  public async loadInputHistory(): Promise<string[]> {
    try {
      await this.ensureInputHistoryMigrated();

      const historyPath = path.isAbsolute(this.inputHistoryFile) ? this.inputHistoryFile : path.join(this.baseDir, this.inputHistoryFile);

      if (!(await fileExists(historyPath))) {
        return [];
      }

      return await readInputHistory(historyPath);
    } catch (error) {
      logger.error('Failed to load input history:', { error });
      return [];
    }
  }

  public async addToInputHistory(message: string) {
    try {
      await this.ensureInputHistoryMigrated();

      const history = await this.loadInputHistory();
      if (history.length > 0 && history[0] === message) {
        return;
      }

      const historyPath = path.isAbsolute(this.inputHistoryFile) ? this.inputHistoryFile : path.join(this.baseDir, this.inputHistoryFile);

      const timestamp = new Date().toISOString();
      const formattedMessage = `\n# ${timestamp}\n+${message.replace(/\n/g, '\n+')}\n`;

      await fs.mkdir(path.dirname(historyPath), { recursive: true });
      await fs.appendFile(historyPath, formattedMessage);

      await this.sendInputHistoryUpdatedEvent();
    } catch (error) {
      logger.error('Failed to add to input history:', { error });
    }
  }

  private async sendInputHistoryUpdatedEvent() {
    const history = await this.loadInputHistory();
    this.eventManager.sendInputHistoryUpdated(this.baseDir, INTERNAL_TASK_ID, history);
  }

  public getCustomModes(): ModeDefinition[] {
    return this.extensionManager.getModes(this).map((registered) => registered.mode);
  }

  public getTaskStateDefinitions(): TaskStateDefinition[] {
    return mergeTaskStateDefinitions(this.extensionManager.getTaskStateDefinitions(this));
  }

  public getCustomCommandManager(): CustomCommandManager {
    return this.customCommandManager;
  }

  public getAgentProfiles(): AgentProfile[] {
    return this.agentProfileManager.getProjectProfiles(this);
  }

  public resolveAgentProfile(id: string): AgentProfile | null {
    return this.agentProfileManager.resolveAgentProfile(id);
  }

  /**
   * Checks if any other task (excluding the specified taskId) uses the given worktree path.
   */
  public isWorktreeSharedWithOtherTasks(worktreePath: string, excludeTaskId: string): boolean {
    for (const [id, task] of this.tasks.entries()) {
      if (id !== excludeTaskId && task.task.worktree?.path === worktreePath) {
        return true;
      }
    }
    return Array.from(this.deferredTasks.entries()).some(([id, data]) => id !== excludeTaskId && data.worktree?.path === worktreePath);
  }

  private async removeTaskWorktree(taskId: string, taskData: TaskData | undefined): Promise<void> {
    if (!taskData?.worktree || this.isWorktreeSharedWithOtherTasks(taskData.worktree.path, taskId)) {
      return;
    }

    try {
      await this.gitManager.removeWorktree(this.baseDir, taskData.worktree, true);
    } catch (error) {
      logger.warn('Failed to remove worktree during task deletion', {
        baseDir: this.baseDir,
        taskId,
        worktreePath: taskData.worktree.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    await this.mcpManager.evictConnectorsForDir(taskData.worktree.path);
  }

  private async deleteTaskInternal(taskId: string): Promise<void> {
    const taskDir = path.join(this.baseDir, AIDER_DESK_TASKS_DIR, taskId);
    const task = this.deferredTasks.has(taskId) ? await this.prepareTask(taskId) : this.tasks.get(taskId);
    const taskData = task?.task;

    if (!task) {
      await fs.rm(taskDir, { recursive: true, force: true });
      return;
    }

    const extResult = await this.extensionManager.dispatchEvent('onTaskDeleted', { task: task.task }, this, task);
    if (extResult.blocked) {
      throw new Error(`Task ${taskId} deletion was blocked by an extension`);
    }

    await task.close();
    task.durabilityManager.clear();
    this.tasks.delete(taskId);
    this.eventManager.sendTaskDeleted(task.task);

    await this.removeTaskWorktree(taskId, taskData);

    await fs.rm(taskDir, { recursive: true, force: true });
  }

  public async deleteTask(taskId: string): Promise<void> {
    try {
      // First, find and delete all subtasks recursively
      await this.ensureTasksLoaded();
      const allTasks = [...Array.from(this.tasks.values(), (task) => task.task), ...Array.from(this.deferredTasks, ([id, data]) => ({ ...data, id }))];

      const collectDescendantIds = (parentId: string, visited: Set<string>): string[] =>
        allTasks
          .filter((t) => t.parentId === parentId && !visited.has(t.id))
          .flatMap((subtask) => {
            visited.add(subtask.id);
            return [subtask.id, ...collectDescendantIds(subtask.id, visited)];
          });

      const descendantIds = collectDescendantIds(taskId, new Set());

      for (const subtaskId of descendantIds) {
        await this.deleteTaskInternal(subtaskId);
        logger.info('Successfully deleted subtask', {
          baseDir: this.baseDir,
          parentTaskId: taskId,
          subtaskId,
        });
      }

      // Then delete the parent task
      await this.deleteTaskInternal(taskId);

      logger.info('Successfully deleted task with subtasks', {
        baseDir: this.baseDir,
        taskId,
        subtaskCount: descendantIds.length,
      });
    } catch (error) {
      logger.error('Failed to delete task:', {
        baseDir: this.baseDir,
        taskId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Validates that a task can be assigned the given parent: the parent must exist
   * and must not be the task itself or one of its descendants (which would create a cycle).
   */
  public validateParentAssignment(taskId: string, parentId: string): void {
    const parentTask = this.getTask(parentId);
    if (!parentTask) {
      throw new Error(`Parent task with id ${parentId} not found`);
    }

    const isDescendantOf = (candidateId: string, ancestorId: string): boolean => {
      const candidate = this.getTask(candidateId);
      if (!candidate?.task.parentId) {
        return false;
      }
      if (candidate.task.parentId === ancestorId) {
        return true;
      }
      return isDescendantOf(candidate.task.parentId, ancestorId);
    };

    if (parentId === taskId || isDescendantOf(parentId, taskId)) {
      throw new Error(`Cannot move task ${taskId} under itself or one of its subtasks (${parentId})`);
    }
  }

  public async duplicateTask(taskId: string): Promise<TaskData> {
    const sourceTask = this.getTask(taskId);
    if (!sourceTask) {
      throw new Error(`Task with id ${taskId} not found`);
    }

    const hasWorktree = sourceTask.task.worktree && sourceTask.task.workingMode === 'worktree';

    const newTask = await this.prepareTask(undefined, {
      ...sourceTask.task,
      // When the source task has a worktree, make the duplicate a subtask
      // so both tasks sharing the same worktree are clearly related
      ...(hasWorktree ? { parentId: sourceTask.task.parentId || taskId } : {}),
      state: sourceTask.task.state === DefaultTaskState.InProgress ? DefaultTaskState.Todo : sourceTask.task.state,
    });
    await newTask.init();
    await newTask.duplicateFrom(sourceTask);
    this.eventManager.sendTaskCreated(newTask.task);

    return newTask.task;
  }

  public async forkTask(taskId: string, messageId: string): Promise<TaskData> {
    const sourceTask = this.getTask(taskId);
    if (!sourceTask) {
      throw new Error(`Task with id ${taskId} not found`);
    }

    return this.createFork(sourceTask, messageId);
  }

  public async forkTaskFromCheckpoint(taskId: string, checkpointId: string): Promise<TaskData> {
    const sourceTask = this.getTask(taskId);
    if (!sourceTask) {
      throw new Error(`Task with id ${taskId} not found`);
    }
    const messages = await sourceTask.readCompactionCheckpoint(checkpointId);
    if (!messages) {
      throw new Error('Compaction checkpoint is missing or unreadable');
    }
    return this.createFork(sourceTask, messages, checkpointId);
  }

  private async createFork(sourceTask: Task, forkPoint: string | ContextMessage[], checkpointId?: string): Promise<TaskData> {
    const newTask = await this.prepareTask(undefined, {
      ...sourceTask.task,
      parentId: sourceTask.task.parentId || sourceTask.task.id,
      state: sourceTask.task.state === DefaultTaskState.InProgress ? DefaultTaskState.Todo : sourceTask.task.state,
    });
    await newTask.init();
    await newTask.forkFrom(sourceTask, forkPoint, checkpointId);
    this.eventManager.sendTaskCreated(newTask.task, true);

    return newTask.task;
  }

  async getTasks(includeArchived = true): Promise<TaskData[]> {
    await this.ensureTasksLoaded();

    for (const taskId of this.deferredTasks.keys()) {
      if (includeArchived || !this.isTaskArchived(taskId)) {
        await this.prepareTask(taskId);
      }
    }

    return Array.from(this.tasks.values())
      .map((task) => task.task)
      .filter((task) => task.id !== INTERNAL_TASK_ID && (includeArchived || !this.isTaskArchived(task.id)));
  }

  async reloadTasks(includeArchived = true): Promise<TaskData[]> {
    await this.ensureTasksLoaded();

    if (!this.tasksReloadingPromise) {
      this.tasksReloadingPromise = this.reloadTasksInternal().finally(() => {
        this.tasksReloadingPromise = null;
      });
    }

    await this.tasksReloadingPromise;
    return this.getTasks(includeArchived);
  }

  private async reloadTasksInternal(): Promise<TaskData[]> {
    const taskIdsOnDisk = await this.getTaskIdsFromDisk();
    const taskIdsOnDiskSet = new Set(taskIdsOnDisk);

    for (const taskId of this.deferredTasks.keys()) {
      if (!taskIdsOnDiskSet.has(taskId)) {
        this.deferredTasks.delete(taskId);
      }
    }
    await this.indexTaskMetadata(taskIdsOnDisk);

    for (const [taskId, task] of this.tasks) {
      if (taskId === INTERNAL_TASK_ID || taskIdsOnDiskSet.has(taskId)) {
        continue;
      }

      if (task.task.state === DefaultTaskState.InProgress) {
        continue;
      }

      const taskData = task.task;
      await task.close(false, false);
      this.tasks.delete(taskId);
      await this.removeTaskWorktree(taskId, taskData);
      this.eventManager.sendTaskDeleted(taskData);
    }

    for (const taskId of taskIdsOnDisk) {
      const task = this.tasks.get(taskId);
      if (!task) {
        if (this.isTaskArchived(taskId)) {
          continue;
        }
        const newTask = await this.prepareTask(taskId);
        this.eventManager.sendTaskCreated(newTask.task);
        continue;
      }

      if (task.task.state === DefaultTaskState.InProgress) {
        continue;
      }

      const { taskDataChanged } = await task.reloadFromDisk();
      if (taskDataChanged) {
        this.eventManager.sendTaskUpdated(task.task);
      }
    }

    return this.getTasks(false);
  }

  forEachTask(callback: (task: Task) => void, initializedOnly = true) {
    this.tasks
      .values()
      .filter((task) => !initializedOnly || task.isInitialized())
      .forEach(callback);
  }

  async settingsChanged(oldSettings: SettingsData, newSettings: SettingsData) {
    this.forEachTask((task) => {
      void task.settingsChanged(oldSettings, newSettings);
    });

    void this.customCommandManager.settingsChanged(oldSettings, newSettings);
  }

  public getFileWatcherManager(): FileWatcherManager {
    return this.fileWatcherManager;
  }

  async projectSettingsChanged(oldSettings: ProjectSettings, newSettings: ProjectSettings) {
    this.forEachTask((task) => {
      void task.projectSettingsChanged(oldSettings, newSettings);
    });
  }

  public listBranches(): Promise<BranchInfo[]> {
    return this.gitManager.listBranches(this.baseDir);
  }

  async close() {
    const track = <T>(stage: string, run: () => T | Promise<T>) => shutdown.track(`project.${stage}`, run, { baseDir: this.baseDir });
    await track('startup', () => this.startPromise);
    this.startPromise = null;

    await track('onProjectStopped', () => this.extensionManager.dispatchEvent('onProjectStopped', { baseDir: this.baseDir }, this));

    this.customCommandManager.dispose();
    await track('fileWatcher', () => this.fileWatcherManager.dispose());
    this.agentProfileManager.removeProject(this.baseDir);
    this.mcpConfigManager.removeProject(this.baseDir);
    await track('promptsWatcher', () => this.promptsManager.unwatchProject(this.baseDir));
    await track('extensionsWatcher', () => this.extensionManager.stopProjectWatcher(this.baseDir));
    const tasks = Array.from(this.tasks.values());
    const results = await Promise.allSettled(
      tasks.map((task) => shutdown.track('task.close', () => task.close(), { baseDir: this.baseDir, taskId: task.taskId })),
    );
    const errors: unknown[] = [];
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const error: unknown = result.reason;
        errors.push(error);
        logger.error('Failed to close task', {
          baseDir: this.baseDir,
          taskId: tasks[index].taskId,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
      }
    });
    try {
      await track('git', () => this.gitManager.close(this.baseDir));
    } catch (error) {
      errors.push(error);
      logger.error('Failed to close project Git manager', {
        baseDir: this.baseDir,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }

    // Remove watch-files lock file if it exists
    const lockFilePath = path.join(this.baseDir, AIDER_DESK_WATCH_FILES_LOCK);
    try {
      await fs.unlink(lockFilePath);
      logger.debug('Removed watch-files lock file', { lockFilePath });
    } catch (error) {
      // Ignore error if file doesn't exist
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('Failed to remove watch-files lock file', { lockFilePath, error });
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, `Failed to close project ${this.baseDir}`);
    }
  }
}
