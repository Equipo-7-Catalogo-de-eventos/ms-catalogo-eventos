/**
 * Consumidor del broker de TicketU (RabbitMQ) para los cambios que publica Panel Organizador.
 *
 * Panel publica en el exchange compartido `ticketu.events` (tipo topic) con la routing key
 * `panel.evento.catalogo.v1` (contrato Panel ↔ Catálogo §3.3). Para Catálogo:
 *   - el CUERPO del mensaje es el payload del contrato (ej. evento_eliminado: { id_evento, id_usuario });
 *   - el TIPO viaja en las cabeceras AMQP (headers.tipo y la propiedad `type`), no en el cuerpo.
 * (Ver organizador/backend/src/modules/mensajeria/outbox.relay.ts y evento.notifier.ts)
 *
 * Catálogo declara su PROPIA cola durable enlazada a ese tópico. Si Catálogo está caído,
 * los mensajes quedan esperando en la cola y se procesan al volver.
 *
 * Política de ACK:
 *   - procesado OK, tipo que no nos interesa o mensaje ilegible → ack (se saca de la cola);
 *   - falla al aplicar el cambio (ej. Supabase no responde)    → se devuelve a la cola tras una espera.
 * Panel puede entregar un mensaje dos veces: los manejadores deben ser idempotentes.
 */

const amqp = require('amqplib');

const ESPERA_REINTENTO_MS = 5000;
const RECONEXION_MIN_MS = 2000;
const RECONEXION_MAX_MS = 30000;

/**
 * Extrae tipo, id del evento y payload de un mensaje de Panel.
 * Soporta el formato actual (sobre en cabeceras) y el formato con sobre en el cuerpo
 * ({ envelope, payload }), que Panel usa para Entradas, por si lo activan también para Catálogo.
 */
function leerMensaje(msg) {
    const headers = (msg.properties && msg.properties.headers) || {};
    let cuerpo;
    try {
        cuerpo = JSON.parse(msg.content.toString('utf-8'));
    } catch (e) {
        return { error: `cuerpo no es JSON válido (${e.message})` };
    }
    if (!cuerpo || typeof cuerpo !== 'object') {
        return { error: 'cuerpo vacío o con formato inesperado' };
    }

    const sobre = cuerpo.envelope && typeof cuerpo.envelope === 'object' ? cuerpo.envelope : null;
    const payload = sobre && cuerpo.payload && typeof cuerpo.payload === 'object' ? cuerpo.payload : cuerpo;

    const tipo = headers.tipo || (msg.properties && msg.properties.type) || (sobre && sobre.tipo) || cuerpo.tipo || null;
    const idEvento = payload.id_evento || headers.id_evento || (sobre && sobre.id_evento) || null;

    return { tipo: tipo ? String(tipo) : null, idEvento: idEvento ? String(idEvento) : null, payload };
}

/**
 * Decide qué hacer con un mensaje. Devuelve 'ack' o 'reintentar'.
 * @param {object} msg mensaje de amqplib
 * @param {Record<string, (idEvento: string, payload: object) => Promise<void>>} manejadores por tipo
 */
async function procesarMensaje(msg, manejadores, log = console) {
    const { error, tipo, idEvento, payload } = leerMensaje(msg);

    if (error) {
        log.warn(`[broker] Mensaje descartado: ${error}`);
        return 'ack';
    }

    const manejador = tipo ? manejadores[tipo] : null;
    if (!manejador) {
        // publicado / actualizado los sigue cubriendo la sincronización con Panel (GET /proximos)
        return 'ack';
    }
    if (!idEvento) {
        log.warn(`[broker] Mensaje '${tipo}' sin id_evento: descartado.`);
        return 'ack';
    }

    try {
        await manejador(idEvento, payload);
        log.log(`[broker] '${tipo}' aplicado al evento '${idEvento}'.`);
        return 'ack';
    } catch (e) {
        log.warn(`[broker] No se pudo aplicar '${tipo}' al evento '${idEvento}' (${e.message}). Se reintentará.`);
        return 'reintentar';
    }
}

/**
 * Conecta al broker y escucha los mensajes de Panel para Catálogo.
 * Reconecta solo si el broker no está disponible al arrancar o si se cae después.
 * No lanza errores: el catálogo funciona igual sin broker (solo deja de recibir los borrados al instante).
 *
 * @returns {{ detener: () => Promise<void> }}
 */
function iniciarConsumidorPanel({
    url,
    exchange = 'ticketu.events',
    topico = 'panel.evento.catalogo.v1',
    cola = 'catalogo.panel.eventos',
    manejadores,
    log = console,
    esperaReintentoMs = ESPERA_REINTENTO_MS
}) {
    let conexion = null;
    let detenido = false;
    let esperaReconexion = RECONEXION_MIN_MS;
    let timerReconexion = null;
    const timersReintento = new Set();

    const programarReconexion = () => {
        if (detenido || timerReconexion) return;
        log.warn(`[broker] Reintentando conexión en ${Math.round(esperaReconexion / 1000)} s...`);
        timerReconexion = setTimeout(() => {
            timerReconexion = null;
            conectar();
        }, esperaReconexion);
        if (typeof timerReconexion.unref === 'function') timerReconexion.unref();
        esperaReconexion = Math.min(esperaReconexion * 2, RECONEXION_MAX_MS);
    };

    async function conectar() {
        if (detenido) return;
        try {
            conexion = await amqp.connect(url);
            conexion.on('error', (e) => log.warn(`[broker] Error de conexión: ${e.message}`));
            conexion.on('close', () => {
                conexion = null;
                if (!detenido) {
                    log.warn('[broker] Conexión cerrada.');
                    programarReconexion();
                }
            });

            const canal = await conexion.createChannel();
            canal.on('error', (e) => log.warn(`[broker] Error de canal: ${e.message}`));
            await canal.assertExchange(exchange, 'topic', { durable: true });
            await canal.assertQueue(cola, { durable: true });
            await canal.bindQueue(cola, exchange, topico);
            // De a un mensaje: si uno falla y se reintenta, no se procesan otros fuera de orden
            await canal.prefetch(1);

            await canal.consume(cola, async (msg) => {
                if (!msg) return; // la cola fue eliminada desde fuera
                const resultado = await procesarMensaje(msg, manejadores, log);
                if (resultado === 'ack') {
                    canal.ack(msg);
                } else {
                    const t = setTimeout(() => {
                        timersReintento.delete(t);
                        try { canal.nack(msg, false, true); } catch (e) { /* el canal se cerró: RabbitMQ lo reentrega solo */ }
                    }, esperaReintentoMs);
                    timersReintento.add(t);
                }
            });

            esperaReconexion = RECONEXION_MIN_MS;
            log.log(`[broker] Escuchando '${topico}' en la cola '${cola}' (exchange '${exchange}').`);
        } catch (e) {
            log.warn(`[broker] No se pudo conectar a RabbitMQ (${e.message}).`);
            if (conexion) {
                try { await conexion.close(); } catch (err) { /* ignore */ }
                conexion = null;
            }
            programarReconexion();
        }
    }

    conectar();

    return {
        async detener() {
            detenido = true;
            if (timerReconexion) clearTimeout(timerReconexion);
            for (const t of timersReintento) clearTimeout(t);
            timersReintento.clear();
            if (conexion) {
                try { await conexion.close(); } catch (e) { /* ignore */ }
                conexion = null;
            }
        }
    };
}

module.exports = {
    iniciarConsumidorPanel,
    procesarMensaje,
    leerMensaje
};
