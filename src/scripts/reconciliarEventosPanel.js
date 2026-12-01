/**
 * Limpieza única de eventos que Panel Organizador ya eliminó ANTES de que Catálogo escuchara el broker.
 * (Esos avisos se perdieron: RabbitMQ descarta los mensajes de un tópico que no tiene ninguna cola enlazada.)
 *
 * Revisa cada evento de Supabase con identificador de Panel (ObjectId de 24 caracteres hex) y le pregunta
 * a Panel si sigue publicado (GET /organizador/eventos/{id}, contrato Catálogo §2.2):
 *   - 200                      → sigue publicado: no se toca.
 *   - 404 EVENT_NOT_FOUND      → Panel ya no lo publica (eliminado, cancelado o finalizado).
 *        · fecha futura → candidato a eliminar (lo más probable: fue borrado o cancelado).
 *        · fecha pasada → se deja (lo normal es que esté FINALIZADO y se muestre en "pasados").
 *   - otro / sin respuesta     → se deja (no se borra nada si Panel no responde con certeza).
 *
 * Uso (dentro del contenedor, para que resuelva los nombres de la red Docker):
 *   docker exec ms-catalogo-eventos node src/scripts/reconciliarEventosPanel.js            # solo muestra
 *   docker exec ms-catalogo-eventos node src/scripts/reconciliarEventosPanel.js --aplicar  # elimina candidatos
 */

const supabase = require('../config/supabase');
const { consultarEstadoEventoOrganizador } = require('../services/externalServices');
const { esEventoPasado } = require('../utils/fechas');

const APLICAR = process.argv.includes('--aplicar');
const ES_ID_PANEL = /^[a-f0-9]{24}$/i;

async function main() {
    const { data, error } = await supabase
        .from('eventos')
        .select('id_evento, nombre_evento, fecha_evento, hora_evento, estado_evento');
    if (error) throw new Error(`No se pudo leer Supabase: ${error.message}`);

    const dePanel = (data || []).filter(e => ES_ID_PANEL.test(e.id_evento || ''));
    console.log(`Eventos en Supabase: ${data.length} (de Panel: ${dePanel.length})\n`);

    const candidatos = [];
    let desconocidos = 0;
    for (const ev of dePanel) {
        const estado = await consultarEstadoEventoOrganizador(ev.id_evento);
        const pasado = esEventoPasado(ev.fecha_evento, ev.hora_evento);
        let accion = 'se mantiene';
        if (estado === 'no_publicado' && !pasado) {
            accion = 'ELIMINAR';
            candidatos.push(ev);
        } else if (estado === 'no_publicado') {
            accion = 'se mantiene (pasado, probablemente FINALIZADO)';
        } else if (estado === 'desconocido') {
            accion = 'se mantiene (Panel no respondió)';
            desconocidos++;
        }
        console.log(`${ev.id_evento}  ${String(ev.fecha_evento).slice(0, 10)}  [${estado}]  ${ev.nombre_evento}  → ${accion}`);
    }

    console.log(`\nCandidatos a eliminar: ${candidatos.length}`);
    if (desconocidos === dePanel.length && dePanel.length > 0) {
        console.log('ATENCIÓN: Panel no respondió para ningún evento. Revise ORGANIZADOR_SERVICE_URL / que Panel esté levantado.');
    }

    if (!APLICAR) {
        console.log('\nModo simulación: no se borró nada. Para borrar los candidatos, ejecute de nuevo con --aplicar');
        return;
    }

    for (const ev of candidatos) {
        const res = await supabase.from('eventos').delete().eq('id_evento', ev.id_evento).select('id_evento');
        if (res.error) {
            console.log(`  ✗ ${ev.id_evento}: ${res.error.message}`);
        } else {
            console.log(`  ✓ ${ev.id_evento} eliminado (${(res.data || []).length} fila)`);
        }
    }
    if (candidatos.length > 0) {
        console.log('\nListo. Reinicie el contenedor de Catálogo para limpiar también su copia en memoria.');
    }
}

main()
    .then(() => process.exit(0))
    .catch((e) => {
        console.error(e.message);
        process.exit(1);
    });
