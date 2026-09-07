// Ciclo de vida da partida: timeout de turno, queda, reconexão e desistência.
// É a parte mais difícil de acertar do servidor - tudo aqui é timer e estado
// mutável - e era justamente a menos coberta da suíte.
const { Match, TURN_MS, RECONNECT_MS } = require('../src/match');
const { defaultTeam, validateTeam, autoMoves } = require('../src/pokedex');
const { fakeSocket } = require('./helpers');

const ENEMY_SLUGS = ['pikachu', 'machamp', 'alakazam', 'lapras', 'arcanine', 'dragonite'];
const enemyTeam = () => validateTeam(ENEMY_SLUGS.map((slug) => ({ slug, moves: autoMoves(slug) }))).specs;

function newMatch({ botOpponent = false } = {}) {
    const sockets = [fakeSocket('s0'), fakeSocket('s1')];
    const onEnd = jest.fn();
    const players = [
        { token: 'a', name: 'A', socket: sockets[0], team: defaultTeam() },
        botOpponent
            ? { token: 'bot-a', name: 'Wooper Bot', socket: null, isBot: true, team: enemyTeam() }
            : { token: 'b', name: 'B', socket: sockets[1], team: enemyTeam() },
    ];
    const match = new Match(players, {}, onEnd);
    match.start();
    return { match, sockets, onEnd };
}

beforeEach(() => {
    jest.useFakeTimers();
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
});

describe('timeout de turno', () => {
    test('quem não age em 30s recebe uma ação legal sorteada', () => {
        const { match, sockets } = newMatch();
        match.rng = () => 0; // sorteio determinístico: sempre a primeira opção

        expect(sockets[0].count('turn-result')).toBe(0);
        jest.advanceTimersByTime(TURN_MS);

        expect(sockets[0].count('turn-result')).toBe(1);
        expect(match.state.turn).toBe(2);
    });

    test('quem já agiu mantém a própria ação no timeout', () => {
        const { match } = newMatch();
        match.rng = () => 0;
        match.submitAction(0, { type: 'switch', index: 3 });
        const escolhida = match.pending[0];

        jest.advanceTimersByTime(TURN_MS);
        expect(escolhida).toEqual({ type: 'switch', index: 3 });
        expect(match.state.players[0].active).toBe(3);
    });

    test('a view informa quando o turno acaba, para o cliente desenhar o relógio', () => {
        const { match } = newMatch();
        expect(match.view(0).turnEndsAt).toBeGreaterThan(Date.now());
    });
});

describe('queda e reconexão', () => {
    test('a queda avisa o adversário e abre a janela de graça', () => {
        const { match, sockets } = newMatch();
        match.handleDisconnect(0, sockets[0]);

        expect(sockets[1].last('opponent-connection')).toEqual({
            connected: false,
            graceMs: RECONNECT_MS,
        });
        expect(match.players[0].connected).toBe(false);
    });

    test('não voltar dentro da janela entrega a vitória ao adversário', () => {
        const { match, sockets, onEnd } = newMatch();
        match.handleDisconnect(0, sockets[0]);

        jest.advanceTimersByTime(RECONNECT_MS);

        expect(match.state.phase).toBe('over');
        expect(match.state.winner).toBe(1);
        expect(sockets[1].last('turn-result').events).toContainEqual({ type: 'end', youWon: true });
        expect(onEnd).toHaveBeenCalledTimes(1);
    });

    test('voltar a tempo cancela o W.O. e restaura o estado', () => {
        const { match, sockets, onEnd } = newMatch();
        match.handleDisconnect(0, sockets[0]);

        const novoSocket = fakeSocket('s0-novo');
        match.handleReconnect(0, novoSocket);

        jest.advanceTimersByTime(RECONNECT_MS * 2);

        expect(match.state.phase).not.toBe('over');
        expect(onEnd).not.toHaveBeenCalled();
        expect(novoSocket.count('match-start')).toBe(1);
        expect(sockets[1].last('opponent-connection')).toEqual({ connected: true });
    });

    test('o socket antigo caindo depois do resume não derruba a partida', () => {
        const { match, sockets, onEnd } = newMatch();
        const novoSocket = fakeSocket('s0-novo');
        match.handleReconnect(0, novoSocket);

        // O 'disconnect' do socket velho chega atrasado - é o caso real de
        // reconexão, e tratá-lo como queda mataria a partida recém-retomada.
        match.handleDisconnect(0, sockets[0]);

        jest.advanceTimersByTime(RECONNECT_MS * 2);
        expect(match.state.phase).not.toBe('over');
        expect(onEnd).not.toHaveBeenCalled();
    });

    test('queda depois do fim não reabre a partida', () => {
        const { match, sockets, onEnd } = newMatch();
        match.forfeit(0);
        onEnd.mockClear();

        match.handleDisconnect(1, sockets[1]);
        jest.advanceTimersByTime(RECONNECT_MS * 2);

        expect(onEnd).not.toHaveBeenCalled();
    });

    test('a view mostra o adversário offline', () => {
        const { match, sockets } = newMatch();
        match.handleDisconnect(1, sockets[1]);
        expect(match.view(0).enemy.connected).toBe(false);
    });

    test('bot conta como sempre conectado', () => {
        const { match } = newMatch({ botOpponent: true });
        expect(match.view(0).enemy.connected).toBe(true);
        expect(match.view(0).enemy.isBot).toBe(true);
    });
});

describe('desistência', () => {
    test('entrega a vitória ao outro e avisa os dois lados', () => {
        const { match, sockets, onEnd } = newMatch();
        match.forfeit(0);

        expect(match.state.winner).toBe(1);
        expect(sockets[0].last('turn-result').events).toContainEqual({ type: 'end', youWon: false });
        expect(sockets[1].last('turn-result').events).toContainEqual({ type: 'end', youWon: true });
        expect(onEnd).toHaveBeenCalledTimes(1);
    });

    test('desistir duas vezes não encerra a partida duas vezes', () => {
        const { match, onEnd } = newMatch();
        match.forfeit(0);
        match.forfeit(1);
        expect(onEnd).toHaveBeenCalledTimes(1);
        expect(match.state.winner).toBe(1); // o segundo forfeit não inverteu nada
    });

    test('encerrar limpa o timer do turno', () => {
        const { match } = newMatch();
        match.forfeit(0);
        jest.advanceTimersByTime(TURN_MS * 3);
        expect(match.state.turn).toBe(1); // nenhum turno resolveu depois do fim
    });
});

describe('erro do engine', () => {
    test('aborta só esta partida, sem derrubar o processo', () => {
        const { match, sockets, onEnd } = newMatch();

        // Ação impossível de resolver: o engine lança e o Match tem que
        // absorver. Se escapasse daqui viraria uncaughtException.
        match.pending = { 0: { type: 'move', index: 99 }, 1: { type: 'move', index: 0 } };
        expect(() => match.resolve()).not.toThrow();

        expect(match.state.phase).toBe('over');
        expect(match.state.winner).toBeNull(); // ninguém ganha um erro
        expect(sockets[0].last('no-match').reason).toMatch(/erro no servidor/i);
        expect(sockets[1].count('no-match')).toBe(1);
        expect(onEnd).toHaveBeenCalledTimes(1);
    });
});

describe('eventos localizados', () => {
    test('cada jogador recebe "mine" em vez do índice do dono', () => {
        const { match } = newMatch();
        const eventos = [{ type: 'move', player: 0, target: 1 }];

        const paraJogador0 = match.localizeEvents(eventos, 0);
        expect(paraJogador0[0]).toEqual({ type: 'move', mine: true, targetMine: false });

        const paraJogador1 = match.localizeEvents(eventos, 1);
        expect(paraJogador1[0]).toEqual({ type: 'move', mine: false, targetMine: true });
    });

    test('o índice cru do jogador nunca chega ao cliente', () => {
        const { match } = newMatch();
        const saida = match.localizeEvents([{ type: 'end', winner: 0 }], 1);
        expect(saida[0]).not.toHaveProperty('winner');
        expect(saida[0].youWon).toBe(false);
    });
});
