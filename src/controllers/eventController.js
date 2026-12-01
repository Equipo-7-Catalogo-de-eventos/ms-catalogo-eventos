const supabase = require('../config/supabase');
const eventStore = require('../data/eventStore');
const {
  consultarCalificacionesBasicas,
  consultarResenasEvento,
  consultarEventosProximosOrganizador
} = require('../services/externalServices');
const { esEventoPasado, hoyEnZona } = require('../utils/fechas');

// Mapeo oficial de campos de Panel Organizador a Catálogo (CONTRATO_PANEL_CATALOGO.md)
function mapearEventoPanel(evPanel) {
  const id = evPanel.id_evento || evPanel.evento_id;
  const nombre = evPanel.nombre_evento || evPanel.titulo || evPanel.evento_titulo;
  const desc = evPanel.descripcion || evPanel.descripcion_evento || '';
  const lugar = evPanel.direccion_evento || evPanel.lugar_evento || evPanel.lugar || 'Por definir';
  const fecha = evPanel.fecha_evento || evPanel.fecha || new Date().toISOString();
  const hora = evPanel.hora_evento || evPanel.hora || '20:00';
  const img = evPanel.imagen || evPanel.imagen_evento || 'https://picsum.photos/seed/' + id + '/800/400';
  const precio = Number(evPanel.precio ?? evPanel.precio_final_evento ?? 0);

  let tipo = 'pagado';
  const rawTipo = String(evPanel.tipo_entrada || evPanel.tipo_evento || '').toUpperCase();
  if (rawTipo.includes('GRAT') || precio === 0) {
    tipo = 'gratuito';
  }

  let estado = 'disponible';
  const rawEstado = String(evPanel.estado_disponibilidad || evPanel.estado_gestion || evPanel.estado_evento || '').toUpperCase();
  if (rawEstado.includes('AGOT')) estado = 'agotado';
  else if (rawEstado.includes('PAS')) estado = 'pasado';
  else if (rawEstado.includes('CANC')) estado = 'cancelado';

  return {
    id_evento: id,
    nombre_evento: nombre,
    descripcion_evento: desc,
    lugar_evento: lugar,
    fecha_evento: new Date(fecha).toISOString(),
    hora_evento: hora,
    imagen_evento: img,
    categoria_evento: evPanel.categoria || evPanel.categoria_evento || 'general',
    precio_final_evento: precio,
    tipo_evento: tipo,
    estado_evento: estado,
    stock_actual: Number(evPanel.stock_actual ?? 100),
    promedio_calificacion: Number(evPanel.promedio_calificacion ?? 0),
    total_resenas: Number(evPanel.total_resenas ?? 0)
  };
}

// Sincronización proactiva con Panel Organizador con cooldown para reintentar si Panel levanta después
let ultimaSincronizacionExitosa = 0;
let ultimoIntentoSincronizacion = 0;
const SYNC_SUCCESS_TTL_MS = 5 * 60 * 1000;
const SYNC_RETRY_COOLDOWN_MS = 60 * 1000;

// Columnas cuyo dueño es Panel Organizador. El resto NO se pisa con datos de Panel:
//   - stock_actual y estado_evento (agotado) los maneja Entradas (PUT /stock),
//   - promedio_calificacion y total_resenas vienen de Reseñas,
//   - cancelado/eliminado llegan por sus propios mensajes del broker.
// Panel no envía esos datos, así que el mapeo les pone valores por defecto (stock 100, calificación 0)
// que solo deben usarse al INSERTAR un evento nuevo.
const CAMPOS_DE_PANEL = [
  'nombre_evento', 'descripcion_evento', 'lugar_evento', 'fecha_evento', 'hora_evento',
  'imagen_evento', 'categoria_evento', 'precio_final_evento', 'tipo_evento'
];

function soloCamposDePanel(mapeado) {
  const out = {};
  for (const campo of CAMPOS_DE_PANEL) {
    if (mapeado[campo] !== undefined) out[campo] = mapeado[campo];
  }
  return out;
}

function upsertLocalEvent(mapeado) {
  const idx = eventStore.events.findIndex(e => (e.id_evento || e.evento_id) === mapeado.id_evento);
  if (idx >= 0) {
    eventStore.events[idx] = { ...eventStore.events[idx], ...soloCamposDePanel(mapeado) };
  } else {
    eventStore.events.unshift(mapeado);
  }
}

/**
 * Guarda en Supabase eventos que vienen de Panel (ya mapeados con mapearEventoPanel):
 *   1. inserta completos los que NO existen (los existentes no se tocan en este paso);
 *   2. en todos, actualiza solo las columnas de Panel (no pisa stock, estado ni calificaciones).
 * Lanza error si Supabase falla, para que quien llama pueda reintentar.
 */
async function guardarEventosDePanel(mapeados, timeoutMs = 3000) {
  if (!mapeados.length) return;

  const resInsert = await withTimeout(
    supabase.from('eventos').upsert(mapeados, { onConflict: 'id_evento', ignoreDuplicates: true }),
    timeoutMs
  );
  if (resInsert.error) throw new Error(resInsert.error.message);

  const resultados = await Promise.allSettled(
    mapeados.map(m => withTimeout(
      supabase.from('eventos').update(soloCamposDePanel(m)).eq('id_evento', m.id_evento),
      timeoutMs
    ))
  );
  const fallo = resultados.find(r => r.status === 'rejected' || (r.value && r.value.error));
  if (fallo) {
    throw new Error(fallo.status === 'rejected' ? fallo.reason.message : fallo.value.error.message);
  }
}

// Eventos que Panel eliminó hace poco (id -> momento). Evita que una sincronización con
// GET /proximos que ya estaba en curso los vuelva a insertar justo después de borrarlos.
const eliminadosPorPanel = new Map();
const TTL_ELIMINADOS_MS = 30 * 60 * 1000;

function fueEliminadoPorPanel(idEvento) {
  const momento = eliminadosPorPanel.get(idEvento);
  if (!momento) return false;
  if (Date.now() - momento > TTL_ELIMINADOS_MS) {
    eliminadosPorPanel.delete(idEvento);
    return false;
  }
  return true;
}

function quitarEventoLocal(idEvento) {
  const idx = eventStore.events.findIndex(e => (e.id_evento || e.evento_id) === idEvento);
  if (idx >= 0) eventStore.events.splice(idx, 1);
}

/**
 * Panel Organizador eliminó un evento (mensaje 'evento_eliminado' por el broker).
 * Se borra de Supabase y del catálogo en memoria. Es idempotente: si ya no estaba, no pasa nada.
 * Lanza error si Supabase no responde, para que el mensaje se reintente.
 */
async function eliminarEventoPorPanel(idEvento) {
  eliminadosPorPanel.set(idEvento, Date.now());
  quitarEventoLocal(idEvento);

  const res = await withTimeout(
    supabase.from('eventos').delete().eq('id_evento', idEvento).select('id_evento'),
    5000
  );
  if (res.error) {
    throw new Error(res.error.message);
  }
  const borrados = Array.isArray(res.data) ? res.data.length : 0;
  console.log(`[ms-catalogo-eventos] Evento '${idEvento}' eliminado por Panel (${borrados} fila(s) borradas en Supabase).`);
}

/**
 * Panel Organizador publicó o actualizó un evento (mensajes 'evento_publicado' / 'evento_actualizado').
 * El payload es el mismo formato que GET /proximos (toCatalogoEvento de Panel), así que se usa el mismo mapeo.
 * Antes, un evento nuevo solo aparecía con la sincronización periódica (hasta 5 min); ahora entra al instante.
 * Lanza error si Supabase falla, para que el mensaje se reintente.
 */
async function guardarEventoPublicadoPorPanel(idEvento, payload) {
  if (fueEliminadoPorPanel(idEvento)) return; // ya se borró: no resucitarlo
  if (payload.estado_gestion && String(payload.estado_gestion).toUpperCase() !== 'PUBLICADO') return;

  const mapeado = mapearEventoPanel({ ...payload, id_evento: idEvento });
  upsertLocalEvent(mapeado);
  await guardarEventosDePanel([mapeado], 5000);
}

/**
 * Panel Organizador canceló un evento (mensaje 'evento_cancelado'). Ocurre, por ejemplo, cuando el
 * organizador intenta eliminar un evento que ya tiene entradas vendidas: Panel lo cancela en vez de borrarlo.
 * Se mantiene en el catálogo con estado 'cancelado' (el front muestra la etiqueta "Cancelado").
 */
async function cancelarEventoPorPanel(idEvento) {
  const local = eventStore.getById(idEvento);
  if (local) local.estado_evento = 'cancelado';

  const res = await withTimeout(
    supabase.from('eventos').update({ estado_evento: 'cancelado' }).eq('id_evento', idEvento).select('id_evento'),
    5000
  );
  if (res.error) {
    throw new Error(res.error.message);
  }
  const actualizados = Array.isArray(res.data) ? res.data.length : 0;
  console.log(`[ms-catalogo-eventos] Evento '${idEvento}' cancelado por Panel (${actualizados} fila(s) actualizadas en Supabase).`);
}

// Sincronización en curso (evita lanzar varias a la vez si llegan muchas peticiones juntas)
let sincronizacionEnCurso = null;

async function ejecutarSincronizacionConPanel() {
  try {
    const eventosPanel = await consultarEventosProximosOrganizador(10);
    if (!Array.isArray(eventosPanel)) return;

    ultimaSincronizacionExitosa = Date.now();
    const mapeados = eventosPanel
      .map(mapearEventoPanel)
      .filter(m => m.id_evento && !fueEliminadoPorPanel(m.id_evento));

    // 1. Memoria local: inmediato, así el listado los ve aunque Supabase tarde
    mapeados.forEach(upsertLocalEvent);
    if (mapeados.length === 0) return;

    // 2. Supabase: en lote, sin pisar stock/estado/calificaciones de los que ya existen
    try {
      await guardarEventosDePanel(mapeados);
    } catch (e) {
      // Si el lote falla (ej. un evento con datos inválidos), se intenta cada uno por separado
      // para no perder los demás.
      await Promise.allSettled(mapeados.map(m => guardarEventosDePanel([m])));
    }
  } catch (err) {
    // ignore: la sincronización nunca debe romper el catálogo
  }
}

/**
 * Lanza la sincronización con Panel Organizador si corresponde (respeta TTL y cooldown).
 * NO se debe esperar sin límite desde un endpoint: el API Gateway corta a los 5 s.
 * Devuelve la promesa de la sincronización en curso (o una resuelta si no corresponde).
 */
function sincronizarConPanelSiEsNecesario() {
  if (sincronizacionEnCurso) return sincronizacionEnCurso;

  const now = Date.now();
  if (ultimaSincronizacionExitosa > 0 && (now - ultimaSincronizacionExitosa) < SYNC_SUCCESS_TTL_MS) {
    return Promise.resolve();
  }
  if (ultimoIntentoSincronizacion > 0 && (now - ultimoIntentoSincronizacion) < SYNC_RETRY_COOLDOWN_MS) {
    return Promise.resolve();
  }
  ultimoIntentoSincronizacion = now;

  sincronizacionEnCurso = ejecutarSincronizacionConPanel().finally(() => {
    sincronizacionEnCurso = null;
  });
  return sincronizacionEnCurso;
}

const withTimeout = (promise, ms = 5000) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout de base de datos (${ms}ms)`)), ms);
    })
  ]).finally(() => clearTimeout(timer));
};

const esperar = (ms) => new Promise(resolve => {
  const t = setTimeout(resolve, ms);
  if (typeof t.unref === 'function') t.unref();
});

// Presupuesto de tiempo de las lecturas: todo el listado debe responder bien por debajo
// de los 5 s del API Gateway (PROXY_TIMEOUT_MS). Peor caso del listado:
// espera sync (500) + consulta (2500) + verificación (700) + Reseñas (500) ≈ 4,2 s.
const ESPERA_MAX_SYNC_MS = 500;
const DB_TIMEOUT_LECTURA_MS = parseInt(process.env.DB_TIMEOUT_LECTURA_MS, 10) || 2500;
const DB_TIMEOUT_VERIFICACION_MS = 700;

/**
 * Calentamiento al arrancar el servicio: abre la conexión con Supabase y deja
 * sincronizado Panel Organizador, para que la PRIMERA visita al catálogo no pague
 * la conexión en frío. Además repite la sincronización en segundo plano
 * (respetando el TTL), así las peticiones casi nunca tienen que esperarla.
 */
async function precalentarCatalogo() {
  try {
    await withTimeout(
      supabase.from('eventos').select('id_evento').limit(1),
      8000
    );
    console.log('[ms-catalogo-eventos] Conexión con Supabase precalentada.');
  } catch (e) {
    console.warn(`[ms-catalogo-eventos] No se pudo precalentar Supabase (${e.message}). Se usará el catálogo local si es necesario.`);
  }

  await sincronizarConPanelSiEsNecesario();

  const intervalo = setInterval(() => {
    sincronizarConPanelSiEsNecesario();
  }, SYNC_RETRY_COOLDOWN_MS);
  if (typeof intervalo.unref === 'function') intervalo.unref();
}

/**
 * GET /api/catalogo/eventos (y /api/v1/events)
 * Lista eventos con filtros avanzados usando la nomenclatura oficial de Anaís (PostgreSQL)
 * y entrega respuesta dual preservando siempre las estrellas y calificaciones.
 */
const getEvents = async (req, res) => {
  try {
    // Sincronizar eventos de Panel EN SEGUNDO PLANO. Solo se espera un máximo corto
    // (si Panel responde rápido, sus eventos salen en esta misma respuesta); si no,
    // la respuesta sigue y la sincronización termina sola. Antes se esperaba completa
    // y podía superar los 5 s del API Gateway en la primera visita.
    await Promise.race([sincronizarConPanelSiEsNecesario(), esperar(ESPERA_MAX_SYNC_MS)]);

    const {
      search,
      criterio,
      category,
      categoria,
      categorias,
      isFree,
      temporalidad,
      fecha_desde,
      fecha_hasta,
      orden,
      pagina,
      limite
    } = req.query;

    // Validación estricta de isFree (da 400 si no es 'true' ni 'false')
    if (isFree !== undefined && isFree !== 'true' && isFree !== 'false') {
      return res.status(400).json({
        success: false,
        message: "Parámetro 'isFree' inválido. Debe ser 'true' o 'false'."
      });
    }

    // Configuración de paginación
    const page = Math.max(1, parseInt(pagina, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(limite, 10) || 10));
    const from = (page - 1) * limit;
    const to = from + limit - 1;

    let query = supabase.from('eventos').select('*', { count: 'exact' });

    // 1. Búsqueda por palabra clave en nombre, descripción y lugar
    const searchTerm = search || criterio;
    if (searchTerm && searchTerm.trim() !== '') {
      const term = searchTerm.trim();
      query = query.or(
        `nombre_evento.ilike.%${term}%,descripcion_evento.ilike.%${term}%,lugar_evento.ilike.%${term}%`
      );
    }

    // 2. Filtro por categorías (columna categoria_evento)
    const categoriesParam = categorias || categoria || category;
    if (categoriesParam) {
      const catList = categoriesParam.split(',').map(c => c.trim()).filter(Boolean);
      if (catList.length === 1) {
        query = query.eq('categoria_evento', catList[0]);
      } else if (catList.length > 1) {
        query = query.in('categoria_evento', catList);
      }
    }

    // 3. Filtro por Gratis o Pagado (columna tipo_evento)
    if (isFree !== undefined) {
      const tipo = isFree === 'true' ? 'gratuito' : 'pagado';
      query = query.eq('tipo_evento', tipo);
    }

    // 4. Filtro por temporalidad (columna fecha_evento TIMESTAMP WITH TIME ZONE)
    // fecha_evento guarda el día calendario (medianoche UTC); la hora exacta se evalúa después
    // con esEventoPasado (fecha + hora_evento en hora de Chile).
    const hoy = hoyEnZona();
    if (temporalidad === 'proximos') {
      query = query.gte('fecha_evento', `${hoy}T00:00:00Z`);
    } else if (temporalidad === 'pasados') {
      query = query.lte('fecha_evento', `${hoy}T23:59:59Z`);
    }

    // 5. Filtro por rango de fechas específico (validación estricta para responder 400 en fechas inválidas)
    if (fecha_desde) {
      const parsedDesde = new Date(fecha_desde);
      if (Number.isNaN(parsedDesde.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Parámetro 'fecha_desde' inválido. Debe ser una fecha ISO 8601 válida (ej. 2026-10-01)."
        });
      }
      query = query.gte('fecha_evento', parsedDesde.toISOString());
    }
    if (fecha_hasta) {
      const parsedHasta = new Date(fecha_hasta);
      if (Number.isNaN(parsedHasta.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Parámetro 'fecha_hasta' inválido. Debe ser una fecha ISO 8601 válida (ej. 2026-12-31)."
        });
      }
      query = query.lte('fecha_evento', parsedHasta.toISOString());
    }

    // 6. Ordenamiento dinámico
    switch (orden) {
      case 'fecha_desc':
        query = query.order('fecha_evento', { ascending: false });
        break;
      case 'valoracion':
        query = query.order('promedio_calificacion', { ascending: false, nullsFirst: false });
        break;
      case 'precio_asc':
        query = query.order('precio_final_evento', { ascending: true });
        break;
      case 'precio_desc':
        query = query.order('precio_final_evento', { ascending: false });
        break;
      case 'fecha_asc':
      default:
        if (temporalidad === 'pasados') {
          query = query.order('fecha_evento', { ascending: false });
        } else {
          query = query.order('fecha_evento', { ascending: true });
        }
        break;
    }

    // 7. Aplicar paginación
    query = query.range(from, to);

    let data;
    let count;

    try {
      const resQuery = await withTimeout(query, DB_TIMEOUT_LECTURA_MS);
      if (resQuery.error) {
        throw new Error(resQuery.error.message);
      }
      data = resQuery.data || [];
      count = resQuery.count;

      // Fusionar SOLO eventos de Panel que quedaron en memoria y no alcanzaron a persistirse en Supabase.
      // Los que ya están en la BD salen en su página correspondiente; agregarlos aquí duplicaba eventos
      // en todas las páginas, ignoraba los filtros y hacía que count superara el límite.
      const idsExistentes = new Set(data.map(e => e.id_evento));
      let eventosPanelMemoria = page === 1
        ? eventStore.events.filter(e => e.id_evento && !idsExistentes.has(e.id_evento) && !e.id_evento.startsWith('evt-1'))
        : [];
      if (eventosPanelMemoria.length > 0) {
        try {
          const resEnBD = await withTimeout(
            supabase.from('eventos').select('id_evento').in('id_evento', eventosPanelMemoria.map(e => e.id_evento)),
            DB_TIMEOUT_VERIFICACION_MS
          );
          if (!resEnBD.error && Array.isArray(resEnBD.data)) {
            const enBD = new Set(resEnBD.data.map(e => e.id_evento));
            eventosPanelMemoria = eventosPanelMemoria.filter(e => !enBD.has(e.id_evento));
          }
        } catch (e) {
          // Si no se puede verificar, se mantiene el comportamiento de respaldo
        }
      }
      if (eventosPanelMemoria.length > 0) {
        // Filtrar según término de búsqueda si existe
        const term = (searchTerm || '').toLowerCase();
        const filtrados = eventosPanelMemoria.filter(e => {
          if (!term) return true;
          return (e.nombre_evento && e.nombre_evento.toLowerCase().includes(term)) ||
            (e.descripcion_evento && e.descripcion_evento.toLowerCase().includes(term)) ||
            (e.lugar_evento && e.lugar_evento.toLowerCase().includes(term));
        });
        data = [...filtrados, ...data];
        count = (count || 0) + filtrados.length;
      }
    } catch (dbErr) {
      console.warn(`[ms-catalogo-eventos] Base de datos remota no disponible (${dbErr.message}). Utilizando catálogo local.`);
      const local = eventStore.getAll(req.query);
      if (local.count === 0 && eventStore.events.length === 0) {
        // Sin Supabase y sin eventos reales en memoria: se informa el error en vez de
        // responder una lista vacía (el front muestra "No pudimos cargar" y reintenta solo).
        return res.status(503).json({
          success: false,
          error: 'Catálogo temporalmente no disponible. Intente nuevamente en unos segundos.'
        });
      }
      data = local.data;
      count = local.count;
    }

    // 8. Integración BE2 y respuesta dual asegurando preservación de calificaciones locales
    const now = new Date();
    const eventIds = (data || []).map(e => e.id_evento || e.evento_id);

    let calificacionesExternas = {};
    if (eventIds.length > 0) {
      calificacionesExternas = await consultarCalificacionesBasicas(eventIds);
    }

    const formattedEvents = (data || []).map(evento => {
      const eventId = evento.id_evento || evento.evento_id;
      const fechaEvento = new Date(evento.fecha_evento || evento.evento_fecha);
      const califExt = calificacionesExternas[eventId];

      // Extraer datos locales de la BD soportando ambas nomenclaturas posibles
      const dbPromedio = evento.promedio_calificacion !== undefined && evento.promedio_calificacion !== null
        ? Number(evento.promedio_calificacion)
        : (evento.resena_calificacion_promedio !== undefined && evento.resena_calificacion_promedio !== null
          ? Number(evento.resena_calificacion_promedio)
          : 0);

      const dbTotal = evento.total_resenas !== undefined && evento.total_resenas !== null
        ? Number(evento.total_resenas)
        : (evento.resena_total !== undefined && evento.resena_total !== null
          ? Number(evento.resena_total)
          : 0);

      // Si Reseñas está disponible (online), usar sus datos frescos; si no, preservar los locales de la BD
      const promCalif = (califExt && califExt.disponible === true && califExt.promedio !== null && califExt.promedio !== undefined)
        ? Number(califExt.promedio)
        : dbPromedio;

      const totResenas = (califExt && califExt.disponible === true && califExt.total_resenas !== null && califExt.total_resenas !== undefined)
        ? Number(califExt.total_resenas)
        : dbTotal;

      const esPasado = esEventoPasado(
        evento.fecha_evento || evento.evento_fecha,
        evento.hora_evento || evento.evento_hora,
        now
      );

      const id = evento.id_evento || evento.evento_id;
      const nombre = evento.nombre_evento || evento.evento_titulo;
      const desc = evento.descripcion_evento || evento.evento_descripcion;
      const lugar = evento.lugar_evento || evento.evento_lugar;
      const fecha = evento.fecha_evento || evento.evento_fecha;
      const hora = evento.hora_evento || evento.evento_hora;
      const img = evento.imagen_evento || evento.evento_imagen;
      const precio = Number(evento.precio_final_evento ?? evento.evento_precio_final ?? 0);
      const tipo = evento.tipo_evento || evento.evento_tipo;
      const cat = evento.categoria_evento || evento.evento_categoria;
      const est = evento.estado_evento || evento.evento_estado;
      const stock = Number(evento.stock_actual ?? evento.inventario_stock ?? 0);

      return {
        // --- Nomenclatura Oficial BD (Anaís / Rúbrica) ---
        id_evento: id,
        nombre_evento: nombre,
        descripcion_evento: desc,
        lugar_evento: lugar,
        fecha_evento: fecha,
        hora_evento: hora,
        imagen_evento: img,
        precio_final_evento: precio,
        tipo_evento: tipo,
        categoria_evento: cat,
        estado_evento: est,
        stock_actual: stock,
        promedio_calificacion: promCalif,
        total_resenas: totResenas,
        fecha_creacion: evento.fecha_creacion || evento.created_at,
        es_pasado: esPasado,
        resena_estado: totResenas === 0 ? 'Sin calificaciones aún' : 'Con opiniones',

        // --- ALIAS DE COMPATIBILIDAD (Para que el Frontend de Amalia lea las estrellas de inmediato) ---
        evento_id: id,
        evento_titulo: nombre,
        evento_descripcion: desc,
        evento_lugar: lugar,
        evento_fecha: fecha,
        evento_hora: hora,
        evento_imagen: img,
        evento_precio_final: precio,
        evento_tipo: tipo,
        evento_categoria: cat,
        evento_estado: est,
        inventario_stock: stock,
        resena_calificacion_promedio: promCalif,
        resena_total: totResenas
      };
    });

    // Ajuste fino de temporalidad para eventos de hoy (la consulta solo filtra por día)
    let eventosRespuesta = formattedEvents;
    if (temporalidad === 'proximos') {
      eventosRespuesta = formattedEvents.filter(e => !e.es_pasado);
    } else if (temporalidad === 'pasados') {
      eventosRespuesta = formattedEvents.filter(e => e.es_pasado);
    }
    const descartados = formattedEvents.length - eventosRespuesta.length;
    const totalCount = Math.max(0, (count !== null && count !== undefined ? count : formattedEvents.length) - descartados);
    const totalPages = Math.ceil(totalCount / limit) || 1;

    return res.status(200).json({
      success: true,
      count: eventosRespuesta.length,
      pagination: {
        total: totalCount,
        pagina: page,
        limite: limit,
        total_paginas: totalPages
      },
      data: eventosRespuesta
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error inesperado en el servidor',
      error: error.message
    });
  }
};

/**
 * GET /api/catalogo/eventos/:id (y /api/v1/events/:id)
 * Detalle completo con nueva nomenclatura oficial y alias para el frontend.
 */
const getEventById = async (req, res) => {
  try {
    const { id } = req.params;

    let data = null;

    try {
      const resQuery = await withTimeout(
        supabase
          .from('eventos')
          .select('*')
          .eq('id_evento', id)
          .single(),
        DB_TIMEOUT_LECTURA_MS
      );

      if (resQuery.error) {
        if (resQuery.error.code === 'PGRST116' || (resQuery.error.message && resQuery.error.message.includes('JSON object requested'))) {
          // Si no existe en Supabase, verificar si existe en eventStore
          data = eventStore.getById(id);
        } else {
          throw new Error(resQuery.error.message);
        }
      } else {
        data = resQuery.data;
      }
    } catch (dbErr) {
      console.warn(`[ms-catalogo-eventos] Base de datos remota no disponible (${dbErr.message}). Buscando '${id}' en catálogo local.`);
      data = eventStore.getById(id);
    }

    if (!data) {
      return res.status(404).json({
        success: false,
        message: `Evento con ID '${id}' no encontrado`
      });
    }

    const eventId = data.id_evento || data.evento_id;
    const fecha = data.fecha_evento || data.evento_fecha;
    const es_pasado = esEventoPasado(fecha, data.hora_evento || data.evento_hora);

    const dbPromedio = data.promedio_calificacion !== undefined && data.promedio_calificacion !== null
      ? Number(data.promedio_calificacion)
      : Number(data.resena_calificacion_promedio || 0);

    const dbTotal = data.total_resenas !== undefined && data.total_resenas !== null
      ? Number(data.total_resenas)
      : Number(data.resena_total || 0);

    // Integración BE2: Consulta a microservicio de Reseñas con fallback seguro
    const resenasDetalle = await consultarResenasEvento(id);

    const promCalif = (resenasDetalle && resenasDetalle.disponible === true && resenasDetalle.promedio !== null && resenasDetalle.promedio !== undefined)
      ? Number(resenasDetalle.promedio)
      : dbPromedio;

    const totResenas = (resenasDetalle && resenasDetalle.disponible === true && resenasDetalle.total_resenas !== null && resenasDetalle.total_resenas !== undefined)
      ? Number(resenasDetalle.total_resenas)
      : dbTotal;

    const nombre = data.nombre_evento || data.evento_titulo;
    const desc = data.descripcion_evento || data.evento_descripcion;
    const lugar = data.lugar_evento || data.evento_lugar;
    const hora = data.hora_evento || data.evento_hora;
    const img = data.imagen_evento || data.evento_imagen;
    const precio = Number(data.precio_final_evento ?? data.evento_precio_final ?? 0);
    const tipo = data.tipo_evento || data.evento_tipo;
    const cat = data.categoria_evento || data.evento_categoria;
    const est = data.estado_evento || data.evento_estado;
    const stock = Number(data.stock_actual ?? data.inventario_stock ?? 0);

    return res.status(200).json({
      success: true,
      data: {
        // Oficial
        id_evento: eventId,
        nombre_evento: nombre,
        descripcion_evento: desc,
        lugar_evento: lugar,
        fecha_evento: fecha,
        hora_evento: hora,
        imagen_evento: img,
        precio_final_evento: precio,
        tipo_evento: tipo,
        categoria_evento: cat,
        estado_evento: est,
        stock_actual: stock,
        promedio_calificacion: promCalif,
        total_resenas: totResenas,
        fecha_creacion: data.fecha_creacion || data.created_at,
        es_pasado,
        resenas_opiniones: resenasDetalle.resenas || [],
        resena_estado: totResenas === 0 ? 'Sin calificaciones aún' : 'Con opiniones',

        // Alias retrocompatibles
        evento_id: eventId,
        evento_titulo: nombre,
        evento_descripcion: desc,
        evento_lugar: lugar,
        evento_fecha: fecha,
        evento_hora: hora,
        evento_imagen: img,
        evento_precio_final: precio,
        evento_tipo: tipo,
        evento_categoria: cat,
        evento_estado: est,
        inventario_stock: stock,
        resena_calificacion_promedio: promCalif,
        resena_total: totResenas
      }
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error inesperado al obtener detalle del evento',
      error: error.message
    });
  }
};

/**
 * GET /api/catalogo/eventos/:id/resenas (y /api/v1/events/:id/resenas)
 * Endpoint solicitado por Amalia en api.ts para renderizar las estrellas y reseñas del evento.
 */
const getEventReviews = async (req, res) => {
  try {
    const { id } = req.params;
    const limite = Math.max(1, parseInt(req.query.limite, 10) || 3);

    // Consultar el evento en la BD
    let evento = null;
    try {
      const resQuery = await withTimeout(
        supabase
          .from('eventos')
          .select('*')
          .eq('id_evento', id)
          .single(),
        DB_TIMEOUT_LECTURA_MS
      );
      if (!resQuery.error && resQuery.data) {
        evento = resQuery.data;
      }
    } catch (e) {
      // ignore
    }

    if (!evento) {
      evento = eventStore.getById(id);
    }

    if (!evento) {
      return res.status(404).json({
        success: false,
        message: `Evento con ID '${id}' no encontrado`
      });
    }

    const dbPromedio = evento?.promedio_calificacion !== undefined && evento?.promedio_calificacion !== null
      ? Number(evento.promedio_calificacion)
      : Number(evento?.resena_calificacion_promedio || 0);

    const dbTotal = evento?.total_resenas !== undefined && evento?.total_resenas !== null
      ? Number(evento.total_resenas)
      : Number(evento?.resena_total || 0);

    // Invocación a Reseñas con fallback seguro
    const resenasExt = await consultarResenasEvento(id);

    const promedio = (resenasExt && resenasExt.disponible === true && resenasExt.promedio !== null)
      ? Number(resenasExt.promedio)
      : dbPromedio;

    const total_resenas = (resenasExt && resenasExt.disponible === true && resenasExt.total_resenas !== null)
      ? Number(resenasExt.total_resenas)
      : dbTotal;

    const resenasList = (resenasExt?.resenas && resenasExt.resenas.length > 0)
      ? resenasExt.resenas.slice(0, limite)
      : [];

    return res.status(200).json({
      success: true,
      data: {
        id_evento: id,
        evento_id: id,
        promedio: promedio > 0 ? promedio : null,
        total_resenas,
        resena_calificacion_promedio: promedio,
        resena_total: total_resenas,
        resenas: resenasList,
        mensaje: total_resenas === 0 ? 'Sin calificaciones aún' : 'Con opiniones'
      }
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error al consultar reseñas del evento',
      error: error.message
    });
  }
};

/**
 * PUT /api/catalogo/eventos/:id/stock (Contrato Entradas ↔ Catálogo)
 * Actualiza stock_actual y estado_evento en Supabase.
 */
const updateStock = async (req, res) => {
  try {
    const { id } = req.params;
    const { nuevo_stock, token_sesion } = req.body;

    if (!token_sesion || typeof token_sesion !== 'string' || token_sesion.trim() === '') {
      return res.status(401).json({
        success: false,
        message: 'No autorizado. Token de sesión no válido o ausente.'
      });
    }

    if (nuevo_stock === undefined || typeof nuevo_stock !== 'number' || nuevo_stock < 0 || !Number.isInteger(nuevo_stock)) {
      return res.status(400).json({
        success: false,
        message: 'Datos inválidos. El campo nuevo_stock es obligatorio y debe ser un número entero mayor o igual a 0.'
      });
    }

    // Verificar si el evento existe en Catálogo
    let existingEvent = null;
    let dbUnavailable = false;
    try {
      const resFind = await withTimeout(
        supabase
          .from('eventos')
          .select('id_evento, estado_evento, stock_actual')
          .eq('id_evento', id)
          .single(),
        2500
      );
      if (!resFind.error && resFind.data) {
        existingEvent = resFind.data;
      } else if (resFind.error && resFind.error.code !== 'PGRST116' && !(resFind.error.message && resFind.error.message.includes('JSON object requested'))) {
        dbUnavailable = true;
      }
    } catch (e) {
      dbUnavailable = true;
    }

    if (!existingEvent) {
      existingEvent = eventStore.getById(id);
    }

    if (!existingEvent) {
      if (dbUnavailable) {
        return res.status(503).json({
          success: false,
          message: 'Base de datos de Catálogo temporalmente no disponible al validar el evento.'
        });
      }
      return res.status(404).json({
        success: false,
        message: `Evento con ID '${id}' no existe en la base de datos de Catálogo.`
      });
    }

    let nuevoEstado = existingEvent.estado_evento;
    if (nuevo_stock === 0) {
      nuevoEstado = 'agotado';
    } else if (existingEvent.estado_evento === 'agotado' && nuevo_stock > 0) {
      nuevoEstado = 'disponible';
    }

    let updatedEvent = null;
    try {
      const resUpdate = await withTimeout(
        supabase
          .from('eventos')
          .update({
            stock_actual: nuevo_stock,
            estado_evento: nuevoEstado
          })
          .eq('id_evento', id)
          .select()
          .single(),
        2500
      );
      if (!resUpdate.error && resUpdate.data) {
        updatedEvent = resUpdate.data;
      }
    } catch (e) {
      // ignore
    }

    // Actualizar también en el store local para mantener consistencia
    const localUpdated = eventStore.updateStock(id, nuevo_stock);
    if (!updatedEvent) {
      updatedEvent = localUpdated;
    }

    if (!updatedEvent) {
      return res.status(503).json({
        success: false,
        message: 'No fue posible persistir la actualización de stock en la base de datos de Catálogo.'
      });
    }

    return res.status(200).json({
      success: true,
      mensaje: 'Stock de Catálogo actualizado correctamente',
      data: {
        id_evento: updatedEvent.id_evento,
        stock_actual: updatedEvent.stock_actual,
        estado_evento: updatedEvent.estado_evento,
        evento_id: updatedEvent.id_evento,
        inventario_stock: updatedEvent.stock_actual,
        evento_estado: updatedEvent.estado_evento
      }
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error interno en Catálogo al actualizar.',
      error: error.message
    });
  }
};

/**
 * GET /api/catalogo/eventos/:id/info-servicio (BE3)
 * Consulta Supabase primero para garantizar datos actualizados y consistentes,
 * con fallback automático al catálogo local si Supabase no responde.
 */
const getEventServiceInfo = async (req, res) => {
  try {
    const { id } = req.params;

    let data = null;
    try {
      const resQuery = await withTimeout(
        supabase
          .from('eventos')
          .select('*')
          .eq('id_evento', id)
          .single(),
        2000
      );
      if (!resQuery.error && resQuery.data) {
        data = resQuery.data;
      }
    } catch (e) {
      // Fallback al store local si Supabase no está disponible
    }

    if (!data) {
      data = eventStore.getById(id);
    }

    if (!data) {
      return res.status(404).json({
        success: false,
        message: `Evento '${id}' no encontrado para información de servicio.`
      });
    }

    const eventId = data.id_evento || data.evento_id;
    const nombre = data.nombre_evento || data.evento_titulo;
    const precio = Number(data.precio_final_evento ?? data.evento_precio_final ?? 0);
    const estado = data.estado_evento || data.evento_estado;
    const fecha = data.fecha_evento || data.evento_fecha;

    return res.status(200).json({
      success: true,
      data: {
        id_evento: eventId,
        nombre_evento: nombre,
        precio_final_evento: precio,
        estado_evento: estado,
        fecha_evento: fecha,
        // Alias
        titulo: nombre,
        precio_final: precio
      }
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error interno al consultar información de servicio.',
      error: error.message
    });
  }
};

/**
 * GET /api/catalogo/eventos/:id/precio
 * Endpoint compatible con el cliente de Promociones (catalogoClient.js).
 */
const getEventPrice = async (req, res) => {
  try {
    const { id } = req.params;

    let data = null;
    try {
      const resQuery = await withTimeout(
        supabase
          .from('eventos')
          .select('id_evento, precio_final_evento, tipo_evento, estado_evento')
          .eq('id_evento', id)
          .single(),
        2000
      );
      if (!resQuery.error && resQuery.data) {
        data = resQuery.data;
      }
    } catch (e) {
      // Fallback local
    }

    if (!data) {
      data = eventStore.getById(id);
    }

    if (!data) {
      return res.status(404).json({
        success: false,
        message: `Evento '${id}' no encontrado.`
      });
    }

    const eventId = data.id_evento || data.evento_id;
    const precio = Number(data.precio_final_evento ?? data.evento_precio_final ?? 0);

    return res.status(200).json({
      success: true,
      id_evento: eventId,
      precio_base: precio,
      precio_final: precio,
      precio_final_evento: precio,
      tipo_evento: data.tipo_evento || data.evento_tipo || (precio === 0 ? 'gratuito' : 'pagado'),
      estado_evento: data.estado_evento || data.evento_estado || 'disponible'
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error interno al consultar precio del evento.',
      error: error.message
    });
  }
};

/**
 * POST /api/catalogo/eventos
 * Crea o sincroniza un evento nuevo enviado desde Panel Organizador (Integración I2 / BD1).
 * Soporta persistencia real en Supabase con fallback local.
 */
const createEvent = async (req, res) => {
  try {
    const {
      id_evento,
      evento_id,
      nombre_evento,
      titulo,
      evento_titulo,
      descripcion_evento,
      descripcion,
      evento_descripcion,
      lugar_evento,
      lugar,
      evento_lugar,
      fecha_evento,
      fecha,
      evento_fecha,
      hora_evento,
      hora,
      evento_hora,
      imagen_evento,
      imagen,
      evento_imagen,
      precio_final_evento,
      precio_final,
      evento_precio_final,
      tipo_evento,
      evento_tipo,
      categoria_evento,
      categoria,
      evento_categoria,
      estado_evento,
      estado,
      evento_estado,
      stock_actual,
      stock,
      inventario_stock
    } = req.body;

    const id = id_evento || evento_id || ('evt-' + Date.now().toString().slice(-4));
    const title = nombre_evento || titulo || evento_titulo;
    const desc = descripcion_evento || descripcion || evento_descripcion || '';
    const place = lugar_evento || lugar || evento_lugar || 'Por definir';
    const dateVal = fecha_evento || fecha || evento_fecha || new Date().toISOString();
    const timeVal = hora_evento || hora || evento_hora || '20:00';
    const imgVal = imagen_evento || imagen || evento_imagen || 'https://picsum.photos/seed/' + id + '/800/400';
    const priceVal = Number(precio_final_evento ?? precio_final ?? evento_precio_final ?? 0);
    const typeVal = tipo_evento || evento_tipo || (priceVal === 0 ? 'gratuito' : 'pagado');
    const catVal = categoria_evento || categoria || evento_categoria || 'general';
    const statusVal = estado_evento || estado || evento_estado || 'disponible';
    const stockVal = Number(stock_actual ?? stock ?? inventario_stock ?? 100);

    if (!title) {
      return res.status(400).json({
        success: false,
        message: 'El nombre o título del evento es obligatorio.'
      });
    }

    const parsedDate = new Date(dateVal);
    if (Number.isNaN(parsedDate.getTime())) {
      return res.status(400).json({
        success: false,
        message: 'La fecha del evento es inválida. Debe ser una fecha ISO 8601 válida.'
      });
    }

    const newEvent = {
      id_evento: id,
      nombre_evento: title,
      descripcion_evento: desc,
      lugar_evento: place,
      fecha_evento: parsedDate.toISOString(),
      hora_evento: timeVal,
      imagen_evento: imgVal,
      precio_final_evento: priceVal,
      tipo_evento: typeVal,
      categoria_evento: catVal,
      estado_evento: statusVal,
      stock_actual: stockVal,
      promedio_calificacion: 0,
      total_resenas: 0
    };

    let persistedEvent = null;
    try {
      const resInsert = await withTimeout(
        supabase
          .from('eventos')
          .upsert(newEvent, { onConflict: 'id_evento' })
          .select()
          .single(),
        3000
      );
      if (!resInsert.error && resInsert.data) {
        persistedEvent = resInsert.data;
      }
    } catch (dbErr) {
      console.warn('[ms-catalogo-eventos] No se pudo persistir evento en Supabase (' + dbErr.message + '). Guardando en memoria local.');
    }

    // Guardar en store local para consistencia inmediata sin duplicar
    upsertLocalEvent(newEvent);

    return res.status(201).json({
      success: true,
      mensaje: 'Evento registrado exitosamente en Catálogo',
      data: persistedEvent || newEvent
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error al registrar evento en Catálogo.',
      error: error.message
    });
  }
};

/**
 * PATCH /api/catalogo/eventos/:id/estado
 * Permite a Panel Organizador cambiar el estado de un evento (cancelar o finalizar/cerrar)
 */
const updateEventStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { estado_evento, estado } = req.body;
    const nuevoEstado = (estado_evento || estado || 'cancelado').toLowerCase();

    let updatedEvent = null;
    try {
      const resUpdate = await withTimeout(
        supabase
          .from('eventos')
          .update({ estado_evento: nuevoEstado })
          .eq('id_evento', id)
          .select()
          .single()
      );
      if (!resUpdate.error && resUpdate.data) {
        updatedEvent = resUpdate.data;
      }
    } catch (e) {
      // ignore
    }

    // Actualizar en store local
    const local = eventStore.getById(id);
    if (local) {
      local.estado_evento = nuevoEstado;
      local.evento_estado = nuevoEstado;
      if (!updatedEvent) updatedEvent = local;
    }

    if (!updatedEvent) {
      return res.status(404).json({
        success: false,
        message: `Evento con ID '${id}' no encontrado.`
      });
    }

    return res.status(200).json({
      success: true,
      mensaje: `Estado del evento actualizado a '${nuevoEstado}'.`,
      data: updatedEvent
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Error al actualizar estado del evento en Catálogo.',
      error: error.message
    });
  }
};

module.exports = {
  getEvents,
  getEventById,
  getEventReviews,
  updateStock,
  getEventServiceInfo,
  getEventPrice,
  createEvent,
  updateEventStatus,
  precalentarCatalogo,
  eliminarEventoPorPanel,
  cancelarEventoPorPanel,
  guardarEventoPublicadoPorPanel
};
