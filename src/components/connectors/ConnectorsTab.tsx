import { useState } from "react";
import { ConnectorList } from "./ConnectorList";
import { GmailDetail } from "./GmailDetail";
import { useConnectors } from "./useConnectors";

/**
 * Settings › Connectors (TASK-019): the list, or a connector's detail view
 * when `open` names one. The filter text lives here, so it is kept while the
 * detail view is open.
 */
export function ConnectorsTab({ open, onOpen }: { open: string | null; onOpen: (id: string) => void }) {
  const { list, error } = useConnectors();
  const [filter, setFilter] = useState("");

  if (error) return <p className="text-[12.5px] text-danger">{error}</p>;
  if (!list) return null;
  if (open === "gmail") return <GmailDetail gmail={list.find((c) => c.id === "gmail")} />;
  return <ConnectorList list={list} filter={filter} onFilter={setFilter} onOpen={onOpen} />;
}
