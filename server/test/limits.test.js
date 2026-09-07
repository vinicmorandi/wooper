// Limites de abuso. A versão anterior instanciava o rate limiter DENTRO do
// handleConnection, ou seja, cada socket ganhava a própria cota - bastava abrir
// N conexões para ter N vezes o limite. Os testes daqui são escritos do ponto
// de vista de quem tenta exatamente isso.
const { createLobby } = require('../src/lobby');
const { clientIp, createRateLimiter, createConnectionGuard } = require('../src/guards');
const metrics = require('../src/metrics');
const { fakeSocket, connect } = require('./helpers');

beforeEach(() => {
    jest.useFakeTimers();
    metrics.reset();
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
});

describe('identificação da origem', () => {
    test('atrás de proxy vale o primeiro salto do X-Forwarded-For', () => {
        const socket = fakeSocket('s', {
            ip: '10.0.0.9', // IP do ALB, não do jogador
            forwardedFor: '203.0.113.7, 70.132.1.1, 10.0.0.9',
        });
        expect(clientIp(socket)).toBe('203.0.113.7');
    });

    test('sem header, vale o endereço do socket', () => {
        expect(clientIp(fakeSocket('s', { ip: '198.51.100.4' }))).toBe('198.51.100.4');
    });

    test('socket sem handshake não quebra nem vira chave vazia', () => {
        expect(clientIp({})).toBe('unknown');
        expect(clientIp(null)).toBe('unknown');
    });

    // Um atacante controla o header; sem o `trust proxy` correto ele poderia
    // forjar um IP novo a cada request e zerar a cota. O teste registra que a
    // chave sai do header - a confiança nele é responsabilidade do ALB.
    test('X-Forwarded-For vazio cai para o endereço do socket', () => {
        const socket = fakeSocket('s', { ip: '198.51.100.4' });
        socket.handshake.headers['x-forwarded-for'] = '';
        expect(clientIp(socket)).toBe('198.51.100.4');
    });
});

describe('rate limit é por IP, não por conexão', () => {
    const limits = { lobby: { max: 3, windowMs: 10000 } };

    test('duas conexões do mesmo IP dividem a mesma cota', () => {
        const lobby = createLobby({}, { limits });
        const a = connect(lobby, 'sa', { ip: '203.0.113.1' });
        const b = connect(lobby, 'sb', { ip: '203.0.113.1' });

        for (let i = 0; i < 3; i++) a.fire('resume', { token: 'x' });
        expect(a.count('no-match')).toBe(3); // cota do IP esgotada aqui

        for (let i = 0; i < 5; i++) b.fire('resume', { token: 'x' });
        expect(b.count('no-match')).toBe(0); // antes disso, b ganhava outros 3
    });

    test('IPs diferentes têm cotas independentes', () => {
        const lobby = createLobby({}, { limits });
        const a = connect(lobby, 'sa', { ip: '203.0.113.1' });
        const b = connect(lobby, 'sb', { ip: '203.0.113.2' });

        for (let i = 0; i < 5; i++) a.fire('resume', { token: 'x' });
        for (let i = 0; i < 5; i++) b.fire('resume', { token: 'x' });

        expect(a.count('no-match')).toBe(3);
        expect(b.count('no-match')).toBe(3);
    });

    test('abrir conexão nova não zera a cota já gasta', () => {
        const lobby = createLobby({}, { limits });
        const a = connect(lobby, 'sa', { ip: '203.0.113.1' });
        for (let i = 0; i < 3; i++) a.fire('resume', { token: 'x' });

        const b = connect(lobby, 'sb', { ip: '203.0.113.1' });
        b.fire('resume', { token: 'x' });
        expect(b.count('no-match')).toBe(0);

        // Passada a janela, o mesmo IP volta a ser aceito.
        jest.advanceTimersByTime(10001);
        b.fire('resume', { token: 'x' });
        expect(b.count('no-match')).toBe(1);
    });

    test('contabiliza a rejeição como métrica', () => {
        const lobby = createLobby({}, { limits });
        const a = connect(lobby, 'sa', { ip: '203.0.113.1' });
        for (let i = 0; i < 6; i++) a.fire('resume', { token: 'x' });

        expect(metrics.renderPrometheus()).toMatch(/wooper_rate_limited 3/);
    });
});

describe('createRateLimiter', () => {
    test('prune descarta entradas cuja janela já passou', () => {
        const limiter = createRateLimiter({ lobby: { max: 2, windowMs: 1000 } });
        limiter.allow('ip-a', 'lobby');
        limiter.allow('ip-b', 'lobby');
        expect(limiter.size()).toBe(2);

        limiter.prune(Date.now() + 5000);
        expect(limiter.size()).toBe(0);
    });

    test('bucket sem limite configurado passa sempre', () => {
        const limiter = createRateLimiter({});
        for (let i = 0; i < 100; i++) expect(limiter.allow('ip', 'lobby')).toBe(true);
    });
});

describe('teto de conexões simultâneas', () => {
    test('o socket que passa do limite por IP é recusado e desconectado', () => {
        const lobby = createLobby({}, { capacity: { maxSocketsPerIp: 2 } });
        connect(lobby, 's1', { ip: '203.0.113.1' });
        connect(lobby, 's2', { ip: '203.0.113.1' });
        const terceiro = connect(lobby, 's3', { ip: '203.0.113.1' });

        expect(terceiro.last('error-msg')).toMatch(/conexões demais/i);
        expect(terceiro.disconnected).toBe(true);
        // Recusa antes de registrar handler: o socket barrado não gasta CPU.
        expect(terceiro.rejected).toBe(true);
    });

    test('outro IP continua entrando normalmente', () => {
        const lobby = createLobby({}, { capacity: { maxSocketsPerIp: 1 } });
        connect(lobby, 's1', { ip: '203.0.113.1' });
        const outro = connect(lobby, 's2', { ip: '203.0.113.2' });

        expect(outro.disconnected).toBe(false);
        expect(outro.rejected).toBe(false);
    });

    test('desconectar devolve a vaga', () => {
        const lobby = createLobby({}, { capacity: { maxSocketsPerIp: 1 } });
        const primeiro = connect(lobby, 's1', { ip: '203.0.113.1' });
        expect(connect(lobby, 's2', { ip: '203.0.113.1' }).disconnected).toBe(true);

        primeiro.fire('disconnect');
        expect(connect(lobby, 's3', { ip: '203.0.113.1' }).disconnected).toBe(false);
    });

    test('teto global vale mesmo com IPs diferentes', () => {
        const lobby = createLobby({}, { capacity: { maxTotalSockets: 2, maxSocketsPerIp: 99 } });
        connect(lobby, 's1', { ip: '203.0.113.1' });
        connect(lobby, 's2', { ip: '203.0.113.2' });
        const terceiro = connect(lobby, 's3', { ip: '203.0.113.3' });

        expect(terceiro.last('error-msg')).toMatch(/lotado/i);
        expect(terceiro.disconnected).toBe(true);
    });
});

describe('createConnectionGuard', () => {
    test('release em IP desconhecido não deixa o total negativo', () => {
        const guard = createConnectionGuard({ maxPerIp: 5, maxTotal: 5 });
        guard.release('nunca-conectou');
        expect(guard.stats().total).toBe(0);

        guard.admit('a');
        guard.release('a');
        guard.release('a'); // release duplicado
        expect(guard.stats()).toEqual({ total: 0, distinctIps: 0 });
    });
});

describe('teto de partidas ativas', () => {
    test('no limite, a próxima partida é recusada com aviso', () => {
        const lobby = createLobby({}, { capacity: { maxActiveMatches: 1 } });
        const a = connect(lobby, 'sa', { ip: '203.0.113.1' });
        const b = connect(lobby, 'sb', { ip: '203.0.113.2' });

        a.fire('play-bot', { token: 'ta' });
        expect(a.count('match-start')).toBe(1);

        b.fire('play-bot', { token: 'tb' });
        expect(b.count('match-start')).toBe(0);
        expect(b.last('error-msg')).toMatch(/limite de partidas/i);
    });

    test('partida encerrada libera a vaga', () => {
        const lobby = createLobby({}, { capacity: { maxActiveMatches: 1 } });
        const a = connect(lobby, 'sa', { ip: '203.0.113.1' });
        const b = connect(lobby, 'sb', { ip: '203.0.113.2' });

        a.fire('play-bot', { token: 'ta' });
        a.fire('forfeit');

        b.fire('play-bot', { token: 'tb' });
        expect(b.count('match-start')).toBe(1);
    });
});

describe('o limite de ação não pode atrapalhar jogo legítimo', () => {
    // Escolhe como o cliente real: na fase de troca só troca, e quando é o
    // adversário que troca, não age.
    function nextAction(view) {
        if (!view || view.phase === 'over') return null;
        if (view.phase === 'switch') {
            if (!view.mustSwitch) return null;
            const vivo = view.you.team.findIndex((p, i) => p.hp > 0 && i !== view.you.active);
            return vivo >= 0 ? { type: 'switch', index: vivo } : null;
        }
        return { type: 'move', index: 0 };
    }

    // Joga partidas seguidas contra o bot até somar `minimoDeAcoes` jogadas.
    function jogarAte(socket, minimoDeAcoes) {
        let acoes = 0;
        let partidas = 0;

        while (acoes < minimoDeAcoes && partidas < 20) {
            socket.fire('play-bot', { token: `t-${partidas}` });
            if (socket.count('match-start') <= partidas) break; // recusado

            let view = socket.last('match-start');
            let guarda = 0;
            while (view && view.phase !== 'over' && guarda++ < 300) {
                const action = nextAction(view);
                if (!action) break;
                socket.fire('action', { action });
                acoes += 1;
                view = socket.last('turn-result').view;
            }
            partidas += 1;
        }
        return { acoes, partidas, ultimoErro: socket.last('error-msg') };
    }

    test('partidas seguidas contra o bot não são barradas', () => {
        // O bot responde na hora, então uma partida inteira gasta ~20-30 ações
        // em milissegundos. Com o teto antigo de 30/min o jogador travava no
        // meio da segunda partida - e a ação barrada some em silêncio, o que
        // na tela vira jogo congelado até o timeout de 30s do turno.
        const lobby = createLobby({}, { capacity: { maxActiveMatches: 50 } });
        const socket = connect(lobby, 's', { ip: '203.0.113.50' });

        const { acoes, partidas } = jogarAte(socket, 60);

        expect(acoes).toBeGreaterThan(30); // acima do teto antigo
        expect(partidas).toBeGreaterThan(1);
        expect(metrics.renderPrometheus()).not.toMatch(/wooper_rate_limited [1-9]/);
    });

    test('mas uma enxurrada de ações continua sendo barrada', () => {
        const lobby = createLobby({}, { limits: { action: { max: 5, windowMs: 60000 } } });
        const socket = connect(lobby, 's', { ip: '203.0.113.51' });
        socket.fire('play-bot', { token: 't' });

        for (let i = 0; i < 50; i++) {
            socket.fire('action', { action: { type: 'move', index: 0 } });
        }
        expect(metrics.renderPrometheus()).toMatch(/wooper_rate_limited 45/);
    });
});

describe('estatísticas do lobby', () => {
    test('refletem partidas, conexões e fila', () => {
        const lobby = createLobby({}, { botFallbackMs: 15000 });
        const a = connect(lobby, 'sa', { ip: '203.0.113.1' });
        connect(lobby, 'sb', { ip: '203.0.113.2' });

        expect(lobby.stats().connections.total).toBe(2);

        a.fire('queue', { token: 'ta' });
        expect(lobby.stats().queued).toBe(1);

        jest.advanceTimersByTime(15000);
        expect(lobby.stats().activeMatches).toBe(1);
        expect(lobby.stats().queued).toBe(0);
    });
});
