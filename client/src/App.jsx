import React, { useCallback, useEffect, useRef, useState } from 'react';
import { socket, getToken } from './socket';
import Lobby from './Lobby';
import Battle from './Battle';
import TeamBuilder from './TeamBuilder';
import MuteButton from './MuteButton';
import { startBattleMusic, stopMusic, sfx } from './audio';

const TEAM_KEY = 'wooper-team';

function loadTeam() {
    try {
        const team = JSON.parse(localStorage.getItem(TEAM_KEY));
        return Array.isArray(team) && team.length === 6 ? team : null;
    } catch {
        return null;
    }
}

export default function App() {
    const [screen, setScreen] = useState('lobby'); // 'lobby' | 'team' | 'waiting' | 'battle'
    const [view, setView] = useState(null);
    const [log, setLog] = useState([]);
    const [packets, setPackets] = useState([]); // fila de turnos para o Battle animar
    const [waitInfo, setWaitInfo] = useState(null); // { mode, code?, botAt? }
    const [error, setError] = useState('');
    const [actionSent, setActionSent] = useState(false);
    const [enemyOffline, setEnemyOffline] = useState(false);
    const [team, setTeam] = useState(loadTeam);
    // 'connecting' | 'online' | 'offline' - o servidor pode estar dormindo
    const [connState, setConnState] = useState(socket.connected ? 'online' : 'connecting');
    const [nowTick, setNowTick] = useState(Date.now());
    const tokenRef = useRef(getToken());
    const viewRef = useRef(null);
    const seqRef = useRef(0);
    const screenRef = useRef('lobby');
    const queuedRef = useRef(false);

    useEffect(() => { screenRef.current = screen; }, [screen]);

    useEffect(() => {
        socket.connect();

        socket.on('connect', () => {
            setConnState('online');
            // Se caímos no meio de uma partida, o servidor nos coloca de volta.
            socket.emit('resume', { token: tokenRef.current });
        });

        socket.on('disconnect', () => setConnState('offline'));
        socket.on('connect_error', () => setConnState('offline'));
        // O servidor avisa antes de sair no deploy: não espera o ping estourar.
        socket.on('server-restarting', () => setConnState('offline'));

        socket.on('match-start', (v) => {
            viewRef.current = v;
            setView(v);
            const fellBackToBot = queuedRef.current && v.enemy && v.enemy.isBot;
            queuedRef.current = false;
            setLog([fellBackToBot
                ? 'Ninguém apareceu na fila - você enfrenta o Wooper Bot!'
                : 'A batalha começou! Escolha um golpe.']);
            setPackets([]);
            setActionSent(false);
            setEnemyOffline(false);
            setError('');
            setScreen('battle');
            startBattleMusic();
        });

        socket.on('state', (v) => {
            viewRef.current = v;
            setView(v);
            setActionSent(false);
        });

        socket.on('turn-result', ({ events, view: v }) => {
            const prevView = viewRef.current;
            viewRef.current = v;
            setView(v);
            setActionSent(false);
            // guarda a view junto: cada animação usa o estado do próprio turno
            setPackets((old) => [...old, { seq: ++seqRef.current, events, view: v, prevView }]);
        });

        socket.on('waiting', (info) => {
            queuedRef.current = info && info.mode === 'queue';
            setWaitInfo(info && info.botFallbackMs
                ? { ...info, botAt: Date.now() + info.botFallbackMs }
                : info);
            setScreen('waiting');
        });

        socket.on('opponent-connection', ({ connected }) => {
            setEnemyOffline(!connected);
            setLog((old) => [
                ...old,
                connected ? 'O adversário voltou!' : 'O adversário caiu... aguardando 30s pela reconexão.',
            ]);
        });

        // Sem partida pra retomar. No lobby é o caso normal; numa batalha ou
        // na fila significa que a partida morreu (servidor reiniciou/errou).
        socket.on('no-match', (info) => {
            if (screenRef.current !== 'battle' && screenRef.current !== 'waiting') return;
            stopMusic();
            queuedRef.current = false;
            setScreen('lobby');
            setView(null);
            setLog([]);
            setPackets([]);
            setWaitInfo(null);
            setActionSent(false);
            setError((info && info.reason) || 'A partida foi encerrada porque o servidor reiniciou.');
        });

        socket.on('error-msg', (msg) => setError(msg));

        return () => {
            socket.removeAllListeners();
            stopMusic();
        };
    }, []);

    // Contagem regressiva do fallback para o bot na fila.
    useEffect(() => {
        if (screen !== 'waiting' || !waitInfo || !waitInfo.botAt) return undefined;
        setNowTick(Date.now());
        const id = setInterval(() => setNowTick(Date.now()), 500);
        return () => clearInterval(id);
    }, [screen, waitInfo]);

    const appendLog = useCallback((lines) => {
        setLog((old) => [...old, ...lines]);
    }, []);

    const settleView = useCallback((nextView) => {
        viewRef.current = nextView;
        setView(nextView);
    }, []);

    const dropPacket = useCallback((seq) => {
        setPackets((old) => old.filter((packet) => packet.seq > seq));
    }, []);

    const play = (mode, payload = {}) => {
        setError('');
        sfx.click(); // também "destrava" o AudioContext dentro do gesto do usuário
        socket.emit(mode, { token: tokenRef.current, team, ...payload });
    };

    const sendAction = (action) => {
        if (actionSent) return;
        setActionSent(true);
        socket.emit('action', { action });
    };

    const saveTeam = (slots) => {
        localStorage.setItem(TEAM_KEY, JSON.stringify(slots));
        setTeam(slots);
        setScreen('lobby');
    };

    const backToLobby = () => {
        stopMusic();
        queuedRef.current = false;
        setScreen('lobby');
        setView(null);
        setLog([]);
        setPackets([]);
        setWaitInfo(null);
        setActionSent(false);
    };

    const exitBattle = () => {
        socket.emit('forfeit');
        backToLobby();
    };

    const cancelWait = () => {
        socket.emit('cancel-wait');
        backToLobby();
    };

    const banner = connState === 'online' ? null : (
        <div className={`conn-banner ${connState}`} role="status">
            {connState === 'connecting'
                ? 'Conectando ao servidor...'
                : 'Servidor indisponível - tentando reconectar...'}
        </div>
    );

    let content;
    if (screen === 'battle' && view) {
        content = (
            <Battle
                key={view.matchId}
                view={view}
                log={log}
                packets={packets}
                actionSent={actionSent}
                enemyOffline={enemyOffline}
                onAction={sendAction}
                onLeave={backToLobby}
                onExitBattle={exitBattle}
                onLog={appendLog}
                onViewSettled={settleView}
                onPacketDone={dropPacket}
            />
        );
    } else if (screen === 'team') {
        content = <TeamBuilder team={team} onSave={saveTeam} onBack={() => setScreen('lobby')} />;
    } else if (screen === 'waiting') {
        const botIn = waitInfo && waitInfo.botAt
            ? Math.max(0, Math.ceil((waitInfo.botAt - nowTick) / 1000))
            : null;
        content = (
            <div className="screen">
                <div className="frame menu waiting-panel">
                    <img className="mascot" alt="Wooper"
                        src="https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/versions/generation-v/black-white/animated/194.gif" />
                    {waitInfo?.mode === 'room' ? (
                        <>
                            <h2>Sala criada!</h2>
                            <p>Passe este código para o seu adversário:</p>
                            <div className="room-code">{waitInfo.code}</div>
                        </>
                    ) : (
                        <h2>Procurando adversário<span className="dots" /></h2>
                    )}
                    <p className="hint">
                        {botIn === null
                            ? 'A partida começa assim que alguém entrar.'
                            : `Se ninguém entrar, em ${botIn}s você joga contra o Wooper Bot.`}
                    </p>
                    <button className="btn" onClick={cancelWait}>Cancelar</button>
                </div>
            </div>
        );
    } else {
        content = (
            <>
                <div className="corner-mute"><MuteButton /></div>
                <Lobby
                    onPlay={play}
                    onEditTeam={() => { sfx.click(); setScreen('team'); }}
                    team={team}
                    error={error}
                    online={connState === 'online'}
                />
            </>
        );
    }

    return (
        <>
            {banner}
            {content}
        </>
    );
}
