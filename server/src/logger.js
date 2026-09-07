// Log estruturado. Uma linha JSON por evento, que é o formato que o CloudWatch
// Logs Insights consulta sem precisar de parser (`fields @timestamp, matchId`).
//
// Sem dependência de propósito: o valor aqui está em ter campos e um id de
// correlação, não na biblioteca. Um logger de 40 linhas mantém a imagem
// pequena e a superfície de dependências do servidor em quatro pacotes.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

// Na suíte, log é ruído: os testes que exercitam caminho de erro passariam a
// cuspir stack no relatório. LOG_LEVEL explícito continua vencendo.
const DEFAULT_LEVEL = process.env.NODE_ENV === 'test' ? LEVELS.silent : LEVELS.info;
const MIN_LEVEL = LEVELS[String(process.env.LOG_LEVEL || '').toLowerCase()] || DEFAULT_LEVEL;

// Em produção o destino é o CloudWatch, que quer JSON. No terminal do dev,
// JSON puro é ilegível — ali vale uma linha curta.
const PRETTY = process.env.NODE_ENV !== 'production' && process.env.LOG_FORMAT !== 'json';

function serializeError(err) {
    if (!(err instanceof Error)) return err;
    return { name: err.name, message: err.message, stack: err.stack };
}

function write(level, msg, fields, bindings) {
    if (LEVELS[level] < MIN_LEVEL) return;

    const payload = { ...bindings, ...fields };
    if (payload.err) payload.err = serializeError(payload.err);

    if (PRETTY) {
        const extra = Object.keys(payload).length ? ` ${JSON.stringify(payload)}` : '';
        process.stdout.write(`${level.toUpperCase()} ${msg}${extra}\n`);
        return;
    }

    process.stdout.write(`${JSON.stringify({
        ts: new Date().toISOString(),
        level,
        msg,
        ...payload,
    })}\n`);
}

function build(bindings) {
    const log = {
        // child({ matchId }) devolve um logger que carimba o id em toda linha:
        // é assim que se reconstrói a história de uma partida no Insights.
        child: (extra) => build({ ...bindings, ...extra }),
    };
    for (const level of ['debug', 'info', 'warn', 'error']) {
        log[level] = (msg, fields = {}) => write(level, msg, fields, bindings);
    }
    return log;
}

module.exports = build({});
module.exports.LEVELS = LEVELS;
