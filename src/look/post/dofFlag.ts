/**
 * dof-10 switch (wave 10, docs/board/dof10.md). Read once at module load; guards `location`.
 *
 *   ?dof10=0   no depth of field (today's frame; the pass is not in the list at all)
 *   ?dof10=1   depth of field on (default ON; `?dof10=0` disables)
 *   ?dof10Dbg=1  false-colour circle-of-confusion view (dev): blue = far blur, orange = near blur, the focus plane
 *                white, grey where sharp
 *   ?dof10Dbg=2  peak map for the bloom threshold 2.0 (max channel): white = above with and without the DoF, red = the
 *                DoF pushes it above, blue = the DoF pulls it below, dim grey = below (count red vs blue)
 *   ?dof10Dbg=3  the same map for the steady-accent limit 1.55
 *   ?dof10Dbg=4  layer map: red = near-layer alpha, green = far mix, blue = a near pixel
 * The depth of field runs only with the slice on (`?slice=0` keeps the old shipped frame) and only while a trailer
 * plays (free play keeps a sharp frame).
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

/** Default ON in slice trailer playback (`dof10=0` = off). */
const DOF10_DEFAULT = true;

const raw = q ? q.get('dof10') : null;

export const DOF10 = {
  on: q !== null && (raw === null ? DOF10_DEFAULT : raw !== '0'),
  /** 0 = off, 1 = CoC view, 2 = peak map at 2.0, 3 = peak map at 1.55, 4 = layer map */
  dbg: q === null ? 0 : Math.max(0, Math.min(6, Math.round(Number(q.get('dof10Dbg') ?? 0) || 0))),
  /** dev timing only: `?dof10Rep=K` runs the whole DoF chain K times per frame (1..8; each chain feeds the next, so
   *  the graph keeps them all). The cost per chain is the slope over K = 1, 2, 4. Pictures with K > 1 are not for viewing. */
  rep: q === null ? 1 : Math.max(1, Math.min(8, Math.round(Number(q.get('dof10Rep') ?? 1) || 1))),
};
