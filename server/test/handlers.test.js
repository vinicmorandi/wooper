// Borda do socket: payload malformado não derruba o processo, um socket não
// vira uma fábrica de partidas e a fila não é espera infinita.
const { createLobby } = require('../src/lobby');
const { safeOn } = require('../src/guards');

// Socket falso: guarda o que foi emitido e deixa o teste disparar eventos.
function fakeSocket(id = 's1') {
    const handlers = new Map();
    return {
        id,
        emitted: [],
        on(event, fn) { handlers.set(event, fn); },
        emit(event, payload) { this.emitted.push({ event, payload }); },
        fire(event, payload, ack) {
            const fn = handlers.get(event);
            if (!fn) throw new Error(`handler "${event}" não registrado`);
            fn(payload, ack);
        },
        count(event) { return this.emitted.filter((e) => e.event === event).length; },
        last(event) {
            const found = this.emitted.filter((e) => e.event === event).pop();
            return found && found.payload;
        },
    };
}

// io não é usado pela Match; o lobby só o repassa.
const connect = (lobby, id) => {
    const socket = fakeSocket(id);
    lobby.handleConnection(socket);
    return socket;
};

let errSpy;

beforeEach(() => {
    jest.useFakeTimers();
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    errSpy.mockRestore();
});

describe('payload malformado não derruba o servidor', () => {
    const casos = [
        ['resume', undefined],
        ['resume', null],
        ['queue', undefined],
        ['queue', null],
        ['play-bot', undefined],
        ['play-bot', 42],
        ['create-room', null],
        ['join-room', 'lixo'],
        ['action', 'lixo'],
        ['forfeit', undefined],
        ['cancel-wait', null],
        ['disconnect', undefined],
    ];

    test.each(casos)('"%s" com payload %p não lança e não cria partida', (event, payload) => {
        const socket = connect(createLobby({}));
        expect(() => socket.fire(event, payload)).not.toThrow();
        expect(socket.count('match-start')).toBe(0);
    });

    test('safeOn contém exceção do handler e avisa o cliente', () => {
        const socket = fakeSocket();
        safeOn(socket, 'boom', () => { throw new Error('kaboom'); });
        expect(() => socket.fire('boom', {})).not.toThrow();
        expect(socket.last('error-msg')).toMatch(/não consegui/i);
    });

    test('token que não é string é recusado', () => {
        const socket = connect(createLobby({}));
        socket.fire('play-bot', { token: { evil: true } });
        expect(socket.last('error-msg')).toMatch(/identificação inválida/i);
        expect(socket.count('match-start')).toBe(0);
    });
});

describe('um socket, uma partida', () => {
    // Repro do ataque: 300 x (resume + play-bot) trocando de token numa
    // ÚNICA conexão criava 300 Matches, cada uma com timers e dois times.
    test('300 trocas de token numa só conexão criam 1 partida', () => {
        const socket = connect(createLobby({}));
        for (let i = 0; i < 300; i++) {
            socket.fire('resume', { token: `lixo-${i}` });
            socket.fire('play-bot', { token: `atk-${i}`, name: 'atk' });
        }
        expect(socket.count('match-start')).toBe(1);
    });

    // Sem o rate limit no caminho, a trava tem que ser a identidade fixa.
    test('mesmo com o rate limit desligado, continua 1 partida', () => {
        const socket = connect(createLobby({}, { limits: {} }));
        for (let i = 0; i < 300; i++) {
            socket.fire('resume', { token: `lixo-${i}` });
            socket.fire('play-bot', { token: `atk-${i}`, name: 'atk' });
        }
        expect(socket.count('match-start')).toBe(1);
        expect(socket.last('error-msg')).toMatch(/já está em uma partida/i);
    });

    test('resume com token inventado não vincula nada, só responde no-match', () => {
        const socket = connect(createLobby({}, { limits: {} }));
        socket.fire('resume', { token: 'token-que-nao-existe' });
        expect(socket.last('no-match')).toBeUndefined();
        expect(socket.count('no-match')).toBe(1);
        // e o socket segue livre para jogar de verdade
        socket.fire('play-bot', { token: 'meu-token' });
        expect(socket.count('match-start')).toBe(1);
    });
});

describe('rate limit por socket', () => {
    test('só passam os N primeiros eventos de lobby da janela', () => {
        const lobby = createLobby({}, { limits: { lobby: { max: 3, windowMs: 10000 } } });
        const socket = connect(lobby);
        for (let i = 0; i < 10; i++) socket.fire('resume', { token: 'x' });
        expect(socket.count('no-match')).toBe(3);
    });

    test('enxurrada de queue vira aviso, não vira partida', () => {
        const socket = connect(createLobby({}));
        for (let i = 0; i < 20; i++) socket.fire('queue', { token: `t-${i}` });
        expect(socket.last('error-msg')).toMatch(/muitas ações/i);
        expect(socket.count('match-start')).toBe(0);
    });

    test('a janela desliza: passado o tempo, o socket volta a ser aceito', () => {
        const lobby = createLobby({}, { limits: { lobby: { max: 2, windowMs: 10000 } } });
        const socket = connect(lobby);
        for (let i = 0; i < 5; i++) socket.fire('resume', { token: 'x' });
        expect(socket.count('no-match')).toBe(2);
        jest.advanceTimersByTime(10001);
        socket.fire('resume', { token: 'x' });
        expect(socket.count('no-match')).toBe(3);
    });
});

describe('fila com fallback para o bot', () => {
    test('ninguém aparece: entra contra o Wooper Bot', () => {
        const socket = connect(createLobby({}, { botFallbackMs: 15000 }));
        socket.fire('queue', { token: 't1', name: 'Vini' });
        expect(socket.last('waiting')).toEqual({ mode: 'queue', botFallbackMs: 15000 });
        expect(socket.count('match-start')).toBe(0);

        jest.advanceTimersByTime(15000);
        expect(socket.count('match-start')).toBe(1);
        expect(socket.last('match-start').enemy.isBot).toBe(true);
    });

    test('cancelar a espera cancela o fallback', () => {
        const socket = connect(createLobby({}, { botFallbackMs: 15000 }));
        socket.fire('queue', { token: 't1' });
        socket.fire('cancel-wait');
        jest.advanceTimersByTime(20000);
        expect(socket.count('match-start')).toBe(0);
    });

    test('desconectar da fila cancela o fallback', () => {
        const socket = connect(createLobby({}, { botFallbackMs: 15000 }));
        socket.fire('queue', { token: 't1' });
        socket.fire('disconnect', 'transport close');
        jest.advanceTimersByTime(20000);
        expect(socket.count('match-start')).toBe(0);
    });

    test('adversário humano chega antes do prazo: nada de bot', () => {
        const lobby = createLobby({}, { botFallbackMs: 15000 });
        const a = connect(lobby, 'sa');
        const b = connect(lobby, 'sb');
        a.fire('queue', { token: 'ta', name: 'A' });
        b.fire('queue', { token: 'tb', name: 'B' });

        expect(a.count('match-start')).toBe(1);
        expect(b.count('match-start')).toBe(1);
        expect(a.last('match-start').enemy.isBot).toBe(false);

        jest.advanceTimersByTime(20000);
        expect(a.count('match-start')).toBe(1); // o timer do fallback foi cancelado
    });
});
