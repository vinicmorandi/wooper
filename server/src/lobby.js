// Lobby: fila, salas privadas e o mapa token -> partida ativa.
// Toda a borda de socket vive aqui; o index.js só liga os fios.
const { Match } = require('./match');
const pokedex = require('./pokedex');
const metrics = require('./metrics');
const rootLogger = require('./logger');
const {
    safeOn,
    createRateLimiter,
    createConnectionGuard,
    isValidToken,
    clientIp,
} = require('./guards');

// Ninguém apareceu na fila? Cai contra o bot (é o que o README promete).
const QUEUE_BOT_FALLBACK_MS = 15 * 1000;

// Rate limit por IP: evento de lobby cria partida (caro), action é barato.
//
// Configurável por ambiente porque um teste de carga sai todo do mesmo IP: com
// os valores de produção, o k6 mediria o rate limiter em vez do servidor. Ver
// test/load/README.md.
const LIMITS = {
    lobby: {
        max: Number(process.env.RATE_LIMIT_LOBBY_MAX) || 5,
        windowMs: Number(process.env.RATE_LIMIT_LOBBY_WINDOW_MS) || 10 * 1000,
    },
    // 30/min era baixo demais e travava jogo legítimo: uma partida contra o bot
    // gasta ~27 ações, e contra o bot os turnos resolvem em milissegundos, então
    // a segunda partida seguida já batia no teto - e o evento barrado é
    // descartado em silêncio, o que aparece para o jogador como jogo travado
    // até o timeout de 30s do turno. O teto aqui é guarda de CPU; quem impede
    // agir duas vezes no mesmo turno é o Match, não isto.
    action: {
        max: Number(process.env.RATE_LIMIT_ACTION_MAX) || 120,
        windowMs: Number(process.env.RATE_LIMIT_ACTION_WINDOW_MS) || 60 * 1000,
    },
};

// Tetos de capacidade do processo. Não existe autoscaling: uma única task
// segura todas as partidas, então o limite tem que ser explícito aqui.
const CAPACITY = {
    maxSocketsPerIp: Number(process.env.MAX_SOCKETS_PER_IP) || 20,
    maxTotalSockets: Number(process.env.MAX_TOTAL_SOCKETS) || 2000,
    maxActiveMatches: Number(process.env.MAX_ACTIVE_MATCHES) || 500,
};

const PRUNE_MS = 60 * 1000;

function sanitizeName(name) {
    const clean = String(name == null ? '' : name).trim().slice(0, 20);
    return clean || 'Treinador';
}

function createLobby(io, options = {}) {
    const limits = options.limits || LIMITS;
    const botFallbackMs = options.botFallbackMs || QUEUE_BOT_FALLBACK_MS;
    const capacity = { ...CAPACITY, ...options.capacity };
    const log = options.logger || rootLogger;

    let queue = null; // { token, name, socket, team, botTimer } aguardando adversário
    const rooms = new Map(); // código -> jogador esperando
    const matchByToken = new Map(); // token do jogador -> Match ativa
    const activeMatches = new Set(); // partidas vivas (uma PvP tem 2 tokens)

    // Um registro só para todos os sockets: a cota é do IP, não da conexão.
    const rateLimiter = createRateLimiter(limits);
    const connections = createConnectionGuard({
        maxPerIp: capacity.maxSocketsPerIp,
        maxTotal: capacity.maxTotalSockets,
    });

    const pruneTimer = setInterval(() => rateLimiter.prune(), PRUNE_MS);
    pruneTimer.unref();

    function publishGauges() {
        metrics.gauge('ActiveMatches', activeMatches.size);
        metrics.gauge('ConnectedPlayers', connections.stats().total);
        metrics.gauge('QueuedPlayers', queue ? 1 : 0);
        metrics.gauge('OpenRooms', rooms.size);
    }

    // Sem time -> time padrão; time inválido -> null (o handler avisa e aborta).
    function resolveTeam(input, socket) {
        if (input == null) return pokedex.defaultTeam();
        const result = pokedex.validateTeam(input);
        if (!result.ok) {
            metrics.counter('InvalidTeamRejected');
            socket.emit('error-msg', `Time recusado: ${result.error}`);
            return null;
        }
        return result.specs;
    }

    function roomCode() {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';
        do {
            code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
        } while (rooms.has(code));
        return code;
    }

    function clearQueue() {
        if (queue) clearTimeout(queue.botTimer);
        queue = null;
    }

    function startMatch(p0, p1) {
        const match = new Match([p0, p1], io, (ended) => {
            for (const p of ended.players) matchByToken.delete(p.token);
            activeMatches.delete(ended);
            publishGauges();
        }, { logger: log });

        for (const p of [p0, p1]) {
            if (!p.isBot) matchByToken.set(p.token, match);
        }
        activeMatches.add(match);

        metrics.counter('MatchesStarted');
        if (p1.isBot || p0.isBot) metrics.counter('BotMatchesStarted');
        for (const p of [p0, p1]) {
            if (!p.isBot && p.queuedAt) metrics.observe('QueueWaitMs', Date.now() - p.queuedAt);
        }
        publishGauges();

        log.info('partida iniciada', {
            matchId: match.id,
            vsBot: !!(p0.isBot || p1.isBot),
            activeMatches: activeMatches.size,
        });

        match.start();
        return match;
    }

    function startBotMatch(player) {
        return startMatch(player, {
            token: `bot-${player.token}`,
            name: 'Wooper Bot',
            socket: null,
            isBot: true,
            team: pokedex.randomTeam(),
        });
    }

    function leaveWaitingSpots(socket) {
        if (queue && queue.socket.id === socket.id) clearQueue();
        for (const [code, waiting] of rooms) {
            if (waiting.socket.id === socket.id) rooms.delete(code);
        }
    }

    function handleConnection(socket) {
        const ip = clientIp(socket);
        const admission = connections.admit(ip);

        // Recusa antes de registrar qualquer handler: um socket barrado não
        // deve conseguir gastar CPU do processo.
        if (!admission.ok) {
            metrics.counter('ConnectionRejected');
            log.warn('conexão recusada', { ip, reason: admission.reason });
            socket.emit('error-msg', admission.reason === 'server-full'
                ? 'O servidor está lotado. Tente de novo em instantes.'
                : 'Conexões demais deste endereço.');
            if (typeof socket.disconnect === 'function') socket.disconnect(true);
            return;
        }

        publishGauges();

        let myToken = null;
        let released = false;

        const releaseConnection = () => {
            if (released) return;
            released = true;
            connections.release(ip);
            publishGauges();
        };

        const allow = (bucket) => {
            const ok = rateLimiter.allow(ip, bucket);
            if (!ok) metrics.counter('RateLimited');
            return ok;
        };

        const inMatch = () => (myToken && matchByToken.get(myToken)) || null;

        // O socket fixa a identidade no 1o evento e não troca enquanto tiver
        // partida viva: sem isso um cliente cria N partidas numa só conexão.
        const claimToken = (token) => {
            if (!isValidToken(token)) {
                socket.emit('error-msg', 'Identificação inválida.');
                return false;
            }
            if (myToken === token) return true;
            if (inMatch()) {
                socket.emit('error-msg', 'Você já está em uma partida.');
                return false;
            }
            myToken = token;
            return true;
        };

        // Entrada comum de play-bot / queue / create-room / join-room.
        // Devolve o jogador pronto ou null (já avisou o cliente).
        const enterLobby = (payload) => {
            if (!allow('lobby')) {
                socket.emit('error-msg', 'Calma aí! Muitas ações seguidas.');
                return null;
            }
            if (activeMatches.size >= capacity.maxActiveMatches) {
                metrics.counter('MatchRejectedAtCapacity');
                log.warn('partida recusada por capacidade', { ip, activeMatches: activeMatches.size });
                socket.emit('error-msg', 'O servidor está no limite de partidas. Tente em instantes.');
                return null;
            }
            if (!claimToken(payload.token)) return null;
            if (inMatch()) return null;
            const specs = resolveTeam(payload.team, socket);
            if (!specs) return null;
            leaveWaitingSpots(socket);
            return { token: myToken, name: sanitizeName(payload.name), socket, team: specs };
        };

        // Retomar partida depois de cair (o token identifica o jogador).
        // Só vincula o socket a um token que tem partida de verdade.
        safeOn(socket, 'resume', ({ token }) => {
            if (!allow('lobby')) return;
            const match = isValidToken(token) ? matchByToken.get(token) : null;
            if (!match) {
                socket.emit('no-match');
                return;
            }
            if (myToken && myToken !== token && inMatch()) return;
            myToken = token;
            metrics.counter('Reconnected');
            match.handleReconnect(match.playerIndex(token), socket);
        }, log);

        safeOn(socket, 'play-bot', (payload) => {
            const me = enterLobby(payload);
            if (me) startBotMatch(me);
        }, log);

        safeOn(socket, 'queue', (payload) => {
            const me = enterLobby(payload);
            if (!me) return;
            if (queue && queue.token !== me.token) {
                const opponent = queue;
                clearQueue();
                startMatch(opponent, me);
                return;
            }
            clearQueue();
            me.queuedAt = Date.now();
            queue = me;
            publishGauges();
            // Portfólio não tem 2o jogador: em botFallbackMs cai contra o bot.
            me.botTimer = setTimeout(() => {
                if (queue !== me) return;
                queue = null;
                startBotMatch(me);
            }, botFallbackMs);
            socket.emit('waiting', { mode: 'queue', botFallbackMs });
        }, log);

        safeOn(socket, 'create-room', (payload, ack) => {
            const me = enterLobby(payload);
            if (!me) return;
            const code = roomCode();
            rooms.set(code, me);
            publishGauges();
            if (typeof ack === 'function') ack({ code });
            socket.emit('waiting', { mode: 'room', code });
        }, log);

        safeOn(socket, 'join-room', (payload) => {
            const me = enterLobby(payload);
            if (!me) return;
            const code = String(payload.code == null ? '' : payload.code).toUpperCase().slice(0, 8);
            const waiting = rooms.get(code);
            if (!waiting || waiting.token === me.token) {
                socket.emit('error-msg', 'Sala não encontrada.');
                return;
            }
            rooms.delete(code);
            startMatch(waiting, me);
        }, log);

        safeOn(socket, 'action', ({ action }) => {
            if (!allow('action')) return;
            const match = inMatch();
            if (match) match.submitAction(match.playerIndex(myToken), action);
        }, log);

        safeOn(socket, 'forfeit', () => {
            const match = inMatch();
            if (match) match.forfeit(match.playerIndex(myToken));
        }, log);

        safeOn(socket, 'cancel-wait', () => {
            leaveWaitingSpots(socket);
            publishGauges();
        }, log);

        safeOn(socket, 'disconnect', () => {
            releaseConnection();
            leaveWaitingSpots(socket);
            const match = inMatch();
            if (match) match.handleDisconnect(match.playerIndex(myToken), socket);
        }, log);
    }

    function close() {
        clearInterval(pruneTimer);
        clearQueue();
    }

    return {
        handleConnection,
        close,
        stats: () => ({
            activeMatches: activeMatches.size,
            connections: connections.stats(),
            openRooms: rooms.size,
            queued: queue ? 1 : 0,
        }),
    };
}

module.exports = { createLobby, sanitizeName, LIMITS, CAPACITY, QUEUE_BOT_FALLBACK_MS };
