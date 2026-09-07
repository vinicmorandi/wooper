// Servidor do Wooper: Express (pokédex + saúde + métricas) + Socket.IO (o jogo).
// Sem banco na v1 - partidas vivem em memória, ninguém cria conta.
const express = require('express');
const { createServer } = require('http');
const cors = require('cors');
const compression = require('compression');
const { Server } = require('socket.io');
const { createLobby } = require('./src/lobby');
const pokedex = require('./src/pokedex');
const metrics = require('./src/metrics');
const log = require('./src/logger');

const PORT = process.env.PORT || 3001;
const DEFAULT_CLIENT_ORIGINS = ['https://wooper-demo.vercel.app', 'https://wooper.vercel.app'];
const configuredClientOrigins = (process.env.CLIENT_ORIGIN || '*')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
const allowedClientOrigins = configuredClientOrigins.includes('*')
    ? ['*']
    : [...new Set([...configuredClientOrigins, ...DEFAULT_CLIENT_ORIGINS])];
const corsOrigin = allowedClientOrigins.includes('*')
    ? '*'
    : (origin, callback) => {
        if (!origin || allowedClientOrigins.includes(origin)) {
            callback(null, true);
            return;
        }
        callback(new Error(`Origin ${origin} not allowed by CORS`));
    };

// Vira true no SIGTERM. Enquanto for true o /healthz responde 503, para o ALB
// tirar esta task de rotação ANTES do processo sair - senão o balanceador
// continua mandando conexão nova para quem já está fechando.
let shuttingDown = false;

const app = express();

// Atrás de CloudFront + ALB: sem isso o req.ip é o do balanceador.
app.set('trust proxy', true);
app.disable('x-powered-by');

app.use(cors({ origin: corsOrigin }));
app.use(compression());

app.get('/', (req, res) => res.json({ ok: true, service: 'wooper-server' }));

// Healthcheck de verdade: além de "o processo respondeu", confirma que o
// dataset carregou. Um container de pé com a pokédex vazia não serve para nada.
app.get('/healthz', (req, res) => {
    if (shuttingDown) {
        res.status(503).json({ status: 'shutting-down' });
        return;
    }
    const pokemonCount = pokedex.raw.pokemon.length;
    if (pokemonCount === 0) {
        res.status(503).json({ status: 'unhealthy', reason: 'pokedex vazia' });
        return;
    }
    res.json({
        status: 'ok',
        uptimeSeconds: Math.round(process.uptime()),
        pokemonCount,
        ...lobby.stats(),
    });
});

// Exposição Prometheus do mesmo registro que alimenta o EMF do CloudWatch.
// Se METRICS_TOKEN estiver definido, exige o bearer; sem ele o endpoint fica
// aberto (é um jogo, não há dado sensível aqui, e facilita a demo).
app.get('/metrics', (req, res) => {
    const expected = process.env.METRICS_TOKEN;
    if (expected && req.get('authorization') !== `Bearer ${expected}`) {
        res.status(401).end();
        return;
    }
    res.set('Content-Type', 'text/plain; version=0.0.4');
    res.send(metrics.renderPrometheus());
});

// Dataset completo para o team builder (o cliente monta, o servidor valida).
app.get('/pokedex', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.json({ moves: pokedex.raw.moves, pokemon: pokedex.raw.pokemon });
});

const httpServer = createServer(app);
const io = new Server(httpServer, {
    cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
    // um time cabe em ~1KB; acima disso é lixo ou tentativa de estourar memória
    maxHttpBufferSize: 32 * 1024,
});

const lobby = createLobby(io, { logger: log });
io.on('connection', (socket) => lobby.handleConnection(socket));

metrics.start();

// Última rede de segurança. O conserto de verdade é o safeOn (src/guards.js):
// aqui só logamos, porque derrubar o processo derruba TODAS as partidas vivas.
process.on('uncaughtException', (err) => log.error('uncaughtException', { err }));
process.on('unhandledRejection', (err) => log.error('unhandledRejection', { err }));

// O ECS manda SIGTERM antes de trocar a task: avisa quem está jogando e sai
// sozinho, senão o deploy vira SIGKILL e os WebSockets caem no braço.
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('desligando', { signal, ...lobby.stats() });

    metrics.flush(); // último lote de métricas antes de perder o processo
    metrics.stop();
    lobby.close();

    io.emit('server-restarting');
    io.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Falha ao abrir a porta é fatal e precisa ser tratada ANTES do
// uncaughtException, senão o handler global engole o erro e o processo fica
// vivo sem escutar - um container "de pé" que não atende ninguém, que só o
// healthcheck descobre, minutos depois.
httpServer.on('error', (err) => {
    log.error('não consegui abrir a porta', { port: Number(PORT), err });
    process.exit(1);
});

httpServer.listen(PORT, () => {
    log.info('servidor ouvindo', { port: Number(PORT), env: process.env.NODE_ENV || 'development' });
});
