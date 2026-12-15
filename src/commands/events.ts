import { Command } from 'commander';
import http from 'node:http';
import crypto from 'node:crypto';
import { printJsonLine, isJsonMode, handleError, UsageError, emitStreamHeader } from '../utils/output.js';
import { intArg, stringArg, durationArg } from '../utils/arg-parsers.js';
import { parseDurationToMs } from '../utils/flags.js';
import { parseFilterExpr, matchClause, FilterSyntaxError, type FilterClause } from '../utils/filter.js';
import { SwitchBotMqttClient } from '../mqtt/client.js';
import { loadMqttAccount } from '../mqtt/account.js';
import { SinkDispatcher } from '../sinks/dispatcher.js';
import { StdoutSink } from '../sinks/stdout.js';
import { FileSink } from '../sinks/file.js';
import { WebhookSink } from '../sinks/webhook.js';
import { OpenClawSink } from '../sinks/openclaw.js';
import { TelegramSink } from '../sinks/telegram.js';
import { HomeAssistantSink } from '../sinks/homeassistant.js';
import { parseSinkEvent } from '../sinks/format.js';
import type { MqttSinkEvent } from '../sinks/types.js';
import { deviceHistoryStore } from '../mcp/device-history.js';

const DEFAULT_PORT = 3000;
const DEFAULT_PATH = '/';
const MAX_BODY_BYTES = 1_000_000;

/**
 * P6: unified-envelope schema version shared by webhook and MQTT event output.
 *
 * The same key set now appears on both `events tail` (webhook) and
 * `events mqtt-tail` (MQTT) output lines so downstream JSONL consumers can
 * use a single parser regardless of source. Old fields are kept for one
 * minor window so existing consumers keep working — see README and
 * CHANGELOG for the deprecation schedule.
 */
export const EVENTS_SCHEMA_VERSION = '1';

function extractEventId(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.eventId === 'string' && p.eventId.length > 0) return p.eventId;
  const ctx = p.context as Record<string, unknown> | undefined;
  if (ctx && typeof ctx.eventId === 'string' && ctx.eventId.length > 0) return ctx.eventId;
  return null;
}

function extractDeviceId(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  const ctx = (p.context as Record<string, unknown> | undefined) ?? p;
  const mac = ctx.deviceMac;
  if (typeof mac === 'string' && mac.length > 0) return mac;
  const id = ctx.deviceId;
  if (typeof id === 'string' && id.length > 0) return id;
  return null;
}

interface EventRecord {
  // Unified envelope (P6): also present on `events mqtt-tail` output so JSONL
  // consumers can key on `source` + `kind` to discriminate without probing
  // field presence.
  schemaVersion: typeof EVENTS_SCHEMA_VERSION;
  source: 'webhook';
  kind: 'event';
  t: string;
  eventId: string | null;
  deviceId: string | null;
  topic: string;            // alias for `path` — unified across webhook & mqtt
  payload: unknown;          // alias for `body` — unified across webhook & mqtt
  matchedKeys: string[];     // unified: clause keys that matched (empty = no filter or no match)
  // Legacy (deprecated as of v2.7; removed in v3.0):
  remote: string;
  path: string;
  body: unknown;
  matched: boolean;
}

function emitJsonStreamRecord<T extends { schemaVersion: string }>(record: T): void {
  const { schemaVersion, ...rest } = record as T & Record<string, unknown>;
  printJsonLine({ payloadVersion: schemaVersion, ...rest });
}

function matchFilterDetail(
  body: unknown,
  clauses: FilterClause[] | null,
): { matched: boolean; matchedKeys: string[] } {
  if (!clauses || clauses.length === 0) return { matched: true, matchedKeys: [] };
  if (!body || typeof body !== 'object') return { matched: false, matchedKeys: [] };
  const b = body as Record<string, unknown>;
  const ctx = (b.context ?? b) as Record<string, unknown>;
  const hitKeys: string[] = [];
  for (const c of clauses) {
    let candidate: string;
    if (c.key === 'deviceId') {
      const mac = ctx.deviceMac;
      const id = ctx.deviceId;
      candidate = String(
        typeof mac === 'string' && mac ? mac : typeof id === 'string' ? id : '',
      );
    } else {
      const t = ctx.deviceType;
      candidate = typeof t === 'string' ? t : '';
    }
    if (!matchClause(candidate, c)) return { matched: false, matchedKeys: [] };
    hitKeys.push(c.key);
  }
  return { matched: true, matchedKeys: hitKeys };
}

const EVENT_FILTER_KEYS = ['deviceId', 'type'] as const;

function parseFilter(flag: string | undefined): FilterClause[] | null {
  if (!flag) return null;
  try {
    return parseFilterExpr(flag, EVENT_FILTER_KEYS);
  } catch (e) {
    if (e instanceof FilterSyntaxError) {
      throw new UsageError(e.message);
    }
    throw e;
  }
}

export function startReceiver(
  port: number,
  pathMatch: string,
  filter: FilterClause[] | null,
  onEvent: (ev: EventRecord) => void,
): http.Server {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end('method not allowed');
      return;
    }
    if (req.url !== pathMatch && pathMatch !== '*') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let bailed = false;
    req.on('data', (c: Buffer) => {
      if (bailed) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        bailed = true;
        res.statusCode = 413;
        res.end('payload too large');
        // Drain remaining upload so the client can read the 413 response before
        // the connection closes naturally (avoids ECONNRESET racing the response).
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (bailed) return;
      const raw = Buffer.concat(chunks).toString('utf-8');
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        // keep raw
      }
      const { matched, matchedKeys } = matchFilterDetail(body, filter);
      const t = new Date().toISOString();
      const urlPath = req.url ?? '/';
      onEvent({
        schemaVersion: EVENTS_SCHEMA_VERSION,
        source: 'webhook',
        kind: 'event',
        t,
        eventId: extractEventId(body),
        deviceId: extractDeviceId(body),
        topic: urlPath,
        payload: body,
        matchedKeys,
        // Legacy mirror:
        remote: `${req.socket.remoteAddress ?? ''}:${req.socket.remotePort ?? ''}`,
        path: urlPath,
        body,
        matched,
      });
      res.statusCode = 204;
      res.end();
    });
  });
  server.listen(port);
  return server;
}

export function registerEventsCommand(program: Command): void {
  const events = program
    .command('events')
    .description('Receive SwitchBot device events — webhook receiver (tail) or MQTT stream (mqtt-tail)');

  events
    .command('tail')
    .description('Run a local HTTP receiver and print incoming webhook events as JSONL')
    .option('--port <n>', `Local port to listen on (default ${DEFAULT_PORT})`, intArg('--port', { min: 1, max: 65535 }), String(DEFAULT_PORT))
    .option('--path <p>', `HTTP path to match (default "${DEFAULT_PATH}"; use "*" for all paths)`, stringArg('--path'), DEFAULT_PATH)
    .option('--filter <expr>', 'Filter events by deviceId / type. Grammar: "key=value" (substring), "key~value" (substring), "key=/regex/" (regex). Comma-separated clauses are AND-ed.', stringArg('--filter'))
    .option('--max <n>', 'Stop after N matching events (default: run until Ctrl-C)', intArg('--max', { min: 1 }))
    .option('--for <dur>', 'Stop after elapsed time (e.g. "5m", "30s"). Combines with --max: first limit wins.', durationArg('--for'))
    .addHelpText(
      'after',
      `
SwitchBot posts events to a single webhook URL configured via:
  $ switchbot webhook setup https://<your-public-host>/<path>

'events tail' only runs the LOCAL receiver — it does not tunnel. Expose
the port to the internet yourself (ngrok/cloudflared/reverse proxy) and
point the SwitchBot webhook at that public URL.

Output (JSONL, one event per line; P6 unified envelope v2.7+):
  { "schemaVersion": "1", "source": "webhook", "kind": "event",
    "t": "<ISO>", "eventId": <string|null>, "deviceId": <string|null>,
    "topic": "/",               // = path
    "payload": <parsed JSON or raw string>,
    "matchedKeys": ["deviceId"], // which filter clauses matched
    // Legacy fields kept for one minor window (removed in v3.0):
    "remote": "<ip:port>", "path": "/", "body": <payload>, "matched": true }

Filter grammar: comma-separated clauses (AND-ed). Each clause is one of
  key=value     — case-insensitive substring
  key~value     — explicit case-insensitive substring
  key=/regex/   — case-insensitive regex

Supported keys:
  deviceId    match by context.deviceMac / context.deviceId
  type        match by context.deviceType (e.g. "Bot", "WoMeter")

Examples:
  $ switchbot events tail --port 3000
  $ switchbot events tail --port 3000 --filter deviceId=ABC123
  $ switchbot events tail --filter 'type~Meter' --max 5 --json
  $ switchbot events tail --filter 'type=/Bot|Meter/'
`,
    )
    .action(async (options: { port: string; path: string; filter?: string; max?: string; for?: string }) => {
      try {
        const port = Number(options.port);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
          throw new UsageError(`Invalid --port "${options.port}". Must be 1..65535.`);
        }
        const maxMatched: number | null = options.max !== undefined ? Number(options.max) : null;
        if (maxMatched !== null && (!Number.isFinite(maxMatched) || maxMatched < 1)) {
          throw new UsageError(`Invalid --max "${options.max}". Must be a positive integer.`);
        }
        const forMs = options.for ? parseDurationToMs(options.for) : null;
        const filter = parseFilter(options.filter);

        let matchedCount = 0;
        const ac = new AbortController();
        const forTimer = forMs !== null && forMs > 0
          ? setTimeout(() => ac.abort(), forMs)
          : null;
        // P7: streaming JSON contract — first line under --json is the
        // stream header (webhook events arrive via push cadence).
        if (isJsonMode()) emitStreamHeader({ eventKind: 'event', cadence: 'push', schemaVersion: EVENTS_SCHEMA_VERSION });
        await new Promise<void>((resolve, reject) => {
          let server: http.Server | null = null;
          try {
            server = startReceiver(port, options.path, filter, (ev) => {
              if (!ev.matched) return;
              matchedCount++;
              if (isJsonMode()) {
                emitJsonStreamRecord(ev);
              } else {
                const when = new Date(ev.t).toLocaleTimeString();
                console.log(`[${when}] ${ev.remote} ${ev.path} ${JSON.stringify(ev.body)}`);
              }
              if (maxMatched !== null && matchedCount >= maxMatched) {
                ac.abort();
              }
            });
            server.on('error', (err) => reject(err));
          } catch (err) {
            reject(err);
            return;
          }

          const startMsg = `Listening on http://127.0.0.1:${port}${options.path} (Ctrl-C to stop)`;
          if (!isJsonMode()) console.error(startMsg);

          const cleanup = () => {
            if (forTimer) clearTimeout(forTimer);
            server?.close();
            resolve();
          };
          process.once('SIGINT', cleanup);
          process.once('SIGTERM', cleanup);
          ac.signal.addEventListener('abort', cleanup, { once: true });
        });
      } catch (error) {
        handleError(error);
      }
    });

  events
    .command('mqtt-tail')
    .description('Subscribe to SwitchBot MQTT shadow events and stream them as JSONL')
    .option('--topic <pattern>', 'MQTT topic filter (default: SwitchBot shadow topic from credential)', stringArg('--topic'))
    .option('--max <n>', 'Stop after N events (default: run until Ctrl-C)', intArg('--max', { min: 1 }))
    .option('--for <dur>', 'Stop after elapsed time (e.g. "5m", "30s"). Combines with --max: first limit wins.', durationArg('--for'))
    .option(
      '--sink <type>',
      'Output sink: stdout (default), file, webhook, openclaw, telegram, homeassistant (repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--sink-file <path>', 'File path for file sink', stringArg('--sink-file'))
    .option('--webhook-url <url>', 'Webhook URL for webhook sink', stringArg('--webhook-url'))
    .option('--openclaw-url <url>', 'OpenClaw gateway URL (default: http://localhost:18789)', stringArg('--openclaw-url'))
    .option('--openclaw-token <token>', 'Bearer token for OpenClaw (or env OPENCLAW_TOKEN)', stringArg('--openclaw-token'))
    .option('--openclaw-model <id>', 'OpenClaw agent model ID to route events to', stringArg('--openclaw-model'))
    .option('--telegram-token <token>', 'Telegram bot token (or env TELEGRAM_TOKEN)', stringArg('--telegram-token'))
    .option('--telegram-chat <id>', 'Telegram chat/channel ID to send messages to', stringArg('--telegram-chat'))
    .option('--ha-url <url>', 'Home Assistant base URL (e.g. http://homeassistant.local:8123)', stringArg('--ha-url'))
    .option('--ha-token <token>', 'HA long-lived access token (for REST event API)', stringArg('--ha-token'))
    .option('--ha-webhook-id <id>', 'HA webhook ID (no auth; takes priority over --ha-token)', stringArg('--ha-webhook-id'))
    .option('--ha-event-type <type>', 'HA event type for REST API (default: switchbot_event)', stringArg('--ha-event-type'))
    .addHelpText(
      'after',
      `
Connects to the SwitchBot MQTT service using your existing credentials
(SWITCHBOT_TOKEN + SWITCHBOT_SECRET or ~/.switchbot/config.json).
No additional MQTT configuration required.

Output (JSONL, one event per line; P6 unified envelope v2.7+):
  { "schemaVersion": "1", "source": "mqtt", "kind": "event",
    "t": "<ISO>", "eventId": "<uuid>", "deviceId": <string|null>,
    "topic": "<mqtt-topic>",
    "payload": <parsed JSON or raw string> }

Control records (interleaved, kind: "control" — filter by the "kind" field):
  { "schemaVersion": "1", "source": "mqtt", "kind": "control",
    "controlKind": "session_start"|"connect"|"reconnect"|"disconnect"|"heartbeat",
    "t": "<ISO>", "eventId": "<uuid>",
    "state": "connecting"         // present on session_start only
    // Legacy fields kept for one minor window (removed in v3.0):
    "type": "__session_start"|"__connect"|"__reconnect"|"__disconnect",
    "at":   "<ISO>"  }

Reconnect policy: the MQTT client retries with exponential backoff
(1s → 30s capped, forever) while the credential is still valid; if the
credential is rejected or 5 consecutive reconnects fail, state goes to
'failed' and the command exits non-zero so supervisors can restart it.
QoS is 0 (at-most-once); agents requiring at-least-once delivery should
fan-out via --sink file and deduplicate by eventId on the consumer side.

Sink types (--sink, repeatable):
  stdout             Print JSONL to stdout (default when no --sink given)
  file               Append JSONL to --sink-file <path>
  webhook            HTTP POST to --webhook-url <url>
  openclaw           POST to OpenClaw via --openclaw-url / --openclaw-token / --openclaw-model
  telegram           Send to Telegram via --telegram-token / --telegram-chat
  homeassistant      POST to HA via --ha-url + --ha-webhook-id (or --ha-token)

Device state is also persisted to ~/.switchbot/device-history/<deviceId>.json for the default profile
or ~/.switchbot/profiles/<name>/device-history/<deviceId>.json for a named profile,
regardless of sink configuration.

Examples:
  $ switchbot events mqtt-tail
  $ switchbot events mqtt-tail --max 10 --json
  $ switchbot events mqtt-tail --sink file --sink-file ~/.switchbot/events.jsonl
  $ switchbot events mqtt-tail --sink openclaw --openclaw-token abc --openclaw-model home-agent
  $ switchbot events mqtt-tail --sink telegram --telegram-token <token> --telegram-chat <chatId>
  $ switchbot events mqtt-tail --sink homeassistant --ha-url http://ha.local:8123 --ha-webhook-id switchbot
  $ switchbot events mqtt-tail --sink stdout --sink openclaw --openclaw-token abc --openclaw-model home
`,
    )
    .action(async (options: {
      topic?: string;
      max?: string;
      for?: string;
      sink: string[];
      sinkFile?: string;
      webhookUrl?: string;
      openclawUrl?: string;
      openclawToken?: string;
      openclawModel?: string;
      telegramToken?: string;
      telegramChat?: string;
      haUrl?: string;
      haToken?: string;
      haWebhookId?: string;
      haEventType?: string;
    }) => {
      try {
        const maxEvents: number | null = options.max !== undefined ? Number(options.max) : null;
        if (maxEvents !== null && (!Number.isInteger(maxEvents) || maxEvents < 1)) {
          throw new UsageError(`Invalid --max "${options.max}". Must be a positive integer.`);
        }
        const forMs = options.for ? parseDurationToMs(options.for) : null;

        const account = loadMqttAccount();
        if (!account) {
          throw new UsageError(
            'No credentials found. Run \'switchbot config set-token\' or set SWITCHBOT_TOKEN and SWITCHBOT_SECRET.',
          );
        }

        const sinkTypes = options.sink;
        let dispatcher: SinkDispatcher | null = null;

        if (sinkTypes.length > 0) {
          const sinks = sinkTypes.map((type) => {
            switch (type) {
              case 'stdout':
                return new StdoutSink();
              case 'file': {
                if (!options.sinkFile) throw new UsageError('--sink file requires --sink-file <path>');
                return new FileSink(options.sinkFile);
              }
              case 'webhook': {
                if (!options.webhookUrl) throw new UsageError('--sink webhook requires --webhook-url <url>');
                return new WebhookSink(options.webhookUrl);
              }
              case 'openclaw': {
                const token = options.openclawToken ?? process.env.OPENCLAW_TOKEN;
                if (!token) throw new UsageError('--sink openclaw requires --openclaw-token or env OPENCLAW_TOKEN');
                if (!options.openclawModel) throw new UsageError('--sink openclaw requires --openclaw-model <id>');
                return new OpenClawSink({ url: options.openclawUrl, token, model: options.openclawModel });
              }
              case 'telegram': {
                const token = options.telegramToken ?? process.env.TELEGRAM_TOKEN;
                if (!token) throw new UsageError('--sink telegram requires --telegram-token or env TELEGRAM_TOKEN');
                if (!options.telegramChat) throw new UsageError('--sink telegram requires --telegram-chat <id>');
                return new TelegramSink({ token, chatId: options.telegramChat });
              }
              case 'homeassistant': {
                if (!options.haUrl) throw new UsageError('--sink homeassistant requires --ha-url <url>');
                if (!options.haWebhookId && !options.haToken) {
                  throw new UsageError('--sink homeassistant requires --ha-webhook-id or --ha-token');
                }
                return new HomeAssistantSink({
                  url: options.haUrl,
                  token: options.haToken,
                  webhookId: options.haWebhookId,
                  eventType: options.haEventType,
                });
              }
              default:
                throw new UsageError(`Unknown --sink type "${type}". Supported: stdout, file, webhook, openclaw, telegram, homeassistant`);
            }
          });
          dispatcher = new SinkDispatcher(sinks);
        }

        if (!isJsonMode()) {
          console.error('Fetching MQTT credentials from SwitchBot service…');
        }
        // P7: streaming JSON contract — first line under --json is the stream
        // header (mqtt events arrive via push cadence). Must emit BEFORE
        // __session_start so header is always the very first line.
        if (isJsonMode()) emitStreamHeader({ eventKind: 'event', cadence: 'push', schemaVersion: EVENTS_SCHEMA_VERSION });
        // Emit a __session_start envelope immediately (before any credential
        // fetch) so JSON consumers can distinguish "connecting" from "never
        // connected" even when mqtt-tail exits before the broker connects.
        if (isJsonMode()) {
          const sessionStartAt = new Date().toISOString();
          emitJsonStreamRecord({
            schemaVersion: EVENTS_SCHEMA_VERSION,
            source: 'mqtt',
            kind: 'control',
            controlKind: 'session_start',
            t: sessionStartAt,
            eventId: crypto.randomUUID(),
            state: 'connecting',
            // Legacy (deprecated as of v2.7; removed in v3.0):
            type: '__session_start',
            at: sessionStartAt,
          });
        }
        const credential = await account.provision();
        const topic = options.topic ?? credential.topics.status;
        const client = new SwitchBotMqttClient(credential, account.provision);
        let eventCount = 0;
        const ac = new AbortController();
        const stop = () => ac.abort(null);
        const retire = () => ac.abort(account.signal.reason);

        const unsub = client.onMessage((msgTopic, payload) => {
          if (!account.isCurrent()) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(payload.toString('utf-8'));
          } catch {
            parsed = payload.toString('utf-8');
          }

          const t = new Date().toISOString();
          // Every event carries an eventId so downstream sinks / replay tools
          // can dedupe. If the broker supplied one (some providers do via a
          // header), prefer that; otherwise synth a UUID locally.
          const existingId = extractEventId(parsed);
          const eventId = existingId ?? crypto.randomUUID();

          const { deviceId, deviceType, text } = parseSinkEvent(parsed);
          deviceHistoryStore.record(deviceId, msgTopic, deviceType, parsed, t);
          // Another process can publish a replacement while history is written.
          if (!account.isCurrent()) return;
          if (dispatcher) {
            const sinkEvent: MqttSinkEvent = { t, topic: msgTopic, deviceId, deviceType, payload: parsed, text, eventId };
            dispatcher.dispatch(sinkEvent).catch(() => {});
          } else {
            const record = {
              schemaVersion: EVENTS_SCHEMA_VERSION,
              source: 'mqtt' as const,
              kind: 'event' as const,
              t,
              eventId,
              deviceId: deviceId ?? null,
              topic: msgTopic,
              payload: parsed,
            };
            if (isJsonMode()) {
              emitJsonStreamRecord(record);
            } else {
              console.log(JSON.stringify(record));
            }
          }

          eventCount++;
          if (maxEvents !== null && eventCount >= maxEvents) {
            stop();
          }
        });

        let hasConnectedBefore = false;
        const emitControl = (kind: '__connect' | '__reconnect' | '__disconnect' | '__heartbeat'): void => {
          const at = new Date().toISOString();
          const controlKindMap: Record<typeof kind, 'connect' | 'reconnect' | 'disconnect' | 'heartbeat'> = {
            __connect: 'connect',
            __reconnect: 'reconnect',
            __disconnect: 'disconnect',
            __heartbeat: 'heartbeat',
          };
          const ctl = {
            schemaVersion: EVENTS_SCHEMA_VERSION,
            source: 'mqtt' as const,
            kind: 'control' as const,
            controlKind: controlKindMap[kind],
            t: at,
            eventId: crypto.randomUUID(),
            // Legacy (deprecated as of v2.7; removed in v3.0):
            type: kind,
            at,
          };
          // Control events always go to stdout as JSONL so consumers that
          // filter real events by presence of `payload` can skip them.
          if (isJsonMode()) {
            emitJsonStreamRecord(ctl);
          } else {
            console.log(JSON.stringify(ctl));
          }
          // Persist to __control.jsonl — best-effort, never blocks the stream.
          try {
            deviceHistoryStore.recordControl(ctl);
          } catch {
            // swallow
          }
        };
        const disconnect = account.monitor(client, (state) => {
          if (!isJsonMode()) {
            console.error(`[${new Date().toLocaleTimeString()}] MQTT state: ${state}`);
          }
          if (state === 'connected') {
            client.subscribe(topic);
            if (!hasConnectedBefore && !isJsonMode()) {
              console.error(`Connected to ${credential.brokerUrl} (Ctrl-C to stop)`);
            }
            emitControl(hasConnectedBefore ? '__reconnect' : '__connect');
            hasConnectedBefore = true;
          } else if (state === 'reconnecting') {
            emitControl('__disconnect');
          } else if (state === 'failed') {
            emitControl('__disconnect');
            ac.abort(new Error('MQTT connection failed permanently (credential expired or reconnect exhausted) — exiting.'));
          }
        });

        // Install shutdown before connecting: invalidation can run synchronously
        // inside a state callback, including during a handshake or reconnect.
        await new Promise<void>((resolve) => {
          const forTimer = forMs !== null && forMs > 0 ? setTimeout(stop, forMs) : undefined;
          const idleCheck = setInterval(account.isCurrent, 60_000);
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
          account.signal.addEventListener('abort', retire, { once: true });
          ac.signal.addEventListener('abort', () => {
            clearTimeout(forTimer);
            clearInterval(idleCheck);
            process.removeListener('SIGINT', stop);
            process.removeListener('SIGTERM', stop);
            account.signal.removeEventListener('abort', retire);
            unsub();
            void Promise.allSettled([disconnect(), dispatcher?.close()]).then(() => resolve());
          }, { once: true });
          if (account.isCurrent()) void client.connect().catch(error => ac.abort(error));
        });
        if (ac.signal.reason) throw ac.signal.reason;
      } catch (error) {
        handleError(error);
      }
    });
}
