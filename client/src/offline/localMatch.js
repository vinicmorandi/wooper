// Partida contra o bot rodando inteira no navegador, para quando o servidor
// está desligado (ele sobe sob demanda). Fala os mesmos eventos que o
// servidor manda pelo socket (match-start, state, turn-result), então o
// App e o Battle não precisam saber de onde a partida vem.
//
// Aqui não há anti-cheat nem segredo a guardar: os dois times estão no
// navegador do próprio jogador, e nada vale ranking. O modo online continua
// sendo o autoritativo.
import * as engine from './engine.js';
import * as bot from './bot.js';

const TEAM_SIZE = 6;

// "mr-mime" -> "Mr Mime" (cópia do helper: este arquivo também roda no node, nos testes)
function prettyName(slug) {
    return slug.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}
const BOT_TEAM_MIN_BST = 450;

// quem não montou time joga com esse (o mesmo de server/src/pokedex.js)
const DEFAULT_TEAM = [
    { slug: 'charizard', moves: ['flamethrower', 'air-slash', 'dragon-claw', 'earthquake'] },
    { slug: 'blastoise', moves: ['surf', 'ice-beam', 'flash-cannon', 'earthquake'] },
    { slug: 'venusaur', moves: ['energy-ball', 'sludge-bomb', 'earthquake', 'body-slam'] },
    { slug: 'gengar', moves: ['shadow-ball', 'sludge-bomb', 'thunderbolt', 'psychic'] },
    { slug: 'snorlax', moves: ['body-slam', 'earthquake', 'crunch', 'ice-punch'] },
    { slug: 'jolteon', moves: ['thunderbolt', 'thunder', 'shadow-ball', 'signal-beam'] },
];

function buildSpec(dex, poke, moveSlugs) {
    return {
        slug: poke.slug,
        name: prettyName(poke.slug),
        pokedexId: poke.pokedexId,
        types: poke.types,
        baseStats: poke.baseStats,
        moves: moveSlugs.map((m) => ({
            slug: m,
            name: prettyName(m),
            type: dex.moves[m].type,
            category: dex.moves[m].category,
            power: dex.moves[m].power,
            accuracy: dex.moves[m].accuracy,
        })),
    };
}

// Mesmas regras do validateTeam do servidor. Um time salvo que não passe
// (localStorage editado, pokédex nova) vira o time padrão em vez de quebrar.
export function teamToSpecs(dex, team) {
    const bySlug = new Map(dex.pokemon.map((p) => [p.slug, p]));
    const candidate = Array.isArray(team) && team.length === TEAM_SIZE ? team : DEFAULT_TEAM;
    const seen = new Set();
    const specs = [];
    for (const entry of candidate) {
        const poke = entry && bySlug.get(entry.slug);
        const moves = entry && Array.isArray(entry.moves) ? [...new Set(entry.moves)] : [];
        const valid = poke
            && !seen.has(poke.slug)
            && moves.length >= 1 && moves.length <= 4
            && moves.every((m) => poke.moves.includes(m) && dex.moves[m]);
        if (!valid) {
            return candidate === DEFAULT_TEAM ? null : teamToSpecs(dex, null);
        }
        seen.add(poke.slug);
        specs.push(buildSpec(dex, poke, moves));
    }
    return specs;
}

export function botTeam(dex, autoMoves, rng = Math.random) {
    const pool = dex.pokemon.filter(
        (p) => Object.values(p.baseStats).reduce((a, b) => a + b, 0) >= BOT_TEAM_MIN_BST,
    );
    const picked = new Map();
    while (picked.size < TEAM_SIZE) {
        const poke = pool[Math.floor(rng() * pool.length)];
        if (!picked.has(poke.slug)) picked.set(poke.slug, buildSpec(dex, poke, autoMoves(poke, dex.moves)));
    }
    return [...picked.values()];
}

let nextId = 1;

export class LocalMatch {
    // emit(event, payload): o mesmo contrato do socket.on do App
    constructor({ name, teamSpecs, botSpecs, emit, rng = Math.random }) {
        this.id = `local-${nextId++}`;
        this.names = [name || 'Você', 'Wooper Bot'];
        this.emit = emit;
        this.rng = rng;
        this.state = engine.createBattle(teamSpecs, botSpecs);
        this.pending = null;
        this.finished = false;
    }

    start() {
        this.emit('match-start', this.view());
        this.emit('state', this.view());
    }

    // na fase de troca só age quem desmaiou
    mustAct(i) {
        if (this.state.phase === 'over') return false;
        if (this.state.phase === 'switch') return this.state.mustSwitch[i];
        return true;
    }

    submitAction(action) {
        if (this.finished || !this.mustAct(0)) return;
        if (!engine.isLegal(this.state, 0, action)) {
            this.emit('error-msg', 'Ação inválida.');
            return;
        }
        this.resolve({ 0: action, 1: this.mustAct(1) ? bot.chooseAction(this.state, 1) : null });
    }

    resolve(actions) {
        const { state, events } = engine.resolveTurn(this.state, actions, this.rng);
        this.state = state;
        this.emit('turn-result', { events: this.localize(events), view: this.view() });

        if (state.phase === 'over') {
            this.finished = true;
            return;
        }
        // Só o bot precisa trocar (o pokémon dele caiu e o seu não): resolve
        // já, senão o jogador ficaria esperando um adversário que não existe.
        if (!this.mustAct(0) && this.mustAct(1)) {
            this.resolve({ 0: null, 1: bot.chooseAction(this.state, 1) });
        }
    }

    forfeit() {
        if (this.finished) return;
        this.finished = true;
        this.state = { ...this.state, phase: 'over', winner: 1 };
    }

    // player 0/1 -> "eu"/"inimigo", como o Match.localizeEvents do servidor
    localize(events) {
        return events.map((e) => {
            const out = { ...e };
            if ('player' in out) out.mine = out.player === 0;
            if ('target' in out) out.targetMine = out.target === 0;
            if ('winner' in out) out.youWon = out.winner === 0;
            delete out.player;
            delete out.target;
            delete out.winner;
            return out;
        });
    }

    // mesmo formato do Match.view do servidor; sem timer de turno offline
    view() {
        const you = this.state.players[0];
        const enemyPlayer = this.state.players[1];
        const enemyActive = engine.activePokemon(this.state, 1);
        return {
            matchId: this.id,
            offline: true,
            turn: this.state.turn,
            phase: this.state.phase,
            youWon: this.state.winner === null ? null : this.state.winner === 0,
            mustSwitch: this.state.mustSwitch[0],
            waitingEnemy: false,
            turnEndsAt: null,
            you: { name: this.names[0], active: you.active, team: you.team },
            enemy: {
                name: this.names[1],
                isBot: true,
                connected: true,
                active: {
                    slug: enemyActive.slug,
                    name: enemyActive.name,
                    pokedexId: enemyActive.pokedexId,
                    types: enemyActive.types,
                    hp: enemyActive.hp,
                    maxHp: enemyActive.maxHp,
                },
                alive: enemyPlayer.team.filter((p) => p.hp > 0).length,
                teamSize: enemyPlayer.team.length,
            },
        };
    }
}
