// O EMF é um contrato com o CloudWatch: se a forma do JSON estiver errada, a
// linha vira só log e a métrica nunca aparece - falha silenciosa, que é o pior
// tipo em observabilidade. Estes testes travam a forma.
const metrics = require('../src/metrics');

// Captura o que o módulo escreve no stdout e devolve os objetos EMF.
function captureFlush(fn) {
    const written = [];
    const spy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        written.push(chunk);
        return true;
    });
    try {
        fn();
    } finally {
        spy.mockRestore();
    }
    return written.map((line) => JSON.parse(line));
}

beforeEach(() => {
    metrics.reset();
});

afterEach(() => {
    metrics.stop();
});

describe('registro', () => {
    test('counter acumula e gauge substitui', () => {
        metrics.counter('MatchesStarted');
        metrics.counter('MatchesStarted', 4);
        metrics.gauge('ActiveMatches', 2);
        metrics.gauge('ActiveMatches', 7);

        const out = metrics.renderPrometheus();
        expect(out).toMatch(/wooper_matches_started 5/);
        expect(out).toMatch(/wooper_active_matches 7/);
    });

    test('observe registra contagem e soma', () => {
        for (const ms of [10, 20, 30]) metrics.observe('TurnResolveMs', ms);

        const out = metrics.renderPrometheus();
        expect(out).toMatch(/wooper_turn_resolve_ms_count 3/);
        expect(out).toMatch(/wooper_turn_resolve_ms_sum 60/);
    });

    test('PascalCase vira snake_case no formato Prometheus', () => {
        metrics.gauge('ConnectedPlayers', 1);
        expect(metrics.renderPrometheus()).toMatch(/^wooper_connected_players 1$/m);
    });

    test('declara o tipo de cada métrica', () => {
        metrics.counter('MatchAborted');
        metrics.gauge('ActiveMatches', 0);
        metrics.observe('TurnResolveMs', 5);

        const out = metrics.renderPrometheus();
        expect(out).toMatch(/# TYPE wooper_match_aborted counter/);
        expect(out).toMatch(/# TYPE wooper_active_matches gauge/);
        expect(out).toMatch(/# TYPE wooper_turn_resolve_ms summary/);
    });
});

describe('quantis', () => {
    test('interpola entre as amostras vizinhas', () => {
        const amostras = [1, 2, 3, 4];
        expect(metrics.quantile(amostras, 0.5)).toBeCloseTo(2.5);
        expect(metrics.quantile(amostras, 0)).toBe(1);
        expect(metrics.quantile(amostras, 1)).toBe(4);
    });

    test('lista vazia devolve zero em vez de NaN', () => {
        expect(metrics.quantile([], 0.95)).toBe(0);
    });

    test('p95 aparece na saída Prometheus', () => {
        for (let i = 1; i <= 100; i++) metrics.observe('TurnResolveMs', i);
        expect(metrics.renderPrometheus()).toMatch(/wooper_turn_resolve_ms\{quantile="0.95"\} 95\.\d+/);
    });
});

describe('formato EMF', () => {
    test('a linha traz o bloco _aws com namespace e definições', () => {
        metrics.counter('MatchesStarted', 3);
        metrics.gauge('ActiveMatches', 2);

        const [emf] = captureFlush(() => metrics.flush());

        expect(emf._aws.CloudWatchMetrics).toHaveLength(1);
        const bloco = emf._aws.CloudWatchMetrics[0];
        expect(bloco.Namespace).toBe('Wooper');
        expect(bloco.Dimensions).toEqual([[]]);
        expect(bloco.Metrics).toEqual(
            expect.arrayContaining([
                { Name: 'MatchesStarted', Unit: 'Count' },
                { Name: 'ActiveMatches', Unit: 'Count' },
            ])
        );
        // O valor tem que estar na raiz do objeto, não aninhado.
        expect(emf.MatchesStarted).toBe(3);
        expect(emf.ActiveMatches).toBe(2);
    });

    test('duração sai com a unidade certa, não como contagem', () => {
        metrics.observe('TurnResolveMs', 12);
        const [emf] = captureFlush(() => metrics.flush());

        expect(emf._aws.CloudWatchMetrics[0].Metrics).toContainEqual({
            Name: 'TurnResolveMs',
            Unit: 'Milliseconds',
        });
    });

    test('amostras repetidas viram pares Values/Counts', () => {
        for (const ms of [5, 5, 5, 9]) metrics.observe('TurnResolveMs', ms);
        const [emf] = captureFlush(() => metrics.flush());

        const { Values, Counts } = emf.TurnResolveMs;
        expect(Values).toHaveLength(Counts.length);
        const porValor = Object.fromEntries(Values.map((v, i) => [v, Counts[i]]));
        expect(porValor).toEqual({ 5: 3, 9: 1 });
    });

    test('respeita o teto de 100 valores distintos por linha', () => {
        for (let i = 0; i < 250; i++) metrics.observe('TurnResolveMs', i);
        const [emf] = captureFlush(() => metrics.flush());

        expect(emf.TurnResolveMs.Values.length).toBeLessThanOrEqual(100);
        // Mantém os maiores: são eles que decidem p95/p99.
        expect(Math.max(...emf.TurnResolveMs.Values)).toBe(249);
    });

    test('contador zera a janela mas mantém o total acumulado', () => {
        metrics.counter('MatchesStarted', 2);
        const [primeiro] = captureFlush(() => metrics.flush());
        expect(primeiro.MatchesStarted).toBe(2);

        const [segundo] = captureFlush(() => metrics.flush());
        expect(segundo.MatchesStarted).toBe(0); // nada novo no intervalo
        expect(metrics.renderPrometheus()).toMatch(/wooper_matches_started 2/);
    });

    test('sem nada registrado não escreve linha nenhuma', () => {
        expect(captureFlush(() => metrics.flush())).toHaveLength(0);
    });
});

describe('temporizador de publicação', () => {
    test('start não segura o processo de pé e stop é idempotente', () => {
        jest.useFakeTimers();
        metrics.start();
        metrics.start(); // segunda chamada não cria outro intervalo
        metrics.stop();
        metrics.stop();
        expect(jest.getTimerCount()).toBe(0);
        jest.useRealTimers();
    });

    test('publica sozinho no intervalo configurado', () => {
        jest.useFakeTimers();
        metrics.counter('MatchesStarted');

        const spy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
        metrics.start();
        jest.advanceTimersByTime(60 * 1000);
        metrics.stop();
        const chamadas = spy.mock.calls.length;
        spy.mockRestore();

        expect(chamadas).toBe(1);
        jest.useRealTimers();
    });
});
