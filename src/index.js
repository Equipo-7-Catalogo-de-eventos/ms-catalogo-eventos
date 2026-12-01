const express = require('express');
const cors = require('cors');
require('dotenv').config();

const swaggerUi = require('swagger-ui-express');
const eventRoutes = require('./routes/eventRoutes');
const { precalentarCatalogo, eliminarEventoPorPanel, cancelarEventoPorPanel, guardarEventoPublicadoPorPanel } = require('./controllers/eventController');
const { iniciarConsumidorPanel } = require('./services/brokerConsumer');

const app = express();
// Puerto configurable por variable de entorno; por defecto 3000 conforme al API Gateway central
const PORT = process.env.PORT || 3000;

// El API Gateway centraliza CORS con credentials: true; si la petición llega proxeada
// desde el Gateway (x-forwarded-host / x-forwarded-for), no sobrescribimos ACAO con '*'.
// En acceso directo (ej. Swagger o pruebas locales a :4000) reflejamos el origen con credentials.
const directCors = cors({ origin: true, credentials: true });
app.use((req, res, next) => {
  if (req.headers['x-forwarded-host'] || req.headers['x-forwarded-for']) {
    return next();
  }
  return directCors(req, res, next);
});
app.use(express.json());

// Documentación OpenAPI 3.0 corregida con nombres reales de BD en español y formatos de respuesta (Rúbrica punto 4)
const swaggerDocument = {
  openapi: '3.0.0',
  info: {
    title: 'API Catálogo de Eventos - TicketU',
    version: '1.2.0',
    description: 'Microservicio de consulta, búsqueda y catálogo de eventos para clientes, sincronizado con base de datos PostgreSQL/Supabase.'
  },
  servers: [
    {
      url: `http://localhost:${PORT}`,
      description: 'Servidor local de desarrollo'
    }
  ],
  paths: {
    '/api/catalogo/eventos': {
      get: {
        summary: 'Listar y filtrar eventos del catálogo (HU1, HU2, HU3, BE1)',
        description: 'Permite buscar por palabra clave, filtrar por categorías múltiples, tipo de evento, temporalidad y rango de fechas, con ordenamiento y paginación.',
        parameters: [
          {
            name: 'search',
            in: 'query',
            description: 'Palabra clave a buscar en título, descripción o lugar',
            schema: { type: 'string' }
          },
          {
            name: 'categorias',
            in: 'query',
            description: 'Una o varias categorías separadas por coma (ej. academico,fiesta)',
            schema: { type: 'string' }
          },
          {
            name: 'isFree',
            in: 'query',
            description: "Filtrar por eventos gratuitos ('true') o de pago ('false'). Si se envía otro valor responde 400.",
            schema: { type: 'string', enum: ['true', 'false'] }
          },
          {
            name: 'temporalidad',
            in: 'query',
            description: "Filtro de vigencia: 'proximos' (>= hoy) o 'pasados' (< hoy)",
            schema: { type: 'string', enum: ['proximos', 'pasados', 'todos'] }
          },
          {
            name: 'fecha_desde',
            in: 'query',
            description: 'Fecha inicial en formato ISO 8601 (ej. 2026-10-01)',
            schema: { type: 'string', format: 'date' }
          },
          {
            name: 'fecha_hasta',
            in: 'query',
            description: 'Fecha límite en formato ISO 8601',
            schema: { type: 'string', format: 'date' }
          },
          {
            name: 'orden',
            in: 'query',
            description: 'Criterio de ordenación',
            schema: {
              type: 'string',
              enum: ['fecha_asc', 'fecha_desc', 'valoracion', 'precio_asc', 'precio_desc']
            }
          },
          {
            name: 'pagina',
            in: 'query',
            description: 'Número de página (por defecto: 1)',
            schema: { type: 'integer', default: 1 }
          },
          {
            name: 'limite',
            in: 'query',
            description: 'Cantidad de elementos por página (por defecto: 10, máx: 100)',
            schema: { type: 'integer', default: 10 }
          }
        ],
        responses: {
          200: {
            description: 'Listado de eventos obtenido exitosamente',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    count: { type: 'integer', example: 1 },
                    pagination: {
                      type: 'object',
                      properties: {
                        total: { type: 'integer', example: 15 },
                        pagina: { type: 'integer', example: 1 },
                        limite: { type: 'integer', example: 10 },
                        total_paginas: { type: 'integer', example: 2 }
                      }
                    },
                    data: {
                      type: 'array',
                      items: { $ref: '#/components/schemas/Evento' }
                    }
                  }
                }
              }
            }
          },
          400: {
            description: 'Parámetro de consulta inválido (ej. isFree incorrecto)'
          },
          500: {
            description: 'Error interno del servidor o falla en la base de datos'
          }
        }
      },
      post: {
        summary: 'Crear / Publicar nuevo evento (Integración Panel Organizador I2)',
        description: 'Permite al Panel Organizador dar de alta un evento en el Catálogo y persistirlo en la base de datos.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['titulo'],
                properties: {
                  id_evento: { type: 'string', example: 'evt-201' },
                  titulo: { type: 'string', example: 'Seminario de Cloud Computing' },
                  descripcion: { type: 'string', example: 'Charla técnica sobre microservicios.' },
                  lugar: { type: 'string', example: 'Auditorio UV' },
                  fecha: { type: 'string', example: '2026-11-20T18:00:00Z' },
                  hora: { type: 'string', example: '18:00' },
                  imagen: { type: 'string', example: 'https://picsum.photos/seed/evt201/800/400' },
                  precio_final: { type: 'number', example: 2500 },
                  tipo_evento: { type: 'string', enum: ['gratuito', 'pagado'], example: 'pagado' },
                  categoria: { type: 'string', example: 'academico' },
                  stock: { type: 'integer', example: 100 }
                }
              }
            }
          }
        },
        responses: {
          201: {
            description: 'Evento creado exitosamente en Catálogo',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    mensaje: { type: 'string', example: 'Evento registrado exitosamente en Catálogo' },
                    data: { $ref: '#/components/schemas/EventoDetalle' }
                  }
                }
              }
            }
          },
          400: { description: 'Datos inválidos o faltantes' },
          500: { description: 'Error al registrar en la base de datos' }
        }
      }
    },
    '/api/catalogo/eventos/{id}': {
      get: {
        summary: 'Obtener detalle completo de un evento (HU4)',
        description: 'Entrega la ficha completa del evento con el campo calculado es_pasado y notas de Reseñas.',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Identificador único del evento (ej. evt-101)',
            schema: { type: 'string' }
          }
        ],
        responses: {
          200: {
            description: 'Detalle del evento encontrado',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    data: { $ref: '#/components/schemas/EventoDetalle' }
                  }
                }
              }
            }
          },
          404: {
            description: 'Evento no encontrado'
          },
          500: {
            description: 'Error al consultar la base de datos'
          }
        }
      }
    },
    '/api/catalogo/eventos/{id}/precio': {
      get: {
        summary: 'Consultar precio de un evento (servicio para Promociones, BE3)',
        description: 'Entrega el precio vigente del evento para que Promociones calcule descuentos. Consulta Supabase y usa el catálogo local como respaldo.',
        parameters: [
          { name: 'id', in: 'path', required: true, description: 'Identificador del evento (ej. evt-101)', schema: { type: 'string' } }
        ],
        responses: {
          200: {
            description: 'Precio del evento',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    id_evento: { type: 'string', example: 'evt-101' },
                    precio_base: { type: 'number', example: 5000 },
                    precio_final: { type: 'number', example: 5000 },
                    precio_final_evento: { type: 'number', example: 5000 },
                    tipo_evento: { type: 'string', example: 'pagado' },
                    estado_evento: { type: 'string', example: 'disponible' }
                  }
                }
              }
            }
          },
          404: { description: 'Evento no encontrado' },
          500: { description: 'Error interno al consultar precio' }
        }
      }
    },
    '/api/catalogo/eventos/{id}/resenas': {
      get: {
        summary: 'Consultar calificación y opiniones de un evento (consume Reseñas, BE2)',
        description: 'Combina las métricas guardadas en Catálogo con las opiniones obtenidas del microservicio de Reseñas. Si Reseñas no responde dentro del SLA (500 ms), entrega las métricas locales.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
        ],
        responses: {
          200: { description: 'Calificación promedio, total de reseñas y opiniones del evento' },
          404: { description: 'Evento no encontrado' },
          500: { description: 'Error interno' }
        }
      }
    },
    '/api/catalogo/eventos/{id}/estado': {
      patch: {
        summary: 'Cambiar estado de un evento (servicio para Panel Organizador, BE3)',
        description: 'Permite a Panel Organizador cancelar, cerrar o finalizar un evento publicado.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  estado_evento: { type: 'string', example: 'cancelado', description: 'Nuevo estado (ej. cancelado, finalizado, disponible). Alias aceptado: estado' }
                }
              }
            }
          }
        },
        responses: {
          200: { description: 'Estado actualizado' },
          404: { description: 'Evento no encontrado' },
          500: { description: 'Error al actualizar el estado' }
        }
      }
    },
    '/api/catalogo/eventos/{id}/info-servicio': {
      get: {
        summary: 'Consultar información ligera para otros microservicios (BE3)',
        description: 'Entrega ID y título (para Reseñas) y precio (para Promociones).',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' }
          }
        ],
        responses: {
          200: {
            description: 'Información básica de servicio entregada',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    data: {
                      type: 'object',
                      properties: {
                        id_evento: { type: 'string', example: 'evt-101' },
                        titulo: { type: 'string', example: 'Feria de Innovación TITEC' },
                        precio_final: { type: 'number', example: 0 },
                        estado: { type: 'string', example: 'disponible' },
                        fecha: { type: 'string', example: '2026-10-15 10:00:00+00' }
                      }
                    }
                  }
                }
              }
            }
          },
          404: { description: 'Evento no existe' },
          500: { description: 'Error interno' }
        }
      }
    },
    '/api/catalogo/eventos/{id}/stock': {
      put: {
        summary: 'Actualizar stock desde módulo Entradas / Inventario (Contrato oficial)',
        description: 'Actualiza la cantidad disponible y marca automáticamente como agotado si nuevo_stock es 0.',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' }
          }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['nuevo_stock', 'token_sesion'],
                properties: {
                  nuevo_stock: { type: 'integer', minimum: 0, example: 148 },
                  token_sesion: { type: 'string', example: 'eyJhbGciOiJIUzI1Ni...' }
                }
              }
            }
          }
        },
        responses: {
          200: {
            description: 'Stock actualizado correctamente en Catálogo',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    mensaje: { type: 'string', example: 'Stock de Catálogo actualizado correctamente' },
                    data: {
                      type: 'object',
                      properties: {
                        id_evento: { type: 'string' },
                        stock_actual: { type: 'integer' },
                        estado_evento: { type: 'string' },
                        evento_id: { type: 'string' },
                        inventario_stock: { type: 'integer' }
                      }
                    }
                  }
                }
              }
            }
          },
          400: { description: 'Parámetros inválidos (ej. stock negativo)' },
          401: { description: 'No autorizado. Token de sesión no válido o ausente' },
          404: { description: 'Evento no encontrado' },
          500: { description: 'Error interno al actualizar' }
        }
      }
    }
  },
  components: {
    schemas: {
      Evento: {
        type: 'object',
        properties: {
          id_evento: { type: 'string', example: 'evt-101' },
          nombre_evento: { type: 'string', example: 'Feria de Innovación TITEC' },
          descripcion_evento: { type: 'string', example: 'Muestra anual de proyectos de ingeniería y tecnología.' },
          lugar_evento: { type: 'string', example: 'Auditorio Principal UV' },
          fecha_evento: { type: 'string', format: 'date-time', example: '2026-10-15T10:00:00Z' },
          hora_evento: { type: 'string', example: '10:00' },
          imagen_evento: { type: 'string', format: 'uri', example: 'https://ticketu.cl/img/feria-titec.jpg' },
          precio_final_evento: { type: 'number', example: 0 },
          tipo_evento: { type: 'string', enum: ['gratuito', 'pagado'], example: 'gratuito' },
          categoria_evento: { type: 'string', example: 'academico' },
          estado_evento: { type: 'string', enum: ['disponible', 'agotado', 'pasado', 'cancelado'], example: 'disponible' },
          stock_actual: { type: 'integer', example: 150 },
          promedio_calificacion: { type: 'number', example: 4.8 },
          total_resenas: { type: 'integer', example: 12 },
          fecha_creacion: { type: 'string', format: 'date-time' },
          es_pasado: { type: 'boolean', example: false },
          evento_titulo: { type: 'string', description: 'Alias de compatibilidad con Frontend', example: 'Feria de Innovación TITEC' },
          evento_fecha: { type: 'string', description: 'Alias de compatibilidad con Frontend' }
        }
      },
      EventoDetalle: {
        allOf: [
          { $ref: '#/components/schemas/Evento' },
          {
            type: 'object',
            properties: {
              resenas_opiniones: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    usuario_id: { type: 'string' },
                    calificacion: { type: 'integer' },
                    comentario: { type: 'string' },
                    fecha: { type: 'string' }
                  }
                }
              },
              resena_estado: { type: 'string', example: 'Disponible' }
            }
          }
        ]
      }
    }
  }
};

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// Corrección 7: Enrutamiento alineado al API Gateway (/api/catalogo/*)
app.use('/api/catalogo/eventos', eventRoutes);
app.use('/api/catalogo', eventRoutes);

// Alias de retrocompatibilidad con frontend existente y microservicio de Entradas
app.use('/api/v1/catalogo/eventos', eventRoutes);
app.use('/api/v1/catalogo', eventRoutes);
app.use('/api/v1/events', eventRoutes);

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'OK',
    service: 'ms-catalogo-eventos',
    timestamp: new Date().toISOString()
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`[ms-catalogo-eventos] Servidor ejecutándose en puerto ${PORT}`);
    console.log(`[ms-catalogo-eventos] API Gateway route: http://localhost:${PORT}/api/catalogo/eventos`);
    console.log(`[ms-catalogo-eventos] Swagger UI: http://localhost:${PORT}/api-docs`);

    // Calentamiento: conexión con Supabase + sincronización con Panel Organizador
    // antes de la primera visita (evita que la primera carga del catálogo supere
    // los 5 s del API Gateway). No bloquea el arranque.
    precalentarCatalogo().catch(() => { });

    // Broker (RabbitMQ): Panel Organizador avisa por 'panel.evento.catalogo.v1' cuando publica,
    // actualiza, elimina o cancela un evento. Sin BROKER_URL el catálogo funciona igual, pero no se entera de los borrados.
    if (process.env.BROKER_URL) {
      iniciarConsumidorPanel({
        url: process.env.BROKER_URL,
        exchange: process.env.EVENT_EXCHANGE || 'ticketu.events',
        topico: process.env.TOPIC_PANEL_CATALOGO || 'panel.evento.catalogo.v1',
        cola: process.env.BROKER_COLA_CATALOGO || 'catalogo.panel.eventos',
        manejadores: {
          evento_publicado: guardarEventoPublicadoPorPanel,
          evento_actualizado: guardarEventoPublicadoPorPanel,
          evento_eliminado: eliminarEventoPorPanel,
          evento_cancelado: cancelarEventoPorPanel
        }
      });
    } else {
      console.warn('[ms-catalogo-eventos] BROKER_URL no definido: no se recibirán eliminaciones de Panel Organizador.');
    }
  });
}

module.exports = app;

