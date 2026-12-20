/**
 * Live magic materials + the dev hook (owner: magic-6). Each kind registers a tuner; the console and my capture jobs
 * re-tune every live material of a kind at once:
 *   __sunlitMagic.list()                         -> { abyss: 1, ... }
 *   __sunlitMagic.tune('abyss', { sheen: 0.5 })  -> the merged params of that kind
 */
export interface MagicKindHook {
  /** Number of live materials. */
  count(): number;
  /** Merge params into the kind's live params and rewrite every live material. Returns the merged params. */
  tune(params?: Record<string, unknown>): unknown;
}

const kinds = new Map<string, MagicKindHook>();

export function registerMagicKind(kind: string, hook: MagicKindHook): void {
  kinds.set(kind, hook);
}

{
  const g = globalThis as unknown as { __sunlitMagic?: Record<string, unknown> };
  g.__sunlitMagic = {
    ...(g.__sunlitMagic ?? {}),
    list: () => Object.fromEntries([...kinds].map(([k, h]) => [k, h.count()])),
    tune: (kind: string, params?: Record<string, unknown>) => {
      const h = kinds.get(kind);
      if (!h) throw new Error(`__sunlitMagic: no kind '${kind}' (have: ${[...kinds.keys()].join(', ')})`);
      return h.tune(params);
    },
  };
}
