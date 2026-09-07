// Métricas da aplicação, publicadas por dois caminhos que compartilham o mesmo
// registro em memória:
//
//  1. CloudWatch, via EMF (Embedded Metric Format). O servidor imprime uma
//     linha JSON com um bloco `_aws` e o CloudWatch a converte em métrica
//     sozinho. Não há agente, sidecar, nem chamada de API — o que importa num
//     container Fargate com filesystem somente-leitura e sem task role.
//  2. `/metrics` no formato Prometheus, para rodar local ou plugar em qualquer
//     scraper sem depender da AWS.
const logger = require('./logger');

const NAMESPACE = process.env.METRICS_NAMESPACE || 'Wooper';
const FLUSH_MS = Number(process.env.METRICS_FLUSH_MS) || 60 * 1000;

// O EMF aceita no máximo 100 valores distintos por métrica em uma linha.
const MAX_EMF_VALUES = 100;

const UNITS = {
    TurnResolveMs: 'Milliseconds',
    QueueWaitMs: 'Milliseconds',
    MatchDurationMs: 'Milliseconds',
};

const counters = new Map(); // nome -> { total, delta }
const gauges = new Map(); // nome -> valor atual
const summaries = new Map(); // nome -> { count, sum, samples: number[] }

let flushTimer = null;

function counter(name, delta = 1) {
    const entry = counters.get(name) || { total: 0, delta: 0 };
    entry.total += delta;
    entry.delta += delta;
    counters.set(name, entry);
}

function gauge(name, value) {
    gauges.set(name, value);
}

function observe(name, value) {
    const entry = summaries.get(name) || { count: 0, sum: 0, samples: [] };
    entry.count += 1;
    entry.sum += value;
    // Reservatório limitado: sem isso uma rajada de turnos faria o array
    // crescer sem teto até o próximo flush.
    if (entry.samples.length < 1000) entry.samples.push(value);
    summaries.set(name, entry);
}

function quantile(sorted, q) {
    if (sorted.length === 0) return 0;
    const pos = (sorted.length - 1) * q;
    const low = Math.floor(pos);
    const high = Math.ceil(pos);
    if (low === high) return sorted[low];
    return sorted[low] + (sorted[high] - sorted[low]) * (pos - low);
}

// Comprime as amostras em pares valor/contagem, que é o formato que o EMF
// espera quando há mais de um ponto na mesma linha.
function compress(samples) {
    const byValue = new Map();
    for (const s of samples) byValue.set(s, (byValue.get(s) || 0) + 1);

    const pairs = [...byValue.entries()];
    if (pairs.length <= MAX_EMF_VALUES) {
        return { values: pairs.map((p) => p[0]), counts: pairs.map((p) => p[1]) };
    }
    // Estourou o teto: mantém os maiores, que são os que importam para p95/p99.
    pairs.sort((a, b) => b[0] - a[0]);
    const kept = pairs.slice(0, MAX_EMF_VALUES);
    return { values: kept.map((p) => p[0]), counts: kept.map((p) => p[1]) };
}

// Monta a linha EMF do intervalo e zera os acumuladores de janela.
function buildEmf() {
    const definitions = [];
    const payload = {};

    for (const [name, entry] of counters) {
        definitions.push({ Name: name, Unit: UNITS[name] || 'Count' });
        payload[name] = entry.delta;
        entry.delta = 0;
    }

    for (const [name, value] of gauges) {
        definitions.push({ Name: name, Unit: UNITS[name] || 'Count' });
        payload[name] = value;
    }

    for (const [name, entry] of summaries) {
        if (entry.samples.length === 0) continue;
        definitions.push({ Name: name, Unit: UNITS[name] || 'None' });
        const { values, counts } = compress(entry.samples);
        payload[name] = { Values: values, Counts: counts };
        entry.samples = [];
    }

    if (definitions.length === 0) return null;

    return {
        _aws: {
            Timestamp: Date.now(),
            CloudWatchMetrics: [
                {
                    Namespace: NAMESPACE,
                    Dimensions: [[]], // sem dimensão: a task é uma só
                    Metrics: definitions,
                },
            ],
        },
        ...payload,
    };
}

function flush() {
    const emf = buildEmf();
    if (!emf) return;
    // EMF precisa cair no stdout como uma linha crua: o CloudWatch lê o bloco
    // `_aws` do próprio evento de log, não de um campo aninhado.
    process.stdout.write(`${JSON.stringify(emf)}\n`);
}

function start() {
    if (flushTimer) return;
    flushTimer = setInterval(() => {
        try {
            flush();
        } catch (err) {
            logger.error('falha ao publicar métricas', { err });
        }
    }, FLUSH_MS);
    // unref: um timer de métrica não pode segurar o processo de pé no shutdown.
    flushTimer.unref();
}

function stop() {
    if (!flushTimer) return;
    clearInterval(flushTimer);
    flushTimer = null;
}

// ---- exposição no formato Prometheus ----

// ActiveMatches -> wooper_active_matches
function promName(name) {
    return `${NAMESPACE.toLowerCase()}_${name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;
}

function renderPrometheus() {
    const lines = [];

    for (const [name, entry] of counters) {
        const metric = promName(name);
        lines.push(`# TYPE ${metric} counter`, `${metric} ${entry.total}`);
    }

    for (const [name, value] of gauges) {
        const metric = promName(name);
        lines.push(`# TYPE ${metric} gauge`, `${metric} ${value}`);
    }

    for (const [name, entry] of summaries) {
        const metric = promName(name);
        const sorted = [...entry.samples].sort((a, b) => a - b);
        lines.push(`# TYPE ${metric} summary`);
        for (const q of [0.5, 0.95, 0.99]) {
            lines.push(`${metric}{quantile="${q}"} ${quantile(sorted, q).toFixed(3)}`);
        }
        lines.push(`${metric}_sum ${entry.sum}`, `${metric}_count ${entry.count}`);
    }

    return `${lines.join('\n')}\n`;
}

function reset() {
    counters.clear();
    gauges.clear();
    summaries.clear();
}

module.exports = {
    NAMESPACE,
    counter,
    gauge,
    observe,
    start,
    stop,
    flush,
    renderPrometheus,
    reset,
    quantile,
};
