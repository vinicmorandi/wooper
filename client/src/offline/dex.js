// A mesma pokédex congelada que o servidor serve em /pokedex, embutida no
// build. Só é baixada quando o servidor não responde.
let cache = null;

export async function loadBundledPokedex() {
    if (!cache) {
        const mod = await import('../../../server/data/pokedex.json');
        const raw = mod.default || mod;
        cache = { moves: raw.moves, pokemon: raw.pokemon };
    }
    return cache;
}
