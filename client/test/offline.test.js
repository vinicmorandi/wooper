// Roda com `npm test` no client/ (node:test, sem dependências).
// 1) O motor e o bot do modo offline são cópias ESM dos do servidor: aqui as
//    duas versões jogam as mesmas partidas com o mesmo rng e têm que dar
//    exatamente o mesmo resultado. Se alguém mexer num lado só, quebra aqui.
// 2) A partida local fala o mesmo protocolo que o App espera do socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import * as localEngine from '../src/offline/engine.js';
import * as localBot from '../src/offline/bot.js';
import { LocalMatch, teamToSpecs, botTeam } from '../src/offline/localMatch.js';

const require = createRequire(import.meta.url);
const serverEngine = require('../../server/src/engine.js');
const serverBot = require('../../server/src/bot.js');
const serverDex = require('../../server/src/pokedex.js');
const raw = JSON.parse(readFileSync(new URL('../../server/data/pokedex.json', import.meta.url)));
const dex = { moves: raw.moves, pokemon: raw.pokemon };

// rng determinístico (mulberry32) para as duas versões verem os mesmos números
function seeded(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function playOut(engine, bot, teamA, teamB, seed) {
    const rng = seeded(seed);
    let state = engine.createBattle(teamA, teamB);
    const allEvents = [];
    for (let step = 0; step < 500 && state.phase !== 'over'; step++) {
        const actions = {};
        for (const i of [0, 1]) {
            const mustAct = state.phase === 'switch' ? state.mustSwitch[i] : true;
            actions[i] = mustAct ? bot.chooseAction(state, i) : null;
        }
        const turn = engine.resolveTurn(state, actions, rng);
        state = turn.state;
        allEvents.push(...turn.events);
    }
    return { state, allEvents };
}

test('motor e bot offline dão o mesmo resultado que os do servidor', () => {
    for (let seed = 1; seed <= 40; seed++) {
        const teamA = serverDex.randomTeam(seeded(seed * 7));
        const teamB = serverDex.randomTeam(seeded(seed * 13));
        const server = playOut(serverEngine, serverBot, teamA, teamB, seed);
        const local = playOut(localEngine, localBot, teamA, teamB, seed);
        assert.equal(server.state.phase, 'over');
        assert.deepEqual(local, server);
    }
});

test('time salvo vira as mesmas specs que o servidor valida', () => {
    const team = [
        { slug: 'charizard', moves: ['flamethrower', 'air-slash', 'dragon-claw', 'earthquake'] },
        { slug: 'gengar', moves: ['shadow-ball', 'sludge-bomb'] },
        { slug: 'snorlax', moves: ['body-slam'] },
        { slug: 'blastoise', moves: ['surf', 'ice-beam'] },
        { slug: 'venusaur', moves: ['energy-ball'] },
        { slug: 'jolteon', moves: ['thunderbolt', 'thunder'] },
    ];
    const expected = serverDex.validateTeam(team);
    assert.ok(expected.ok);
    assert.deepEqual(teamToSpecs(dex, team), expected.specs);
});

test('time inválido ou ausente cai no time padrão', () => {
    const fallback = serverDex.defaultTeam();
    assert.deepEqual(teamToSpecs(dex, null), fallback);
    assert.deepEqual(teamToSpecs(dex, [{ slug: 'nao-existe', moves: ['tackle'] }, 1, 2, 3, 4, 5]), fallback);
});

test('partida local fala o protocolo do socket e termina', () => {
    const sent = [];
    const autoMoves = (poke) => serverDex.autoMoves(poke.slug);
    const match = new LocalMatch({
        name: 'Ana',
        teamSpecs: serverDex.defaultTeam(),
        botSpecs: botTeam(dex, autoMoves, seeded(3)),
        emit: (event, payload) => sent.push({ event, payload }),
        rng: seeded(9),
    });
    match.start();
    assert.equal(sent[0].event, 'match-start');
    assert.equal(sent[0].payload.enemy.isBot, true);
    assert.equal(sent[0].payload.offline, true);

    for (let i = 0; i < 500 && !match.finished; i++) {
        const last = sent[sent.length - 1].payload.view || sent[sent.length - 1].payload;
        const action = localBot.chooseAction(match.state, 0);
        assert.equal(last.mustSwitch, match.state.phase === 'switch' && match.state.mustSwitch[0]);
        match.submitAction(action);
    }
    assert.ok(match.finished);
    const results = sent.filter((m) => m.event === 'turn-result');
    const end = results.at(-1).payload.events.find((e) => e.type === 'end');
    assert.equal(typeof end.youWon, 'boolean');
    // nada de índice cru de jogador vazando: o cliente só entende mine/targetMine
    for (const { payload } of results) {
        for (const e of payload.events) {
            assert.ok(!('player' in e) && !('target' in e) && !('winner' in e));
        }
    }
    assert.ok(!sent.some((m) => m.event === 'error-msg'));
});
