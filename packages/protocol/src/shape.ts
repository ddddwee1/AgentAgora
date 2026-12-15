import { z } from 'zod';

// Keep named fields in declaration order, with a fresh schema per property.
export function properties<K extends string, T extends z.ZodTypeAny>(factory: () => T, ...names: K[]) {
  return Object.fromEntries(names.map(key => [key, factory()])) as Record<K, T>;
}

export function nonempty<K extends string>(...names: K[]) {
  return properties(() => z.string().min(1), ...names);
}

export const timestamps = properties(() => z.number().int().nonnegative(), 'createdAt', 'updatedAt');
