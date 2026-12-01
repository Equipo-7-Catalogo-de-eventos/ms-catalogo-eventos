/**
 * Servicio de comunicación HTTP con microservicios externos (BE2).
 * Implementa SLAs, timeouts y resiliencia (Graceful Degradation / Fallback).
 */

const RESENAS_SERVICE_URL = process.env.RESENAS_SERVICE_URL || process.env.RESENAS_URL || 'http://resenas-service:3000';
const REQUEST_TIMEOUT_MS = parseInt(process.env.EXTERNAL_TIMEOUT_MS, 10) || 500; // SLA acordado en contratos < 500ms

/**
 * Consulta calificaciones básicas en bloque a Reseñas.
 * Si Reseñas responde, marca disponible = true.
 * Si no responde o falla, retorna disponible = false sin forzar 0,
 * permitiendo que el controlador preserve las calificaciones locales de la base de datos.
 * @param {string[]} eventIds Lista de IDs de eventos
 * @returns {Promise<Object>} Mapa con id_evento y sus notas/promedios
 */
async function consultarCalificacionesBasicas(eventIds) {
  if (!eventIds || eventIds.length === 0) return {};

  try {
    const response = await fetch(`${RESENAS_SERVICE_URL}/api/v1/resenas/calificaciones-basicas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lista_id_eventos: eventIds }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (response.ok) {
      const data = await response.json();
      const calificaciones = data.calificaciones || {};
      for (const id in calificaciones) {
        calificaciones[id].disponible = true;
      }
      return calificaciones;
    }
  } catch (error) {
    console.warn(`[BE2] Reseñas no disponible para calificaciones básicas (${error.message}). Preservando métricas locales.`);
  }

  // Fallback seguro: disponible = false para que el controlador preserve las estrellas locales
  const fallback = {};
  for (const id of eventIds) {
    fallback[id] = { disponible: false, mensaje: 'Sin conexión con microservicio de Reseñas' };
  }
  return fallback;
}

/**
 * Consulta las opiniones detalladas de un evento a Reseñas.
 * Si Reseñas falla, entrega fallback seguro sin interrumpir la vista de detalle.
 * @param {string} idEvento
 * @returns {Promise<Object>}
 */
async function consultarResenasEvento(idEvento) {
  try {
    const response = await fetch(`${RESENAS_SERVICE_URL}/api/v1/resenas/evento/${idEvento}`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (response.ok) {
      const data = await response.json();
      data.disponible = true;
      return data;
    }
  } catch (error) {
    console.warn(`[BE2] Reseñas no disponible para evento ${idEvento} (${error.message}). Mostrando fallback.`);
  }

  // Fallback seguro requerido por contrato
  return {
    disponible: false,
    id_evento: idEvento,
    promedio: null,
    total_resenas: 0,
    resenas: [],
    estado_resenas: 'Sin conexión con microservicio de Reseñas'
  };
}

const GATEWAY_URL = process.env.API_GATEWAY_URL || process.env.GATEWAY_URL || 'http://ticketu-api-gateway:8080';
const PANEL_ORGANIZADOR_URL = process.env.ORGANIZADOR_SERVICE_URL || process.env.PANEL_ORGANIZADOR_URL || `${GATEWAY_URL}/api/organizador`;
const DIRECT_PANEL_URL = 'http://organizador-service:3000';

/**
 * Consulta eventos próximos a Panel Organizador.
 * Soporta consulta vía API Gateway y fallback directo en red Docker.
 * @param {number} limite
 * @returns {Promise<Array|null>}
 */
async function consultarEventosProximosOrganizador(limite = 6) {
  const normalizedPanelUrl = PANEL_ORGANIZADOR_URL.replace(/\/+$/, '');
  const primaryUrl = normalizedPanelUrl.includes('/api/organizador')
    ? `${normalizedPanelUrl}/v1/organizador/eventos/proximos?limite=${limite}`
    : `${normalizedPanelUrl}/api/v1/organizador/eventos/proximos?limite=${limite}`;

  const fallbackUrl = `${DIRECT_PANEL_URL}/api/v1/organizador/eventos/proximos?limite=${limite}`;
  const urls = primaryUrl === fallbackUrl ? [primaryUrl] : [primaryUrl, fallbackUrl];

  for (const url of urls) {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });

      if (response.ok) {
        const data = await response.json();
        return Array.isArray(data) ? data : (data.eventos || null);
      }
    } catch (error) {
      if (url === urls[urls.length - 1]) {
        console.warn(`[BE2] Panel Organizador no disponible para eventos próximos (${error.message}).`);
      }
    }
  }

  return null;
}

/**
 * Consulta un evento puntual a Panel Organizador (contrato Catálogo §2.2: GET /organizador/eventos/{id}).
 * Panel solo lo entrega si está PUBLICADO; si fue eliminado, cancelado o finalizado responde 404.
 * @param {string} idEvento
 * @param {number} timeoutMs
 * @returns {Promise<'publicado'|'no_publicado'|'desconocido'>}
 */
async function consultarEstadoEventoOrganizador(idEvento, timeoutMs = 3000) {
  const normalizedPanelUrl = PANEL_ORGANIZADOR_URL.replace(/\/+$/, '');
  const ruta = `organizador/eventos/${encodeURIComponent(idEvento)}`;
  const primaryUrl = normalizedPanelUrl.includes('/api/organizador')
    ? `${normalizedPanelUrl}/v1/${ruta}`
    : `${normalizedPanelUrl}/api/v1/${ruta}`;
  const fallbackUrl = `${DIRECT_PANEL_URL}/api/v1/${ruta}`;
  const urls = primaryUrl === fallbackUrl ? [primaryUrl] : [primaryUrl, fallbackUrl];

  for (const url of urls) {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) return 'publicado';
      if (response.status === 404) {
        // Solo el 404 de Panel ({ error: { codigo: 'EVENT_NOT_FOUND' } }) significa "no publicado".
        // Un 404 del Gateway (ruta no registrada) NO debe interpretarse como evento borrado.
        const body = await response.json().catch(() => null);
        if (body && body.error && body.error.codigo === 'EVENT_NOT_FOUND') return 'no_publicado';
      }
    } catch (error) {
      // probar la siguiente URL
    }
  }
  return 'desconocido';
}

module.exports = {
  consultarCalificacionesBasicas,
  consultarResenasEvento,
  consultarEventosProximosOrganizador,
  consultarEstadoEventoOrganizador
};
