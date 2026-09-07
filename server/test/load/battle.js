// Teste de carga do caminho real: WebSocket, partida contra o bot, um turno
// atrás do outro até alguém vencer.
//
// A métrica que importa é `turn_latency`: o tempo entre o jogador mandar a ação
// e receber o resultado do turno. É isso que ele sente como travamento, e é
// onde o deep clone do estado por turno (engine.js, JSON.parse(JSON.stringify))
// deve aparecer primeiro quando a CPU da task saturar.
//
//   k6 run -e SERVER_URL=https://xxxx.cloudfront.net server/test/load/battle.js
//
// Sem SERVER_URL o alvo é o servidor local em http://localhost:3001.
import ws from 'k6/ws';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const turnLatency = new Trend('turn_latency', true);
const matchSetup = new Trend('match_setup', true);
const matchesCompleted = new Counter('matches_completed');
const protocolErrors = new Counter('protocol_errors');
const matchSuccess = new Rate('match_success');

const SERVER_URL = __ENV.SERVER_URL || 'http://localhost:3001';
const WS_URL = `${SERVER_URL.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket`;

// Uma partida contra o bot dura ~15-25 turnos. O teto evita que um VU fique
// presa para sempre se o servidor parar de responder.
const MAX_TURNS = 60;
const SOCKET_TIMEOUT_MS = 90 * 1000;

export const options = {
    scenarios: {
        // Sobe a carga em degraus para achar o joelho da curva, em vez de só
        // afirmar que "aguenta N". O ponto interessante é onde p95 dispara.
        degraus: {
            executor: 'ramping-vus',
            startVUs: 0,
            stages: [
                { duration: '30s', target: 25 },
                { duration: '1m', target: 25 },
                { duration: '30s', target: 100 },
                { duration: '1m', target: 100 },
                { duration: '30s', target: 250 },
                { duration: '2m', target: 250 },
                { duration: '30s', target: 0 },
            ],
            gracefulRampDown: '30s',
        },
    },
    thresholds: {
        // Um turno é uma jogada: acima de meio segundo o jogo "engasga".
        turn_latency: ['p(95)<500', 'p(99)<1500'],
        match_setup: ['p(95)<2000'],
        match_success: ['rate>0.98'],
        protocol_errors: ['count<10'],
    },
};

// O Socket.IO fala Engine.IO por baixo. Os prefixos que importam aqui:
//   0{...}  open do Engine.IO (traz o sid)
//   40      conectar ao namespace padrão
//   42[...] evento da aplicação
//   2 / 3   ping do servidor / pong do cliente
function parseEvent(message) {
    if (!message.startsWith('42')) return null;
    try {
        const [name, payload] = JSON.parse(message.slice(2));
        return { name, payload };
    } catch (err) {
        protocolErrors.add(1);
        return null;
    }
}

function emit(socket, name, payload) {
    socket.send(`42${JSON.stringify([name, payload])}`);
}

// Escolhe uma ação legal a partir da view, ou null quando NÃO é a nossa vez.
//
// O null importa: quando só o adversário precisa trocar, o servidor manda um
// turn-result em que nós não agimos. Responder a ele deixa uma ação em voo que
// chega fora de fase e volta como 'Ação inválida' - foi exatamente o que a
// primeira versão deste script fez. O cliente real não cai nisso porque
// desabilita os botões; aqui o equivalente é ficar quieto e esperar.
function nextAction(view) {
    if (!view || view.phase === 'over') return null;

    if (view.phase === 'switch') {
        if (!view.mustSwitch) return null; // é o adversário que troca
        const vivo = view.you.team.findIndex((p, i) => p.hp > 0 && i !== view.you.active);
        return vivo >= 0 ? { type: 'switch', index: vivo } : null;
    }
    return { type: 'move', index: 0 };
}

export default function battle() {
    const token = `k6-${__VU}-${__ITER}`;
    let connectedAt = 0;
    let actionSentAt = 0;
    let turns = 0;
    let finished = false;

    // Envia a ação e marca o relógio, ou fica quieto se não for nossa vez.
    function act(socket, view) {
        const action = nextAction(view);
        if (!action) return;
        actionSentAt = Date.now();
        emit(socket, 'action', { action });
    }

    const res = ws.connect(WS_URL, {}, (socket) => {
        socket.setTimeout(() => {
            if (!finished) protocolErrors.add(1);
            socket.close();
        }, SOCKET_TIMEOUT_MS);

        socket.on('open', () => {
            connectedAt = Date.now();
        });

        socket.on('message', (message) => {
            // Engine.IO abriu: entra no namespace padrão.
            if (message.startsWith('0{')) {
                socket.send('40');
                return;
            }
            // Namespace conectado: começa a partida contra o bot.
            if (message.startsWith('40')) {
                emit(socket, 'play-bot', { token, name: `k6-${__VU}` });
                return;
            }
            // Heartbeat: sem o pong o servidor derruba a conexão em ~20s e o
            // teste mediria desconexão em vez de latência.
            if (message === '2') {
                socket.send('3');
                return;
            }

            const event = parseEvent(message);
            if (!event) return;

            if (event.name === 'match-start') {
                matchSetup.add(Date.now() - connectedAt);
                act(socket, event.payload);
                return;
            }

            if (event.name === 'turn-result') {
                // Só conta latência de turno em que nós de fato jogamos.
                if (actionSentAt) {
                    turnLatency.add(Date.now() - actionSentAt);
                    actionSentAt = 0;
                }
                turns += 1;

                const view = event.payload.view;
                const acabou = view && view.phase === 'over';

                if (acabou || turns >= MAX_TURNS) {
                    finished = true;
                    matchesCompleted.add(1);
                    matchSuccess.add(acabou);
                    socket.close();
                    return;
                }

                act(socket, view);
                return;
            }

            // O servidor recusou algo, ou a partida morreu por erro dele.
            if (event.name === 'error-msg' || event.name === 'no-match') {
                protocolErrors.add(1);
                matchSuccess.add(false);
                finished = true;
                socket.close();
            }
        });

        socket.on('error', () => {
            protocolErrors.add(1);
            matchSuccess.add(false);
        });

        socket.on('close', () => {
            if (!finished) matchSuccess.add(false);
        });
    });

    check(res, { 'handshake do websocket aceito (101)': (r) => r && r.status === 101 });
}
