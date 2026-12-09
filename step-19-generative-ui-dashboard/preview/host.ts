// npm run preview:widgets: a small local host for the built widgets. It plays
// the part Claude or ChatGPT plays, with the standard AppBridge from
// @modelcontextprotocol/ext-apps, and answers tool calls from sample data.
// For checking layout, theming and callbacks before deploying; not deployed.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { WIDGET_HTML } from "../src/ui/widgets.generated";
import { SAMPLE, sampleCall } from "./sample";

const log = (line: string) => (document.getElementById("log")!.textContent += line + "\n");
const theme = () => ((document.getElementById("dark") as HTMLInputElement).checked ? "dark" : "light");
const bridges: AppBridge[] = [];

for (const [name, html] of Object.entries(WIDGET_HTML)) {
  const box = document.createElement("div");
  box.className = "frame";
  box.innerHTML = `<h2>${name}</h2>`;
  const iframe = document.createElement("iframe");
  iframe.sandbox.add("allow-scripts");
  iframe.srcdoc = html;
  box.append(iframe);
  document.getElementById("frames")!.append(box);

  const bridge = new AppBridge(null, { name: "widget-preview", version: "1.0.0" }, { serverTools: {}, openLinks: {} }, { hostContext: { theme: theme() } });
  let resizes = 0;
  bridge.oncalltool = async (params) => {
    log(`${name} called ${params.name} ${JSON.stringify(params.arguments)}`);
    return sampleCall(params.name, (params.arguments ?? {}) as Record<string, unknown>);
  };
  bridge.onupdatemodelcontext = async (params) => {
    log(`${name} updated model context: ${JSON.stringify(params.content)}`);
    return {};
  };
  bridge.onsizechange = ({ height }) => {
    // Only grow or shrink on a real change, so a widget and its frame never chase each other.
    if (height && Math.abs(iframe.offsetHeight - height) > 1) iframe.style.height = `${height}px`;
    if (++resizes === 50) log(`${name}: 50 size changes, check for a resize loop`);
  };
  bridge.oninitialized = async () => {
    const sample = SAMPLE[name as keyof typeof SAMPLE];
    // A widget without sample data (task-status polls a real run) just shows its loading state.
    if (!sample) return log(`${name}: no sample data`);
    await bridge.sendToolInput({ arguments: sample.input });
    await bridge.sendToolResult(sampleCall(sample.tool, sample.input));
  };
  iframe.addEventListener("load", () => void bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!)), { once: true });
  bridges.push(bridge);
}

document.getElementById("dark")!.addEventListener("change", () => {
  document.body.classList.toggle("dark", theme() === "dark");
  for (const bridge of bridges) {
    try {
      bridge.setHostContext({ theme: theme() });
    } catch {
      // Not connected yet: it picks up the theme from the constructor.
    }
  }
});
