// @ts-nocheck
// 说明：WPS 协作渠道适配器。运行时直接执行本文件编译产物 lib/channels/wpsxiezuo.js。
/**
 * WPS 协作（WPS 365）：Open Platform 企业机器人。
 *
 * - 收：open-event-sdk WebSocket 长连接（默认 wss://openapi.wps.cn/v7/event/ws），
 *   由 SDK 完成 KSO-1 签名、心跳与自动重连，再把解密后的事件交给 Dispatcher。
 * - 发：OAPI `POST /v7/messages/create`；OAuth2 client_credentials 换取 Bearer Token。
 * - 私网部署：baseUrl 带 /openapi 前缀时，HTTP 请求需同时带 Bearer Token 与 KSO-1 签名。
 */
import crypto from 'node:crypto';
import { splitText } from '../engine/split.js';

const PUBLIC_BASE_URL = 'https://openapi.wps.cn';
const PUBLIC_WS_ENDPOINT = 'wss://openapi.wps.cn/v7/event/ws';
const MESSAGE_TOPIC = 'kso.app_chat.message';
const MESSAGE_LIMIT = 4_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const CONNECT_TIMEOUT_MS = 20_000;
const RECONNECT_DELAYS = [1_000, 3_000, 5_000, 10_000, 30_000];

/** connection-state.js 只认这些中文状态，改动需同步该文件的映射表。 */
const STATUS_CONNECTED = '已连接';
const STATUS_CONNECTING = '连接中';
const STATUS_RECONNECTING = '重连中';
const STATUS_STOPPED = '已停止';
const STATUS_FAILED = '连接失败，请查看本机日志';

const KSO1_TYPE = 'KSO-1';

function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}

function isPublicNetwork(baseUrl) {
    try {
        return new URL(baseUrl).hostname.toLowerCase() === 'openapi.wps.cn';
    }
    catch {
        return false;
    }
}

/** 私网反向代理前缀（/path/openapi）不参与签名，服务端只按 /v7/... 验签。 */
function normalizeSignPath(pathname) {
    const match = pathname.match(/\/openapi(\/v\d+\/.*)$/);
    return match ? match[1] : pathname;
}

function signKso1(params) {
    const sha256Body = params.body ? crypto.createHash('sha256').update(params.body).digest('hex') : '';
    const date = new Date().toUTCString();
    const stringToSign = KSO1_TYPE + params.method + params.path + params.contentType + date + sha256Body;
    const signature = crypto.createHmac('sha256', params.appSecret).update(stringToSign).digest('hex');
    return {
        'X-Kso-Date': date,
        'X-Kso-Authorization': `${KSO1_TYPE} ${params.appId}:${signature}`,
    };
}

/** 私网基址（如 https://ip/path/openapi）推导 WebSocket 网关；公网直接给官方端点。 */
function resolveWebSocketEndpoint(baseUrl, explicit) {
    const trimmed = typeof explicit === 'string' ? explicit.trim().replace(/\/+$/, '') : '';
    if (trimmed) return trimmed.endsWith('/v7/event/ws') ? trimmed : `${trimmed}/v7/event/ws`;
    if (isPublicNetwork(baseUrl)) return PUBLIC_WS_ENDPOINT;
    try {
        const url = new URL(baseUrl);
        const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        let pathname = url.pathname.replace(/\/$/, '');
        if (pathname.endsWith('/openapi')) pathname = `${pathname.slice(0, -'/openapi'.length)}/openws`;
        else if (pathname.includes('/openapi/')) pathname = pathname.replace(/\/openapi(\/|$)/, '/openws$1').replace(/\/$/, '');
        else if (!pathname.endsWith('/openws')) pathname = `${pathname}/openws`;
        return `${protocol}//${url.host}${pathname}/v7/event/ws`;
    }
    catch {
        return PUBLIC_WS_ENDPOINT;
    }
}

/** OAuth2 client_credentials Token，并发去重 + 提前 60 秒刷新。 */
function createTokenStore(config) {
    let token;
    let inFlight;
    async function request() {
        const base = config.baseUrl.replace(/\/+$/, '');
        const endpoints = ['/oauth2/token'];
        if (!/\/openapi\/?$/i.test(base)) endpoints.push('/openapi/oauth2/token');
        let lastError = 'WPS 未返回访问令牌';
        for (const endpoint of endpoints) {
            const url = `${base}${endpoint}`;
            let response;
            try {
                response = await fetch(url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        grant_type: 'client_credentials',
                        client_id: config.appId,
                        client_secret: config.appSecret,
                    }),
                    signal: AbortSignal.timeout(30_000),
                });
            }
            catch (error) {
                lastError = `访问 ${url} 失败：${errorMessage(error)}`;
                continue;
            }
            if (!response.ok) {
                lastError = `换取访问令牌失败（HTTP ${response.status}）：请核对 App ID 与 App Secret`;
                await response.body?.cancel().catch(() => undefined);
                continue;
            }
            const data = await response.json().catch(() => undefined);
            if (data && data.code !== undefined && data.code !== 0) {
                lastError = `WPS OAuth 返回错误 code=${String(data.code)}：${String(data.msg ?? '未知错误')}`;
                continue;
            }
            const accessToken = typeof data?.access_token === 'string' ? data.access_token : '';
            const expiresIn = Number(data?.expires_in);
            if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
                lastError = `访问令牌响应缺少 access_token 或 expires_in：${url}`;
                continue;
            }
            token = { value: accessToken, expiresAt: Date.now() + expiresIn * 1000 };
            return accessToken;
        }
        throw Object.assign(new Error(lastError), { rejected: true, status: 401 });
    }
    return {
        async get() {
            if (token && Date.now() < token.expiresAt - TOKEN_REFRESH_MARGIN_MS) return token.value;
            if (!inFlight) {
                inFlight = request().finally(() => {
                    inFlight = undefined;
                });
            }
            return inFlight;
        },
        invalidate() {
            token = undefined;
        },
    };
}

/** rich_text 树 → 纯文本，保留段落换行；未知节点安全跳过。 */
function richTextToPlain(node) {
    if (node == null) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(richTextToPlain).join('');
    if (typeof node !== 'object') return '';
    const record = node;
    if (typeof record.content === 'string') return record.content;
    if (typeof record.text === 'string') return record.text;
    for (const key of ['elements', 'paragraphs', 'children', 'blocks', 'sections', 'content', 'text']) {
        const child = record[key];
        if (child && typeof child === 'object') {
            const text = richTextToPlain(child);
            if (text) return text;
        }
    }
    return '';
}

/**
 * 消息正文：WPS 可能给纯文本、`{content}` 包装或 rich_text 树。
 * 只取文本；图片/文件在 v1 不下载，返回空串让上层忽略。
 */
function extractText(content) {
    if (!content || typeof content !== 'object') return '';
    const record = content;
    const text = record.text;
    if (typeof text === 'string') return text.trim();
    if (text && typeof text === 'object') {
        const nested = text.content;
        if (typeof nested === 'string') return nested.trim();
    }
    if (record.rich_text && typeof record.rich_text === 'object') {
        return richTextToPlain(record.rich_text).trim();
    }
    return '';
}

function chatKindOf(chatType) {
    return String(chatType ?? '').toLowerCase() === 'group' ? 'group' : 'dm';
}

/** chatId 编码收件方类型：群聊回 chat，单聊回 user。 */
function encodeChatId(kind, id) {
    return `${kind === 'group' ? 'chat' : 'user'}:${id}`;
}

function decodeChatId(chatId) {
    const index = chatId.indexOf(':');
    if (index <= 0) return { type: 'chat', id: chatId };
    const prefix = chatId.slice(0, index);
    const id = chatId.slice(index + 1);
    return { type: prefix === 'user' ? 'user' : 'chat', id };
}

export function createWpsXiezuoChannel(config, log) {
    const appId = String(config.appId ?? '').trim();
    const appSecret = String(config.appSecret ?? '').trim();
    if (!appId || !appSecret) return undefined;
    const baseUrl = (String(config.baseUrl ?? '').trim() || PUBLIC_BASE_URL).replace(/\/+$/, '');
    const endpoint = resolveWebSocketEndpoint(baseUrl, config.endpoint);
    const publicNetwork = isPublicNetwork(baseUrl);
    /** 群聊是否无条件响应；默认只在被 @ 或引用机器人消息时响应。 */
    const groupAlwaysReply = config.groupPolicy === 'always';
    const tokenStore = createTokenStore({ appId, appSecret, baseUrl });

    let handler;
    let client;
    let stopped = true;
    let statusText = STATUS_STOPPED;
    let lifecycle = new AbortController();
    let reconnectAttempt = 0;
    let reconnectTimer;
    /** 进程内去重：SDK 重连后可能重复投递同一条消息。 */
    const seen = new Map();

    function remember(key) {
        const now = Date.now();
        for (const [id, expires] of seen) if (expires <= now) seen.delete(id);
        while (seen.size > 1_024) seen.delete(seen.keys().next().value);
        if (seen.has(key)) return false;
        seen.set(key, now + 10 * 60_000);
        return true;
    }

    async function apiRequest(method, path, body, signal) {
        const url = new URL(`${baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const contentType = payload ? 'application/json' : '';
        for (let attempt = 0;; attempt += 1) {
            // OAPI 要求带 Bearer Token（公网）与 KSO-1 签名（私网），二者缺一即 400。
            const token = await tokenStore.get();
            const headers = {
                ...(contentType ? { 'content-type': contentType } : {}),
                authorization: `Bearer ${token}`,
            };
            if (!publicNetwork) {
                Object.assign(headers, signKso1({
                    appId,
                    appSecret,
                    method,
                    path: normalizeSignPath(url.pathname) + url.search,
                    contentType,
                    body: payload ?? '',
                }));
            }
            const response = await fetch(url, {
                method,
                headers,
                ...(payload ? { body: payload } : {}),
                signal: AbortSignal.any([...([signal].filter(Boolean)), lifecycle.signal, AbortSignal.timeout(30_000)]),
            });
            const text = await response.text();
            // Token 过期时服务端回 401；作废缓存后重试一次，避免整轮回复丢失。
            if (response.status === 401 && attempt === 0) {
                tokenStore.invalidate();
                continue;
            }
            let data = {};
            if (text) {
                try {
                    data = JSON.parse(text);
                }
                catch {
                    data = {};
                }
            }
            if (!response.ok) {
                throw Object.assign(new Error(`WPS API 返回 ${response.status}：${String(data?.msg ?? data?.message ?? '')}`), { status: response.status });
            }
            const code = data?.code ?? data?.result;
            if (code !== undefined && code !== 0 && code !== 'ok') {
                throw Object.assign(new Error(`WPS 业务错误 code=${String(code)}：${String(data?.msg ?? data?.message ?? '未知错误')}`), { rejected: code === 40300001 });
            }
            return data;
        }
    }

    async function postText(chatId, text) {
        const receiver = decodeChatId(chatId);
        await apiRequest('POST', '/v7/messages/create', {
            type: 'text',
            receiver: { type: receiver.type, receiver_id: receiver.id },
            content: { text: { content: text, type: 'markdown' } },
        });
    }

    /**
     * 群聊 @ 门禁。WPS 把机器人标识放在 `mentions[].identity.app_id`（即应用 ID），
     * 展示位 id 有时只是序号，因此 id / user_id / identity.* 任一命中都算 @ 了机器人。
     * 兜底：只 @ 了一个用户且没有 @所有人 时视为 @ 机器人，与官方插件的历史行为一致。
     */
    function mentionedMe(message) {
        const mentions = Array.isArray(message?.mentions)
            ? message.mentions.filter((item) => item && typeof item === 'object')
            : [];
        if (mentions.length === 0) return false;
        const matched = mentions.some((mention) => {
            if (mention.type === 'all') return false;
            const identity = mention.identity && typeof mention.identity === 'object' ? mention.identity : {};
            const candidates = [mention.id, mention.user_id, mention.userId, identity.app_id, identity.id];
            return candidates.some((value) => typeof value === 'string' && value !== '' && value === appId);
        });
        if (matched) return true;
        return mentions.length === 1 && mentions[0].type !== 'all';
    }

    async function acceptEvent(data) {
        if (!data || typeof data !== 'object') return;
        const chat = data.chat && typeof data.chat === 'object' ? data.chat : {};
        const message = data.message && typeof data.message === 'object' ? data.message : {};
        const sender = data.sender && typeof data.sender === 'object' ? data.sender : {};
        if (typeof sender.type === 'string' && sender.type !== 'user') return; // 忽略机器人/服务主体回声
        const chatIdRaw = String(chat.id ?? '').trim();
        const messageId = String(message.id ?? '').trim();
        if (!chatIdRaw || !messageId) return;
        if (!remember(`${chatIdRaw}:${messageId}`)) return;
        const text = extractText(message.content);
        if (!text) return;
        const kind = chatKindOf(chat.type);
        const addressed = kind === 'dm' || groupAlwaysReply || mentionedMe(message);
        if (!addressed) return;
        if (stopped) return;
        const username = typeof sender.extended_attribute?.name === 'string' ? sender.extended_attribute.name : undefined;
        await handler?.({
            chatId: encodeChatId(kind, kind === 'group' ? chatIdRaw : String(sender.id ?? chatIdRaw)),
            ...(typeof sender.id === 'string' ? { userId: sender.id } : {}),
            ...(username ? { username } : {}),
            text,
            kind,
            addressed: true,
            messageId,
            ...(typeof data.send_time === 'number' ? { context: { sendTime: data.send_time } } : {}),
        });
    }

    function scheduleReconnect() {
        clearTimeout(reconnectTimer);
        const delay = RECONNECT_DELAYS[Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)];
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => {
            if (stopped) return;
            void startClient().catch((error) => {
                if (stopped) return;
                log(`[wpsxiezuo] 重连失败：${errorMessage(error)}`);
                scheduleReconnect();
            });
        }, delay);
    }

    async function startClient() {
        // 惰性加载：依赖缺失只会让本渠道连接失败，不牵连其它渠道的启动。
        let sdk;
        try {
            sdk = await import('open-event-sdk');
        }
        catch (error) {
            throw new Error(`缺少 open-event-sdk 依赖，请在插件目录执行 pnpm install：${errorMessage(error)}`);
        }
        const WpsEventClient = sdk.Client;
        const WpsEventDispatcher = sdk.Dispatcher;
        const dispatcher = new WpsEventDispatcher()
            .onV7AppChatMessageCreate((event) => acceptEvent(event.parsedData))
            .registerFallbackFunc((event) => {
            log(`[wpsxiezuo] 忽略未处理事件 ${String(event?.eventCode ?? '')}`);
        });
        client = new WpsEventClient({
            appId,
            appSecret,
            dispatcher,
            endpoint,
            tlsVerify: publicNetwork,
            pongTimeout: 150_000,
            autoReconnect: true,
            reconnectBaseInterval: 1_000,
            reconnectMaxInterval: 60_000,
            reconnectMultiplier: 2,
            reconnectMaxRetry: -1,
            reconnectJitter: 0.2,
        });
        statusText = STATUS_CONNECTING;
        // start() 在连接建立前不返回，连接超时由我们自己兜住，避免卡住管理器。
        void client.start().catch((error) => {
            if (stopped) return;
            log(`[wpsxiezuo] 长连接异常结束：${errorMessage(error)}`);
            statusText = STATUS_RECONNECTING;
            scheduleReconnect();
        });
        const deadline = Date.now() + CONNECT_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (client.isConnected()) {
                statusText = STATUS_CONNECTED;
                reconnectAttempt = 0;
                log(`[wpsxiezuo] 长连接已建立（${endpoint}）`);
                return;
            }
            if (stopped) return;
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        throw new Error(`连接超时（${CONNECT_TIMEOUT_MS}ms）：${endpoint}`);
    }

    return {
        id: 'wpsxiezuo',
        label: 'WPS 协作',
        maxMessageLength: MESSAGE_LIMIT,
        async start() {
            await this.stop();
            stopped = false;
            statusText = STATUS_CONNECTING;
            lifecycle = new AbortController();
            seen.clear();
            // 先验证凭据：401 直接把失败交给管理器，不进入重连。
            try {
                await tokenStore.get();
            }
            catch (error) {
                statusText = STATUS_FAILED;
                throw error;
            }
            try {
                await startClient();
            }
            catch (error) {
                statusText = STATUS_RECONNECTING;
                log(`[wpsxiezuo] 启动时未连上，将自动重连：${errorMessage(error)}`);
                scheduleReconnect();
            }
        },
        async stop() {
            stopped = true;
            statusText = STATUS_STOPPED;
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
            lifecycle.abort();
            try {
                client?.stop();
            }
            catch { /* 已经断开 */ }
            client = undefined;
        },
        canDeliverDeferred() {
            return !stopped && statusText === STATUS_CONNECTED;
        },
        async send(chatId, text) {
            const parts = splitText(text, MESSAGE_LIMIT);
            for (const part of parts) {
                if (part.trim() === '') continue;
                await postText(chatId, part);
            }
        },
        // WPS 的「更新消息」只接受 type=card，文本消息无法原地更新，
        // 因此不实现 beginReply：引擎在回合结束后一次性投递最终回复。
        setMessageHandler(next) {
            handler = next;
        },
        status() {
            return statusText;
        },
    };
}
