// Proteções de borda do Socket.IO: nada que chegue do cliente pode derrubar o
// processo (é um só, com TODAS as partidas em memória) nem inundar o lobby.

const MAX_TOKEN_LEN = 64;

// O token é só um identificador opaco de aba: string curta e não vazia.
function isValidToken(token) {
    return typeof token === 'string' && token.length > 0 && token.length <= MAX_TOKEN_LEN;
}

// Origem da conexão. Atrás de ALB e CloudFront o IP do socket é o do
// balanceador, então o que identifica o cliente é o primeiro salto do
// X-Forwarded-For — os demais são a própria malha da AWS.
function clientIp(socket) {
    const handshake = socket && socket.handshake;
    if (!handshake) return 'unknown';

    const forwarded = handshake.headers && handshake.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
        return forwarded.split(',')[0].trim() || 'unknown';
    }
    return handshake.address || 'unknown';
}

// Janela deslizante com chave arbitrária. limits: { bucket: { max, windowMs } }
//
// A versão anterior criava um limitador por socket, o que não limitava nada:
// bastava abrir N conexões para ter N vezes a cota. Aqui o registro é único e
// a chave é o IP, então a cota é do cliente, não da conexão.
function createRateLimiter(limits) {
    const hits = new Map(); // `${key}|${bucket}` -> timestamps dentro da janela

    function allow(key, bucket) {
        const limit = limits[bucket];
        if (!limit) return true;

        const now = Date.now();
        const id = `${key}|${bucket}`;
        const recent = (hits.get(id) || []).filter((t) => now - t < limit.windowMs);

        if (recent.length >= limit.max) {
            hits.set(id, recent);
            return false;
        }
        recent.push(now);
        hits.set(id, recent);
        return true;
    }

    // Sem isso o mapa cresce para sempre: uma entrada por IP que já foi embora.
    function prune(now = Date.now()) {
        const longest = Math.max(0, ...Object.values(limits).map((l) => l.windowMs));
        for (const [id, timestamps] of hits) {
            if (timestamps.length === 0 || now - timestamps[timestamps.length - 1] > longest) {
                hits.delete(id);
            }
        }
    }

    return { allow, prune, size: () => hits.size };
}

// Teto de conexões simultâneas, por IP e no processo inteiro. O rate limit
// controla a frequência de eventos; isto controla quantos sockets abertos um
// cliente pode segurar, que é o outro eixo do mesmo abuso.
function createConnectionGuard({ maxPerIp, maxTotal }) {
    const perIp = new Map(); // ip -> quantidade de sockets abertos
    let total = 0;

    return {
        // { ok: true } ou { ok: false, reason }
        admit(ip) {
            if (total >= maxTotal) return { ok: false, reason: 'server-full' };
            const current = perIp.get(ip) || 0;
            if (current >= maxPerIp) return { ok: false, reason: 'too-many-connections' };

            perIp.set(ip, current + 1);
            total += 1;
            return { ok: true };
        },

        release(ip) {
            const current = perIp.get(ip);
            if (!current) return;
            if (current <= 1) perIp.delete(ip);
            else perIp.set(ip, current - 1);
            total = Math.max(0, total - 1);
        },

        stats: () => ({ total, distinctIps: perIp.size }),
    };
}

// Handler blindado: payload ausente vira {} (desestruturar undefined lança) e
// qualquer exceção vira log, nunca um uncaughtException que mata o servidor.
function safeOn(socket, event, handler, log) {
    socket.on(event, (payload, ack) => {
        try {
            handler(payload == null ? {} : payload, ack);
        } catch (err) {
            if (log) log.error('handler de socket falhou', { event, socketId: socket.id, err });
            try {
                socket.emit('error-msg', 'Não consegui processar essa ação.');
            } catch {
                /* socket já morreu, nada a fazer */
            }
        }
    });
}

module.exports = {
    MAX_TOKEN_LEN,
    isValidToken,
    clientIp,
    createRateLimiter,
    createConnectionGuard,
    safeOn,
};
