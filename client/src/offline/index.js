// Ponto de entrada do modo offline. Fica num chunk separado (import dinâmico
// no App): quem joga online nunca baixa o motor nem a pokédex embutida.
import { LocalMatch, teamToSpecs, botTeam } from './localMatch.js';
import { autoMoves } from '../pokedex.js';
import { loadBundledPokedex } from './dex.js';

export async function startLocalBotMatch({ name, team, emit }) {
    const dex = await loadBundledPokedex();
    const teamSpecs = teamToSpecs(dex, team);
    if (!teamSpecs) throw new Error('Não deu para montar o time.');
    const match = new LocalMatch({ name, teamSpecs, botSpecs: botTeam(dex, autoMoves), emit });
    match.start();
    return match;
}
