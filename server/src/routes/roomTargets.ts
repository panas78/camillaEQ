import { FastifyInstance } from 'fastify';
import { RoomTargetsLibrary } from '../services/roomTargetsLibrary.js';
import { parseTargetText, targetOptionsFromPoints, serializeTargetText, TargetFileError } from '../dsp/targetFile.js';
import { targetDb, type TargetOptions } from '../dsp/targetCurve.js';
import { AppError, ErrorCode } from '../types/errors.js';

/**
 * Saved custom room targets: list / save / delete, plus REW-style .txt
 * import and export.
 */
export function registerRoomTargetsRoutes(app: FastifyInstance): void {
  const lib = new RoomTargetsLibrary();

  app.get('/api/room-targets', async () => lib.list());

  // Save a target: either parametric options or a raw text file to import
  app.post('/api/room-targets', {
    schema: {
      body: {
        type: 'object',
        required: ['name'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string', minLength: 1 },
          options: { type: 'object' },
          text: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const body = request.body as { id?: string; name: string; options?: TargetOptions; text?: string };

    let options: TargetOptions;
    if (body.options && typeof body.options === 'object') {
      options = body.options;
    } else if (typeof body.text === 'string') {
      try {
        options = targetOptionsFromPoints(parseTargetText(body.text).points);
      } catch (err) {
        if (err instanceof TargetFileError) {
          throw new AppError(ErrorCode.ERR_BAD_REQUEST, err.message, 400);
        }
        throw err;
      }
    } else {
      return reply.status(400).send({ error: 'options or text is required' });
    }

    const saved = await lib.save({ id: body.id, name: body.name, options });
    return reply.status(201).send(saved);
  });

  app.delete('/api/room-targets/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await lib.delete(id);
    return reply.status(204).send();
  });

  // Export a target as REW house-curve text
  app.post('/api/room-targets/export', {
    schema: {
      body: {
        type: 'object',
        properties: { options: { type: 'object' } },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const body = request.body as { options?: TargetOptions };
    const text = serializeTargetText(body.options || {}, targetDb);
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    return reply.send(text);
  });
}
