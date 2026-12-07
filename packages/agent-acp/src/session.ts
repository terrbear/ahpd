import { codexRequestUsage } from './codex-request-usage.js';
/**
 * One ACP session, seen through the AHP `Session` contract.
 *
 * The host owns the channels and the sequence numbers; this owns the state
 * they carry, one spawned ACP server behind a turn, and the translation of
 * that server's notifications into the `chat/*` actions a client already
 * knows. The update-to-action decisions themselves live in `mapping.ts`; this
 * file is the lifecycle around them, and the connection in `connection.ts`.
 *
 * Rules the protocol requires of anything emitting chat actions, kept here the
 * way the other backends keep them:
 *
 * - `chat/turnStarted` comes first, then a response part is opened, and only
 *   then may a delta stream into it.
 * - The running turn is `active` and is not in `turns`; it moves there when it
 *   completes.
 * - A turn carries both sides: `message.text` is what was said and
 *   `responseParts` is what the agent answered.
 *
 * A member this task cannot honestly support - a fork, a rewind, a live config
 * swap, a permission question - is left out or answered with the empty answer
 * the interface documents. Nothing throws over a capability this bridge does
 * not have yet.
 */

import { customInstructionsMeta } from './instructions.js';
import { humanSteering } from './steering.js';
import { asyncInputs } from './async-input.js';
import { idOf, embeddedAttachments } from '@ahpd/sdk';
import { attachmentBlocks } from './attachments.js';
import type { AcpCatalog } from './persistence.js';
import { turnsOf } from './transcript.js';
import { outputDirectory, toolLabel, ToolOutputs } from './output.js';
import { pathToFileURL } from 'node:url';
import type {
  AvailableCommand,
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  KillTerminalResponse,
  McpCapabilities,
  McpServer,
  PermissionOptionKind,
  ReadTextFileRequest,
  ReadTextFileResponse,
  ReleaseTerminalRequest,
  ReleaseTerminalResponse,
  RequestPermissionRequest,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  TerminalOutputRequest,
  TerminalOutputResponse,
  Usage,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import { machineAsked, modelTurnError, Status } from '@ahpd/sdk';
import type { Bag, Chosen, ClientToolCall, MessageFrom, OpenedTerminal, Ran, Session, Spawn, Start, ToolsEndpoint } from '@ahpd/sdk';
import { watchSession } from './catalog.js';
import { connectAcp } from './connection.js';
import { pendingWork } from './pending-work.js';
import { argumentsOf, clientTools } from './clienttools.js';
import { elicitations } from './elicitation.js';
import { confirmationOptions, contentBlocks, mapUpdate } from './mapping.js';
import type { AcpConnection, AcpOptions, AcpTurn, ConfirmationOption, PermissionAnswer, WatchedTurn } from './types.js';

const bag = (value: unknown): Bag => (typeof value === 'object' && value !== null ? value as Bag : {});

/** The title a session carries until somebody says something. */
const UNTITLED = 'ACP session';

/**
 * One conversation over one ACP server.
 *
 * `options` is the backend's identity and wiring; `start` is what this
 * particular session was told. The server is spawned lazily, on the first
 * turn, so a session somebody opened and never used costs no subprocess.
 */
export function acpSession(options: AcpOptions, start: Start, catalog?: AcpCatalog): Session {
  if (start.workProfile === 'local-executor-v1' && (options.provider !== 'codex' || start.settings.antonLocalExecutor !== 'stdio-v1'
    || start.settings.computer !== 'computer://anton-cloud' || start.computers === undefined || start.beginWork === undefined
    || start.resources !== undefined || start.terminals !== undefined || Object.keys(start.mcpServers ?? {}).length > 0
    || (start.tools ?? []).some((tool) => tool.run !== undefined || !/^anton-ahp_[A-Za-z0-9]+$/.test(tool.owner ?? '')
      || !tool.definition.name.startsWith(`${tool.owner}__`)))) {
    throw new Error('local-executor-v1 requires Codex with an attached Anton executor and only owned client tools');
  }
  const requestedIdleTimeoutMs = options.idleTimeoutMs ?? 3_600_000;
  const idleTimeoutMs = start.claimSessionId === undefined ? requestedIdleTimeoutMs : 0;
  if (!Number.isSafeInteger(requestedIdleTimeoutMs) || requestedIdleTimeoutMs < 0 || requestedIdleTimeoutMs > 2_147_483_647) {
    throw new Error('idleTimeoutMs must be an integer from 0 to 2147483647 milliseconds');
  }
  const hostId = idOf(start.uri);
  let record = catalog?.get(start.resume ?? hostId);
  const provider = options.provider ?? 'acp';
  let refreshInstructions = false;
  let instructions = provider === 'codex' ? start.instructions?.join('\n\n') : undefined;
  const pendingInputs = new Map<string, Bag>();
  const questionWork = pendingWork(start.beginWork);
  const emit: Start['emit'] = (where, action) => {
    if (where === 'session' && action.type === 'session/inputNeededSet') {
      const request = bag(action.request);
      if (typeof bag(bag(request.request)._meta)['codex/asyncUserInput'] === 'string') questionWork.track(String(request.id));
      pendingInputs.set(String(request.id), structuredClone(request));
      scheduleIdleRetirement();
    }
    if (where === 'session' && action.type === 'session/inputNeededRemoved') {
      pendingInputs.delete(String(action.id));
      scheduleIdleRetirement();
    }
    start.emit(where, action);
  };
  /*
   * The directory the server works in.
   *
   * The client's choice wins, then the package's, then the daemon's own: a
   * session resumed or continued in another directory is where the client said
   * it is, and a server that was pointed somewhere says so on `session/new`.
   */
  const where = start.workingDirectory ?? options.cwd ?? process.cwd();

  /** The config in force, by key. `session/configChanged` merges into this. */
  const settings: Record<string, unknown> = { ...start.settings };
  /** Finished turns. The running one is `active` and is deliberately not here. */
  const turns: Bag[] = [...(start.seed ?? (record === undefined ? [] : turnsOf(record, options.stateDirectory)))];
  /** What the host offered until the server reports its own. */
  const seeds: Bag[] = [...(start.seedCustomizations ?? [])];
  /** The commands the server last advertised, as customizations. */
  let commands: Bag[] = [];
  /**
   * The modes the server named, once it has.
   *
   * ACP only names them on `session/new` and `session/load`, so a session that
   * has not opened yet cannot honestly report an enum for them; the agent's
   * own schema carries the property without one.
   */
  let modes: SessionModeState | undefined;
  /**
   * The session config options the server named, once it has.
   *
   * This is where a model choice lives in ACP: the option whose category is
   * `model`, with the values the server serves. The bridge does not invent one,
   * so a session that has not opened answers no models.
   */
  let offers: SessionConfigOption[] = [];
  let active: Bag | undefined;
  /** The running turn's mapping, so an update knows what it belongs to. */
  let mapping: AcpTurn | undefined;
  /**
   * The session's cumulative cost as of the last `usage_update` read, which is
   * what the next turn counts from.
   *
   * ACP reports a cost for the whole session rather than for a turn, so a turn
   * can only be told what it spent by the change since it opened.
   */
  let cumulative: number | undefined;
  /** The tools offered to the server, and the calls a client runs for them. */
  const offered = clientTools(start.beginWork);
  offered.set(start.tools ?? []);
  const runClientTool = async (call: ClientToolCall) => {
    invalidateIdleTimer();
    let requestId: string | undefined;
    try {
      return await offered.run(call, (id) => {
        const owner = call.tool.owner ?? '';
        const fullName = call.tool.definition.name;
        const prefix = `${owner}__`;
        const toolName = fullName.startsWith(prefix) ? fullName.slice(prefix.length) : fullName;
        const displayName = call.tool.definition.title ?? toolName;
        requestId = `${id}:client`;
        emit('session', {
          type: 'session/inputNeededSet',
          request: {
            id: requestId,
            chat: start.chatUri,
            kind: 'toolClientExecution',
            turnId: mapping?.turnId ?? '',
            clientId: owner,
            toolCall: {
              toolCallId: id,
              toolName,
              displayName,
              invocationMessage: displayName,
              toolInput: JSON.stringify(call.input),
              contributor: { kind: 'client', clientId: owner },
              confirmed: 'not-needed',
              status: 'running',
            },
          },
        });
      });
    }
    finally {
      if (requestId !== undefined) emit('session', { type: 'session/inputNeededRemoved', id: requestId });
      scheduleIdleRetirement();
    }
  };
  /** The tools server this session opened for the agent, while it has one. */
  let toolsEndpoint: ToolsEndpoint | undefined;
  /** The connection this session spawned, once it has one. */
  let live: AcpConnection | undefined;
  let supportsActiveSteering = false;
  const steering = humanSteering({
    initial: record?.steering,
    persist: (receipts) => {
      if (record === undefined) throw new Error('No active ACP session');
      record.steering = receipts;
      catalog?.save(record, hostId);
    },
    inject: async (text) => {
      if (live === undefined || acpSessionId === undefined) throw new Error('ACP connection closed');
      return await live.steer(acpSessionId, text);
    },
    emit: (action) => emit('chat', action),
    settled: () => { touch(); startNext(); },
  });
  /** Whether this server can reload its saved conversation after the process exits. */
  let supportsSessionLoad = false;
  /** The server's own id for this conversation, once `session/new` answered. */
  let acpSessionId: string | undefined = record?.id;
  const inputs = elicitations(emit, start.chatUri, () => ({ sessionId: acpSessionId, turn: mapping }), start.beginWork);
  const asynchronous = asyncInputs(emit, start.chatUri, turns, (turn, id, response, answers) => {
    const watched = record?.turns.find((one) => one.turnId === turn);
    if (watched === undefined || record === undefined) throw new Error('The question transcript is unavailable');
    const previous = watched.inputs;
    watched.inputs = { ...previous, [id]: { response, answers: structuredClone(answers) } };
    try { catalog?.save(record, hostId); }
    catch (error) {
      if (previous === undefined) delete watched.inputs;
      else watched.inputs = previous;
      throw error;
    }
  });
  for (const request of asynchronous.requests()) {
    questionWork.track(String(request.id));
    pendingInputs.set(String(request.id), request);
  }

  /** The one opening, shared by every caller, so one server is spawned. */
  let opening: Promise<{ connection: AcpConnection; sessionId: string }> | undefined;
  /** Whether a client asked to stop, read when the prompt settles. */
  let cancelRequested = false;
  let closed = false;
  /** Why the last turn failed, or nothing. Cleared when a turn starts. */
  let failed: string | undefined;
  /** What it is doing, or nothing while it is idle. */
  let activity: string | undefined;
  let title = record?.title ?? UNTITLED;
  let modified = new Date().toISOString();
  /** Messages waiting for the running turn to end. The host's, not a client's. */
  const queued: Bag[] = [];
  /** What somebody is part-way through typing. */
  let draft: Bag | undefined;
  /** The turn being watched, while one runs. Kept for the transcript. */
  let watchedTurn: WatchedTurn | undefined;
  /**
   * The permissions the server is waiting on a person for, by tool call id.
   *
   * Held because the ACP request is answered from here: `confirm` settles the
   * promise the request is awaiting, which is what sends the reply back.
   */
  const permissions = new Map<string, {
    /** The input-needed entry id a client answers by. */
    requestId: string;
    /** The option an approval with no option picked selects, when the server offered a once option. */
    allow?: string;
    /** The option a refusal with no option picked selects, when it offered a once option. */
    reject?: string;
    /** Every option the server offered, as the call offers them to a person. */
    offered: ConfirmationOption[];
    settle(answer: PermissionAnswer): void;
    finish?: () => Promise<void>;
  }>();
  /** The terminals this session opened for the server, by the server's own id. */
  const terminals = new Map<string, { handle: OpenedTerminal; limit?: number }>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleGeneration = 0;
  let retirement: Promise<void> | undefined;
  let retirementFailure: Error | undefined;

  const messageOf = (why: unknown): string => (why instanceof Error ? why.message : String(why));

  const invalidateIdleTimer = (): void => {
    idleGeneration++;
    clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  /** Do not retire a runtime while any turn, saved answer, tool or terminal is still owned. */
  const safelyIdle = (): boolean => !closed && live !== undefined && supportsSessionLoad && acpSessionId !== undefined
    && active === undefined && queued.length === 0 && pendingInputs.size === 0 && permissions.size === 0
    && inputs.size() === 0 && terminals.size === 0 && !offered.busy() && !steering.busy();

  const scheduleIdleRetirement = (): void => {
    invalidateIdleTimer();
    if (idleTimeoutMs === 0 || !safelyIdle()) return;
    const connection = live!;
    const ticket = idleGeneration;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (ticket !== idleGeneration || live !== connection || !safelyIdle()) return;
      // Detach first so new work cannot reuse a connection as it is shutting down.
      live = undefined;
      opening = undefined;
      toolsEndpoint?.close();
      toolsEndpoint = undefined;
      const stopping = Promise.resolve().then(() => connection.close()).catch((error: unknown) => {
        retirementFailure = new Error(`${provider}: idle ACP shutdown failed; refusing to spawn a replacement: ${messageOf(error)}`);
      });
      const retiring = stopping.finally(() => {
        if (retirement === retiring) retirement = undefined;
      });
      retirement = retiring;
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const touch = (): void => {
    modified = new Date().toISOString();
    if (record !== undefined) record.modifiedAt = modified;
    scheduleIdleRetirement();
  };

  /** Say what it is doing, on both channels, the way a session mirrors its chat. */
  const doing = (said: string | undefined): void => {
    if (activity === said) return;
    activity = said;
    emit('chat', { type: 'chat/activityChanged', ...(said !== undefined ? { activity: said } : {}) });
    emit('session', { type: 'session/activityChanged', ...(said !== undefined ? { activity: said } : {}) });
  };

  /**
   * `SessionStatus`: 8 is in progress, 4 waits on a person and 1 is idle.
   *
   * A permission the server is blocked on is the session waiting for
   * somebody, which is what a client draws the input request from.
   */
  const status = (): number => (permissions.size > 0 || inputs.size() > 0 ? Status.InputNeeded
    : active !== undefined ? Status.InProgress
      : failed !== undefined ? Status.Error
        : Status.Idle);

  /** Remember the modes the server named, and where it currently sits. */
  const learnModes = (state: SessionModeState | null | undefined): void => {
    if (state === null || state === undefined) return;
    modes = { ...state };
    settings.permissionMode = state.currentModeId;
  };

  /** Remember the session config options the server named. */
  const learnOffers = (list: SessionConfigOption[] | null | undefined): void => {
    if (list === null || list === undefined) return;
    offers = [...list];
  };

  /** The option a model choice is set through, when the server named one. */
  const modelOption = (): (SessionConfigOption & { type: 'select' }) | undefined =>
    offers.find((one): one is SessionConfigOption & { type: 'select' } => one.type === 'select' && one.category === 'model');

  /** A select's values, flattening any groups into the flat list a picker draws. */
  const choicesOf = (option: SessionConfigOption & { type: 'select' }): { value: string; name: string }[] => {
    const choices: { value: string; name: string }[] = [];
    for (const entry of option.options) {
      if ('group' in entry) {
        for (const leaf of entry.options) choices.push({ value: leaf.value, name: leaf.name });
      }
      else choices.push({ value: entry.value, name: entry.name });
    }
    return choices;
  };

  /**
   * One command the server offers, as the customization a client draws.
   *
   * ACP commands are the slash surface, which is a prompt leaf rather than a
   * file: there is no path behind one, so the URI names the command itself
   * rather than pretending a file exists. The input hint is carried as an
   * argument hint, which is what a composer puts beside the name.
   */
  const commandLeaf = (command: AvailableCommand): Bag => ({
    type: 'prompt',
    id: `command:${command.name}`,
    name: command.name,
    uri: `acp-command:${provider}/${command.name}`,
    enabled: true,
    ...(command.description === '' ? {} : { description: command.description }),
    ...(command.input === null || command.input === undefined ? {} : { argumentHint: command.input.hint }),
  });

  /**
   * The schema this session reports, with the modes the server named.
   *
   * The agent's own schema carries `permissionMode` without an `enum`, because
   * no server has been asked yet. A session that has asked overrides it with
   * the server's own ids and names, which is the only place an enum can come
   * from.
   */
  const schemaOf = (): Bag => {
    const base = bag(start.schema());
    if (modes === undefined) return base;
    const properties = bag(base.properties);
    return {
      ...base,
      properties: {
        ...properties,
        permissionMode: {
          ...bag(properties.permissionMode),
          enum: modes.availableModes.map((mode) => mode.id),
          enumLabels: modes.availableModes.map((mode) => mode.name),
          default: modes.currentModeId,
        },
      },
    };
  };

  /**
   * One server notification, into the running turn and the session's own state.
   *
   * A connection is per session, so an update for another session id is not
   * this conversation's; it is dropped rather than written into the wrong turn.
   * A mode, a config or a command update moves the session whether or not a
   * turn is running, because the server may say so at any time and a client
   * draws them from the session's state.
   */
  const receivedUpdate = (sessionId: string, update: SessionUpdate): void => {
    if (closed) return;
    if (acpSessionId !== undefined && sessionId !== acpSessionId) return;

    if (update.sessionUpdate === 'current_mode_update') {
      if (modes !== undefined) modes = { ...modes, currentModeId: update.currentModeId };
      settings.permissionMode = update.currentModeId;
      touch();
      return;
    }
    if (update.sessionUpdate === 'config_option_update') {
      learnOffers(update.configOptions);
      touch();
      return;
    }
    if (update.sessionUpdate === 'available_commands_update') {
      commands = update.availableCommands.map(commandLeaf);
      emit('session', { type: 'session/customizationsChanged', customizations: [...seeds, ...commands] });
      return;
    }

    const current = mapping;
    // A cost reported before the prompt went out - on `session/new` or a
    // `session/load` replay, or between turns - is what the turn counts from,
    // and charged to none.
    if (update.sessionUpdate === 'usage_update' && current?.prompted !== true) {
      if (typeof update.cost?.amount === 'number') {
        cumulative = update.cost.amount;
        if (current !== undefined) current.costAtStart = cumulative;
      }
      return;
    }
    if (current === undefined || current.prompted !== true) return;
    // New records share the bounded mapped parts, never the raw output stream.
    /*
     * A usage is the turn's own total, held on the turn as well as sent, so a
     * client reading the snapshot mid-turn reads the same number the stream
     * last carried.
     */
    let actions: Bag[];
    try { actions = mapUpdate(current, update); }
    catch (error) {
      const connection = live;
      live = undefined;
      opening = undefined;
      void connection?.close();
      finish(current.turnId, 'error', `Unable to retain tool output: ${messageOf(error)}`);
      return;
    }
    for (const action of actions) {
      if (action.type === 'chat/inputRequested') {
        if (record !== undefined) catalog?.save(record, hostId);
        const part = current.parts.find((one) => bag(one.request).id === bag(action.request).id);
        if (part !== undefined) asynchronous.register(current.turnId, part);
      }
      if (action.type === 'chat/usage' && active !== undefined) active.usage = bag(action.usage);
      emit('chat', action);
    }
  };

  /**
   * The `file://` URI a path names, which is what the host's store reads.
   *
   * Encoded rather than concatenated, because a path is allowed a space and a
   * store that reads a URI has to be given one it can parse.
   */
  const uriOf = (path: string): string => pathToFileURL(path).href;

  /** A file the agent asked to read, through the host's own store. */
  const readTextFile = async (request: ReadTextFileRequest): Promise<ReadTextFileResponse> => {
    const store = start.resources;
    if (store === undefined) throw new Error(`${provider}: this session has no files to read`);
    const read = await store.read(uriOf(request.path));
    if (read.encoding !== 'utf-8') throw new Error(`${provider}: ${request.path} is not text`);
    // ACP sends `null` for absent as readily as it omits, so both mean the same.
    const line = request.line ?? undefined;
    const limit = request.limit ?? undefined;
    // A whole-file read is the common case and the one a server expects to be
    // exactly the file, so the split only happens when a range was asked for.
    if (line === undefined && limit === undefined) return { content: read.data };
    const lines = read.data.split('\n');
    const from = Math.max(0, (line ?? 1) - 1);
    return { content: lines.slice(from, limit === undefined ? undefined : from + limit).join('\n') };
  };

  /** One the agent asked to write. */
  const writeTextFile = async (request: WriteTextFileRequest): Promise<WriteTextFileResponse> => {
    const store = start.resources;
    if (store?.write === undefined) throw new Error(`${provider}: this session has no files to write`);
    await store.write(uriOf(request.path), { data: request.content, encoding: 'utf-8', mode: 'truncate' });
    return {};
  };

  /** The environment ACP sent, as the host's port takes it. */
  const environmentOf = (request: CreateTerminalRequest): Record<string, string> | undefined => {
    const list = request.env;
    if (list === undefined || list.length === 0) return undefined;
    const env: Record<string, string> = {};
    for (const one of list) env[one.name] = one.value;
    return env;
  };

  /** A shell the agent asked for, opened and listed by the host. */
  const openTerminal = async (request: CreateTerminalRequest): Promise<CreateTerminalResponse> => {
    invalidateIdleTimer();
    const shells = start.terminals;
    if (shells === undefined) throw new Error(`${provider}: this session has no shells`);
    const env = environmentOf(request);
    const handle = shells.open({
      cwd: request.cwd ?? where,
      command: request.command,
      ...(request.args !== undefined && request.args.length > 0 ? { args: request.args } : {}),
      ...(env === undefined ? {} : { env }),
    });
    terminals.set(handle.uri, {
      handle,
      ...(typeof request.outputByteLimit === 'number' ? { limit: request.outputByteLimit } : {}),
    });
    return { terminalId: handle.uri };
  };

  /** One by its own id, or a refusal the server reads as a failed request. */
  const terminalOf = (id: string): { handle: OpenedTerminal; limit?: number } => {
    const held = terminals.get(id);
    if (held === undefined) throw new Error(`${provider}: no terminal ${id}`);
    return held;
  };

  /** Everything it has printed, capped to what the request that opened it asked. */
  const terminalOutput = async (request: TerminalOutputRequest): Promise<TerminalOutputResponse> => {
    const held = terminalOf(request.terminalId);
    const said = held.handle.output();
    const limit = held.limit;
    // The protocol truncates from the beginning to stay within the limit,
    // which keeps the tail: what a person watching wants is the end of it.
    const output = limit === undefined || said.output.length <= limit ? said.output : said.output.slice(-limit);
    return {
      output,
      truncated: output.length !== said.output.length,
      ...(said.exitCode === undefined ? {} : { exitStatus: { exitCode: said.exitCode } }),
    };
  };

  /** The wait the server does instead of polling. */
  const waitForTerminalExit = async (request: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse> => {
    const done = await terminalOf(request.terminalId).handle.waitForExit();
    return {
      ...(done.exitCode === undefined ? {} : { exitCode: done.exitCode }),
      ...(done.signal === undefined ? {} : { signal: done.signal }),
    };
  };

  const killTerminal = async (request: KillTerminalRequest): Promise<KillTerminalResponse> => {
    terminalOf(request.terminalId).handle.kill();
    return {};
  };

  const releaseTerminal = async (request: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> => {
    terminalOf(request.terminalId).handle.release();
    terminals.delete(request.terminalId);
    scheduleIdleRetirement();
    return {};
  };

  /**
   * A permission the server is blocked on, put to a person.
   *
   * Every option the server lists is offered on the call, approvals before
   * refusals, and the one the person picks is the one the server is sent. An
   * answer that picked none selects the server's `allow_once` or
   * `reject_once` - never an `always`, which would change this session's
   * policy from a single answer - and a server with no once option of that
   * kind is answered `cancelled`, because selecting an `always` is a decision
   * the person did not make.
   */
  const askPermission = async (request: RequestPermissionRequest): Promise<PermissionAnswer> => {
    const finish = await start.beginWork?.({ kind: 'input', operationId: crypto.randomUUID() });
    if (closed) { await finish?.(); return 'cancelled'; }
    const option = (kind: PermissionOptionKind): string | undefined =>
      request.options.find((one) => one.kind === kind)?.optionId;
    const allow = option('allow_once');
    const reject = option('reject_once');
    const offered = confirmationOptions(request.options);
    const toolCallId = request.toolCall.toolCallId;
    const requestId = `${toolCallId}:permission`;

    const answered = new Promise<PermissionAnswer>((resolve) => {
      permissions.set(toolCallId, {
        ...(finish === undefined ? {} : { finish }),
        requestId,
        ...(allow === undefined ? {} : { allow }),
        ...(reject === undefined ? {} : { reject }),
        offered,
        settle: resolve,
      });
    });

    /*
     * The row, if the server asked without announcing the call first.
     *
     * Usually the `tool_call` update arrived before this and the part is the
     * one a client already draws, so it is found rather than replaced and only
     * its state moves.
     */
    const turnId = mapping?.turnId ?? '';
    const existing = mapping?.parts.find((one) => one.id === toolCallId);
    const call = existing === undefined ? {
      toolCallId,
      toolName: request.toolCall.name ?? toolLabel(request.toolCall.title ?? toolCallId),
      displayName: toolLabel(request.toolCall.title ?? request.toolCall.name ?? toolCallId),
    } as Bag : bag(bag(existing).toolCall);
    const rawInput = request.toolCall.rawInput;
    if (call.toolInput === undefined && rawInput !== undefined && rawInput !== null) {
      const input = call.contributor === undefined ? rawInput : argumentsOf(rawInput);
      if (input !== undefined) call.toolInput = JSON.stringify(input);
    }
    call.status = 'pending-confirmation';
    call.invocationMessage = toolLabel(String(request.toolCall.title ?? call.toolName));
    call.confirmationTitle = toolLabel(String(request.toolCall.title ?? call.displayName));
    if (offered.length > 0) call.options = offered;
    delete call.confirmed;
    if (existing === undefined && mapping !== undefined) {
      mapping.parts.push({ id: toolCallId, kind: 'toolCall', toolCall: call });
      emit('chat', {
        type: 'chat/toolCallStart', turnId, toolCallId,
        toolName: call.toolName, displayName: call.displayName,
      });
    }
    /*
     * The call put back to `pending-confirmation`, with the choices on it.
     *
     * Sent even when the call was announced as running: a ready with no
     * `confirmed` is what moves a running call back to a question, and a
     * client that saw only the input-needed entry would draw the row as
     * running while the server waits.
     */
    emit('chat', {
      type: 'chat/toolCallReady', turnId, toolCallId,
      invocationMessage: call.invocationMessage,
      ...(call.toolInput === undefined ? {} : { toolInput: call.toolInput }),
      confirmationTitle: call.confirmationTitle,
      ...(offered.length > 0 ? { options: offered } : {}),
    });
    emit('session', {
      type: 'session/inputNeededSet',
      request: { id: requestId, chat: start.chatUri, kind: 'toolConfirmation', turnId, toolCall: call },
    });
    doing('Waiting on you');
    touch();
    return answered;
  };

  /**
   * The machine this session was told to run in, as something to spawn.
   *
   * A session whose settings name a computer runs the server there, through
   * the port the host carries - decision
   * `a-backend-reaches-a-computer-through-a-port`. A name that cannot be
   * reached throws rather than falling back to this host: a session that asked
   * for a sandbox and silently ran outside one is worse than one that did not
   * start.
   */
  const placed = async (): Promise<Spawn | undefined> => {
    // Trimmed and emptiness-checked in one place, because the computer plugin's
    // schema says an empty value runs on the host and that arrives as often as
    // an absent one does.
    const said = machineAsked(start);
    if (said === undefined) return undefined;
    const named = /^computer:\/\/([^/\s]+)$/.exec(said);
    if (named === null) throw new Error(`${said} is not a computer URI; a session runs in computer://<id>`);
    const id = named[1] as string;
    if (start.computers === undefined) {
      throw new Error(`This session asked to run in ${id}, and this host has no computer plugin to run it in`);
    }
    /*
     * No `cwd` here: `where` is this host's directory, and the only paths that
     * mean anything inside the machine are its own. The port uses the
     * machine's working directory when the caller names none.
     */
    const spawn = await start.computers.how(id, {
      command: options.command,
      ...(options.args === undefined ? {} : { args: options.args }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    if (spawn === undefined) throw new Error(`There is no computer called ${id}`);
    return spawn;
  };

  /**
   * The MCP servers the session opens with, in ACP's shape.
   *
   * The host's configured servers, less any the agent's `mcpCapabilities` do
   * not accept, and the host's tools as one HTTP server of its own unless
   * `hostTools` is off. Each server left out is logged.
   */
  const mcpServersFor = async (capabilities: McpCapabilities | null | undefined): Promise<McpServer[]> => {
    const servers: McpServer[] = [];
    const pairs = (record: Record<string, string> | undefined): { name: string; value: string }[] =>
      Object.entries(record ?? {}).map(([name, value]) => ({ name, value }));
    for (const [name, one] of Object.entries(start.mcpServers ?? {})) {
      if (one.type === 'stdio') {
        servers.push({ name, command: one.command, args: one.args ?? [], env: pairs(one.env) });
      }
      else if (capabilities?.http === true) {
        servers.push({ type: 'http', name, url: one.url, headers: pairs(one.headers) });
      }
      else {
        console.error(`${provider}: ${name} is an http MCP server and this ACP server does not take them; left out`);
      }
    }
    if (options.hostTools === false || start.toolsServer === undefined) return servers;
    if (capabilities?.http !== true) {
      console.error(`${provider}: this ACP server takes no http MCP servers, so the host's tools are not offered to it`);
      return servers;
    }
    toolsEndpoint?.close();
    toolsEndpoint = await start.toolsServer(runClientTool);
    toolsEndpoint.setTools(offered.tools());
    servers.push({ type: 'http', name: 'ahp', url: toolsEndpoint.url, headers: pairs(toolsEndpoint.headers) });
    return servers;
  };

  /**
   * Spawn the server, hand it a client, and open the one session on it.
   *
   * One promise for the whole of it, so a second turn that arrives while the
   * first is still shaking hands waits on the same server rather than spawning
   * another. A failure clears it, so the next turn tries again.
   *
   * A resume is a `session/load` rather than a `session/new`, and only a server
   * that advertised it can be asked: silently starting a new conversation
   * instead would be a resumed session that had lost everything it was resumed
   * for, with nothing on screen saying so.
   */
  const open = (): Promise<{ connection: AcpConnection; sessionId: string }> => {
    invalidateIdleTimer();
    if (opening !== undefined) return opening;
    const pending = (async () => {
      await retirement;
      if (retirementFailure !== undefined) throw retirementFailure;
      if (closed) throw new Error(`${provider}: the session is closed`);
      const claimedId = acpSessionId ?? start.resume;
      if (claimedId !== undefined) await start.claimSessionId?.(claimedId);
      const moved = await placed();
      if (closed) throw new Error(`${provider}: the session is closed`);
      const connection = connectAcp({
        customInstructions: instructions !== undefined,
        command: moved?.command ?? options.command,
        ...(moved !== undefined
          ? { args: moved.args }
          : options.args === undefined ? {} : { args: options.args }),
        ...(moved?.env !== undefined
          ? { env: moved.env }
          : moved === undefined && options.env !== undefined ? { env: options.env } : {}),
        ...(moved?.cwd !== undefined ? { cwd: moved.cwd } : moved === undefined ? { cwd: where } : {}),
        handlers: {
          update: receivedUpdate,
          permission: askPermission,
          elicit: inputs.create,
          // Each half only where the session has what it needs: an
          // unadvertised capability is a request a conformant server never
          // makes, and one with nothing behind it would throw.
          ...(start.resources === undefined
            ? {}
            : {
                readTextFile,
                ...(start.resources.write === undefined ? {} : { writeTextFile }),
              }),
          ...(start.terminals === undefined
            ? {}
            : { createTerminal: openTerminal, terminalOutput, waitForTerminalExit, killTerminal, releaseTerminal }),
        },
      });
      live = connection;
      // A server that dies between turns is let go, so the next turn spawns
      // another rather than prompting a process that is no longer there.
      void connection.ended.then(() => {
        if (live !== connection) return;
        live = undefined;
        opening = undefined;
        inputs.cancel();
      });
      const handshake = await connection.initialize();
      supportsActiveSteering = provider === 'codex' && bag(handshake._meta?.steering).activeOnly === true;
      if (closed || live !== connection) throw new Error(`${provider}: the session closed while the ACP server was opening`);
      supportsSessionLoad = handshake.agentCapabilities?.loadSession === true;
      const instructionMeta = customInstructionsMeta(instructions, handshake);
      const extra = start.additional !== undefined && start.additional.length > 0
        ? { additionalDirectories: start.additional }
        : {};
      const mcpServers = await mcpServersFor(handshake.agentCapabilities?.mcpCapabilities);
      if (closed || live !== connection) throw new Error(`${provider}: the session closed while the ACP server was opening`);
      const requestedMode = settings.permissionMode;
      const resume = acpSessionId ?? start.resume;
      if (resume !== undefined) {
        if (handshake.agentCapabilities?.loadSession !== true) {
          throw new Error(`${provider}: this ACP server cannot load a session, so "${resume}" cannot be resumed`);
        }
        const loaded = await connection.loadSession({
          ...customInstructionsMeta(instructions, handshake, true),
          ...(refreshInstructions ? { _meta: { ...customInstructionsMeta(instructions, handshake, true)._meta, 'ahpd.refreshClientSystemInstructions': true } } : {}),
          sessionId: resume,
          cwd: where,
          mcpServers,
          ...extra,
        });
        refreshInstructions = false;
        acpSessionId = resume;
        learnModes(loaded.modes);
        learnOffers(loaded.configOptions);
        start.onHandshake?.();
      }
      else {
        const created = await connection.newSession({
          ...instructionMeta,
          cwd: where,
          mcpServers,
          ...extra,
        });
        await start.claimSessionId?.(created.sessionId);
        if (closed) throw new Error(`${provider}: the session closed while claiming its identity`);
        acpSessionId = created.sessionId;
        learnModes(created.modes);
        learnOffers(created.configOptions);
        start.onHandshake?.();
      }
      if (typeof requestedMode === 'string' && requestedMode !== settings.permissionMode) {
        await connection.setSessionMode({ sessionId: acpSessionId, modeId: requestedMode });
        settings.permissionMode = requestedMode;
        if (modes !== undefined) modes = { ...modes, currentModeId: requestedMode };
      }
      /*
       * The catalogue's record starts here, where the server has named the
       * session and what it said is known. The turn already running is attached
       * because `begin` opens it before the server does, and a transcript that
       * dropped the first turn would be a conversation missing its question.
       */
      record = record ?? watchSession({
        provider,
        id: acpSessionId,
        cwd: where,
        additional: start.additional ?? [],
        title,
      });
      record.formatVersion = 2;
      if (watchedTurn !== undefined && !record.turns.includes(watchedTurn)) record.turns.push(watchedTurn);
      catalog?.save(record, hostId);
      return { connection, sessionId: acpSessionId };
    })();
    opening = pending;
    return pending;
  };

  /** Open a turn on the wire, before the prompt is sent. */
  const openTurn = (
    turnId: string,
    text: string,
    from: MessageFrom | undefined,
    queuedMessageId: string | undefined,
  ): void => {
    active = {
      id: turnId,
      startedAt: new Date().toISOString(),
      message: {
        text,
        ...(from?.origin !== undefined ? { origin: from.origin } : {}),
        ...(from?.attachments !== undefined ? { attachments: from.attachments } : {}),
        ...(from?._meta !== undefined ? { _meta: from._meta } : {}),
      },
      responseParts: [],
    };
    mapping = {
      turnId,
      parts: active.responseParts as Bag[],
      calls: new Map(),
      clientOf: offered.clientOf,
      outputs: new ToolOutputs(outputDirectory(options.stateDirectory), `${provider}:${hostId}`, turnId),
      // From where the last update left the session's books, so this turn's
      // cost is its own and not the session's whole.
      ...(cumulative !== undefined ? { costAtStart: cumulative } : {}),
    };
    watchedTurn = {
      turnId,
      startedAt: String(active.startedAt),
      message: {
        text,
        ...(from?.origin !== undefined ? { origin: from.origin } : {}),
        ...(from?.attachments !== undefined ? { attachments: from.attachments } : {}),
      },
      state: 'complete',
      updates: [],
      responseParts: active.responseParts as Bag[],
    };
    if (record !== undefined) {
      record.turns.push(watchedTurn);
    }
    emit('chat', {
      type: 'chat/turnStarted',
      turnId,
      startedAt: active.startedAt,
      message: active.message,
      ...(queuedMessageId !== undefined ? { queuedMessageId } : {}),
    });
    doing('Thinking');
  };

  const cancelPermissions = (): void => {
    for (const held of permissions.values()) {
      emit('session', { type: 'session/inputNeededRemoved', id: held.requestId });
      held.settle('cancelled');
    }
    permissions.clear();
  };

  /**
   * End the running turn, whoever ended it.
   *
   * The stop reason is the server's, not this bridge's: a prompt that came
   * back `cancelled` ends as a cancelled turn, and anything else the server
   * called a stop ends the turn complete. A connection that failed before a
   * stop reason arrived is an error, with the reason on the turn.
   */
  const finish = (turnId: string, ending: 'complete' | 'cancelled' | 'error', why?: string, providerError?: unknown): void => {
    const turn = active;
    if (turn === undefined || String(turn.id) !== turnId) return;
    if (ending !== 'complete') inputs.cancel(turnId);
    cancelPermissions();
    doing(undefined);
    const duration = Date.now() - Date.parse(String(turn.startedAt));
    turn.state = ending;
    turn.duration = duration;
    turns.push(turn);
    // The watched turn is sealed here, which is what makes a transcript a
    // record of turns rather than of one long stream of updates.
    if (watchedTurn !== undefined && watchedTurn.turnId === turnId) {
      watchedTurn.state = ending;
      watchedTurn.duration = Number.isFinite(duration) ? duration : 0;
      watchedTurn = undefined;
    }
    try {
      if (record !== undefined) catalog?.save(record, hostId);
    } catch (error) {
      ending = 'error';
      why = `Unable to save ACP session state: ${messageOf(error)}`;
      turn.state = ending;
      const watched = record?.turns.find((one) => one.turnId === turnId);
      if (watched !== undefined) watched.state = ending;
    }
    // Before the ending action, not after: the host reads `status()` as it
    // passes that action on, and a turn still active there reads as running.
    active = undefined;
    if (mapping?.cost !== undefined) cumulative = mapping.cost.amount;
    mapping = undefined;
    offered.release('The turn ended before a client answered this tool call');
    cancelRequested = false;
    if (ending === 'complete') emit('chat', { type: 'chat/turnComplete', turnId, duration });
    else if (ending === 'cancelled') emit('chat', { type: 'chat/turnCancelled', turnId, duration });
    else {
      const message = why === undefined || why === '' ? 'The ACP server did not answer' : why;
      failed = message;
      const error = providerError === undefined ? { errorType: 'turnFailed', message } : modelTurnError(message, providerError);
      const part = { kind: 'error', error };
      (turn.responseParts as Bag[]).push(part);
      emit('chat', { type: 'chat/error', turnId, duration, part });
    }
    touch();
    // Somebody stopping a turn is stopping this conversation; a queued message
    // behind it is the opposite of what they asked for.
    if (ending !== 'cancelled') startNext();
  };

  /**
   * Point the server at the model the turn asked for, before the prompt.
   *
   */
  const chooseModel = async (
    held: { connection: AcpConnection; sessionId: string },
    chosen: Chosen | undefined,
  ): Promise<void> => {
    if (chosen === undefined) return;
    const option = modelOption();
    // A choice the server cannot take is a turn that would run on the wrong
    // model, so it fails rather than prompts.
    if (option === undefined) {
      throw new Error(`${provider}: this ACP server names no model option, so "${chosen.id}" cannot be chosen`);
    }
    await applyModelOption(held, option.id, chosen.id);
    if (provider !== 'codex') return;
    if (typeof chosen.config?.thinkingLevel === 'string') {
      await applyModelOption(held, 'reasoning_effort', chosen.config.thinkingLevel);
    }
    if (chosen.config?.speed !== undefined) {
      if (chosen.config.speed !== 'fast' && chosen.config.speed !== 'standard') {
        throw new Error(`Unsupported Codex speed: ${String(chosen.config.speed)}`);
      }
      await applyModelOption(held, 'fast-mode', chosen.config.speed === 'fast' ? 'on' : 'off');
    }
  };

  const applyModelOption = async (
    held: { connection: AcpConnection; sessionId: string },
    id: string,
    value: string,
  ): Promise<void> => {
    const option = offers.find((candidate): candidate is SessionConfigOption & { type: 'select' } =>
      candidate.id === id && candidate.type === 'select');
    if (option === undefined) {
      throw new Error(`${provider}: the current model does not offer ${id} value "${value}"`);
    }
    if (option.currentValue === value) return;
    const answer = await held.connection.setSessionConfigOption({
      sessionId: held.sessionId, configId: option.id, value,
    });
    learnOffers(answer.configOptions);
  };

  /**
   * What the prompt response said the turn used, as its last report.
   *
   * ACP counts no tokens per call, so the response is the only place a turn's
   * counts appear, and they arrive with the turn already over - which is why
   * this goes out before the ending action, the way the reports during the
   * turn did: the host reads `status()` as that action passes, and a usage is
   * hung on the turn that is still running.
   *
   * The cost the updates carried is kept rather than replaced, because tokens
   * are one measurement and the price of them another and this response names
   * no price at all. A response with no usage therefore says the cost on its
   * own, and one that reported neither says nothing, because what the updates
   * already sent stands.
   */
  const saidUsage = (usage: Usage | null | undefined, meta: unknown): void => {
    const turn = active;
    const held = mapping;
    if (turn === undefined || held === undefined) return;
    const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
    const requests = provider === 'codex' ? codexRequestUsage(bag(meta).codexModelRequests) : undefined;
    const wrote = num(usage?.cachedWriteTokens);
    const thought = num(usage?.thoughtTokens);
    const price = held.cost === undefined
      ? undefined
      : { amount: held.cost.amount - (held.costAtStart ?? 0), currency: held.cost.currency };
    const said: Bag = {
      ...(num(usage?.inputTokens) !== undefined ? { inputTokens: num(usage?.inputTokens) } : {}),
      ...(num(usage?.outputTokens) !== undefined ? { outputTokens: num(usage?.outputTokens) } : {}),
      ...(num(usage?.cachedReadTokens) !== undefined ? { cacheReadTokens: num(usage?.cachedReadTokens) } : {}),
      /*
       * Cache writes and thinking ride `_meta`, which is where the protocol
       * carries a measurement it names no field for, and where the other
       * backends already put both.
       */
      ...(wrote !== undefined || thought !== undefined || price !== undefined || requests !== undefined
        ? {
            _meta: {
              ...(wrote !== undefined ? { cacheWriteTokens: wrote } : {}),
              ...(thought !== undefined ? { reasoningTokens: thought } : {}),
              ...(price !== undefined ? { cost: price } : {}),
              ...(requests !== undefined ? { modelRequests: requests } : {}),
            },
          }
        : {}),
    };
    if (Object.keys(said).length === 0) return;
    turn.usage = said;
    emit('chat', { type: 'chat/usage', turnId: String(turn.id), usage: said });
  };

  /**
   * One turn: the prompt is sent, and what comes back ends it.
   *
   * A cancel that arrived while the server was still being opened ends the
   * turn without a prompt at all, because there is nothing running to stop.
   */
  const run = async (turnId: string, text: string, chosen: Chosen | undefined): Promise<void> => {
    try {
      const completed = await start.beginWork?.({ kind: 'prompt', operationId: crypto.randomUUID() });
      if (closed || active === undefined || String(active.id) !== turnId) { await completed?.(); return; }
      const held = await open();
      if (closed || active === undefined || String(active.id) !== turnId) return;
      if (cancelRequested) {
        await completed?.();
        finish(turnId, 'cancelled');
        return;
      }
      await chooseModel(held, chosen);
      if (mapping !== undefined) mapping.prompted = true;
      const attachments = attachmentBlocks(embeddedAttachments(bag(active.message).attachments));
      const capabilities = (await held.connection.initialize()).agentCapabilities?.promptCapabilities;
      if (attachments.some((part) => part.type === 'image') && !capabilities?.image) throw new Error('This ACP agent does not support image prompts');
      if (attachments.some((part) => part.type === 'resource') && !capabilities?.embeddedContext) throw new Error('This ACP agent does not support embedded files');
      const response = await held.connection.prompt(held.sessionId, text, attachments);
      saidUsage(response.usage, response._meta);
      await questionWork.ready();
      const unfinishedTools = mapping?.parts.some((part) => part.kind === 'toolCall' && bag(part.toolCall).status === 'running') ?? false;
      if (!unfinishedTools && !offered.busy()) await completed?.();
      finish(turnId, cancelRequested || response.stopReason === 'cancelled' ? 'cancelled' : 'complete');
    }
    catch (why: unknown) {
      // The opening is cleared so the next turn spawns a server again rather
      // than awaiting a promise that will never resolve, and the connection is
      // closed so the failed attempt does not leave a subprocess behind.
      opening = undefined;
      const connection = live;
      live = undefined;
      inputs.cancel();
      try { await connection?.close(); }
      catch (error: unknown) { retirementFailure = new Error(`${provider}: ACP shutdown failed: ${messageOf(error)}`); }
      finish(turnId, 'error', messageOf(why), why);
    }
  };

  /**
   * One shell command, run by the host rather than asked of the server.
   *
   * `!ls` is a person's command, not a prompt: the host spawns the shell and
   * hands back what it printed, so nothing here reaches the ACP server. The
   * turn is still this chat's and still a turn - it opens, carries one tool
   * call and completes - which is what puts the command and its output in the
   * transcript beside the conversation it interrupted.
   *
   * The ACP connection is not touched: a server that is mid-prompt is not
   * asked to stop, and one that is idle stays idle. Any `session/update` that
   * arrives meanwhile is dropped, because `mapping` is deliberately cleared
   * while a command runs - there is no model turn for it to belong to.
   */
  const controlled = async <T extends boolean | string>(operation: () => Promise<T>): Promise<T> => {
    if (start.beginWork === undefined) return operation();
    const finish = await start.beginWork({ kind: 'provider-control', operationId: crypto.randomUUID() });
    if (closed) { await finish?.(); throw new Error('The session was disposed before the control was applied'); }
    const result = await operation();
    if (result === true) await finish?.();
    return result;
  };

  const runCommand = (
    turnId: string,
    command: string,
    run: (toolCallId: string) => Promise<Ran>,
    queuedMessageId?: string,
  ): void => {
    if (start.workProfile === 'local-executor-v1') throw new Error('Use the attached Anton client tools for commands');
    if (closed || active !== undefined) return;
    invalidateIdleTimer();
    cancelRequested = false;
    failed = undefined;
    if (title === UNTITLED && command !== '') {
      title = command.slice(0, 60);
      if (record !== undefined) record.title = title;
      emit('session', { type: 'session/titleChanged', title });
    }
    const began = Date.now();
    const toolCallId = `${turnId}:command`;
    /*
     * `terminal` as the name, which is what a client draws a shell by.
     *
     * The call is held as the turn's one part, so a client that subscribes
     * after the command finished reads the row from the snapshot rather than
     * the actions it missed.
     */
    const call: Bag = {
      toolCallId,
      toolName: 'terminal',
      displayName: 'Terminal',
      intention: toolLabel(command),
      invocationMessage: toolLabel(command),
      toolInput: command,
      confirmed: 'not-needed',
      status: 'running',
    };
    const part: Bag = { id: toolCallId, kind: 'toolCall', toolCall: call };
    active = {
      id: turnId,
      startedAt: new Date(began).toISOString(),
      message: { text: `!${command}`, origin: { kind: 'user' } },
      responseParts: [part],
    };
    // No ACP turn is running, so a stray `session/update` has nothing to be
    // mapped into and is dropped rather than written into this shell's turn.
    mapping = undefined;
    emit('chat', {
      type: 'chat/turnStarted', turnId, startedAt: active.startedAt, message: active.message,
      ...(queuedMessageId !== undefined ? { queuedMessageId } : {}),
    });
    emit('chat', {
      type: 'chat/toolCallStart', turnId, toolCallId, toolName: 'terminal', displayName: 'Terminal', intention: toolLabel(command),
    });
    emit('chat', {
      type: 'chat/toolCallReady', turnId, toolCallId, invocationMessage: toolLabel(command), confirmed: 'not-needed', toolInput: command,
    });
    doing('Running');
    touch();
    void run(toolCallId).then((done) => {
      if (active === undefined || String(active.id) !== turnId) return;
      const output = new ToolOutputs(outputDirectory(options.stateDirectory), `${provider}:${hostId}`, turnId).update({
        sessionUpdate: 'tool_call_update', toolCallId,
        content: [{ type: 'content', content: { type: 'text', text: done.output } }],
      });
      const blocks = output.sessionUpdate === 'tool_call_update' ? contentBlocks(output.content) : [];
      const preview = blocks.filter((block) => block.type === 'text').map((block) => String(block.text)).join('\n');
      /*
       * The terminal first, so a client can watch the output arrive, then the
       * text it printed. `content` replaces rather than appends, so the two go
       * out together in the one action that closes the row.
       */
      const content: Bag[] = [
        ...(done.terminal === undefined ? [] : [{
          type: 'terminal',
          resource: done.terminal,
          title: 'Terminal',
          // Pipes, not a pseudoterminal: a client reads this to decide whether
          // the preview needs VT parsing.
          isPty: false,
          result: {
            ...(done.code !== undefined ? { exitCode: done.code } : {}),
            ...(preview === '' ? {} : { preview }),
          },
        }]),
        ...(done.output === '' ? [] : blocks),
      ];
      const result: Bag = {
        success: done.success,
        pastTenseMessage: done.said,
        content,
        ...(done.success ? {} : { error: { message: done.said } }),
      };
      // Into the part as well, so the snapshot a late subscriber reads holds
      // the finished call rather than the `running` one it was opened with.
      Object.assign(call, result, { status: 'completed', confirmed: 'not-needed' });
      emit('chat', { type: 'chat/toolCallComplete', turnId, toolCallId, result });
      const turn = active;
      const duration = Date.now() - began;
      turn.state = done.success ? 'complete' : 'error';
      turn.duration = duration;
      turns.push(turn);
      active = undefined;
      if (!done.success) failed = done.said;
      /*
       * The turn closes like any other.
       *
       * A shell command is a turn of this chat, so a client that watched it
       * needs the same completion a model's answer gets; without it the row
       * stays open on screen while the session already counts it as done.
       */
      emit('chat', { type: 'chat/turnComplete', turnId, duration });
      doing(undefined);
      touch();
      startNext();
    }).catch((error: unknown) => {
      if (active !== undefined && String(active.id) === turnId) finish(turnId, 'error', messageOf(error));
    });
  };

  /** Begin a turn, once the session is free. */
  const begin = (
    turnId: string,
    text: string,
    model: Chosen | undefined,
    from: MessageFrom | undefined,
    queuedMessageId?: string,
  ): void => {
    if (closed || active !== undefined) return;
    invalidateIdleTimer();
    cancelRequested = false;
    failed = undefined;
    if (title === UNTITLED && text !== '') {
      title = text.slice(0, 60);
      if (record !== undefined) record.title = title;
      // Said, because a client that opened the session holds the old one.
      emit('session', { type: 'session/titleChanged', title });
    }
    openTurn(turnId, text, from, queuedMessageId);
    void run(turnId, text, model);
  };

  /**
   * The head of the queue, once there is nothing running.
   *
   * A queued `!command` is *run* rather than sent: `ran` queued the command
   * itself when a turn was already running, and handing its text to the server
   * as a prompt is the one thing the `!` prefix exists not to do.
   */
  const startNext = (): void => {
    if (active !== undefined || closed || steering.busy()) return;
    const next = queued.shift();
    if (next === undefined) return;
    const held = bag(next.command);
    const typed = typeof held.text === 'string' ? held.text : undefined;
    if (typed !== undefined && typeof held.run === 'function') {
      runCommand(crypto.randomUUID(), typed, held.run as (toolCallId: string) => Promise<Ran>, String(next.id));
      return;
    }
    const message = bag(next.message);
    begin(
      crypto.randomUUID(),
      String(message.text ?? ''),
      next.model as Chosen | undefined,
      next.from as MessageFrom | undefined,
      String(next.id),
    );
  };

  return {
    supportsAttachments: true,
    uri: start.uri,
    chatUri: start.chatUri,

    /**
     * The models this session can run a turn on.
     *
     * Read from the server's own model option, because only it knows what it
     * serves. Before the session has opened there is no honest answer but an
     * empty list: the agent's `probe` cannot know either, ACP advertising
     * models on `session/new` rather than on `initialize`.
     */
    models: () => {
      const option = modelOption();
      return option === undefined ? [] : choicesOf(option).map((choice) => ({ id: choice.value, name: choice.name }));
    },
    agentId: () => acpSessionId,
    customizations: () => [...seeds, ...commands],
    allTurns: () => turns,
    status,
    activity: () => activity,
    title: () => title,
    modifiedAt: () => modified,
    workingDirectories: () => [`file://${where}`],

    sessionState: () => ({
      resource: start.uri,
      provider,
      title,
      status: status(),
      lifecycle: 'ready',
      inputNeeded: structuredClone([...pendingInputs.values()]),
      defaultChat: start.chatUri,
      chats: [{ resource: start.chatUri, title }],
      workingDirectories: [`file://${where}`],
      customizations: [...seeds, ...commands],
      ...(activity !== undefined ? { activity } : {}),
      // The schema *and* what is in force: a client reads
      // `config.schema.properties` for the controls and `config.values` for
      // where each one sits. The schema carries the server's modes once they
      // are known, so `permissionMode` has an enum exactly when it can have one.
      config: { schema: schemaOf(), values: { ...settings } },
    }),

    chatState: () => ({
      resource: start.chatUri,
      title,
      status: status(),
      modifiedAt: modified,
      turns,
      ...(active !== undefined ? { activeTurn: active } : {}),
      ...(activity !== undefined ? { activity } : {}),
      ...(draft !== undefined ? { draft } : {}),
      queuedMessages: queued.map((held) => ({ id: held.id, message: held.message })),
      ...(steering.pending() === undefined ? {} : { steeringMessage: steering.pending() }),
      _meta: { 'ahpd.humanSteering': steering.metadata() },
    }),

    begin: (turnId, text, model, from) => begin(turnId, text, model, from),
    steer: (id, text) => {
      if (!supportsActiveSteering || active === undefined || mapping?.prompted !== true || closed || cancelRequested) return false;
      return steering.steer(id, text, String(active.id));
    },

    /**
     * A person's `!command`, run by the host in one of its own shells.
     *
     * An ACP server has no shell turn of its own, so this turn belongs to the
     * bridge: the host spawns the shell and this session opens the turn around
     * it. The command waits its turn when one is already running, because a
     * shell that jumped the queue would run against a tree the turn in front
     * of it is still editing - and what waits is the command, not its text, so
     * `startNext` runs it rather than asking the server about `!ping`.
     */
    ran: (turnId, command, run, queuedAs) => {
      if (start.workProfile === 'local-executor-v1') throw new Error('Use the attached Anton client tools for commands');
      if (active !== undefined || (queuedAs !== undefined && queued.length > 0)) {
        const id = queuedAs ?? turnId;
        const message: Bag = { text: `!${command}`, origin: { kind: 'user' } };
        const entry: Bag = { id, command: { text: command, run }, message };
        const at = queued.findIndex((held) => held.id === id);
        if (at >= 0) queued[at] = entry;
        else queued.push(entry);
        emit('chat', { type: 'chat/pendingMessageSet', kind: 'queued', id, message });
        touch();
        return;
      }
      runCommand(turnId, command, run, queuedAs);
    },

    /**
     * Stop the running turn.
     *
     * The ACP cancel notification is what a server stops on, and the `cancelled`
     * stop reason it answers the prompt with is what emits `chat/turnCancelled`
     * exactly once. This must not send one of its own, or a client sees two.
     */
    cancel: (turnId) => {
      asynchronous.cancel();
      const turn = active;
      if (turn === undefined || String(turn.id) !== turnId) return;
      cancelRequested = true;
      doing('Cancelling');
      inputs.cancel(turnId);
      cancelPermissions();
      offered.release('The turn was cancelled before a client answered this tool call');
      const connection = live;
      if (connection !== undefined && acpSessionId !== undefined) {
        // Fire and forget: the prompt's own resolution is what ends the turn.
        void connection.cancel(acpSessionId).catch(() => {});
      }
    },

    queue: (id, text, model, from) => {
      const entry: Bag = {
        id,
        message: { text, ...(from?.attachments !== undefined ? { attachments: from.attachments } : {}) },
        ...(model !== undefined ? { model } : {}),
        ...(from !== undefined ? { from } : {}),
      };
      const at = queued.findIndex((held) => held.id === id);
      if (at >= 0) queued[at] = entry;
      else queued.push(entry);
      emit('chat', { type: 'chat/pendingMessageSet', kind: 'queued', id, message: entry.message });
      touch();
      startNext();
    },

    unqueue: (id) => {
      const at = queued.findIndex((held) => held.id === id);
      if (at < 0) return;
      queued.splice(at, 1);
      emit('chat', { type: 'chat/pendingMessageRemoved', kind: 'queued', id });
      touch();
    },

    reorder: (order) => {
      const byId = new Map(queued.map((held) => [String(held.id), held]));
      const seen = new Set<string>();
      const moved: Bag[] = [];
      for (const id of order) {
        const held = byId.get(id);
        if (held === undefined || seen.has(id)) continue;
        seen.add(id);
        moved.push(held);
      }
      // Anything the order did not name keeps its place behind what it did.
      for (const held of queued) if (!seen.has(String(held.id))) moved.push(held);
      queued.length = 0;
      queued.push(...moved);
      emit('chat', { type: 'chat/queuedMessagesReordered', order: moved.map((held) => String(held.id)) });
      touch();
    },

    // Held by the session, so two people on one chat see each other's.
    setDraft: (next) => {
      if (JSON.stringify(next) === JSON.stringify(draft)) return;
      draft = next;
      emit('chat', { type: 'chat/draftChanged', ...(next !== undefined ? { draft: next } : {}) });
    },

    /**
     * A person's answer to the permission the server is waiting on.
     *
     * Found by the tool call the entry names rather than assumed to be the one
     * held, because two calls can be waiting at once and answering the wrong
     * one is worse than answering none. The option picked is sent when the
     * server offered it and it is of the answer's kind; otherwise the once
     * option of that kind, and with none the request is refused instead, with
     * the person's answer standing as the reason.
     */
    confirm: (toolCallId, approved, optionId) => {
      const held = permissions.get(toolCallId);
      if (held === undefined) return;
      permissions.delete(toolCallId);
      emit('session', { type: 'session/inputNeededRemoved', id: held.requestId });
      const picked = held.offered.find((one) => one.id === optionId && one.kind === (approved ? 'approve' : 'deny'));
      const part = mapping?.parts.find((one) => one.id === toolCallId);
      if (part !== undefined) {
        const call = bag(bag(part).toolCall);
        call.status = approved ? 'running' : 'cancelled';
        if (approved) call.confirmed = 'user-action';
        delete call.options;
        delete call.confirmationTitle;
        if (picked !== undefined) call.selectedOption = picked;
      }
      emit('chat', {
        type: 'chat/toolCallConfirmed',
        turnId: mapping?.turnId,
        toolCallId,
        approved,
        ...(approved ? { confirmed: 'user-action' } : {}),
        ...(picked === undefined ? {} : { selectedOptionId: picked.id }),
      });
      const chosen = picked?.id ?? (approved ? held.allow : held.reject);
      held.settle(chosen === undefined ? 'cancelled' : { optionId: chosen });
      void held.finish?.().catch(() => {});
      doing(approved ? 'Running' : 'Thinking');
      touch();
    },

    answer: (id, accepted, answers) => {
      const isAsync = asynchronous.has(id);
      if (isAsync) questionWork.check(id);
      const answer = asynchronous.has(id)
        ? asynchronous.answer(id, accepted, answers)
        : inputs.answer(id, accepted, answers);
      if (isAsync) questionWork.complete(id);
      touch();
      return answer;
    },

    /**
     * Take a config value, in the server's own terms.
     *
     * Two keys are this backend's: `permissionMode` is the server's mode, and
     * `model` is its model option. `model` is set here even though it is not a
     * schema property, because a model belongs to the turn rather than to the
     * conversation and a client may still send one. Anything else is refused
     * naming the key, because only this backend knows what it serves.
     */
    setConfig: async (key, value): Promise<true | string> => {
      if (start.workProfile === 'local-executor-v1' && !['model', 'permissionMode', 'effortLevel'].includes(key)) return 'The local executor profile is immutable';
      if (!['model', 'permissionMode'].includes(key)) return `${provider}: ${key} is not a config key this backend serves`;
      if (typeof value !== 'string') return `${provider}: ${key} takes a string`;
      return controlled(async (): Promise<true | string> => {
      if (key === 'permissionMode') {
        if (typeof value !== 'string') return `${provider}: permissionMode takes a string`;
        try {
          const held = await open();
          await held.connection.setSessionMode({ sessionId: held.sessionId, modeId: value });
          settings.permissionMode = value;
          if (modes !== undefined) modes = { ...modes, currentModeId: value };
          touch();
          return true;
        }
        catch (why: unknown) {
          return `${provider}: permissionMode was not set: ${messageOf(why)}`;
        }
      }
      if (key === 'model') {
        if (typeof value !== 'string') return `${provider}: model takes a string`;
        try {
          // Opened before the option is looked for: the server names its model
          // option on `session/new`, so a session that has not opened has not
          // been told what a model may be set to.
          const held = await open();
          const option = modelOption();
          if (option === undefined) {
            return `${provider}: this ACP server names no model option, so model cannot be set`;
          }
          const answer = await held.connection.setSessionConfigOption({
            sessionId: held.sessionId,
            configId: option.id,
            value,
          });
          learnOffers(answer.configOptions);
          settings.model = value;
          touch();
          return true;
        }
        catch (why: unknown) {
          return `${provider}: model was not set: ${messageOf(why)}`;
        }
      }
      return `${provider}: ${key} is not a config key this backend serves`;
      });
    },

    // Nothing here has a runtime switch and there are no MCP servers, so all
    // three refuse. False is a real answer: a control that reported success
    // and changed nothing would be worse than one that says no.
    setCustomizationEnabled: async () => false,
    startMcpServer: async () => false,
    stopMcpServer: async () => false,

    settings: () => ({ ...settings }),

    ...(provider === 'codex' ? { setSystemInstructions: async (next: string[]): Promise<void> => {
      if (closed || active !== undefined || queued.length > 0 || steering.busy()) throw new Error('Cannot update system instructions while this chat owns active work');
      if (live === undefined && acpSessionId === undefined && start.resume === undefined) {
        instructions = next.join('\n\n');
        await open();
        touch();
        return;
      }
      await open();
      if (!safelyIdle()) throw new Error('Cannot update system instructions while this chat owns active work');
      invalidateIdleTimer();
      const connection = live!;
      live = undefined;
      opening = undefined;
      toolsEndpoint?.close();
      toolsEndpoint = undefined;
      instructions = next.join('\n\n');
      refreshInstructions = true;
      const stopping = Promise.resolve().then(() => connection.close()).catch((error: unknown) => {
        retirementFailure = new Error(`ACP shutdown failed while updating instructions: ${messageOf(error)}`);
        throw retirementFailure;
      });
      retirement = stopping;
      await stopping;
      await open();
      touch();
    } } : {}),

    setTools: async (next) => {
      if (start.workProfile === 'local-executor-v1' && next.some((tool) => tool.run !== undefined || !/^anton-ahp_[A-Za-z0-9]+$/.test(tool.owner ?? '') || !tool.definition.name.startsWith(`${tool.owner}__`))) return false;
      const previous = offered.tools();
      const unchanged = previous.length === next.length && next.every((tool, index) => tool.owner === previous[index]!.owner
        && tool.run === previous[index]!.run && JSON.stringify(tool.definition) === JSON.stringify(previous[index]!.definition));
      if (unchanged && (toolsEndpoint !== undefined || !next.some((tool) => tool.owner !== undefined))) return true;
      return controlled(async () => {
      offered.set(next);
      if (toolsEndpoint === undefined && next.some((tool) => tool.owner !== undefined)) {
        await open();
      }
      if (toolsEndpoint === undefined) {
        scheduleIdleRetirement();
        return !next.some((tool) => tool.owner !== undefined);
      }
      toolsEndpoint.setTools(next);
      scheduleIdleRetirement();
      return true;
      });
    },
    toolCallOwner: (toolCallId) => offered.owner(toolCallId),
    completeToolCall: (toolCallId, clientId, result) => offered.complete(toolCallId, clientId, result),
    clientConnected: (clientId) => { offered.connected(clientId, true); },
    clientGone: (clientId) => {
      offered.connected(clientId, false);
      offered.release('The client that provides this tool is no longer here', clientId);
      scheduleIdleRetirement();
    },

    close: async () => {
      closed = true;
      invalidateIdleTimer();
      inputs.cancel();
      offered.release('The session closed before a client answered this tool call');
      toolsEndpoint?.close();
      toolsEndpoint = undefined;
      /*
       * Everything anybody is still waiting on is let go first.
       *
       * A permission is a subprocess blocked on a promise, and a shell the
       * server asked for is a process this host opened: closing the connection
       * without answering either leaves the first hanging and the second
       * running under nobody.
       */
      cancelPermissions();
      for (const held of terminals.values()) held.handle.release();
      terminals.clear();
      const connection = live;
      live = undefined;
      const gone = connection?.close();
      // The catalogue's record is deliberately kept: the server still holds the
      // conversation and the transcript a row opens onto is this process's own
      // record of it. Only the live connection goes.
      // A turn still open has nobody left to answer it.
      if (active !== undefined) finish(String(active.id), 'cancelled');
      await Promise.all([retirement, gone, opening?.catch(() => undefined)]);
      await questionWork.ready();
      if (retirementFailure !== undefined) throw retirementFailure;
    },
  };
}
