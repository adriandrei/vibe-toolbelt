import { useState } from 'react'
import GraphqlClient from './GraphqlClient'
import SseClient from './SseClient'
import WebSocketClient from './WebSocketClient'
import './realtime.css'

const PANELS = ['ws', 'sse', 'graphql']

/**
 * The API Tester's protocols besides HTTP: WebSocket, streams (server-sent
 * events and NDJSON) and GraphQL. Each one is mounted the first time it's
 * chosen, then kept (hidden while another protocol is shown), so an open
 * connection, a log or a response survives a trip to another tab and back.
 *
 *   <RealtimeClient
 *     protocol="ws"                          // http | ws | sse | graphql
 *     envs={envs} activeEnvId={id} onSelectEnv={setId} onManageEnvs={open}
 *     resolveVars={(text, unresolvedSet) => filledText}   // {{variables}}
 *     onLiveChange={(protocol, live) => …}   // a connection opened or ended
 *   />
 */
export default function RealtimeClient({ protocol, onLiveChange, ...shared }) {
    const [mounted, setMounted] = useState(() => Object.fromEntries(PANELS.map(p => [p, p === protocol])))
    if (PANELS.includes(protocol) && !mounted[protocol]) setMounted({ ...mounted, [protocol]: true })

    return (
        <>
            {mounted.ws && <WebSocketClient hidden={protocol !== 'ws'} onLiveChange={live => onLiveChange?.('ws', live)} {...shared} />}
            {mounted.sse && <SseClient hidden={protocol !== 'sse'} onLiveChange={live => onLiveChange?.('sse', live)} {...shared} />}
            {mounted.graphql && <GraphqlClient hidden={protocol !== 'graphql'} onLiveChange={live => onLiveChange?.('graphql', live)} {...shared} />}
        </>
    )
}
