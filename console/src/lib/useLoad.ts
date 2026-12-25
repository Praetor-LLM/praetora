import { type DependencyList, useCallback, useEffect, useRef, useState } from 'react';

export interface Loaded<T> {
  readonly data: T | undefined;
  readonly error: unknown;
  readonly loading: boolean;
  readonly reload: () => void;
}

// Loads data for a view and reloads when deps change or reload() is called. Each load gets a
// token; a result is accepted only for the latest token, so stale responses (older deps, an
// unmounted view) are dropped. The previous data stays visible while a reload is in flight.
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, deps: DependencyList): Loaded<T> {
  const [nonce, setNonce] = useState(0);
  // A new token whenever the caller's deps or the reload counter change (React's "adjust state
  // while rendering" pattern, so no effect has to set state synchronously).
  const key = [...deps, nonce];
  const [current, setCurrent] = useState<{ key: unknown[]; token: object }>(() => ({ key, token: {} }));
  if (key.length !== current.key.length || key.some((d, i) => !Object.is(d, current.key[i]))) {
    setCurrent({ key, token: {} });
  }
  const token = current.token;
  const [state, setState] = useState<{ token: object | null; data: T | undefined; error: unknown }>({
    token: null,
    data: undefined,
    error: undefined,
  });
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    const controller = new AbortController();
    loadRef.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ token, data, error: undefined });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ token, data: undefined, error });
      },
    );
    return () => controller.abort();
  }, [token]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data: state.data, error: state.error, loading: state.token !== token, reload };
}
