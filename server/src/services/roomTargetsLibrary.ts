import { promises as fs } from 'fs';
import { join } from 'path';
import { AppError, ErrorCode } from '../types/errors.js';
import { getConfigDir } from '../configPaths.js';
import type { TargetOptions } from '../dsp/targetCurve.js';

export interface RoomTarget {
  id: string;
  name: string;
  options: TargetOptions;
  createdAt: string;
}

function safeId(raw: string): string {
  const id = String(raw)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!id || id === '.' || id === '..') {
    throw new AppError('Invalid id', ErrorCode.ERR_BAD_REQUEST, 400);
  }
  return id;
}

/** Saved custom room targets in `<configDir>/room-targets/<id>.json`. */
export class RoomTargetsLibrary {
  private dir: string;

  constructor(dir?: string) {
    this.dir = dir || join(getConfigDir(), 'room-targets');
  }

  async list(): Promise<RoomTarget[]> {
    await fs.mkdir(this.dir, { recursive: true });
    const files = (await fs.readdir(this.dir)).filter((f) => f.endsWith('.json'));
    const out: RoomTarget[] = [];
    for (const f of files) {
      try {
        out.push(JSON.parse(await fs.readFile(join(this.dir, f), 'utf8')) as RoomTarget);
      } catch {
        // skip unreadable
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  private slug(base: string): string {
    return String(base)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'target';
  }

  async save(input: { id?: string; name: string; options: TargetOptions }): Promise<RoomTarget> {
    await fs.mkdir(this.dir, { recursive: true });
    const existing = await this.list();
    const taken = new Set(existing.map((t) => t.id));

    let id = safeId(input.id || this.slug(input.name));
    if (input.id && taken.has(id)) {
      // Explicit id = replace/update that target
      id = safeId(input.id);
    } else {
      let n = 2;
      const base = id;
      while (taken.has(id)) {
        id = `${base}-${n}`;
        n += 1;
      }
    }

    const target: RoomTarget = {
      id,
      name: input.name.trim(),
      options: input.options,
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(join(this.dir, `${id}.json`), JSON.stringify(target, null, 2));
    return target;
  }

  async delete(id: string): Promise<void> {
    const path = join(this.dir, `${safeId(id)}.json`);
    try {
      await fs.unlink(path);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        throw new AppError(`Target not found: ${id}`, ErrorCode.ERR_NOT_FOUND, 404);
      }
      throw err;
    }
  }
}
