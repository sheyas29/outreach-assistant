import { ChannelSchema, type Channel } from "@outreach/shared";
import { createRoot } from "react-dom/client";
import "./index.css";

const labels: Record<Channel, string> = { discord: "Discord", email: "Email" };

function App() {
  return (
    <main className="grid min-h-screen place-content-center gap-3 bg-orange-50 text-stone-900">
      <h1 className="text-3xl font-semibold tracking-tight">Outreach Assistant</h1>
      <p className="text-stone-600">
        Planned channels · {ChannelSchema.options.map(channel => labels[channel]).join(" and ")}
      </p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
