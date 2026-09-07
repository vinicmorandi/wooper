// O logger é lido por máquina em produção (CloudWatch Logs Insights consulta os
// campos do JSON). Se a linha deixar de ser JSON válido, a consulta silencia -
// então a forma da linha é contrato, não detalhe.

// Cada caso precisa do módulo recarregado: o nível e o formato são resolvidos
// uma vez, na importação, a partir do ambiente.
function loadLogger(env) {
    const original = { ...process.env };
    jest.resetModules();
    Object.assign(process.env, env);

    const lines = [];
    const spy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        lines.push(chunk);
        return true;
    });

    // eslint-disable-next-line global-require
    const logger = require('../src/logger');

    return {
        logger,
        lines,
        restore() {
            spy.mockRestore();
            process.env = original;
        },
    };
}

describe('formato de produção', () => {
    let ctx;

    beforeEach(() => {
        ctx = loadLogger({ NODE_ENV: 'production', LOG_LEVEL: 'info' });
    });

    afterEach(() => ctx.restore());

    test('cada evento é uma linha de JSON válido', () => {
        ctx.logger.info('partida iniciada', { matchId: 'm1', vsBot: true });

        expect(ctx.lines).toHaveLength(1);
        expect(ctx.lines[0].endsWith('\n')).toBe(true);

        const registro = JSON.parse(ctx.lines[0]);
        expect(registro).toMatchObject({
            level: 'info',
            msg: 'partida iniciada',
            matchId: 'm1',
            vsBot: true,
        });
        expect(Date.parse(registro.ts)).not.toBeNaN();
    });

    test('child carimba os campos em toda linha derivada', () => {
        const daPartida = ctx.logger.child({ matchId: 'm42' });
        daPartida.warn('adversário caiu');
        daPartida.error('partida encerrada por erro');

        const registros = ctx.lines.map((l) => JSON.parse(l));
        expect(registros.map((r) => r.matchId)).toEqual(['m42', 'm42']);
        expect(registros.map((r) => r.level)).toEqual(['warn', 'error']);
    });

    test('Error vira objeto serializável em vez de {}', () => {
        // JSON.stringify(new Error('x')) devolve "{}": sem tratar, a mensagem
        // e o stack sumiriam exatamente no log que mais importa.
        ctx.logger.error('falhou', { err: new Error('kaboom') });

        const { err } = JSON.parse(ctx.lines[0]);
        expect(err.message).toBe('kaboom');
        expect(err.name).toBe('Error');
        expect(typeof err.stack).toBe('string');
    });

    test('debug não passa quando o nível é info', () => {
        ctx.logger.debug('detalhe');
        expect(ctx.lines).toHaveLength(0);
    });
});

describe('formato de desenvolvimento', () => {
    let ctx;

    beforeEach(() => {
        ctx = loadLogger({ NODE_ENV: 'development', LOG_LEVEL: 'debug' });
    });

    afterEach(() => ctx.restore());

    test('sai legível no terminal, não como JSON', () => {
        ctx.logger.info('servidor ouvindo', { port: 3001 });
        expect(ctx.lines[0]).toBe('INFO servidor ouvindo {"port":3001}\n');
    });

    test('mensagem sem campos não deixa objeto vazio na linha', () => {
        ctx.logger.debug('sem campos');
        expect(ctx.lines[0]).toBe('DEBUG sem campos\n');
    });

    test('LOG_FORMAT=json força JSON mesmo fora de produção', () => {
        ctx.restore();
        ctx = loadLogger({ NODE_ENV: 'development', LOG_LEVEL: 'info', LOG_FORMAT: 'json' });
        ctx.logger.info('estruturado');
        expect(() => JSON.parse(ctx.lines[0])).not.toThrow();
    });
});

describe('nível', () => {
    test('na suíte o padrão é silencioso, para o relatório não virar log', () => {
        const ctx = loadLogger({ NODE_ENV: 'test', LOG_LEVEL: '' });
        ctx.logger.error('nem erro aparece');
        expect(ctx.lines).toHaveLength(0);
        ctx.restore();
    });

    test('LOG_LEVEL explícito vence o padrão do ambiente', () => {
        const ctx = loadLogger({ NODE_ENV: 'test', LOG_LEVEL: 'warn' });
        ctx.logger.info('não passa');
        ctx.logger.warn('passa');
        expect(ctx.lines).toHaveLength(1);
        ctx.restore();
    });
});
