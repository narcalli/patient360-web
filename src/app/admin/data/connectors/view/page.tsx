"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ConnectorDetail } from "@/components/connectors";
import { ChevronLeft, PlugIcon } from "@/components/icons";
import { EmptyState, ErrorBanner, RowsSkeleton, useUrlState } from "@/components/staff-ui";
import { api, type Connection } from "@/lib/api";

/** One connector, opened from the table on Data > Connectors. */
export default function ConnectorViewPage() {
  return (
    <Suspense>
      <ConnectorView />
    </Suspense>
  );
}

function ConnectorView() {
  const { params } = useUrlState();
  const id = Number(params.get("id"));
  const [c, setC] = useState<Connection | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "missing" | "error">("loading");

  // The list is short and already carries everything a connector's page shows, so the page reads it and picks its own.
  const load = useCallback(async () => {
    if (!Number.isInteger(id) || id < 1) return setState("missing");
    try {
      const found = (await api.get<Connection[]>("/admin/connections")).find((x) => x.id === id);
      setC(found ?? null);
      setState(found ? "ok" : "missing");
    } catch {
      setState((now) => (now === "ok" ? now : "error"));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <Link href="/admin/data?tab=connectors" className="btn-ghost -ml-3 mb-4">
        <ChevronLeft size={16} /> Connectors
      </Link>
      {state === "error" ? (
        <ErrorBanner text="We couldn't load this connector. Check your connection." onRetry={() => void load()} />
      ) : state === "missing" ? (
        <EmptyState icon={<PlugIcon size={22} />} title="Connector not found">
          It may have been removed. Go back to Connectors to see the ones there are.
        </EmptyState>
      ) : !c ? (
        <RowsSkeleton rows={3} />
      ) : (
        <ConnectorDetail c={c} onChanged={load} />
      )}
    </>
  );
}
