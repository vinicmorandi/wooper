// Socket falso: guarda o que foi emitido e deixa o teste disparar eventos.
// Aceita um IP para exercitar os limites por origem.
function fakeSocket(id = 's1', options = {}) {
    const handlers = new Map();
    const ip = options.ip || '10.0.0.1';

    return {
        id,
        emitted: [],
        disconnected: false,

        // Espelha o que o Socket.IO entrega: atrás do ALB o que vale é o
        // primeiro salto do X-Forwarded-For.
        handshake: {
            address: ip,
            headers: options.forwardedFor ? { 'x-forwarded-for': options.forwardedFor } : {},
        },

        on(event, fn) { handlers.set(event, fn); },
        emit(event, payload) { this.emitted.push({ event, payload }); },
        disconnect() { this.disconnected = true; },

        fire(event, payload, ack) {
            const fn = handlers.get(event);
            if (!fn) throw new Error(`handler "${event}" não registrado`);
            fn(payload, ack);
        },

        // true quando o lobby nem chegou a registrar handlers (conexão recusada)
        get rejected() { return handlers.size === 0; },

        count(event) { return this.emitted.filter((e) => e.event === event).length; },
        last(event) {
            const found = this.emitted.filter((e) => e.event === event).pop();
            return found && found.payload;
        },
    };
}

// Conecta um socket novo a um lobby já criado.
function connect(lobby, id, options) {
    const socket = fakeSocket(id, options);
    lobby.handleConnection(socket);
    return socket;
}

module.exports = { fakeSocket, connect };
