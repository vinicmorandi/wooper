// O README afirma que não dá pra trapacear mexendo no frontend.
// Cada teste aqui é um ataque, escrito do ponto de vista do cliente hostil.
const { createLobby } = require('../src/lobby');
const { Match } = require('../src/match');
const { validateTeam, defaultTeam, autoMoves } = require('../src/pokedex');

function fakeSocket(id = 's1') {
    const handlers = new Map();
    return {
        id,
        emitted: [],
        on(event, fn) { handlers.set(event, fn); },
        emit(event, payload) { this.emitted.push({ event, payload }); },
        fire(event, payload) {
            const fn = handlers.get(event);
            if (!fn) throw new Error(`handler "${event}" não registrado`);
            fn(payload);
        },
        count(event) { return this.emitted.filter((e) => e.event === event).length; },
        last(event) {
            const found = this.emitted.filter((e) => e.event === event).pop();
            return found && found.payload;
        },
    };
}

// time válido de referência; cada ataque adultera uma cópia
const BASE_DEF = [
    { slug: 'charizard', moves: ['flamethrower'] },
    { slug: 'blastoise', moves: ['surf'] },
    { slug: 'venusaur', moves: ['energy-ball'] },
    { slug: 'gengar', moves: ['shadow-ball'] },
    { slug: 'snorlax', moves: ['body-slam'] },
    { slug: 'jolteon', moves: ['thunderbolt'] },
];
const teamDef = () => BASE_DEF.map((e) => ({ slug: e.slug, moves: [...e.moves] }));

// time inimigo com slugs que não aparecem no time do jogador 0
const ENEMY_SLUGS = ['pikachu', 'machamp', 'alakazam', 'lapras', 'arcanine', 'dragonite'];
const enemyTeam = () => validateTeam(ENEMY_SLUGS.map((slug) => ({ slug, moves: autoMoves(slug) }))).specs;

// dois jogadores humanos, sem passar pelo lobby
function newMatch(teams = [defaultTeam(), enemyTeam()]) {
    const sockets = [fakeSocket('s0'), fakeSocket('s1')];
    const match = new Match(
        [
            { token: 'a', name: 'A', socket: sockets[0], team: teams[0] },
            { token: 'b', name: 'B', socket: sockets[1], team: teams[1] },
        ],
        {},
        () => {}
    );
    match.start();
    return { match, sockets };
}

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

describe('ataque: adulterar o time enviado pelo cliente', () => {
    const tentaJogar = (mutate) => {
        const lobby = createLobby({});
        const socket = fakeSocket();
        lobby.handleConnection(socket);
        const team = teamDef();
        mutate(team);
        socket.fire('play-bot', { token: 't1', name: 'atacante', team });
        return socket;
    };

    test('cliente envia um Pokémon que não existe', () => {
        const socket = tentaJogar((t) => { t[0].slug = 'missingno'; });
        expect(socket.last('error-msg')).toMatch(/desconhecido: missingno/i);
        expect(socket.count('match-start')).toBe(0);
    });

    test('cliente envia um golpe que o Pokémon não aprende', () => {
        const socket = tentaJogar((t) => { t[0].moves = ['hydro-pump']; });
        expect(socket.last('error-msg')).toMatch(/não aprende/i);
        expect(socket.count('match-start')).toBe(0);
    });

    test('cliente envia 7 Pokémon', () => {
        const socket = tentaJogar((t) => { t.push({ slug: 'mewtwo', moves: ['psychic'] }); });
        expect(socket.last('error-msg')).toMatch(/precisa de 6/i);
        expect(socket.count('match-start')).toBe(0);
    });

    test('cliente repete o mesmo Pokémon seis vezes', () => {
        const socket = tentaJogar((t) => { for (const e of t) e.slug = 'charizard'; });
        expect(socket.last('error-msg')).toMatch(/repetido/i);
        expect(socket.count('match-start')).toBe(0);
    });

    test('cliente envia 5 golpes num Pokémon', () => {
        const socket = tentaJogar((t) => {
            t[0].moves = ['flamethrower', 'air-slash', 'dragon-claw', 'earthquake', 'fire-blast'];
        });
        expect(socket.last('error-msg')).toMatch(/1 a 4 golpes/i);
        expect(socket.count('match-start')).toBe(0);
    });
});

describe('ataque: mandar uma ação ilegal na partida', () => {
    test('cliente pede um índice de golpe fora do range', () => {
        const { match, sockets } = newMatch();
        match.submitAction(0, { type: 'move', index: 99 });
        expect(sockets[0].last('error-msg')).toBe('Ação inválida.');
        expect(match.pending[0]).toBeNull();
    });

    test('cliente tenta trocar para um Pokémon que não está no time', () => {
        const { match, sockets } = newMatch();
        match.submitAction(0, { type: 'switch', index: 42 });
        expect(sockets[0].last('error-msg')).toBe('Ação inválida.');
        expect(match.pending[0]).toBeNull();
    });

    test('cliente inventa um tipo de ação', () => {
        const { match, sockets } = newMatch();
        match.submitAction(0, { type: 'mega-evolve', index: 0 });
        expect(sockets[0].last('error-msg')).toBe('Ação inválida.');
        expect(match.pending[0]).toBeNull();
    });

    test('cliente age duas vezes no mesmo turno', () => {
        const { match } = newMatch();
        match.submitAction(0, { type: 'move', index: 0 });
        const first = match.pending[0];
        match.submitAction(0, { type: 'switch', index: 1 });
        expect(match.pending[0]).toBe(first);
    });

    test('cliente age na fase de troca sem ter desmaiado', () => {
        const { match } = newMatch();
        match.state.phase = 'switch';
        match.state.mustSwitch = [true, false];
        match.pending = { 0: null, 1: null };
        match.submitAction(1, { type: 'switch', index: 1 });
        expect(match.pending[1]).toBeNull();
    });

    test('cliente age depois da partida acabar', () => {
        const { match, sockets } = newMatch();
        match.state.phase = 'over';
        match.state.winner = 0;
        expect(() => match.submitAction(1, { type: 'move', index: 0 })).not.toThrow();
        expect(match.pending[1]).toBeNull();
        expect(sockets[1].count('turn-result')).toBe(0);
    });

    test('ação ilegal via socket não derruba o processo nem resolve o turno', () => {
        const lobby = createLobby({});
        const socket = fakeSocket();
        lobby.handleConnection(socket);
        socket.fire('play-bot', { token: 't1' });
        expect(socket.count('match-start')).toBe(1);
        expect(() => socket.fire('action', { action: { type: 'move', index: 999 } })).not.toThrow();
        expect(() => socket.fire('action', 'nem é objeto')).not.toThrow();
        expect(socket.count('turn-result')).toBe(0);
    });
});

describe('ataque: ler o time do adversário na resposta do servidor', () => {
    test('a view do adversário não contém o time dele', () => {
        const { match } = newMatch();
        const view = match.view(0);
        expect(view.enemy.team).toBeUndefined();
        expect(Object.keys(view.enemy.active).sort()).toEqual(
            ['hp', 'maxHp', 'name', 'pokedexId', 'slug', 'types'].sort()
        );
    });

    test('nenhum Pokémon reserva do adversário vaza no pacote enviado', () => {
        const { match } = newMatch();
        const serialized = JSON.stringify(match.view(0));
        const ativo = match.view(0).enemy.active.slug;
        for (const slug of ENEMY_SLUGS.filter((s) => s !== ativo)) {
            expect(serialized).not.toContain(slug);
        }
    });

    test('a view não expõe os stats do Pokémon ativo do adversário', () => {
        const { match } = newMatch();
        expect(match.view(0).enemy.active.stats).toBeUndefined();
    });
});

describe('ataque: sequestrar a partida de outro jogador', () => {
    test('socket sem partida não consegue agir na partida alheia', () => {
        const lobby = createLobby({}, { limits: {} });
        const vitima = fakeSocket('vitima');
        lobby.handleConnection(vitima);
        vitima.fire('play-bot', { token: 'token-da-vitima' });
        expect(vitima.count('match-start')).toBe(1);

        const atacante = fakeSocket('atacante');
        lobby.handleConnection(atacante);
        // sem resume bem-sucedido o atacante não tem token vinculado
        atacante.fire('action', { action: { type: 'move', index: 0 } });
        atacante.fire('forfeit');
        expect(vitima.count('turn-result')).toBe(0);
    });

    test('token já em partida não pode ser reivindicado para começar outra', () => {
        const lobby = createLobby({}, { limits: {} });
        const vitima = fakeSocket('vitima');
        lobby.handleConnection(vitima);
        vitima.fire('play-bot', { token: 'token-da-vitima' });

        const atacante = fakeSocket('atacante');
        lobby.handleConnection(atacante);
        atacante.fire('play-bot', { token: 'token-da-vitima' });
        expect(atacante.count('match-start')).toBe(0);
    });
});
