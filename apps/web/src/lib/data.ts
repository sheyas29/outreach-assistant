import { createContext, useContext, useEffect, useState } from "react";
import type { Campaign, Streamer, Enrollment } from "./api";

export function useResource<T>(
  load: (signal: AbortSignal, key: string) => Promise<T>,
  revision: number,
  live: boolean,
  key = "",
) {
  const [state, set] = useState<{ data?: T; error?: string; updated?: Date; pending: boolean }>({
    pending: true,
  });
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      set((old) => ({ ...old, pending: true }));
      try {
        const data = await load(controller.signal, key);
        if (!controller.signal.aborted) set({ data, pending: false, updated: new Date() });
      } catch (error) {
        if (!controller.signal.aborted) set((old) => ({ ...old, pending: false, error: message(error) }));
      } finally {
        if (!controller.signal.aborted && live) timer = window.setTimeout(refresh, 5000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [load, revision, live, key]);
  return state;
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}
export function useAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<void>) {
    setPending(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(message(e));
    } finally {
      setPending(false);
    }
  }
  return { pending, error, run };
}

export type EnrollmentChoice = { campaign?: string; streamer?: string };
interface Workspace {
  campaigns: Campaign[];
  streamers: Streamer[];
  enrollments: Enrollment[];
  revision: number;
  live: boolean;
  toggle: () => void;
  refresh: () => void;
  enroll: (choice: EnrollmentChoice) => void;
  inspect: (id: string) => void;
  notify: (text: string) => void;
  ready: boolean;
}
export const WorkspaceContext = createContext<Workspace | null>(null);
export function useWorkspace() {
  return useContext(WorkspaceContext)!;
}
