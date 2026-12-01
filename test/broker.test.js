/**
 * Pruebas del consumidor del broker (mensajes de Panel Organizador para Catálogo).
 * No necesitan RabbitMQ: se arman mensajes con la misma forma que entrega amqplib y
 * el mismo formato con que los publica Panel (organizador/backend/src/modules/mensajeria/outbox.relay.ts):
 * cuerpo = payload del contrato, tipo e id_evento en las cabeceras AMQP.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { leerMensaje, procesarMensaje } = require('../src/services/brokerConsumer');

const silencioso = { log() { }, warn() { } };

function mensajePanel(tipo, payload, { conSobreEnCuerpo = false } = {}) {
    const headers = { version: 1, tipo, id_evento: payload.id_evento, fecha_cambio: '2026-12-01T12:00:00.000Z' };
    const cuerpo = conSobreEnCuerpo
        ? { envelope: { tipo, id_evento: payload.id_evento, version: 1 }, payload }
        : payload;
    return {
        content: Buffer.from(JSON.stringify(cuerpo)),
        properties: { type: tipo, headers, contentType: 'application/json' },
        fields: { routingKey: 'panel.evento.catalogo.v1' }
    };
}

test('lee el tipo desde las cabeceras y el id desde el cuerpo (formato de Panel para Catálogo)', () => {
    const r = leerMensaje(mensajePanel('evento_eliminado', { id_evento: 'abc123', id_usuario: 'u1' }));
    assert.equal(r.tipo, 'evento_eliminado');
    assert.equal(r.idEvento, 'abc123');
    assert.equal(r.payload.id_usuario, 'u1');
});

test('también entiende el formato con sobre dentro del cuerpo (el que Panel usa para Entradas)', () => {
    const msg = mensajePanel('evento_eliminado', { id_evento: 'abc123', id_usuario: 'u1' }, { conSobreEnCuerpo: true });
    msg.properties.headers = {}; msg.properties.type = undefined;
    const r = leerMensaje(msg);
    assert.equal(r.tipo, 'evento_eliminado');
    assert.equal(r.idEvento, 'abc123');
});

test('evento_eliminado llama al manejador de eliminación con el id del evento', async () => {
    const llamadas = [];
    const res = await procesarMensaje(
        mensajePanel('evento_eliminado', { id_evento: 'abc123', id_usuario: 'u1' }),
        { evento_eliminado: async (id) => { llamadas.push(id); } },
        silencioso
    );
    assert.equal(res, 'ack');
    assert.deepEqual(llamadas, ['abc123']);
});

test('si el manejador falla (ej. Supabase caído) el mensaje se reintenta', async () => {
    const res = await procesarMensaje(
        mensajePanel('evento_eliminado', { id_evento: 'abc123' }),
        { evento_eliminado: async () => { throw new Error('Timeout de base de datos'); } },
        silencioso
    );
    assert.equal(res, 'reintentar');
});

test('los tipos que Catálogo no procesa por broker se confirman sin hacer nada', async () => {
    let llamado = false;
    const res = await procesarMensaje(
        mensajePanel('evento_actualizado', { id_evento: 'abc123' }),
        { evento_eliminado: async () => { llamado = true; } },
        silencioso
    );
    assert.equal(res, 'ack');
    assert.equal(llamado, false);
});

test('un mensaje ilegible se descarta (ack) en vez de bloquear la cola', async () => {
    const res = await procesarMensaje(
        { content: Buffer.from('no es json'), properties: { headers: { tipo: 'evento_eliminado' } } },
        { evento_eliminado: async () => { } },
        silencioso
    );
    assert.equal(res, 'ack');
});

test('un mensaje sin id_evento se descarta sin llamar al manejador', async () => {
    let llamado = false;
    const res = await procesarMensaje(
        { content: Buffer.from('{}'), properties: { headers: { tipo: 'evento_eliminado' } } },
        { evento_eliminado: async () => { llamado = true; } },
        silencioso
    );
    assert.equal(res, 'ack');
    assert.equal(llamado, false);
});
